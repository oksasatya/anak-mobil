import Ionicons from "@expo/vector-icons/Ionicons";
import { Image } from "expo-image";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";

import { useTheme } from "@/theme";

import type { ItemStatus } from "./machine";

export interface AmPhotoTileProps {
  /** Stable across retries — the picker's own URI is not, the same file can be picked twice. */
  readonly photoKey: string;
  /** The re-encoded file, once `prepareForUpload` has produced one. */
  readonly preparedUri: string | null;
  /** The picker's own file — drawn until `preparedUri` exists. */
  readonly sourceUri: string;
  readonly status: ItemStatus;
  /** This tile's position in the grid — the only way to tell two tiles apart by voice. */
  readonly index: number;
  readonly size?: number;
  readonly onRetry: (key: string) => void;
  readonly onRemove: (key: string) => void;
}

/** Drawn size of the corner controls; `hitSlop` carries each up to 44×44. */
const REMOVE_SIZE = 24;
const RETRY_HEIGHT = 28;

/**
 * One photo, in whatever state AM-297's upload machine has it in.
 *
 * Props are discrete primitives — `photoKey`, `preparedUri`, `sourceUri`,
 * `status`, `index` — never the whole `UploadItem`. `reserved` in particular
 * carries a live 15-minute presigned PUT; a caller passing `item={item}`
 * would put that straight into React DevTools and any crash reporter that
 * serialises component props, and a `Pick<UploadItem, …>` prop type does not
 * stop that — excess-property checking only fires on a fresh object
 * literal, never on a variable. Discrete props make the mistake
 * structurally awkward instead of merely discouraged in a comment: there is
 * no single prop to hand the whole object to. `preparedUri ?? sourceUri` is
 * resolved INSIDE the tile rather than by the caller — the fallback used to
 * be a comment nobody was reading; the only way to guarantee it runs is to
 * own both halves.
 *
 * The preview is the LOCAL file, never a round trip to the server —
 * the person sees the photo they just picked immediately. Everything else
 * drawn here is state: a determinate bar while `uploading` (the fraction is
 * real, so a spinner would be lying), an indeterminate spinner for every
 * other in-flight step (the server reports no fraction for those), and — on
 * failure — an icon plus a "Coba lagi" control that only appears when
 * `resumeAt` says a retry can do something (a control that cannot act is
 * worse than no control, docs/design.md §61). The failure REASON is not
 * drawn here: at this tile's default 96pt size there is not room for both
 * the reason and a tappable retry, so it lives in `AmPhotoErrors`, rendered
 * once beneath the whole grid. This tile still reads as failed on its own —
 * the icon and the chip say that much without the text.
 *
 * The single Indonesian description of each state lives in `describeStatus`
 * below, on the `Image`'s own `accessibilityLabel` — the overlays themselves
 * are hidden from the accessibility tree so a screen reader hears the state
 * once, not once from the image and again from the overlay text. `accessible`
 * is required on iOS for that label to be read at all: `expo-image` defaults
 * it to `false`, so without it VoiceOver never focuses the image and the
 * state goes unannounced — TalkBack has no equivalent default, so the gap is
 * iOS-only and easy to miss testing on Android alone.
 */
export function AmPhotoTile({
  photoKey,
  preparedUri,
  sourceUri,
  status,
  index,
  size = 96,
  onRetry,
  onRemove,
}: AmPhotoTileProps) {
  const theme = useTheme();
  const uri = preparedUri ?? sourceUri;

  return (
    <View
      style={[
        styles.tile,
        {
          width: size,
          height: size,
          borderRadius: theme.radius.lg,
          borderColor: theme.color.border,
          backgroundColor: theme.color.surfaceSubtle,
        },
      ]}
    >
      <Image
        source={uri}
        contentFit="cover"
        accessible
        accessibilityLabel={describeStatus(status, index)}
        style={StyleSheet.absoluteFill}
      />
      <TileOverlay status={status} onRetry={() => onRetry(photoKey)} />
      <RemoveButton index={index} onPress={() => onRemove(photoKey)} />
    </View>
  );
}

/** The one Indonesian sentence for each step `ItemStatus` can be in, prefixed by which photo it is. */
function describeStatus(status: ItemStatus, index: number): string {
  const prefix = `Foto ${index + 1}`;
  switch (status.step) {
    case "queued":
      return `${prefix}, menunggu giliran`;
    // Both draw the same busy spinner and neither is worth a second sentence
    // for — "sedang disiapkan" covers picking the file up through reserving
    // the upload slot.
    case "preparing":
    case "reserving":
      return `${prefix}, sedang disiapkan`;
    case "uploading":
      // No percentage: changing accessibilityLabel does not re-announce, so
      // a number read once at focus time only goes stale. "Sedang diunggah"
      // stays true for the whole step; the ticking number is sighted-only,
      // drawn in UploadingOverlay.
      return `${prefix}, sedang diunggah`;
    case "completing":
      return `${prefix}, menyelesaikan unggahan`;
    case "processing":
      return `${prefix}, sedang diproses`;
    case "ready":
      return `${prefix}, siap`;
    case "failed":
      // The reason strings vary in shape — two start with "Foto …" (their own
      // sentence), one names no failure at all ("Pemrosesan lama sekali…").
      // Joining with ", " either stutters ("Foto 1, Foto ini…") or, for the
      // third reason, never says the photo failed. Stating "gagal" here,
      // once, fixes both: every reason reads as a failure, and the leading
      // word is never repeated back to back.
      return `${prefix} gagal. ${status.reason}`;
  }
}

function TileOverlay({
  status,
  onRetry,
}: {
  readonly status: ItemStatus;
  readonly onRetry: () => void;
}): React.ReactElement | null {
  // A switch with no `default`, same discipline as `describeStatus` above:
  // an explicit return type means a step added to `ItemStatus` and left
  // unhandled here is a compile error, not a silent infinite spinner.
  switch (status.step) {
    case "ready":
      return null;
    case "uploading":
      // Zero means "the PUT has started and nothing has reported back yet",
      // not "0% of the bytes are up" — `machine.ts` enters this step with
      // `progress: 0` on the `reserved` event, before a single byte moves.
      // Task 9 measured what happens next on iOS: **no `onProgress` callback
      // arrives at all** (finding 54), so a percentage here would sit frozen
      // at 0% for the entire upload, which reads as broken rather than slow —
      // the §61 problem, a control that cannot do the thing it depicts.
      //
      // So the bar appears only once something has actually reported. No
      // platform branch: where telemetry never arrives the person gets an
      // honest indeterminate spinner for the whole PUT, and where it does
      // (Android, or whenever finding 54 is understood) the bar behaves
      // exactly as designed from the first tick.
      return status.progress > 0 ? (
        <UploadingOverlay progress={status.progress} />
      ) : (
        <BusyOverlay />
      );
    case "failed":
      return <FailedOverlay resumable={status.resumeAt !== null} onRetry={onRetry} />;
    case "queued":
    case "preparing":
    case "reserving":
    case "completing":
    case "processing":
      return <BusyOverlay />;
  }
}

/** `queued` / `preparing` / `reserving` / `completing` / `processing` — no fraction to show. */
function BusyOverlay() {
  const theme = useTheme();
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: theme.edge.scrim }]}
    >
      <ActivityIndicator color={theme.color.onGraphite} />
    </View>
  );
}

function UploadingOverlay({ progress }: { readonly progress: number }) {
  const theme = useTheme();
  // `expo-file-system` fires a synthetic final progress tick at 100% even
  // when the request goes on to reject (a non-2xx still completes the
  // transfer) — capped so the bar never visually finishes before the step
  // that decides success or failure actually has.
  const percent = Math.min(Math.round(progress * 100), 99);
  // ponytail: rounded to the nearest 10 for what gets ANNOUNCED, not for
  // what is drawn — `accessibilityLiveRegion` re-announces on every change
  // to this node's accessible content, and `onProgress` can fire many times
  // a second. Ten-point steps means at most ~10 announcements per upload
  // instead of one per chunk, with no timer or ref. The visual number and
  // bar below stay at full precision.
  const announced = Math.floor(percent / 10) * 10;
  return (
    <View
      // `accessible` is required on iOS for this node to be a focusable
      // accessibility element at all — without it VoiceOver skips straight
      // to the child `<Text>` and reads a bare number with no role. Not
      // hidden, unlike the other overlays: this is the one state a
      // screen-reader user would otherwise get zero feedback on for the
      // life of the upload. `polite` so it does not interrupt whatever the
      // user is doing to announce a tick — Android-only, per RN docs; iOS
      // gets no live announcement, and reads `accessibilityValue.text` only
      // when the element is (re-)focused, same limit as the Image label.
      accessible
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: 100, now: announced, text: `${announced} persen` }}
      accessibilityLiveRegion="polite"
      style={[
        StyleSheet.absoluteFill,
        styles.uploading,
        { backgroundColor: theme.edge.textScrim, padding: theme.space[2], gap: theme.space[1] },
      ]}
    >
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[theme.type.micro, { color: theme.color.onGraphite }]}
      >
        {percent}%
      </Text>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={[
          styles.track,
          { backgroundColor: theme.color.borderStrong, borderRadius: theme.radius.xs },
        ]}
      >
        <View
          style={[
            styles.fill,
            {
              width: `${percent}%`,
              backgroundColor: theme.color.accent,
              borderRadius: theme.radius.xs,
            },
          ]}
        />
      </View>
    </View>
  );
}

function FailedOverlay({
  resumable,
  onRetry,
}: {
  readonly resumable: boolean;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        StyleSheet.absoluteFill,
        styles.center,
        { backgroundColor: theme.edge.textScrim, padding: theme.space[2], gap: theme.space[2] },
      ]}
    >
      {/*
        No reason text here — at this tile's default 96pt size there is not
        room for both the reason and a tappable "Coba lagi", and with
        `allowFontScaling` on, a larger iOS text size clipped the chip away
        entirely (docs/design.md §61 forbids a control nobody can reach). The
        icon and the chip below are enough to read as "failed" on their own.
        The full reason still reaches everyone: `AmPhotoErrors` lists it for
        a sighted person beneath the whole grid, and the Image's own
        accessibilityLabel above carries it for a screen reader — two
        audiences, two places, neither a fallback for the other.
      */}
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Ionicons name="alert-circle-outline" size={22} color={theme.color.onGraphite} />
      </View>
      {resumable ? <RetryChip onPress={onRetry} /> : null}
    </View>
  );
}

function RetryChip({ onPress }: { readonly onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Coba lagi"
      onPress={onPress}
      // Asymmetric, matching RemoveButton below. A symmetric slop here
      // overlapped RemoveButton's own hitSlop by roughly 43×3pt at this
      // chip's top-right corner, and RemoveButton renders after this overlay
      // and wins the hit test — a tap meant to retry deleted the photo
      // instead. Nothing extends upward, where that button sits.
      hitSlop={{
        top: 0,
        bottom: theme.touchTargetMin - RETRY_HEIGHT,
        left: theme.space[2],
        right: theme.space[2],
      }}
      style={({ pressed }) => [
        styles.retry,
        {
          height: RETRY_HEIGHT,
          paddingHorizontal: theme.space[3],
          borderRadius: theme.radius.pill,
          backgroundColor: theme.color.accent,
          opacity: pressed ? 0.82 : 1,
        },
      ]}
    >
      <Text style={[theme.type.caption, { color: theme.color.onAccent }]}>Coba lagi</Text>
    </Pressable>
  );
}

function RemoveButton({
  index,
  onPress,
}: {
  readonly index: number;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Hapus foto ${index + 1}`}
      onPress={onPress}
      // Asymmetric on purpose. The button sits `theme.space[1]` from the
      // tile's top and right edges, and both platforms clip hit-testing to
      // the parent's bounds regardless of `overflow`, so slop toward those
      // two edges beyond that gap is wasted — symmetric slop measured a
      // real target closer to 38×38 than 44×44. The spare room goes to the
      // bottom and left, where the tile's own interior has it.
      hitSlop={{
        top: theme.space[1],
        right: theme.space[1],
        bottom: theme.touchTargetMin - REMOVE_SIZE - theme.space[1],
        left: theme.touchTargetMin - REMOVE_SIZE - theme.space[1],
      }}
      style={({ pressed }) => [
        styles.remove,
        {
          top: theme.space[1],
          right: theme.space[1],
          borderRadius: theme.radius.pill,
          backgroundColor: theme.edge.scrim,
          opacity: pressed ? 0.82 : 1,
        },
      ]}
    >
      <Ionicons name="close" size={14} color={theme.color.onGraphite} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  tile: { overflow: "hidden", borderWidth: 1 },
  center: { alignItems: "center", justifyContent: "center" },
  uploading: { justifyContent: "flex-end" },
  retry: { alignItems: "center", justifyContent: "center" },
  remove: {
    position: "absolute",
    width: REMOVE_SIZE,
    height: REMOVE_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  track: { height: 4, overflow: "hidden" },
  fill: { height: 4 },
});
