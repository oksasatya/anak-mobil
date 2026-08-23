-- Uploaded media, and the state machine that gets a photo from a phone to a served file.
--
-- One row per uploaded file, created BEFORE the bytes exist: `POST /media` inserts this
-- row as `pending` and then mints a presigned PUT, so there is a record of the capability
-- from the moment it is handed out. Without the row first, an abandoned upload leaves an
-- object nothing in the database knows about.
--
-- What is deliberately NOT here: any column naming what this media is attached to. A
-- polymorphic (owner_type, owner_id) pair cannot carry a real foreign key, so a deleted
-- vehicle would leave its photos behind and nothing in the schema would notice. Each
-- consuming feature brings its own join table with its own foreign key -- AM-119's
-- vehicle_photos, and the build_photos table that already exists.

CREATE TYPE media_state AS ENUM ('pending', 'processing', 'ready', 'failed');

CREATE TABLE media (
    id                 UUID        PRIMARY KEY,

    -- ON DELETE RESTRICT, and this is the constraint that enforces the pipeline's single
    -- most important rule: an object in R2 is never left without a row that names it.
    --
    -- This column was CASCADE first, and the reasoning for the change is worth keeping.
    -- Under CASCADE a deleted account took its media rows with it, and the objects were
    -- then orphaned with nothing left to find them by -- `variants` holds the only record
    -- of which keys were actually published, so once the row is gone the sole remaining
    -- way to locate the files is to LIST the whole bucket, which this design refuses to
    -- do. The leak was silent: nothing fails, storage just grows.
    --
    -- RESTRICT makes the database refuse the delete instead. Account deletion therefore
    -- cannot be one statement -- it must mark this user's media sweep-eligible, let the
    -- cleanup sweep delete the objects and then the rows, and only then delete the user.
    -- That ordering is the correct one and RESTRICT is what makes forgetting it loud.
    --
    -- The precedent is already in this schema: role_changes uses RESTRICT on both of its
    -- user references (20260817133711_platform_role.up.sql:46-47), and admin_flow.rs
    -- asserts a user carrying one cannot be deleted at all.
    --
    -- The rejected alternative, recorded so it is not revived: a BEFORE DELETE trigger
    -- enqueueing cleanup from inside a cascade. Work started from within a cascade is
    -- worse than the gap it closes.
    owner_user_id      UUID        NOT NULL REFERENCES users (id) ON DELETE RESTRICT,

    state              media_state NOT NULL DEFAULT 'pending',

    -- What the client DECLARED at `POST /media`, overwritten at `complete` with what the
    -- magic bytes actually say. A declared mime binds nothing about the bytes that follow,
    -- so it is a hint for the presigned Content-Type and never a fact until it is sniffed.
    mime               TEXT        NOT NULL,
    -- Same: declared first, replaced at `complete` by what HEAD reports. BIGINT rather
    -- than INTEGER -- not because 10 MiB needs it, but because a size column that cannot
    -- represent a large file is a bug waiting for the limit to be raised.
    byte_size          BIGINT      NOT NULL,

    -- The real dimensions, known only once something has decoded the file. NULL until
    -- `ready`.
    width              INTEGER,
    height             INTEGER,

    -- The variant set actually published, e.g. {lg,md,thumb}. This is what makes
    -- reprocessing idempotent across a CHANGED variant set: overwriting the same keys is
    -- only idempotent while the set is frozen, and after two changes a media prefix is
    -- mostly orphans. The worker deletes `old - new` after a successful reprocess, and
    -- the sweep deletes this set plus the current one without ever LISTing the bucket.
    variants           TEXT[]      NOT NULL DEFAULT '{}',

    -- When this row becomes eligible for the cleanup sweep. It means that for THREE
    -- states, not just `pending`:
    --
    --   pending    now() + 24h   the client got an id and never finished
    --   processing now() + 1h    a backstop: the job dead-lettered, or never ran at all.
    --                            MUST exceed lease (5 min) + max backoff (~21 min) +
    --                            decode budget (30 s), or the sweep deletes the snapshot
    --                            from under a worker that is still legitimately retrying.
    --   failed     now() + 30d   kept long enough to tell somebody why it failed
    --   ready      NULL          the only state with nothing owed
    --
    -- `sweep_after` would be the better name. The spec names this column, and a
    -- spec-named column quietly renamed during planning is how a design document stops
    -- describing what was built.
    pending_expires_at TIMESTAMPTZ,

    -- When processing finished, either way. NULL until terminal.
    processed_at       TIMESTAMPTZ,

    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT media_mime_present CHECK (length(btrim(mime)) > 0),
    CONSTRAINT media_byte_size_sane CHECK (byte_size > 0),
    -- The invariant the sweep index depends on, and the same shape as
    -- jobs_lease_matches_state: an equivalence, not a one-way implication. A `ready` row
    -- carrying a stale expiry would be swept and deleted while it was being served.
    CONSTRAINT media_expiry_matches_state
        CHECK ((state = 'ready') = (pending_expires_at IS NULL))
);

-- The foreign-key index the repository rule requires, and the quota count's index.
-- Postgres indexes primary keys and unique constraints; it never indexes a foreign key,
-- and the missing one turns a user delete into a sequential scan of this table.
CREATE INDEX media_owner_idx ON media (owner_user_id);

-- "What is due for cleanup", indexed.
--
-- PARTIAL on the non-`ready` states, so the sweep's cost tracks rows still owed cleanup
-- rather than every file the platform has ever served. `ready` will be almost every row,
-- and none of them is in this index.
CREATE INDEX media_sweep_idx
    ON media (pending_expires_at)
    WHERE state <> 'ready';

CREATE TRIGGER media_set_updated_at
    BEFORE UPDATE ON media
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMENT ON TABLE media IS
    'Uploaded media. The client PUTs to anakmobil/staging/{id} through a presigned URL, `complete` snapshots it to anakmobil/processing/{id}, and the worker re-encodes it to anakmobil/media/{id}/{variant}.webp. Re-encoding is what removes location data, so nothing that survives processing is the client''s original bytes. Attachment is per-feature: this table names no owner beyond the account.';

COMMENT ON COLUMN media.variants IS
    'The variant set actually published. After a reprocess the worker deletes old - new; the cleanup sweep deletes this set plus the current one. Overwriting stable keys is idempotent only while the set is frozen, and this column is what covers the rest.';

COMMENT ON COLUMN media.pending_expires_at IS
    'When this row becomes eligible for the cleanup sweep. NULL exactly when state = ready. For `processing` it is a backstop against a job that dead-lettered, and it must exceed lease + maximum backoff + the decode budget.';
