import Ionicons from "@expo/vector-icons/Ionicons";
import { StyleSheet, Text, View } from "react-native";

import { useTheme } from "@/theme";

export interface PhotoFailure {
  readonly key: string;
  /** 1-based — has to match the tile's `index + 1` in `describeStatus`/`RemoveButton`. */
  readonly number: number;
  readonly reason: string;
}

export interface AmPhotoErrorsProps {
  /**
   * A structural projection, not `Pick<UploadItem, …>`. `Pick` narrows the
   * TYPE but not the runtime object — a caller holding `readonly
   * UploadItem[]` and writing `failures={items}` would still typecheck
   * (excess-property checking only fires on a fresh object literal), and
   * every item's `reserved` — a live 15-minute presigned PUT — would ride
   * along into props. This shape has no field to smuggle it through.
   *
   * The caller derives `number` from the full list's index before filtering
   * to failures, so "Foto 2" here points at the second tile in the grid.
   */
  readonly failures: readonly PhotoFailure[];
}

/**
 * Why the failed photos failed, listed under the grid.
 *
 * The reason used to live inside the tile and was cut when it turned out not
 * to fit: at 96 pt a 51-character string like "Foto ini masih membawa data
 * lokasi. Coba foto lain." truncated to "…Coba foto", and one step up in the
 * system text size clipped the retry control away entirely. Deleting it fixed
 * the clipping and lost the information — a person not using a screen reader
 * saw an alert icon, a button, and no explanation, on failures where the
 * explanation IS the action and pressing the button fails identically.
 *
 * So the reason moved rather than went away. Out here it has the full width of
 * the screen, wraps instead of truncating, and grows with the system text size
 * because nothing clips it. Owner's call, 2026-08-23.
 *
 * HIDDEN FROM THE SCREEN READER, deliberately. Each tile's `accessibilityLabel`
 * already reads "Foto 2, <reason>", so announcing the same sentence again here
 * would say everything twice. This list closes the gap for people who can see
 * the screen; the tile closes it for people who cannot. Neither is a fallback
 * for the other.
 *
 * No retry control here either — that lives on the tile, next to the photo it
 * belongs to. Two buttons doing one thing is how they drift apart.
 */
export function AmPhotoErrors({ failures }: AmPhotoErrorsProps) {
  const theme = useTheme();

  if (failures.length === 0) return null;

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={{ gap: theme.space[2] }}
    >
      {failures.map((failure) => (
        <View key={failure.key} style={[styles.row, { gap: theme.space[2] }]}>
          <Ionicons
            name="alert-circle-outline"
            size={15}
            color={theme.color.semanticText.danger}
            style={styles.icon}
          />
          <Text style={[theme.type.caption, styles.grow, { color: theme.color.textSecondary }]}>
            <Text style={{ color: theme.color.textPrimary }}>{`Foto ${failure.number}. `}</Text>
            {failure.reason}
          </Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  // `flex-start`, not `center`: the reason wraps to two or three lines at a
  // large text size, and a centred icon would drift to the middle of them.
  row: { flexDirection: "row", alignItems: "flex-start" },
  // Nudged onto the caption's first baseline. The glyph box is taller than the
  // 17 pt line it sits beside, so without this it rides high.
  icon: { marginTop: 1 },
  grow: { flex: 1 },
});
