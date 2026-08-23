//! What may be uploaded, what it has to be, and what is served.

/// An image format this platform accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Jpeg,
    Png,
    Webp,
}

/// Why an upload is refused.
///
/// English, like every other domain error here: the Indonesian a person reads is composed
/// at the HTTP boundary, where the language of the request is known. A worker mapping the
/// same rejection to a dead-lettered job wants the English.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum Rejection {
    #[error("that file type is not accepted")]
    UnsupportedType,
    #[error("the file is empty")]
    Empty,
    #[error("the file is larger than the limit")]
    TooLarge,
    #[error("the image's dimensions are outside what will be decoded")]
    Dimensions,
}

/// The largest upload accepted, in bytes.
///
/// **PROVISIONAL — the owner has not ratified this number.** A modern phone photo
/// re-encoded by `expo-image-manipulator` is 1–3 MB, so 10 MiB is generous rather than
/// tight. Raising it raises the decode cost bounded by [`MAX_PIXELS`], not this.
pub const MAX_UPLOAD_BYTES: i64 = 10 * 1024 * 1024;

/// The longest edge that will be decoded.
///
/// **PROVISIONAL — the owner has not ratified this number.** It is checked *before*
/// [`MAX_PIXELS`], which is why no reachable input can overflow the pixel product: the
/// largest pair that clears this bound is 6 000 × 6 000 = 36 000 000, far inside `u32`.
pub const MAX_EDGE: u32 = 6_000;

/// The most pixels that will be decoded.
///
/// **PROVISIONAL — the owner has not ratified this number.** Separate from [`MAX_EDGE`]
/// and not implied by it: 6 000 × 6 000 satisfies the edge bound and is 36 megapixels.
///
/// The exact value matters more than it looks: **6 000 × 4 000 is precisely 24 000 000,
/// and that is the native output of every 24 MP 3:2 full-frame sensor** — a Sony A7 III, a
/// Nikon Z6. An off-by-one here rejects a whole class of real photographs, which is why
/// the test pins both sides of the bound rather than only the far one.
pub const MAX_PIXELS: u64 = 24_000_000;

/// One of the sizes served for every piece of media.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Variant {
    Lg,
    Md,
    Thumb,
}

impl Format {
    /// The canonical mime type, as it is signed into a presigned PUT.
    #[must_use]
    pub const fn mime(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
        }
    }

    /// Read a declared `Content-Type`.
    ///
    /// Case-insensitive, and parameters after `;` are ignored — a client sending
    /// `image/jpeg; charset=binary` means `image/jpeg`, and refusing it would be refusing
    /// a correct header.
    #[must_use]
    pub fn from_mime(mime: &str) -> Option<Self> {
        let essence = mime
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        match essence.as_str() {
            "image/jpeg" => Some(Self::Jpeg),
            "image/png" => Some(Self::Png),
            "image/webp" => Some(Self::Webp),
            // `image/jpg` is deliberately NOT here, and the omission is a decision rather
            // than an oversight. Some clients do send it — hand-written upload code, older
            // Android WebViews — but this string becomes the presigned `Content-Type` on an
            // object in a public bucket, so widening the allowlist is the owner's call, not
            // a convenience. AM-270's `expo-image-manipulator` emits `image/jpeg`, and the
            // backoffice is ours, so nothing we ship needs it today.
            _ => None,
        }
    }

    /// Read the format out of the first bytes of a file.
    ///
    /// This, not the declared mime, is what decides. A declared type binds nothing about
    /// the bytes that follow it.
    #[must_use]
    pub fn sniff(head: &[u8]) -> Option<Self> {
        // JPEG: SOI followed by any marker.
        if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
            return Some(Self::Jpeg);
        }
        if head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
            return Some(Self::Png);
        }
        // RIFF is a container -- a .wav opens with the same four bytes -- so the format
        // tag at offset 8 is the half that decides.
        if head.len() >= 12 && head.starts_with(b"RIFF") && &head[8..12] == b"WEBP" {
            return Some(Self::Webp);
        }
        None
    }
}

impl Variant {
    /// Every variant published, largest first.
    pub const ALL: [Self; 3] = [Self::Lg, Self::Md, Self::Thumb];

    /// The name in the object key and in `media.variants`.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Lg => "lg",
            Self::Md => "md",
            Self::Thumb => "thumb",
        }
    }

    /// The longest edge this variant is fitted inside.
    ///
    /// Phrased as the obligation it is, because this function returns a number and cannot
    /// enforce anything: **consumers fit the longest edge inside this value, preserving the
    /// aspect ratio, and never upscale an image that is already smaller.** The encoder in
    /// `usecase::media_worker` is the one consumer, and it is where that is done.
    #[must_use]
    pub const fn max_edge(self) -> u32 {
        match self {
            Self::Lg => 1_600,
            Self::Md => 800,
            Self::Thumb => 320,
        }
    }
}

/// Whether a declared upload may proceed, and what it claims to be.
///
/// Called at `POST /media`, before anything is minted. It validates the client's
/// **claims**; the bytes are checked at `complete`, where there are some.
///
/// # Errors
///
/// [`Rejection::Empty`], [`Rejection::TooLarge`], or [`Rejection::UnsupportedType`].
pub fn accept(mime: &str, byte_size: i64) -> Result<Format, Rejection> {
    if byte_size <= 0 {
        return Err(Rejection::Empty);
    }
    if byte_size > MAX_UPLOAD_BYTES {
        return Err(Rejection::TooLarge);
    }
    Format::from_mime(mime).ok_or(Rejection::UnsupportedType)
}

/// Whether an image's header dimensions are inside what will be decoded.
///
/// # Errors
///
/// [`Rejection::Dimensions`].
pub fn check_dimensions(width: u32, height: u32) -> Result<(), Rejection> {
    if width == 0 || height == 0 {
        return Err(Rejection::Dimensions);
    }
    if width > MAX_EDGE || height > MAX_EDGE {
        return Err(Rejection::Dimensions);
    }
    // Widened before multiplying, not after. u32 * u32 wraps, and the wrap lands on a
    // small number that passes the comparison.
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(Rejection::Dimensions);
    }
    Ok(())
}

/// Variant names that were published and are not in the new set.
///
/// This is what makes a reprocess idempotent across a CHANGED variant set. Overwriting
/// stable keys covers the case where the set is frozen; drop `thumb` or add an `xl` and
/// the old keys are simply left behind, and after two such changes a media prefix is
/// mostly orphans.
///
/// Complexity: `O(p · k)` time in `published` × `keeping`, `O(p)` space for the result.
/// Both are three today and neither can plausibly pass ten; a `HashSet` would make this
/// `O(p + k)` asymptotically and slower in fact, because hashing three short strings
/// costs more than fifteen pointer comparisons. Stated rather than assumed.
#[must_use]
pub fn orphans<'a>(published: &'a [String], keeping: &[&str]) -> Vec<&'a str> {
    published
        .iter()
        .map(String::as_str)
        .filter(|name| !keeping.contains(name))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const JPEG_HEAD: [u8; 12] = [0xFF, 0xD8, 0xFF, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0];
    const PNG_HEAD: [u8; 12] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    const WEBP_HEAD: [u8; 12] = [b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'E', b'B', b'P'];

    #[test]
    fn every_accepted_type_round_trips_through_its_mime() {
        for format in [Format::Jpeg, Format::Png, Format::Webp] {
            assert_eq!(Format::from_mime(format.mime()), Some(format));
        }
    }

    #[test]
    fn a_declared_type_is_read_case_insensitively_and_without_parameters() {
        // A correct header this used to refuse. `Content-Type` is case-insensitive and
        // may carry parameters; a client sending either is not doing anything wrong.
        assert_eq!(Format::from_mime("IMAGE/JPEG"), Some(Format::Jpeg));
        assert_eq!(
            Format::from_mime("image/jpeg; charset=binary"),
            Some(Format::Jpeg)
        );
        assert_eq!(Format::from_mime("  image/png  "), Some(Format::Png));
    }

    #[test]
    fn types_this_platform_does_not_decode_are_refused_by_name() {
        // HEIC is the one that matters: it is what an iPhone shoots by default, and the
        // `image` crate cannot read it at all. AM-270 re-encodes to JPEG before uploading,
        // so a HEIC arriving here means that step did not happen — and a clear refusal is
        // better than a decoder error twenty minutes later in a worker.
        assert_eq!(Format::from_mime("image/heic"), None);
        assert_eq!(Format::from_mime("image/svg+xml"), None);
        assert_eq!(Format::from_mime("application/pdf"), None);
        assert_eq!(Format::from_mime(""), None);
    }

    #[test]
    fn magic_bytes_identify_each_accepted_format() {
        assert_eq!(Format::sniff(&JPEG_HEAD), Some(Format::Jpeg));
        assert_eq!(Format::sniff(&PNG_HEAD), Some(Format::Png));
        assert_eq!(Format::sniff(&WEBP_HEAD), Some(Format::Webp));
    }

    #[test]
    fn magic_bytes_refuse_a_file_wearing_an_image_mime() {
        // The whole reason `sniff` exists. A presigned PUT signs the Content-Type header;
        // it says nothing about the body, so "image/jpeg" on a PDF is one line of client
        // code away.
        assert_eq!(Format::sniff(b"%PDF-1.7\n%..."), None);
        assert_eq!(Format::sniff(b"<svg xmlns=\"http"), None);
        assert_eq!(Format::sniff(b"GIF89a......"), None);
    }

    #[test]
    fn a_riff_container_that_is_not_webp_is_refused() {
        // RIFF is a container, not a format: a .wav starts with the same four bytes. A
        // sniff that stopped at "RIFF" would hand the decoder an audio file.
        let wave = [b'R', b'I', b'F', b'F', 0, 0, 0, 0, b'W', b'A', b'V', b'E'];
        assert_eq!(Format::sniff(&wave), None);
    }

    #[test]
    fn a_header_too_short_to_decide_is_not_a_guess() {
        assert_eq!(Format::sniff(&[]), None);
        assert_eq!(Format::sniff(&[0xFF, 0xD8]), None);
        // RIFF present, the format tag not yet read.
        assert_eq!(Format::sniff(&WEBP_HEAD[..7]), None);
    }

    #[test]
    fn a_declared_upload_inside_the_limits_is_accepted() {
        assert_eq!(accept("image/jpeg", 1_000), Ok(Format::Jpeg));
        assert_eq!(accept("image/png", MAX_UPLOAD_BYTES), Ok(Format::Png));
    }

    #[test]
    fn an_empty_or_oversized_upload_is_refused_differently() {
        // Two different rejections, because they produce two different messages: one asks
        // somebody to pick a file, the other asks them to pick a smaller one.
        assert_eq!(accept("image/jpeg", 0), Err(Rejection::Empty));
        assert_eq!(accept("image/jpeg", -1), Err(Rejection::Empty));
        assert_eq!(
            accept("image/jpeg", MAX_UPLOAD_BYTES + 1),
            Err(Rejection::TooLarge)
        );
    }

    #[test]
    fn the_type_is_checked_even_when_the_size_is_fine() {
        assert_eq!(accept("image/heic", 1_000), Err(Rejection::UnsupportedType));
    }

    #[test]
    fn ordinary_photo_dimensions_are_accepted() {
        assert_eq!(check_dimensions(4_032, 3_024), Ok(())); // an iPhone photo
        assert_eq!(check_dimensions(1, 1), Ok(()));
    }

    #[test]
    fn an_edge_past_the_bound_is_refused() {
        assert_eq!(check_dimensions(MAX_EDGE, 10), Ok(()));
        assert_eq!(
            check_dimensions(MAX_EDGE + 1, 10),
            Err(Rejection::Dimensions)
        );
        assert_eq!(
            check_dimensions(10, MAX_EDGE + 1),
            Err(Rejection::Dimensions)
        );
    }

    #[test]
    fn a_pixel_count_past_the_bound_is_refused_even_when_both_edges_fit() {
        // 6000 x 5000 = 30 megapixels. Both edges are inside MAX_EDGE, and decoding it
        // allocates 120 MB as RGBA before anything of ours runs. This is the case
        // MAX_EDGE alone does not catch.
        assert_eq!(check_dimensions(6_000, 5_000), Err(Rejection::Dimensions));

        // THE OTHER SIDE OF THE BOUND, which this test used to omit -- F4. Without it,
        // flipping `>` to `>=` in check_dimensions passes the whole suite, and the failure
        // is not hypothetical: 6000 x 4000 is EXACTLY 24 000 000, the native output of
        // every 24 MP 3:2 full-frame sensor (Sony A7 III, Nikon Z6). The off-by-one would
        // reject a whole class of real photographs while the gate stayed green.
        assert_eq!(check_dimensions(6_000, 4_000), Ok(()));
    }

    #[test]
    fn zero_in_either_dimension_is_refused() {
        assert_eq!(check_dimensions(0, 100), Err(Rejection::Dimensions));
        assert_eq!(check_dimensions(100, 0), Err(Rejection::Dimensions));
    }

    #[test]
    fn the_pixel_product_is_computed_in_u64_and_actually_reaches_the_multiply() {
        // This test used to pass `u32::MAX, u32::MAX` and was named
        // `the_pixel_product_cannot_overflow`. It gave the right answer for the WRONG
        // REASON: `width > MAX_EDGE` short-circuits first, so the widening the name claimed
        // to exercise was never executed. Reported by Task 2's own writer, confirmed by its
        // reviewer, logged as F3.
        //
        // 6000 x 6000 = 36 000 000 is the largest product any input can reach, because both
        // edges are exactly at MAX_EDGE. It clears both edge checks and therefore does reach
        // the multiplication -- which is what makes this an exercise of it rather than an
        // assertion about a branch that ran instead.
        //
        // The convention is already in this crate: `garage/policy.rs`'s
        // `an_absurd_odometer_does_not_overflow` reaches its arithmetic the same way.
        assert_eq!(
            check_dimensions(MAX_EDGE, MAX_EDGE),
            Err(Rejection::Dimensions)
        );

        // And the degenerate input the old test used, kept because refusing it is still
        // correct -- it simply proves the edge check, not the widening.
        assert_eq!(
            check_dimensions(u32::MAX, u32::MAX),
            Err(Rejection::Dimensions)
        );
    }

    #[test]
    fn the_variants_are_distinct_and_ordered_largest_first() {
        let names: Vec<&str> = Variant::ALL.iter().map(|v| v.name()).collect();
        assert_eq!(names, vec!["lg", "md", "thumb"]);
        // Ordered, because the encoder resizes from the decoded image each time and a
        // reader of `ALL` should not have to check.
        for pair in Variant::ALL.windows(2) {
            assert!(
                pair[0].max_edge() > pair[1].max_edge(),
                "{} is not larger than {}",
                pair[0].name(),
                pair[1].name()
            );
        }
    }

    #[test]
    fn orphans_with_an_empty_keep_list_names_everything() {
        // The shape worth pinning, per F4: a caller that built an empty keep-list would
        // delete every published variant. That IS the contract -- `published - keeping` with
        // nothing kept is everything -- so the danger is not in this function, it is in a
        // caller reaching it by accident. Asserting it here means the contract is written
        // down rather than inferred by whoever next reads `usecase::media_worker`.
        let published = vec!["lg".to_owned(), "md".to_owned()];
        assert_eq!(orphans(&published, &[]), vec!["lg", "md"]);

        // And the empty-published case, which must never panic on the borrow.
        let nothing: Vec<String> = Vec::new();
        assert!(orphans(&nothing, &["lg"]).is_empty());
    }

    #[test]
    fn orphans_names_only_what_the_new_set_dropped() {
        // AC3. This is the function that keeps a media prefix from filling with files
        // nothing points at.
        let published = vec!["lg".to_owned(), "md".to_owned(), "thumb".to_owned()];
        assert_eq!(orphans(&published, &["lg", "md"]), vec!["thumb"]);
    }

    #[test]
    fn orphans_is_empty_when_the_set_is_unchanged() {
        let published = vec!["lg".to_owned(), "md".to_owned(), "thumb".to_owned()];
        assert!(orphans(&published, &["lg", "md", "thumb"]).is_empty());
    }

    #[test]
    fn orphans_says_nothing_about_a_variant_that_is_new() {
        // The direction matters and reversing it is a plausible mistake: `new - old`
        // would return "xl" and the worker would delete the file it had just written.
        let published = vec!["lg".to_owned()];
        assert!(orphans(&published, &["lg", "xl"]).is_empty());
    }

    #[test]
    fn orphans_handles_a_row_that_was_never_processed() {
        assert!(orphans(&[], &["lg", "md", "thumb"]).is_empty());
    }
}
