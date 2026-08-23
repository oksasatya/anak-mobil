import Ionicons from "@expo/vector-icons/Ionicons";
import { Fragment } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { AmMaterial } from "@/components/material";
import { AmSkeleton } from "@/components/state";
import { formatRupiah, formatShortDate } from "@/features/garage/format";
import { errorBody } from "@/features/shell/errorCopy";
import type { ApiError } from "@/shared";
import { useTheme } from "@/theme";

import { activityDetail, CATEGORY_ICON, CATEGORY_LABEL } from "./activity";
import { SectionHeader } from "./SectionHeader";
import type { ServiceRecord } from "./types";

export interface HomeActivityProps {
  readonly records: readonly ServiceRecord[];
  readonly loading: boolean;
  readonly error: ApiError | null;
  readonly onRetry: () => void;
  /** Opens the full history. Absent while no screen shows one. */
  readonly onSeeAll?: () => void;
}

/**
 * The last few things that happened to the car.
 *
 * One card holding a list, not a list of cards: four separate surfaces down a
 * scroll reads as four unrelated things, and these are one timeline. The
 * divider between rows is the whole visual separation they need.
 *
 * NO ROW IS PRESSABLE and no row carries a chevron, because there is no
 * service-detail screen to open — the redesign brief asks for a chevron "pada
 * setiap activity yang bisa dibuka", and today that set is empty. Making the
 * rows tappable is one `Pressable` and one route away when the detail screen
 * lands; drawing the chevron now would promise it early.
 */
export function HomeActivity({ records, loading, error, onRetry, onSeeAll }: HomeActivityProps) {
  const theme = useTheme();

  return (
    <View style={{ gap: theme.space[3] }}>
      <SectionHeader
        title="Aktivitas Terbaru"
        actionLabel={onSeeAll ? "Lihat semua" : undefined}
        onAction={onSeeAll}
      />
      <AmMaterial role="working" radius="xl">
        <ActivityBody records={records} loading={loading} error={error} onRetry={onRetry} />
      </AmMaterial>
    </View>
  );
}

/**
 * Split from the card so each state is one early return rather than a chain
 * of ternaries inside the JSX (Sonar S3358, and it is simply easier to read).
 */
function ActivityBody({ records, loading, error, onRetry }: Omit<HomeActivityProps, "onSeeAll">) {
  if (loading) return <ActivitySkeleton />;
  if (error !== null) return <ActivityProblem error={error} onRetry={onRetry} />;
  if (records.length === 0) return <ActivityEmpty />;

  return (
    <View>
      {records.map((record, index) => (
        <Fragment key={record.id}>
          {index > 0 ? <Rule /> : null}
          <ActivityRow record={record} />
        </Fragment>
      ))}
    </View>
  );
}

function ActivityRow({ record }: { readonly record: ServiceRecord }) {
  const theme = useTheme();
  const detail = activityDetail(record);
  const date = formatShortDate(record.service_date);

  return (
    <View
      accessible
      // One announcement per row: the four fragments are one fact, and a
      // screen reader stepping through them separately loses which cost
      // belongs to which service.
      accessibilityLabel={[
        CATEGORY_LABEL[record.category],
        detail,
        record.cost === null ? null : formatRupiah(record.cost),
        date,
      ]
        .filter(Boolean)
        .join(", ")}
      style={[styles.row, { padding: theme.space[4], gap: theme.space[3] }]}
    >
      <View
        style={[
          styles.disc,
          { backgroundColor: theme.color.surfaceSubtle, borderColor: theme.color.border },
        ]}
      >
        <Ionicons name={CATEGORY_ICON[record.category]} size={18} color={theme.color.accent} />
      </View>

      <View style={styles.grow}>
        <Text numberOfLines={1} style={[theme.type.label, { color: theme.color.textPrimary }]}>
          {CATEGORY_LABEL[record.category]}
        </Text>
        {detail === null ? null : (
          <Text
            numberOfLines={1}
            style={[theme.type.caption, { color: theme.color.textSecondary }]}
          >
            {detail}
          </Text>
        )}
      </View>

      <View style={styles.trailing}>
        {/* A null cost is OMITTED, never rendered as "Rp 0" — the two mean
            different things and must look different (garage/format.ts). */}
        {record.cost === null ? null : (
          <Text style={[theme.type.label, styles.right, { color: theme.color.textPrimary }]}>
            {formatRupiah(record.cost)}
          </Text>
        )}
        <Text style={[theme.type.micro, styles.right, { color: theme.color.textTertiary }]}>
          {date}
        </Text>
      </View>
    </View>
  );
}

/**
 * The state most people will see first.
 *
 * Compact rather than the full `AmEmptyState`: that one centres itself in a
 * screen and REQUIRES an action, and there is no action to give it — the
 * service form belongs to its own epic and the "+" sheet already marks it
 * unavailable. So this says the honest thing in three lines and takes up no
 * more room than two activity rows would.
 */
function ActivityEmpty() {
  const theme = useTheme();
  return (
    <View style={[styles.empty, { padding: theme.space[5], gap: theme.space[2] }]}>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={[
          styles.disc,
          {
            backgroundColor: theme.color.surfaceSubtle,
            borderColor: theme.color.border,
            marginBottom: theme.space[1],
          },
        ]}
      >
        <Ionicons name="time-outline" size={18} color={theme.color.textTertiary} />
      </View>
      <Text style={[theme.type.label, styles.centered, { color: theme.color.textPrimary }]}>
        Belum ada riwayat servis
      </Text>
      <Text
        style={[
          theme.type.caption,
          styles.centered,
          styles.measure,
          { color: theme.color.textSecondary },
        ]}
      >
        Form catatan servis belum dibuka. Begitu tersedia, setiap servis, biaya, dan bengkelnya
        tercatat rapi di sini.
      </Text>
    </View>
  );
}

function ActivityProblem({
  error,
  onRetry,
}: {
  readonly error: ApiError;
  readonly onRetry: () => void;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.empty, { padding: theme.space[5], gap: theme.space[2] }]}>
      <Text style={[theme.type.label, styles.centered, { color: theme.color.textPrimary }]}>
        Aktivitas gagal dimuat
      </Text>
      <Text
        style={[
          theme.type.caption,
          styles.centered,
          styles.measure,
          { color: theme.color.textSecondary },
        ]}
      >
        {errorBody(error)}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Muat ulang aktivitas"
        onPress={onRetry}
        hitSlop={12}
        style={({ pressed }) => [
          styles.retry,
          { minHeight: theme.touchTargetMin, opacity: pressed ? 0.7 : 1 },
        ]}
      >
        <Text style={[theme.type.label, { color: theme.color.accentText }]}>Coba lagi</Text>
      </Pressable>
    </View>
  );
}

function ActivitySkeleton() {
  const theme = useTheme();
  return (
    <View>
      {[0, 1, 2].map((slot) => (
        <Fragment key={slot}>
          {slot > 0 ? <Rule /> : null}
          <View style={[styles.row, { padding: theme.space[4], gap: theme.space[3] }]}>
            <AmSkeleton height={40} width={40} radius="pill" />
            <View style={[styles.grow, styles.skeletonText]}>
              <AmSkeleton height={13} width="55%" />
              <AmSkeleton height={12} width="35%" />
            </View>
          </View>
        </Fragment>
      ))}
    </View>
  );
}

function Rule() {
  const theme = useTheme();
  return <View style={[styles.rule, { backgroundColor: theme.color.border }]} />;
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  grow: { flex: 1, gap: 2 },
  skeletonText: { gap: 6 },
  trailing: { alignItems: "flex-end", gap: 2 },
  right: { textAlign: "right" },
  rule: { height: 1 },
  disc: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  empty: { alignItems: "center" },
  centered: { textAlign: "center" },
  // A paragraph, not a label: past ~290pt it runs to the card edge and stops
  // scanning as one block.
  measure: { maxWidth: 290 },
  retry: { justifyContent: "center", marginVertical: -12 },
});
