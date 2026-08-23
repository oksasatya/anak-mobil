import Ionicons from "@expo/vector-icons/Ionicons";
import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { AmBottomSheet } from "@/components/display";
import { formatShortDate } from "@/features/garage/format";
import { useTheme } from "@/theme";

import { CATEGORY_ICON, CATEGORY_LABEL } from "./activity";
import { alerts, nextReminder, reminderCountdown } from "./reminders";
import type { Reminder } from "./types";

export interface ServiceAlertsProps {
  /** The active car's reminders. Empty while the summary is still in flight. */
  readonly reminders: readonly Reminder[];
  /** The car these belong to, so the sheet says whose they are. */
  readonly vehicleName?: string;
}

/**
 * The header's notification control, and what is actually behind it.
 *
 * THERE IS NO NOTIFICATION SYSTEM in this product — no endpoint, no push, no
 * inbox — so a bell with an unread count would have been a fabricated number
 * on the most-seen screen in the app. What DOES exist is the thing a bell
 * would be for: `GET /vehicles/{id}/summary` returns service reminders the
 * server has already classified as overdue or due soon. So the badge counts
 * those, and opening it lists them.
 *
 * That makes this the answer to "kapan perlu servis?" rather than a decoration
 * waiting for a backend, and it is the only place the reminders appear in
 * full — the hero card shows the single most urgent one and no more.
 *
 * The count is never colour alone (§61): the badge carries the number, the
 * sheet spells out each reminder in words, and the colour only says which
 * kind of attention it wants.
 */
export function ServiceAlerts({ reminders, vehicleName }: ServiceAlertsProps) {
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  const pending = alerts(reminders);
  const urgent = nextReminder(pending)?.urgency === "overdue";

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={
          pending.length === 0
            ? "Pengingat servis, tidak ada yang perlu perhatian"
            : `Pengingat servis, ${pending.length} perlu perhatian`
        }
        onPress={() => setOpen(true)}
        hitSlop={(theme.touchTargetMin - 40) / 2}
        style={({ pressed }) => [
          styles.bell,
          {
            backgroundColor: theme.color.surfaceSubtle,
            borderColor: theme.color.border,
            opacity: pressed ? 0.7 : 1,
          },
        ]}
      >
        <Ionicons name="notifications-outline" size={20} color={theme.color.textPrimary} />
        {pending.length > 0 ? (
          <View
            // Decorative: the count is already in the button's own label, and
            // a screen reader reading "3" on its own says nothing.
            accessibilityElementsHidden
            importantForAccessibility="no"
            style={[
              styles.badge,
              {
                backgroundColor: urgent ? theme.color.semantic.danger : theme.color.accent,
                borderColor: theme.color.surface,
              },
            ]}
          >
            <Text style={[theme.type.micro, styles.badgeText, { color: theme.color.onAccent }]}>
              {pending.length > 9 ? "9+" : pending.length}
            </Text>
          </View>
        ) : null}
      </Pressable>

      <AmBottomSheet
        visible={open}
        onClose={() => setOpen(false)}
        title={vehicleName ? `Pengingat · ${vehicleName}` : "Pengingat servis"}
      >
        <AlertList reminders={reminders} />
      </AmBottomSheet>
    </>
  );
}

/**
 * Every reminder, urgent first, with the ones that are merely "later" kept
 * rather than hidden — somebody who opened this asked what is coming, and an
 * empty sheet on a car with three scheduled services would be a lie of
 * omission.
 */
function AlertList({ reminders }: { readonly reminders: readonly Reminder[] }) {
  const theme = useTheme();
  const ordered = [...alerts(reminders), ...reminders.filter((r) => r.urgency === "later")];

  if (ordered.length === 0) {
    return (
      <View style={{ gap: theme.space[2], paddingVertical: theme.space[3] }}>
        <Text style={[theme.type.label, { color: theme.color.textPrimary }]}>
          Belum ada pengingat
        </Text>
        <Text style={[theme.type.caption, { color: theme.color.textSecondary }]}>
          Pengingat muncul otomatis setelah ada riwayat servis — dihitung dari tanggal dan jarak
          tempuh servis terakhir.
        </Text>
      </View>
    );
  }

  return (
    <View style={{ gap: theme.space[2] }}>
      {ordered.map((reminder) => (
        <AlertRow key={`${reminder.category}-${reminder.due_on}`} reminder={reminder} />
      ))}
    </View>
  );
}

function AlertRow({ reminder }: { readonly reminder: Reminder }) {
  const theme = useTheme();
  const label = CATEGORY_LABEL[reminder.category];
  const countdown = reminderCountdown(reminder);
  const tone = toneFor(reminder, theme.color.semanticText, theme.color.textSecondary);

  return (
    <View
      accessible
      accessibilityLabel={`${label}, ${countdown}, jatuh tempo ${formatShortDate(reminder.due_on)}`}
      style={[
        styles.alertRow,
        {
          padding: theme.space[3],
          gap: theme.space[3],
          borderRadius: theme.radius.lg,
          borderColor: theme.color.border,
          backgroundColor: theme.material.working.solid,
        },
      ]}
    >
      <View
        style={[
          styles.disc,
          { backgroundColor: theme.color.surfaceSubtle, borderColor: theme.color.border },
        ]}
      >
        <Ionicons name={CATEGORY_ICON[reminder.category]} size={18} color={theme.color.accent} />
      </View>
      <View style={styles.grow}>
        <Text numberOfLines={1} style={[theme.type.label, { color: theme.color.textPrimary }]}>
          {label}
        </Text>
        <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>
          Jatuh tempo {formatShortDate(reminder.due_on)}
        </Text>
      </View>
      <Text style={[theme.type.label, styles.right, { color: tone }]}>{countdown}</Text>
    </View>
  );
}

function toneFor(
  reminder: Reminder,
  semanticText: { readonly danger: string; readonly warning: string },
  neutral: string,
): string {
  if (reminder.urgency === "overdue") return semanticText.danger;
  if (reminder.urgency === "soon") return semanticText.warning;
  return neutral;
}

const styles = StyleSheet.create({
  bell: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  badge: {
    position: "absolute",
    top: -3,
    right: -3,
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    // The ring is what keeps the badge legible where it overlaps the bell's
    // own edge; without it the two circles merge into one shape.
    borderWidth: 2,
    paddingHorizontal: 4,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: { fontVariant: ["tabular-nums"] },
  alertRow: { flexDirection: "row", alignItems: "center", borderWidth: 1 },
  disc: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  grow: { flex: 1, gap: 1 },
  right: { textAlign: "right" },
});
