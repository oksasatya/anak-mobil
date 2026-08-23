import { router } from "expo-router";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { AmCard } from "@/components/display";
import { TabScreen } from "@/components/shell";
import { AmEmptyState, AmErrorState, AmSkeleton } from "@/components/state";
import { useVehicles } from "@/features/garage/queries";
import { useActiveVehicle } from "@/features/garage/useActiveVehicle";
import { VehicleSwitcher } from "@/features/garage/VehicleSwitcher";
import { HomeActivity } from "@/features/home/HomeActivity";
import { HomeSummary } from "@/features/home/HomeSummary";
import { useRecentServices, useVehicleSummary } from "@/features/home/queries";
import { ServiceAlerts } from "@/features/home/ServiceAlerts";
import { VehicleHeroCard } from "@/features/home/VehicleHeroCard";
import { errorBody } from "@/features/shell/errorCopy";
import { refreshMe, setActiveVehicleId, useSession } from "@/shared";
import { useTheme } from "@/theme";

/**
 * §19: Home is not an infinite feed. It answers five questions and stops —
 * which car, what state it is in, when it needs servicing, what happened to
 * it recently, and what can be done about any of that right now.
 *
 * Three requests, deliberately. `GET /vehicles` decides which car is active;
 * `GET /vehicles/{id}/summary` supplies the odometer, the cost rollup and the
 * reminders; `GET /vehicles/{id}/services?limit=4` supplies the timeline. The
 * last two are keyed by the active car and refetch when it changes, and both
 * are `enabled`-gated so nothing fires before there is an id to fire it for.
 *
 * NOTHING ON THIS SCREEN IS SEEDED. Two things the redesign brief asks for —
 * fuel economy, and a notification inbox — have no backend at all, and both
 * are handled by saying so rather than by inventing a figure: the fuel card
 * reads "Segera hadir", and the bell counts real service reminders instead of
 * imaginary unread messages. Everything else on screen is a server value.
 */
export default function HomeScreen() {
  const theme = useTheme();
  const { user } = useSession();
  const vehicles = useVehicles();
  const active = useActiveVehicle(vehicles.data);
  const summary = useVehicleSummary(active?.id ?? null);
  const services = useRecentServices(active?.id ?? null);
  const [switching, setSwitching] = useState(false);

  const name = user?.displayName ?? user?.username;
  const list = vehicles.data ?? [];
  const records = services.data?.items ?? [];

  // The shell is only reachable when GET /me says the account has a car, so an
  // empty list means the last one went away somewhere else. Re-running the
  // bootstrap gate is what puts the person back into the first-car wizard;
  // this screen must not grow its own copy of that route.
  // `refreshMe()`, and NOTHING else. `invalidateQueries()` cannot refresh
  // `hasVehicles`: `/me` is not a react-query query at all — `useSession`
  // reads a zustand store written only by `setSignedIn`/`setUser`, and the
  // only `useQuery` in the app is `useVehicles`. So the old version left
  // `hasVehicles` true and `router.replace("/")` bounced straight back here,
  // and the one action in the empty state looped. Plan A named this exact
  // anti-pattern in `shared/api/me.ts` — "invalidating every query and
  // bouncing through `/` is not [the recovery]". `refreshMe` writes the store,
  // `AppGate` re-renders and redirects to `(onboarding)` itself, which also
  // keeps "exactly one redirect" true. Found in Task 2's review.
  const restartOnboarding = () => {
    void refreshMe();
  };

  return (
    <TabScreen>
      <View style={styles.header}>
        <View style={styles.greeting}>
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[theme.type.h1, { color: theme.color.textPrimary }]}
          >
            {name ? `Halo, ${name}` : "Beranda"}
          </Text>
          {name ? (
            <Text style={[theme.type.body, { color: theme.color.textSecondary }]}>
              Selamat datang kembali 👋
            </Text>
          ) : null}
        </View>
        {/* Rendered even before the summary lands: an control that appears a
            second late reads as a glitch, and with no reminders it is simply
            a bell with no badge, which is the truth at that moment. */}
        <ServiceAlerts reminders={summary.data?.reminders ?? []} vehicleName={active?.name} />
      </View>

      {vehicles.isPending ? <HeroSkeleton /> : null}

      {vehicles.isError ? (
        <View style={styles.centre}>
          <AmErrorState
            icon="cloud-offline-outline"
            title="Garasi gagal dimuat"
            body={errorBody(vehicles.error)}
            onRetry={() => void vehicles.refetch()}
          />
        </View>
      ) : null}

      {vehicles.isSuccess && !active ? (
        <View style={styles.centre}>
          <AmEmptyState
            icon="car-outline"
            title="Belum ada mobil di garasi"
            body="Semua isi aplikasi ini berangkat dari mobil kamu. Tambahkan satu dulu, sisanya menyusul."
            actionLabel="Tambah mobil"
            onAction={restartOnboarding}
          />
        </View>
      ) : null}

      {active ? (
        <>
          <VehicleHeroCard
            vehicle={active}
            summary={summary.data}
            // §61: one car has nothing to switch to, so the control is absent
            // rather than present-and-inert.
            onSwitch={list.length > 1 ? () => setSwitching(true) : undefined}
          />

          <HomeSummary
            summary={summary.data}
            // The list is newest-first from the server (service_repo.rs sorts
            // `service_date DESC`), so element zero IS the last service.
            latestService={records[0]}
            loading={summary.isPending || services.isPending}
          />

          <HomeActivity
            records={records}
            loading={services.isPending}
            error={services.error ?? null}
            onRetry={() => void services.refetch()}
            // The full timeline lives in the garage epic. Until that screen
            // exists the Garasi tab is the honest destination: it says in so
            // many words that the full history is not open yet, which is
            // better than a link that silently does nothing.
            onSeeAll={records.length > 0 ? () => router.navigate("/garage") : undefined}
          />
        </>
      ) : null}

      {list.length > 1 ? (
        <VehicleSwitcher
          visible={switching}
          onClose={() => setSwitching(false)}
          vehicles={list}
          activeId={active?.id ?? null}
          onSelect={setActiveVehicleId}
        />
      ) : null}
    </TabScreen>
  );
}

/** The hero's shape while the vehicle list is in flight. */
function HeroSkeleton() {
  const theme = useTheme();
  return (
    <AmCard role="working" padding={5} radius="xl">
      <View style={{ gap: theme.space[4] }}>
        <AmSkeleton height={11} width={88} />
        <View style={[styles.skeletonIdentity, { gap: theme.space[3] }]}>
          <AmSkeleton height={40} width={40} radius="sm" />
          <View style={styles.skeletonText}>
            <AmSkeleton height={24} width="70%" />
            <AmSkeleton height={14} width="38%" />
          </View>
        </View>
        <AmSkeleton height={132} radius="lg" />
        <View style={[styles.skeletonStats, { gap: theme.space[3] }]}>
          <AmSkeleton height={34} width="30%" />
          <AmSkeleton height={34} width="30%" />
          <AmSkeleton height={34} width="30%" />
        </View>
      </View>
    </AmCard>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 12,
  },
  greeting: { flex: 1, gap: 2 },
  centre: { flex: 1, justifyContent: "center" },
  skeletonIdentity: { flexDirection: "row", alignItems: "center" },
  skeletonText: { flex: 1, gap: 6 },
  skeletonStats: { flexDirection: "row" },
});
