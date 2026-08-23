// NOT `import * as ImageManipulator` — the package's index re-exports the
// native module under that name (`export { ExpoImageManipulator as
// ImageManipulator }`), so `manipulate` hangs off the named export and not
// off the namespace. Verified against expo-image-manipulator@57.0.12.
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { File } from "expo-file-system";

import { scanJpegHead } from "./exif";
import { JPEG_QUALITY, targetSize } from "./policy";
import { stripJpegMetadata } from "./strip";

/**
 * Getting a file off the phone and into a shape the server will accept.
 *
 * Always JPEG, with no branch. HEIC is what an iPhone shoots and the server
 * refuses it by name — `crates/domain/src/media/policy.rs` says so and names
 * this ticket as the reason. PNG and WebP go the same way so there is one
 * output format and one code path. The cost, accepted: transparency is lost,
 * and no consumer needs it.
 */

export type PickSource = "camera" | "library";

export interface PickedAsset {
  readonly uri: string;
  readonly width: number;
  readonly height: number;
}

/**
 * A cancel and a denied permission are different outcomes and must stay
 * distinguishable: on iOS, once denied, `request*PermissionsAsync` resolves
 * `granted: false` WITHOUT prompting again, so treating denial as a cancel
 * makes "Ambil foto" close the sheet and do nothing, forever, with no message
 * and no route back except the OS Settings app.
 */
export type PickResult =
  | { readonly outcome: "picked"; readonly assets: readonly PickedAsset[] }
  | { readonly outcome: "cancelled" }
  | { readonly outcome: "denied" };

export interface PreparedFile {
  readonly uri: string;
  readonly byteSize: number;
}

/** How much of the file to read when checking for metadata. */
const HEAD_BYTES = 64 * 1024;

/** Thrown when the re-encode left metadata behind, or we cannot tell. */
export class MetadataNotStripped extends Error {}

/**
 * Open the system picker or the system camera.
 *
 * `expo-image-picker` covers both, which is why `expo-camera` is not a
 * dependency. `"cancelled"` and `"denied"` are both refusals rather than
 * errors, but different ones — see `PickResult`.
 */
export async function pickAssets(source: PickSource, limit: number): Promise<PickResult> {
  const permission =
    source === "camera"
      ? await ImagePicker.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) return { outcome: "denied" };

  const options: ImagePicker.ImagePickerOptions = {
    mediaTypes: ["images"],
    quality: 1,
    allowsMultipleSelection: source === "library" && limit > 1,
    selectionLimit: limit,
  };
  const result =
    source === "camera"
      ? await ImagePicker.launchCameraAsync(options)
      : await ImagePicker.launchImageLibraryAsync(options);

  if (result.canceled) return { outcome: "cancelled" };
  return {
    outcome: "picked",
    assets: result.assets.map((asset) => ({
      uri: asset.uri,
      width: asset.width,
      height: asset.height,
    })),
  };
}

/**
 * Resize, re-encode to JPEG, strip whatever metadata the re-encode still
 * carries, and refuse to hand back a file that still carries any.
 *
 * The re-encode is never skipped, even when no resize is needed — it is what
 * drops the bulk of the metadata (and all of the GPS), so skipping it for an
 * already-small photo would upload the camera's own bytes. But the re-encode
 * alone is not enough: AM-270's device check ran a real geotagged photo
 * through the real picker and found `expo-image-manipulator`'s own output
 * still carrying a small EXIF block (orientation, resolution) and an empty
 * Photoshop IRB — GPS was gone, but `scanJpegHead` correctly reported the
 * rest and refused the upload, forever, since no code path removed it.
 * `stripJpegMetadata` (`./strip`) is that removal, done ourselves rather than
 * assumed of the library.
 *
 * The scan below is a completion check, not a proof of absence — it reports
 * the same markers the strip removes, so a strip that finished can only come
 * back `"clean"`. What it catches is a strip that REFUSED to walk: every such
 * path returns the input untouched, and those bytes are then rejected here
 * rather than uploaded. See `./strip`'s own docblock for what the guarantee
 * actually rests on.
 */
export async function prepareForUpload(asset: PickedAsset): Promise<PreparedFile> {
  const context = ImageManipulator.manipulate(asset.uri);
  const size = targetSize(asset.width, asset.height);
  // A single edge, not both. `ImagePicker` reports the asset's STORED
  // dimensions, but `ImageManipulator` decodes with EXIF orientation
  // APPLIED — a portrait shot (orientation 6) disagrees between the two, and
  // forcing both axes to targetSize's answer squashes it. One edge lets the
  // manipulator keep its own, correctly-oriented aspect ratio.
  if (size !== null) context.resize({ width: size.width });

  const rendered = await context.renderAsync();
  const saved = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: JPEG_QUALITY });

  const file = new File(saved.uri);
  // Every throw from here down has to take the file with it.
  //
  // `saveAsync` has already written it, and `stepPrepare` records the path
  // into `preparedFiles` only AFTER this function returns — so on a throw
  // neither `remove()` nor the unmount cleanup can find it, and it outlives
  // the screen with nothing referencing it. The worst instance is the
  // metadata one below: the orphan is, by definition, the photograph whose
  // location data could not be removed, left sitting in the app cache as
  // 400-700 KB of plaintext. `useMediaUpload` goes to real trouble to prevent
  // that on the cancel path; this path was missed. Found by Task 9's review.
  const discard = () => {
    try {
      file.delete();
    } catch {
      // Best effort. A cache file we could not delete is not worth turning
      // into a second, more confusing failure on top of the real one.
    }
  };

  if (file.size <= 0) {
    discard();
    // 0 means the write has not landed on disk yet, not that the photo is
    // empty. Left unguarded, this reaches reserveMedia as byte_size 0, which
    // policy::accept refuses as a permanent 422 — turning a transient read
    // into a tile that can never be retried.
    throw new Error("the prepared file is not readable yet");
  }

  // `bytes()` is the whole file, not a head read — the strip has to see every
  // segment to remove the right ones. Verified async signature against
  // expo-file-system@57.0.5: `bytes(): Promise<Uint8Array>`.
  const original = await file.bytes();
  const stripped = stripJpegMetadata(original);
  // `write()` is SYNCHRONOUS and overwrites by default (no `append` option
  // passed) — verified against expo-file-system@57.0.5.
  file.write(stripped);

  // Scan the bytes already in memory rather than re-reading the file: they
  // are exactly what was just written, so a second disk read would verify
  // nothing a re-read of our own output couldn't already tell us.
  const scan = scanJpegHead(stripped.subarray(0, HEAD_BYTES));
  if (scan !== "clean") {
    discard();
    // Refuse rather than upload. The bucket these bytes would land in is
    // world-readable, and a photo taken at home carries the owner's address.
    throw new MetadataNotStripped(scan);
  }

  return { uri: saved.uri, byteSize: stripped.length };
}
