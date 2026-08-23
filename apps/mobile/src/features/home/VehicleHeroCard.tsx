import Ionicons from "@expo/vector-icons/Ionicons";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { AmBrandLogo } from "@/components/display";
import { AmMaterial } from "@/components/material";
import { formatKilometreValue } from "@/features/garage/format";
import type { Vehicle } from "@/features/garage/types";
import { VehiclePhotoPlaceholder } from "@/features/vehicle/VehiclePhotoPlaceholder";
import { kicker, numeric, useTheme } from "@/theme";

import { nextReminder, reminderCountdown } from "./reminders";
import type { Reminder, VehicleSummary } from "./types";

type IconName = keyof typeof Ionicons.glyphMap;

export interface VehicleHeroCardProps {
  readonly vehicle: Vehicle;
  /**
   * `GET /vehicles/{id}/summary`, when it has arrived. Optional because the
   * card renders on the vehicle list alone — the identity and the owner's own
   * odometer are already there, and the three stats degrade to "—" rather
   * than holding the whole hero back on a second request.
   */
  readonly summary?: VehicleSummary;
  /**
   * Opens the vehicle switcher. Passed only when there is more than one car —
   * §61: a control that cannot do anything is worse than no control, so with
   * one car the affordance is not rendered at all.
   */
  readonly onSwitch?: () => void;
}

/** What a stat column shows once every null has been resolved. */
interface Stat {
  readonly icon: IconName;
  readonly value: string;
  readonly label: string;
  /** Overrides the value colour. Set only where urgency is also said in words. */
  readonly tone?: string;
  readonly flex: number;
}

/** Every stat that has no number behind it renders this, never a zero. */
const NO_VALUE = "—";

/**
 * The active car — docs/design.md §73's Vehicle Identity Card, and the thing
 * the Home screen is built around.
 *
 * `working`, not `surface`: §77 puts anything read to make a decision on the
 * solid material, and a service countdown read outdoors at a workshop is the
 * case that rule exists for.
 *
 * Three panels, in the order the questions get asked. WHICH CAR — the brand
 * mark, the name, the year and colour. WHAT IT LOOKS LIKE — the photo well,
 * which today is always the placeholder because `VehicleResponse` carries no
 * media field yet; when it does, one `<Image>` replaces one component here.
 * WHERE IT STANDS — a full-bleed strip of three figures, which is the part an
 * owner actually opens the app for.
 *
 * Every number comes from the server. A car with no history shows "—" rather
 * than a zero it never drove, a null cost is omitted rather than rendered as
 * "Rp 0", and no interval, average, or projection is computed here — an
 * invented number is the thing this product must never do.
 *
 * There is no badge row any more. Urgency used to be a pair of pills below
 * the summary, which said the same thing the countdown says and pushed the
 * card taller for it; the third stat now carries it in words ("Terlambat 8
 * hari") with the colour only reinforcing them, which is what §61 asks for.
 */
export function VehicleHeroCard({ vehicle, summary, onSwitch }: VehicleHeroCardProps) {
  const theme = useTheme();
  const meta = [vehicle.year?.toString(), vehicle.colour].filter((part): part is string =>
    Boolean(part),
  );

  return (
    <AmMaterial role="working" radius="xl" style={styles.card}>
      <View style={{ padding: theme.space[5], gap: theme.space[4] }}>
        <View style={styles.row}>
          <Text style={[theme.type.micro, kicker, { color: theme.color.textTertiary }]}>
            Mobil aktif
          </Text>
          {onSwitch ? <SwitchButton onPress={onSwitch} /> : null}
        </View>

        <View style={[styles.identity, { gap: theme.space[3] }]}>
          <AmBrandLogo domain={vehicle.brand_logo_domain} name={vehicle.name} size={40} />
          <View style={styles.identityText}>
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              style={[theme.type.h2, { color: theme.color.textPrimary }]}
            >
              {vehicle.name}
            </Text>
            {meta.length > 0 ? (
              <Text style={[theme.type.body, numeric, { color: theme.color.textSecondary }]}>
                {meta.join(" · ")}
              </Text>
            ) : null}
          </View>
        </View>

        {/* A shallower crop than the 16:9 a real photo will get: the identity
            above still has to lead, and a full-height frame with nothing in it
            would be the biggest thing on the screen. */}
        <VehiclePhotoPlaceholder aspectRatio={16 / 7} edge={false} radius="lg" />
      </View>

      <StatStrip vehicle={vehicle} summary={summary} />
    </AmMaterial>
  );
}

function SwitchButton({ onPress }: { readonly onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Ganti mobil aktif"
      onPress={onPress}
      // 36pt drawn, 44pt touched. The disc has to stay inside the kicker row's
      // own rhythm; hitSlop supplies the rest of the accessibility floor.
      hitSlop={(theme.touchTargetMin - 36) / 2}
      style={({ pressed }) => [
        styles.disc,
        {
          backgroundColor: theme.color.surfaceSubtle,
          borderColor: theme.color.border,
          opacity: pressed ? 0.7 : 1,
          // The button is taller than the kicker beside it; without this the
          // whole row grows and the card's top padding reads as uneven.
          marginVertical: -10,
        },
      ]}
    >
      <Ionicons name="swap-horizontal" size={18} color={theme.color.textSecondary} />
    </Pressable>
  );
}

/**
 * The three figures, on a full-bleed strip.
 *
 * `surfaceSubtle` rather than the card's own fill: the strip is the answer
 * layer, and lifting it half a step separates it from the identity without
 * adding a second card. Full bleed for the same reason — an inset panel
 * inside a card reads as a card inside a card.
 */
function StatStrip({
  vehicle,
  summary,
}: {
  readonly vehicle: Vehicle;
  readonly summary?: VehicleSummary;
}) {
  const theme = useTheme();
  const stats = buildStats(vehicle, summary, theme.color.semanticText);

  return (
    <View
      style={[
        styles.strip,
        {
          backgroundColor: theme.color.surfaceSubtle,
          borderTopColor: theme.color.border,
          paddingVertical: theme.space[3],
          paddingHorizontal: theme.space[4],
          gap: theme.space[3],
        },
      ]}
    >
      {stats.map((stat, index) => (
        <StatColumn key={stat.label} stat={stat} showRule={index > 0} />
      ))}
    </View>
  );
}

function StatColumn({ stat, showRule }: { readonly stat: Stat; readonly showRule: boolean }) {
  const theme = useTheme();
  return (
    <>
      {showRule ? (
        <View style={[styles.verticalRule, { backgroundColor: theme.color.border }]} />
      ) : null}
      <View
        // Read as one phrase — "19.850 km, Odometer" — rather than as two
        // unrelated fragments a swipe apart.
        accessible
        accessibilityLabel={`${stat.label}: ${stat.value}`}
        style={[styles.stat, { flex: stat.flex, gap: theme.space[2] }]}
      >
        <Ionicons name={stat.icon} size={17} color={theme.color.accent} />
        <View style={styles.statText}>
          <Text
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.85}
            style={[theme.type.label, numeric, { color: stat.tone ?? theme.color.textPrimary }]}
          >
            {stat.value}
          </Text>
          <Text numberOfLines={2} style={[theme.type.micro, { color: theme.color.textTertiary }]}>
            {stat.label}
          </Text>
        </View>
      </View>
    </>
  );
}

/**
 * Resolve every null before rendering, so `StatColumn` stays a layout.
 *
 * The odometer prefers `summary.odometer_km` over the owner's own
 * `mileage_km`: the summary field is the highest reading in the service
 * history, and it is what the distance reminders are measured against — so
 * showing the other one would put a countdown on screen beside a number it
 * was not computed from. The owner's figure is the fallback for a car with no
 * service history, where the rollup is null and their entry is all there is.
 */
function buildStats(
  vehicle: Vehicle,
  summary: VehicleSummary | undefined,
  semanticText: { readonly danger: string; readonly warning: string },
): Stat[] {
  const odometer = summary?.odometer_km ?? vehicle.mileage_km;
  const reminder = summary ? nextReminder(summary.reminders) : null;

  return [
    {
      icon: "speedometer-outline",
      value: odometer === null ? NO_VALUE : `${formatKilometreValue(odometer)} km`,
      label: "Odometer",
      flex: 1,
    },
    {
      icon: "construct-outline",
      value: summary === undefined ? NO_VALUE : `${summary.service_count} servis`,
      label: "Riwayat",
      flex: 1,
    },
    nextServiceStat(reminder, semanticText),
  ];
}

function nextServiceStat(
  reminder: Reminder | null,
  semanticText: { readonly danger: string; readonly warning: string },
): Stat {
  // Wider than its neighbours: "3.150 km lagi" is the longest string this
  // strip can hold, and shrinking the type to fit an equal column would make
  // the most urgent figure the smallest one.
  const flex = 1.3;
  const label = "Servis berikutnya";

  if (reminder === null) {
    return { icon: "calendar-outline", value: "Belum ada jadwal", label, flex };
  }
  if (reminder.urgency === "overdue") {
    return {
      icon: "alert-circle-outline",
      value: reminderCountdown(reminder),
      label,
      tone: semanticText.danger,
      flex,
    };
  }
  return {
    icon: "time-outline",
    value: reminderCountdown(reminder),
    label,
    // Colour REINFORCES here, it never carries the meaning: the value already
    // reads "12 hari lagi" in words. §61.
    tone: reminder.urgency === "soon" ? semanticText.warning : undefined,
    flex,
  };
}

const styles = StyleSheet.create({
  // The strip runs to the card's own rounded edge, so the card must clip it.
  card: { overflow: "hidden" },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  disc: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  identity: { flexDirection: "row", alignItems: "center" },
  identityText: { flex: 1, gap: 2 },
  strip: { flexDirection: "row", alignItems: "center", borderTopWidth: 1 },
  stat: { flexDirection: "row", alignItems: "center" },
  statText: { flex: 1, gap: 1 },
  verticalRule: { width: 1, alignSelf: "stretch" },
});
