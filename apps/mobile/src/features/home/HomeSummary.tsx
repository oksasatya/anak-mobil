import Ionicons from "@expo/vector-icons/Ionicons";
import { ScrollView, StyleSheet, Text, View } from "react-native";

import { AmMaterial } from "@/components/material";
import { AmSkeleton } from "@/components/state";
import { formatKilometreValue, formatRupiah, formatShortDate } from "@/features/garage/format";
import { kicker, numeric, useTheme } from "@/theme";

import { kmSinceService } from "./activity";
import { SectionHeader } from "./SectionHeader";
import type { ServiceRecord, VehicleSummary } from "./types";

type IconName = keyof typeof Ionicons.glyphMap;

/** Every metric with no number behind it renders this, never a zero. */
const NO_VALUE = "—";
const NOT_RECORDED = "Belum ada data";

/** Wide enough for "Rp 3.250.000" at label size without shrinking it. */
const CARD_WIDTH = 152;

interface Metric {
  readonly key: string;
  readonly icon: IconName;
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  /** True when this metric has no data yet — the value renders quieter. */
  readonly muted: boolean;
  /** A metric the product does not measure yet, marked as such rather than faked. */
  readonly pending?: boolean;
}

export interface HomeSummaryProps {
  readonly summary?: VehicleSummary;
  /** The newest record, for the distance since the last service. */
  readonly latestService?: ServiceRecord;
  readonly loading: boolean;
}

/**
 * Three figures about the active car, in a row that scrolls.
 *
 * A ScrollView rather than three flexed thirds: at 360pt the thirds come out
 * around 100pt each, and "Rp 3.250.000" does not fit in one without shrinking
 * to the point where the most valuable number on the row is the least
 * readable. A fixed width that overflows slightly is also its own affordance
 * — the third card peeks, so the row visibly has more in it.
 *
 * There is no "Lihat semua" here, deliberately. These three ARE the summary;
 * a link would have to lead to a fuller version of a screen that does not
 * exist, and a control that goes nowhere is worse than no control (§61).
 */
export function HomeSummary({ summary, latestService, loading }: HomeSummaryProps) {
  const theme = useTheme();
  const metrics = buildMetrics(summary, latestService);

  return (
    <View style={{ gap: theme.space[3] }}>
      <SectionHeader title="Ringkasan" />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        // The row is full-bleed so a card can sit under the screen edge as it
        // scrolls; the page's own padding is re-applied to the content.
        style={{ marginHorizontal: -theme.pagePadding }}
        contentContainerStyle={{
          paddingHorizontal: theme.pagePadding,
          gap: theme.space[3],
        }}
      >
        {loading
          ? [0, 1, 2].map((slot) => <MetricSkeleton key={slot} />)
          : metrics.map((metric) => <MetricCard key={metric.key} metric={metric} />)}
      </ScrollView>
    </View>
  );
}

function MetricCard({ metric }: { readonly metric: Metric }) {
  const theme = useTheme();
  const valueColor = metric.muted ? theme.color.textTertiary : theme.color.textPrimary;

  return (
    <AmMaterial
      role="working"
      radius="lg"
      style={{ width: CARD_WIDTH, padding: theme.space[4], gap: theme.space[3] }}
    >
      <View
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={[
          styles.disc,
          { backgroundColor: theme.color.surfaceSubtle, borderColor: theme.color.border },
        ]}
      >
        <Ionicons
          name={metric.icon}
          size={17}
          color={metric.pending ? theme.color.textTertiary : theme.color.accent}
        />
      </View>
      <View
        accessible
        accessibilityLabel={`${metric.label}: ${metric.value}, ${metric.detail}`}
        style={styles.text}
      >
        <Text style={[theme.type.caption, { color: theme.color.textSecondary }]}>
          {metric.label}
        </Text>
        <Text
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.8}
          style={[theme.type.title, numeric, { color: valueColor }]}
        >
          {metric.value}
        </Text>
        <Text
          numberOfLines={1}
          style={[
            theme.type.micro,
            metric.pending ? kicker : null,
            { color: theme.color.textTertiary },
          ]}
        >
          {metric.detail}
        </Text>
      </View>
    </AmMaterial>
  );
}

function MetricSkeleton() {
  const theme = useTheme();
  return (
    <AmMaterial
      role="working"
      radius="lg"
      style={{ width: CARD_WIDTH, padding: theme.space[4], gap: theme.space[3] }}
    >
      <AmSkeleton height={36} width={36} radius="pill" />
      <View style={styles.text}>
        <AmSkeleton height={12} width="70%" />
        <AmSkeleton height={20} width="85%" />
        <AmSkeleton height={11} width="55%" />
      </View>
    </AmMaterial>
  );
}

/**
 * Resolve every metric before rendering.
 *
 * "Servis Terakhir" leads with DISTANCE rather than the date, because that is
 * the number an owner compares against the odometer they can see — and falls
 * back to the date when either reading is missing, rather than dropping the
 * card. "Pengeluaran" is the server's own `cost_last_year`, labelled with the
 * window it actually covers; a "this month" figure would have to be summed
 * client-side from a paginated list, which is a different number wearing a
 * more flattering label.
 */
function buildMetrics(
  summary: VehicleSummary | undefined,
  latestService: ServiceRecord | undefined,
): Metric[] {
  return [lastServiceMetric(summary, latestService), spendMetric(summary), fuelMetric()];
}

function lastServiceMetric(
  summary: VehicleSummary | undefined,
  latestService: ServiceRecord | undefined,
): Metric {
  const base = { key: "last-service", icon: "build-outline", label: "Servis Terakhir" } as const;
  const date = summary?.last_service_date;
  if (date === undefined) {
    return { ...base, value: NO_VALUE, detail: NOT_RECORDED, muted: true };
  }

  const travelled = kmSinceService(summary?.odometer_km, latestService?.mileage_km);
  if (travelled === null) {
    return {
      ...base,
      value: formatShortDate(date),
      detail: `${summary?.service_count ?? 0} servis tercatat`,
      muted: false,
    };
  }
  return {
    ...base,
    value: `${formatKilometreValue(travelled)} km`,
    detail: formatShortDate(date),
    muted: false,
  };
}

function spendMetric(summary: VehicleSummary | undefined): Metric {
  const base = { key: "spend", icon: "wallet-outline", label: "Pengeluaran" } as const;
  const cost = summary?.cost_last_year;
  // Null and "0.00" mean different things and must look different: null is
  // "nothing recorded", a genuine zero is "recorded, and it cost nothing".
  if (cost === null || cost === undefined) {
    return { ...base, value: NO_VALUE, detail: NOT_RECORDED, muted: true };
  }
  return { ...base, value: formatRupiah(cost), detail: "12 bulan terakhir", muted: false };
}

/**
 * Fuel economy, named rather than faked.
 *
 * There is no fuel log in this product — no endpoint, no table, no form — so
 * there is no honest km/l to show and inventing one would be the fabricated
 * data the product rules forbid outright. The card stays because the gap is
 * worth naming: it reads as a roadmap, which is the same call `ADD_ACTIONS`
 * makes for the four "+" rows whose forms do not exist yet. Delete this
 * function the day a fuel record can be saved, and give the slot the real
 * average.
 */
function fuelMetric(): Metric {
  return {
    key: "fuel",
    icon: "water-outline",
    label: "Konsumsi BBM",
    value: NO_VALUE,
    detail: "Segera hadir",
    muted: true,
    pending: true,
  };
}

const styles = StyleSheet.create({
  disc: {
    width: 36,
    height: 36,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  text: { gap: 2 },
});
