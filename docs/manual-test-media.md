# Manual test — the media pipeline (AM-359)

A photo goes from your machine to three served WebP variants in five calls. This is the
sequence Task 8's manual run actually exercised, written down so the next person does not
have to re-derive it from the handler signatures.

Every command below is paste-ready. Field names are taken from the DTOs in
`apps/api/crates/runtime/src/adapter/http/media.rs`, not from memory.

## Before you start — two things that will surprise you otherwise

**Uploads go to the real bucket.** There is no MinIO and no local substitute: development,
CI, and production all name the same Cloudflare R2 bucket, and it belongs to a different
product (`dexova`, served from `cdn.dexova.id`) because AnakMobil has no domain of its own
yet. Every key this product writes is namespaced under `anakmobil/`, which is what keeps the
two apart.

**The bucket is public.** Anyone holding a variant's URL can read it, with no revocation.
So use a photo you would not mind being readable by a stranger — not a document, not
anything with a plate you care about. The design strips EXIF by re-encoding, so the *served*
files carry no GPS; the raw upload in `anakmobil/staging/` does, for the minute or two
before the worker deletes it.

## You need two terminals

The worker is a separate process. Without it an upload reaches `processing` and stops there —
which is the correct behaviour, not a bug, and worth seeing once.

```bash
make be-web       # terminal 1 — the API on :8080, runs migrations first
make be-worker    # terminal 2 — claims jobs, decodes, publishes
```

`make db-up` first if Postgres is not already running.

## 1. An account

```bash
curl -s localhost:8080/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.test","username":"you","password":"correct horse battery staple"}'
```

The response is `access_token`, `refresh_token`, `token_type`, `expires_in`. **There is no
`user` object and no id in the body** — if you need the account's id, query it:

```bash
make db-psql
# select id from users where email = 'you@example.test';
```

Keep the token:

```bash
TOKEN=$(curl -s localhost:8080/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.test","password":"correct horse battery staple"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["data"]["access_token"])')
```

## 2. Reserve an upload

`byte_size` and `mime` are **claims**. They are checked against the policy here so an
obviously-wrong upload is refused before a URL is minted, and re-measured for real at step 4.

```bash
PHOTO=~/Desktop/car.jpg
SIZE=$(wc -c < "$PHOTO" | tr -d ' ')

RESERVED=$(curl -s localhost:8080/media \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d "{\"mime\":\"image/jpeg\",\"byte_size\":$SIZE}")
echo "$RESERVED"
```

You get `id`, `upload_url`, `content_type`, `expires_at`. The URL is good for 15 minutes.

```bash
MEDIA_ID=$(echo "$RESERVED" | python3 -c 'import sys,json; print(json.load(sys.stdin)["data"]["id"])')
UPLOAD_URL=$(echo "$RESERVED" | python3 -c 'import sys,json; print(json.load(sys.stdin)["data"]["upload_url"])')
```

## 3. Upload the bytes — straight to R2, not through the API

```bash
curl -s -X PUT "$UPLOAD_URL" \
  -H 'content-type: image/jpeg' \
  --data-binary @"$PHOTO" -o /dev/null -w '%{http_code}\n'
```

`200` is success. The `content-type` header **must** match the `content_type` the reserve
call returned — it is signed into the URL, so a mismatch is rejected by R2 rather than by us.

## 4. Tell the server it landed

```bash
curl -s -X POST "localhost:8080/media/$MEDIA_ID/complete" \
  -H "authorization: Bearer $TOKEN" -w '\n%{http_code}\n'
```

`202` means accepted and queued. This is the call that does the real verification: it
re-measures the object with a `HEAD`, sniffs the actual magic bytes rather than trusting the
declared mime, copies the object to an immutable snapshot **conditionally on its ETag**, and
enqueues the processing job — the row flip and the job insert in one transaction.

A second call also answers `202` and queues nothing. That is deliberate: a mobile client on a
bad connection retries, and a delete-or-complete that reported success only the first time
would be a retry hazard.

## 5. Watch it publish

```bash
curl -s "localhost:8080/media/$MEDIA_ID" -H "authorization: Bearer $TOKEN"
```

`state` walks `pending` → `processing` → `ready`. While it is not `ready`, `variants` is
deliberately empty — a URL for a file that does not exist yet is worse than no URL.

Once `ready` you get `width`, `height`, and three variants: `lg` (1600 px longest edge),
`md` (800), `thumb` (320), aspect ratio preserved and never upscaled. Terminal 2 logs:

```
INFO media published media=… width=… height=… variants=3
```

Open one. It should be a WebP, right-side up, and roughly a third the size of the JPEG you
uploaded.

## What to check, beyond "it worked"

- **Orientation.** Upload a phone photo taken in portrait. It must not be sideways. `image`
  does not apply the EXIF orientation flag on its own and re-encoding destroys the flag, so
  the rotation is baked into the pixels deliberately — that was finding F30, and it is the
  one defect in this ticket a person would have noticed.
- **Someone else's media is invisible.** Register a second account and `GET` the first
  account's `media_id`. You must get `404`, not `403` — "no such media" and "not yours" answer
  identically on purpose, so the endpoint is not an existence oracle.
- **A file that lies.** Rename a `.pdf` to `.jpg` and upload it declaring `image/jpeg`.
  Step 2 and 3 succeed; **step 4 refuses it**, because `complete` reads the magic bytes.
- **Delete.** `curl -X DELETE localhost:8080/media/$MEDIA_ID -H "authorization: Bearer $TOKEN"`
  marks the row `deleted`; the objects go on the next sweep, not inline.

## Cleaning up after yourself

```bash
anakmobil media-cleanup     # queues one sweep; the worker does the deleting
```

Or through cargo: `cd apps/api && SQLX_OFFLINE=true cargo run --bin anakmobil -- media-cleanup`.

It is idempotent — a second call while one is still queued prints `no change: a cleanup is
already queued` rather than piling up duplicates. The worker must be running for the sweep to
actually execute.

**A `ready` row is not swept.** That is by design — `media_sweep_idx` is partial on
`state <> 'ready'` — so a published photo lives until something deletes it. Use the `DELETE`
endpoint above, which is exactly why it exists.

## If nothing publishes

The order to check, cheapest first:

1. **Is the worker running?** An upload that reaches `processing` and stays there means
   nobody is claiming the job. This is the most common cause by a wide margin.
2. `anakmobil queue-stats` — the age of the oldest job still owed work, and how many gave up.
3. `make db-psql`, then `select state, attempts, last_error from jobs order by created_at desc limit 5;`
   `last_error` never carries a URL or a signature, by design, so it will name what failed
   rather than quoting the request.
4. **Every request failing TLS while uploads still mint URLs** means the process has no CA
   bundle. Presigning is local signing and keeps working; everything that actually talks to R2
   does not. See `Objects::new`'s doc comment — it is finding F27, and in a release build it is
   silent.
