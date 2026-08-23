//! Uploaded media.
//!
//! Policy lives in [`policy`]: what a person may upload, what the bytes have to actually
//! be, what sizes are served, and which of a previously published set a new one leaves
//! behind.
//!
//! # Where the line is drawn, because it is not obvious
//!
//! Here: what the **product** allows. A mime allowlist, a size limit, dimension bounds,
//! the variant geometry, and the set difference that keeps a reprocess from accumulating
//! orphans. All of it is data in, decision out, with no clock and no I/O.
//!
//! Not here: object keys, prefixes, and file extensions — those are the vocabulary of the
//! store, and they live in `runtime`'s `adapter::objects`. Nor the retention periods, the
//! presign lifetimes, the per-user quota, or the encoder's quality setting: each of those
//! is read by exactly one runtime module and belongs next to it. A constant in this crate
//! that nothing in this crate uses is a constant in the wrong place.

pub mod policy;
