import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useEffect, type ReactNode } from "react";
import { ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AmButton, AmSelect } from "@/components/input";
import { AmErrorState, AmSkeleton, useToast } from "@/components/state";
import { FormNotice } from "@/features/auth/FormNotice";
import { canSave } from "@/features/onboarding/cascade";
import { useDraft } from "@/features/onboarding/draft";
import { vehiclesQueryKey } from "@/features/garage/queries";
import { VehiclePhotoPlaceholder } from "@/features/vehicle/VehiclePhotoPlaceholder";
import {
  generationOptions,
  toOptions,
  useBrands,
  useGenerations,
  useModels,
  useVariants,
  variantOptions,
  yearOptions,
} from "@/features/vehicle/catalog";
import { describedAsFrom, useCreateVehicle } from "@/features/vehicle/createVehicle";
import { refreshMe, setActiveVehicleId, useSession } from "@/shared";
import { useTheme } from "@/theme";

/**
 * One screen, one form — not six steps.
 *
 * It was a six-step wizard (brand, model, generation, year, variant, photo)
 * with a progress bar and a back button. Collapsed to a single screen on the
 * owner's decision, 2026-08-23: five of those steps were one question asked in
 * five instalments, and the navigation between them was the whole cost.
 *
 * AM-113 is `Done` and its AC1 is titled "Enam langkah", so this screen no
 * longer matches the story that specified it. That is recorded rather than
 * hidden — the story needs its own follow-up, not a quiet edit.
 *
 * What survives from AM-113 unchanged, because none of it was about the step
 * count: the cascade narrows each row to its parent (AC2), the variant may be
 * skipped (AC3), the draft outlives a force-close (AC4), and a saved vehicle
 * becomes the active one and routes to aha or the garage (AC5).
 *
 * "Go back without losing input" (AC1's second clause) is not implemented here
 * because it has nothing left to mean: every row is on screen, and changing one
 * is a tap on it rather than a journey.
 */
export default function VehicleForm() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { user } = useSession();
  const draft = useDraft();
  const adoptUser = useDraft((state) => state.adoptUser);
  const create = useCreateVehicle();

  const userId = user?.id ?? null;
  // Keyed on the id alone. Depending on the whole draft object would re-run
  // this on every choice, because zustand hands back a new object each time
  // state moves.
  useEffect(() => {
    if (userId !== null) adoptUser(userId);
  }, [userId, adoptUser]);

  const brands = useBrands();
  const models = useModels(draft.brand?.id ?? null);
  const generations = useGenerations(draft.model?.id ?? null);
  const variants = useVariants(draft.generation?.id ?? null);

  const save = () => {
    const brand = draft.brand;
    const model = draft.model;
    if (!brand || !model) return;

    // Captured BEFORE the refresh below flips it. AM-113 AC5 branches on
    // whether this is the account's first car, and `me` is about to say it is
    // not.
    const wasFirstCar = user?.hasVehicles === false;
    const vehicleName = describedAsFrom(brand.name, model.name, draft.year);

    create.mutate(
      {
        variantId: draft.variant?.id ?? null,
        describedAs: vehicleName,
        year: draft.year,
      },
      {
        onSuccess: async ({ id }) => {
          setActiveVehicleId(id);

          // Awaited, not fired and forgotten. The onboarding gate routes on
          // `Me.hasVehicles`, which lives in the session store rather than the
          // query cache — `refreshMe()` is the only thing that rewrites it,
          // and navigating before it resolves sends the person straight back
          // into the form they just finished.
          await refreshMe();
          await queryClient.invalidateQueries({ queryKey: vehiclesQueryKey });

          if (wasFirstCar) {
            router.replace({
              pathname: "/aha",
              params: { vehicleId: id, vehicleName },
            });
          } else {
            // AM-113 AC5 sends a non-first car to "halaman kendaraannya" —
            // AM-116, which has no screen. The garage is the honest
            // substitute, and the car is already active there.
            toast({ message: `${vehicleName} masuk garasi.`, tone: "success" });
            router.replace("/(app)/garage");
          }

          // After the navigation, not before: clearing first empties every row
          // for the frame between the reset and the route change, which reads
          // as the whole thing being thrown away.
          draft.clear();
        },
      },
    );
  };

  return (
    <ScrollView
      contentContainerStyle={{
        flexGrow: 1,
        padding: theme.pagePadding,
        paddingTop: insets.top + theme.space[6],
        paddingBottom: insets.bottom + theme.space[10],
        gap: theme.space[6],
      }}
      keyboardShouldPersistTaps="handled"
    >
      <View style={{ gap: theme.space[2] }}>
        <Text
          accessibilityRole="header"
          style={[theme.type.h1, { color: theme.color.textPrimary }]}
        >
          Mobil kamu apa?
        </Text>
        <Text style={[theme.type.body, { color: theme.color.textSecondary }]}>
          Pilih dari daftar, biar mobil kamu dikenali sama seperti mobil sejenis.
        </Text>
      </View>

      <View style={{ gap: theme.space[4] }}>
        {/*
          Every row is rendered from the start, including the ones still locked.
          A form that grows a row at a time hides how much is left, which is the
          uncertainty the six steps were already charging for.
        */}
        <CatalogRow
          label="Merek"
          query={brands}
          emptyBody="Belum ada merek yang bisa dipilih. Coba muat ulang sebentar lagi."
        >
          <AmSelect
            label="Merek"
            value={draft.brand?.id ?? null}
            options={toOptions(brands.data ?? [])}
            placeholder="Pilih merek"
            onChange={(id) => {
              const picked = brands.data?.find((entry) => entry.id === id);
              if (picked) draft.setBrand({ id: picked.id, name: picked.name });
            }}
          />
        </CatalogRow>

        <CatalogRow
          label="Model"
          query={models}
          lockedBy={draft.brand === null ? "Pilih merek dulu" : null}
          emptyBody="Katalog belum mencatat model apa pun di bawah merek ini. Ganti merek di atas."
        >
          <AmSelect
            label="Model"
            value={draft.model?.id ?? null}
            options={toOptions(models.data ?? [])}
            placeholder="Pilih model"
            onChange={(id) => {
              const picked = models.data?.find((entry) => entry.id === id);
              if (picked) draft.setModel({ id: picked.id, name: picked.name });
            }}
          />
        </CatalogRow>

        <CatalogRow
          label="Generasi"
          query={generations}
          lockedBy={draft.model === null ? "Pilih model dulu" : null}
          emptyBody="Katalog belum mencatat generasi apa pun di bawah model ini. Ganti model di atas."
        >
          <AmSelect
            label="Generasi"
            value={draft.generation?.id ?? null}
            options={generationOptions(generations.data ?? [])}
            placeholder="Pilih generasi"
            onChange={(id) => {
              const picked = generations.data?.find((entry) => entry.id === id);
              if (picked)
                draft.setGeneration({
                  id: picked.id,
                  name: picked.name,
                  yearStart: picked.year_start,
                  yearEnd: picked.year_end,
                  years: picked.years,
                });
            }}
          />
        </CatalogRow>

        {/*
          AM-113 AC2: the range comes from the chosen generation, and the server
          supplies it — year_start with year_end, where null means the
          generation is still in production. No query of its own, so no loading
          or error state either.
        */}
        {draft.generation === null ? (
          <LockedRow label="Tahun" reason="Pilih generasi dulu" />
        ) : (
          <AmSelect
            label={`Tahun (${draft.generation.years})`}
            value={draft.year === null ? null : String(draft.year)}
            options={yearOptions({
              id: draft.generation.id,
              name: draft.generation.name,
              year_start: draft.generation.yearStart,
              year_end: draft.generation.yearEnd,
              years: draft.generation.years,
            })}
            placeholder="Pilih tahun"
            onChange={(value) => draft.setYear(Number(value))}
          />
        )}

        <View style={{ gap: theme.space[2] }}>
          <CatalogRow
            label="Varian"
            query={variants}
            lockedBy={draft.generation === null ? "Pilih generasi dulu" : null}
            emptyBody="Katalog belum mencatat varian untuk generasi ini. Lewati saja — varian bisa dilengkapi nanti."
          >
            <AmSelect
              label="Varian"
              value={draft.variant?.id ?? null}
              options={variantOptions(variants.data ?? [])}
              placeholder="Pilih varian"
              onChange={(id) => {
                const picked = variants.data?.find((entry) => entry.id === id);
                if (picked) draft.setVariant({ id: picked.id, name: picked.name });
              }}
            />
          </CatalogRow>
          {/*
            AM-113 AC3. This skips the VARIANT, which is what carries the engine
            code and transmission — never a skip of the form itself. Filling it
            in later is the vehicle page (AM-116); the server already accepts it
            through PUT /vehicles/{id}.

            Shown only once the generation is chosen, because before that there
            is nothing to be unsure about yet — and it reads as already skipped
            when `variantSkipped` is set, so the state is visible rather than
            silent.
          */}
          {draft.generation !== null ? (
            <AmButton
              label={
                draft.variantSkipped
                  ? "Varian dilewati — pilih kalau kamu tahu"
                  : "Saya tidak tahu varian mobil saya"
              }
              variant="ghost"
              onPress={() => draft.skipVariant()}
            />
          ) : null}
        </View>

        <View style={{ gap: theme.space[2] }}>
          <Text style={[theme.type.label, { color: theme.color.textSecondary }]}>Foto</Text>
          <VehiclePhotoPlaceholder />
          {/*
            AM-359 shipped the media pipeline, so the bytes now have somewhere
            to go — but a VEHICLE photo has no column to hold one (`build_photos`
            links media to builds, not to vehicles), and `POST /vehicles` takes
            no media id. So the blocker moved rather than lifted, and the copy
            says the honest half.
          */}
          <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>
            Unggah foto belum tersedia. Mobil kamu tampil dengan gambar netral ini sampai fiturnya
            siap.
          </Text>
        </View>
      </View>

      <View style={{ marginTop: "auto", gap: theme.space[3] }}>
        {create.error ? <FormNotice tone="danger" message={create.error.message} /> : null}
        {/*
          There is NO skip control here, and there must never be one. AM-55
          AC2: "tidak ada tombol lewati, karena aplikasi tanpa mobil tidak
          punya isi". The enforcement is Plan A's route gate; this screen
          simply offers no way out, and adds no second guard of its own.
        */}
        <AmButton
          label="Simpan mobil saya"
          variant="accent"
          size="lg"
          disabled={!canSave(draft)}
          loading={create.isPending}
          onPress={save}
        />
      </View>
    </ScrollView>
  );
}

/** The shape of a catalog query, narrowed to what a row actually reads. */
interface RowQuery {
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly error: { readonly message: string } | null;
  readonly data: readonly unknown[] | undefined;
  refetch(): unknown;
}

interface CatalogRowProps {
  readonly label: string;
  readonly query: RowQuery;
  /** Non-null when the parent choice is missing; its text says which one. */
  readonly lockedBy?: string | null;
  readonly emptyBody: string;
  readonly children: ReactNode;
}

/**
 * One row of the cascade, with its four states in one place.
 *
 * The wizard could give each level a whole screen for loading, failing, and
 * coming back empty. One screen cannot, so the states shrink to the row: a
 * disabled select while its parent is unchosen, a skeleton while loading, a
 * compact retry on failure, a note when the level is genuinely empty.
 *
 * An empty level is a real state on a fresh database (`make db-drop` without
 * `make db-seed`), not a fault — which is why it reads as information rather
 * than as an error.
 */
function CatalogRow({ label, query, lockedBy = null, emptyBody, children }: CatalogRowProps) {
  const theme = useTheme();

  if (lockedBy !== null) return <LockedRow label={label} reason={lockedBy} />;
  if (query.isPending) return <RowSkeleton />;
  if (query.isError)
    return (
      <AmErrorState
        title={`${label} gagal dimuat`}
        body={query.error?.message ?? "Coba lagi."}
        onRetry={() => void query.refetch()}
      />
    );
  if ((query.data?.length ?? 0) === 0)
    return (
      <View style={{ gap: theme.space[2] }}>
        <Text style={[theme.type.label, { color: theme.color.textSecondary }]}>{label}</Text>
        <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>{emptyBody}</Text>
      </View>
    );
  return <>{children}</>;
}

/**
 * A row whose parent has not been chosen yet.
 *
 * A disabled `AmSelect` rather than a hidden row: the field keeps its place, so
 * the form's full length is visible from the first frame, and the placeholder
 * says what unlocks it instead of leaving a dead control to be poked at.
 */
function LockedRow({ label, reason }: { readonly label: string; readonly reason: string }) {
  return (
    <AmSelect
      label={label}
      value={null}
      options={[]}
      placeholder={reason}
      disabled
      onChange={() => undefined}
    />
  );
}

function RowSkeleton() {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space[2] }}>
      <AmSkeleton height={20} width="40%" />
      <AmSkeleton height={52} />
    </View>
  );
}
