import Ionicons from "@expo/vector-icons/Ionicons";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { useTheme } from "@/theme";

export interface SectionHeaderProps {
  readonly title: string;
  /**
   * The "Lihat semua" affordance. BOTH must be passed or neither — a label
   * with nowhere to go is the control that lies, and the whole row is simply
   * a heading when a section has no fuller version to open yet.
   */
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}

/** A section title, and the way out of the section when there is one. */
export function SectionHeader({ title, actionLabel, onAction }: SectionHeaderProps) {
  const theme = useTheme();
  const showAction = actionLabel !== undefined && onAction !== undefined;

  return (
    <View style={styles.row}>
      <Text
        accessibilityRole="header"
        style={[theme.type.title, { color: theme.color.textPrimary }]}
      >
        {title}
      </Text>
      {showAction ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${actionLabel}, ${title}`}
          onPress={onAction}
          hitSlop={10}
          style={({ pressed }) => [
            styles.action,
            { minHeight: theme.touchTargetMin, opacity: pressed ? 0.7 : 1 },
          ]}
        >
          <Text style={[theme.type.label, { color: theme.color.accentText }]}>{actionLabel}</Text>
          <Ionicons name="chevron-forward" size={14} color={theme.color.accentText} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  // The 44pt target would stretch the heading row past the screen's own
  // spacing rhythm; the negative margin takes back exactly what minHeight
  // adds, which is the same trick the vehicle card's "Ganti" control uses.
  action: { flexDirection: "row", alignItems: "center", gap: 2, marginVertical: -13 },
});
