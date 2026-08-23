import Ionicons from "@expo/vector-icons/Ionicons";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { AmBottomSheet } from "@/components/display";
import { useTheme } from "@/theme";

import type { PickSource } from "./prepare";

export interface AmPhotoPickerProps {
  readonly onPick: (source: PickSource) => void;
  readonly size?: number;
  readonly disabled?: boolean;
  /**
   * Why picking is off right now (e.g. "Sudah mencapai batas 6 foto") — the
   * picker itself has no idea, since the count it is limited by lives with
   * the caller. Read as a VoiceOver/TalkBack hint on the disabled control;
   * a dead button with no reason is a dead end for a screen-reader user.
   */
  readonly disabledReason?: string;
}

interface SourceRow {
  readonly source: PickSource;
  readonly icon: keyof typeof Ionicons.glyphMap;
  readonly label: string;
}

const ROWS: readonly SourceRow[] = [
  { source: "camera", icon: "camera-outline", label: "Ambil foto" },
  { source: "library", icon: "images-outline", label: "Pilih dari galeri" },
];

/**
 * The add affordance a photo grid opens with — same footprint as
 * `AmPhotoTile`, so the two sit in one row without either needing to know
 * about the other's size.
 *
 * Opens through `AmBottomSheet` with the same two-row shape as `AddButton`'s
 * sheet, because every other picker in this app already goes through that
 * sheet — a photo-source choice is not different enough to earn its own.
 */
export function AmPhotoPicker({
  onPick,
  size = 96,
  disabled = false,
  disabledReason,
}: AmPhotoPickerProps) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);

  const choose = (source: PickSource) => {
    setOpen(false);
    onPick(source);
  };

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Tambah foto"
        accessibilityHint={disabled ? disabledReason : undefined}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => setOpen(true)}
        hitSlop={Math.max(0, (theme.touchTargetMin - size) / 2)}
        style={({ pressed }) => [
          styles.tile,
          {
            width: size,
            height: size,
            borderRadius: theme.radius.lg,
            borderColor: theme.color.border,
            backgroundColor: theme.color.surfaceSubtle,
            opacity: disabled ? 0.45 : pressed ? 0.82 : 1,
          },
        ]}
      >
        <Ionicons name="add" size={22} color={theme.color.textSecondary} />
      </Pressable>

      <AmBottomSheet visible={open} onClose={() => setOpen(false)} title="Tambah foto">
        <View style={{ gap: theme.space[3] }}>
          {ROWS.map((row) => (
            <SourceRowButton key={row.source} row={row} onPress={() => choose(row.source)} />
          ))}
        </View>
      </AmBottomSheet>
    </>
  );
}

/** Copies `AddButton`'s `ActionRow` shape — the sheet row this app already uses. */
function SourceRowButton({
  row,
  onPress,
}: {
  readonly row: SourceRow;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={row.label}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        {
          minHeight: 64,
          gap: theme.space[4],
          paddingHorizontal: theme.space[3],
          borderRadius: theme.radius.lg,
          borderWidth: 1,
          borderColor: theme.color.border,
          backgroundColor: theme.material.working.solid,
          opacity: pressed ? 0.82 : 1,
        },
      ]}
    >
      <View
        style={[
          styles.icon,
          { borderRadius: theme.radius.md, backgroundColor: theme.color.surfaceSubtle },
        ]}
      >
        <Ionicons name={row.icon} size={19} color={theme.color.textSecondary} />
      </View>
      <Text style={[theme.type.label, { color: theme.color.textPrimary }]}>{row.label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  tile: { borderWidth: 1, alignItems: "center", justifyContent: "center" },
  row: { flexDirection: "row", alignItems: "center" },
  icon: { width: 40, height: 40, alignItems: "center", justifyContent: "center" },
});
