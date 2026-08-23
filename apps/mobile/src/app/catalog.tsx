import { contrastRatio } from "@anakmobil/tokens/derive";
import { useState } from "react";
import { Image } from "expo-image";
import { ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AmAvatar, AmBadge, AmCard, AmChip } from "@/components/display";
import { AmButton, AmSelect, AmTextField } from "@/components/input";
import { AmMaterial, useMaterialTextColor } from "@/components/material";
import { AmEmptyState, AmErrorState, AmSkeleton, useToast } from "@/components/state";
import type { Vehicle } from "@/features/garage/types";
import { AmPhotoErrors, type PhotoFailure } from "@/features/media/AmPhotoErrors";
import { AmPhotoPicker } from "@/features/media/AmPhotoPicker";
import { AmPhotoTile } from "@/features/media/AmPhotoTile";
import type { UploadItem } from "@/features/media/machine";
import { useMediaUpload } from "@/features/media/useMediaUpload";
import { HomeActivity } from "@/features/home/HomeActivity";
import { HomeSummary } from "@/features/home/HomeSummary";
import { ServiceAlerts } from "@/features/home/ServiceAlerts";
import type { ServiceRecord, VehicleSummary } from "@/features/home/types";
import { VehicleHeroCard } from "@/features/home/VehicleHeroCard";
import {
  numeric,
  useCapabilityControl,
  useMaterialCapability,
  useTheme,
  useThemeControl,
} from "@/theme";

type Transmission = "manual" | "matic" | "cvt" | "dct";

const TRANSMISSIONS: readonly { value: Transmission; label: string }[] = [
  { value: "manual", label: "Manual" },
  { value: "matic", label: "Automatic" },
  { value: "cvt", label: "CVT" },
  { value: "dct", label: "DCT" },
];

/**
 * The Home screen's sections, with data on them.
 *
 * SAMPLE DATA, and it never leaves this screen. The product rule is that
 * nothing is SEEDED — no invented figure reaches a real account or a real
 * screenshot of one — and this is the other thing entirely: a component
 * catalog rendering its components with something in them, alongside the
 * chips and buttons that have had sample labels since AM-15. The Home screen
 * itself renders server values or "—", and there is no path from this
 * constant to it.
 *
 * It earns a section because the populated layouts CANNOT BE SEEN ANY OTHER
 * WAY today: there is no form that records a service, so every live account
 * shows the empty state, and the row alignment, the long-money column, and
 * the overdue colouring would all ship unlooked-at. Delete the fixtures the
 * day a service can be saved from the app.
 */
const SAMPLE_VEHICLE: Vehicle = {
  id: "sample-vehicle",
  variant_id: null,
  brand_logo_domain: "honda.com",
  name: "Honda Civic RS",
  nickname: null,
  year: 2023,
  colour: "Hitam",
  mileage_km: 19_850,
  position: 0,
};

const SAMPLE_SUMMARY: VehicleSummary = {
  service_count: 12,
  total_cost: "18750000.00",
  cost_last_year: "3250000.00",
  last_service_date: "2026-05-10",
  odometer_km: 19_850,
  by_category: [],
  reminders: [
    {
      category: "brakes",
      due_on: "2026-08-02",
      days_remaining: -21,
      due_at_km: 20_000,
      km_remaining: -150,
      urgency: "overdue",
    },
    {
      category: "engine_oil",
      due_on: "2026-09-10",
      days_remaining: 18,
      due_at_km: 23_000,
      km_remaining: 3150,
      urgency: "soon",
    },
    {
      category: "tune_up",
      due_on: "2027-01-04",
      days_remaining: 134,
      due_at_km: 30_000,
      km_remaining: 10_150,
      urgency: "later",
    },
  ],
};

const SAMPLE_SERVICES: readonly ServiceRecord[] = [
  {
    id: "sample-1",
    vehicle_id: "sample-vehicle",
    service_date: "2026-05-18",
    mileage_km: 17_700,
    category: "engine_oil",
    parts_replaced: ["Oli Mesin", "Filter Oli"],
    garage_name: "Bengkel Jaya Motor",
    cost: "650000.00",
    notes: null,
  },
  {
    id: "sample-2",
    vehicle_id: "sample-vehicle",
    service_date: "2026-05-02",
    mileage_km: 17_100,
    category: "suspension",
    parts_replaced: ["Bridgestone Turanza"],
    garage_name: null,
    cost: "2450000.00",
    notes: null,
  },
  {
    id: "sample-3",
    vehicle_id: "sample-vehicle",
    service_date: "2026-04-30",
    mileage_km: null,
    category: "electrical",
    parts_replaced: [],
    garage_name: "Bengkel Listrik Sentosa",
    // A null cost is a real state and must not render as "Rp 0".
    cost: null,
    notes: "Getaran saat kecepatan tinggi",
  },
  {
    id: "sample-4",
    vehicle_id: "sample-vehicle",
    service_date: "2026-03-11",
    mileage_km: 15_400,
    category: "air_conditioning",
    parts_replaced: ["Freon", "Filter Kabin", "Evaporator"],
    garage_name: null,
    cost: "1200000.00",
    notes: null,
  },
];

/** How many photos this demo allows — the same cap a vehicle gallery will use. */
const UPLOAD_MAX = 6;

/**
 * The variants the SERVER produced, fetched back over the network.
 *
 * Every tile above renders a local file — the re-encoded JPEG sitting in this
 * device's cache — so a grid full of photos proves the picker works and says
 * nothing about what R2 actually serves. This strip is the other half: it
 * loads `md` by URL, which is the first and only moment anything verifies
 * that the worker's WebP decodes in an `<Image>` on a real device. Every
 * future consumer of `readyIds` depends on that and none of them would find
 * out here.
 *
 * Takes URLs, NOT the items. This first took `readonly UploadItem[]` and read
 * one field off it, which put a live presigned R2 write URL into a second
 * component's props: `machine.ts` clears `reserved` on `uploaded` but not on
 * `failed`, so an item that dies during the PUT carries that capability for
 * the rest of the screen's life, into React DevTools and into anything that
 * serialises props on a crash. `AmPhotoTile` and `AmPhotoErrors` both take
 * structural projections for exactly this reason and say so; this was written
 * a file away from both of them and did not. The URLs themselves are safe —
 * `Objects::public_url` over a public bucket, no signature — so passing them
 * is the whole fix.
 */
function ServedVariants({ urls }: { readonly urls: readonly string[] }) {
  const theme = useTheme();

  if (urls.length === 0) return null;

  return (
    <View style={{ gap: theme.space[2] }}>
      <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>
        Dari server (varian md)
      </Text>
      <View style={[styles.wrap, { gap: theme.space[3] }]}>
        {urls.map((url) => (
          <Image
            key={url}
            source={url}
            style={[styles.served, { borderRadius: theme.radius.sm }]}
            contentFit="cover"
            accessibilityLabel="Foto dari server"
          />
        ))}
      </View>
    </View>
  );
}

/**
 * The shared uploader, wired to the REAL API.
 *
 * Unlike the "Beranda — dengan data" section below it, nothing here is a
 * fixture: this picks a real photo, re-encodes it, checks it for location
 * metadata, PUTs it to Cloudflare, and polls until the worker says `ready`.
 * That section uses sample data because no live account can produce a service
 * record; nothing stops this one being genuine, so it is.
 *
 * It is also the only place AM-298's definition of done can be checked. A
 * photo carrying GPS EXIF must either upload clean or be refused by name —
 * and the refusal is the interesting half, because a scanner that returned
 * "clean" for everything would pass the happy path and fail nothing.
 *
 * This is the grid AM-119 will build for real. The three pieces it composes —
 * tile, picker, and the failure list — are the whole of AM-297's "berperilaku
 * identik": profile avatars and service invoices get the same behaviour by
 * calling the same hook, laid out however their screen needs.
 */
function UploadDemo() {
  const theme = useTheme();
  const upload = useMediaUpload({ max: UPLOAD_MAX });

  // Both components number from the SAME array in the SAME order, which is the
  // contract their docblocks name — the tile takes `index` and adds one, this
  // adds one here. Deriving them from two different arrays is how a list ends
  // up calling a photo "Foto 2" while its tile says "Foto 3".
  const failures: readonly PhotoFailure[] = upload.items
    .map((item, at) => ({ item, number: at + 1 }))
    .filter(({ item }) => item.status.step === "failed")
    .map(({ item, number }) => ({
      key: item.key,
      number,
      reason: item.status.step === "failed" ? item.status.reason : "",
    }));

  const full = upload.items.length >= UPLOAD_MAX;

  return (
    <View style={{ gap: theme.space[4] }}>
      <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>
        Unggahan sungguhan ke API — bukan data contoh.
      </Text>

      <View style={[styles.wrap, { gap: theme.space[3] }]}>
        {upload.items.map((item, at) => (
          <AmPhotoTile
            key={item.key}
            photoKey={item.key}
            preparedUri={item.preparedUri}
            sourceUri={item.sourceUri}
            status={item.status}
            index={at}
            onRetry={upload.retry}
            onRemove={upload.remove}
          />
        ))}
        <AmPhotoPicker
          onPick={(source) => void upload.add(source)}
          disabled={full}
          disabledReason={full ? `Sudah mencapai batas ${UPLOAD_MAX} foto.` : undefined}
        />
      </View>

      <AmPhotoErrors failures={failures} />

      <ServedVariants
        urls={upload.items.flatMap((item) =>
          item.status.step === "ready"
            ? item.status.variants.filter((v) => v.name === "md").map((v) => v.url)
            : [],
        )}
      />

      {upload.permissionMessage === null ? null : (
        <View style={{ gap: theme.space[2] }}>
          <Text style={[theme.type.caption, { color: theme.color.semanticText.warning }]}>
            {upload.permissionMessage}
          </Text>
          <AmButton label="Buka Pengaturan" variant="secondary" onPress={upload.openSettings} />
        </View>
      )}

      <Text style={[theme.type.micro, { color: theme.color.textTertiary }]}>
        {upload.busy ? "Sedang berjalan…" : `Siap dipasang: ${upload.readyIds.length}`}
      </Text>
    </View>
  );
}

function Section({
  title,
  children,
}: {
  readonly title: string;
  readonly children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.space[3] }}>
      <Text style={[theme.type.h3, { color: theme.color.textPrimary }]}>{title}</Text>
      {children}
    </View>
  );
}

export default function Catalog() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { resolved, setScheme } = useThemeControl();
  const { forceTint, setForceTint } = useCapabilityControl();
  const capability = useMaterialCapability();
  const toast = useToast();

  const [text, setText] = useState("");
  const [transmission, setTransmission] = useState<Transmission | null>(null);
  const [chip, setChip] = useState<string>("Daily");

  // The Material section's sample labels go through useMaterialTextColor
  // rather than theme.color.textPrimary/Secondary/Tertiary directly — the
  // only place in this screen that exercises the __DEV__ guard which throws
  // when a text role sits on a material that cannot carry it (Task 4 review,
  // ledger H1).
  const chromePrimary = useMaterialTextColor("chrome", "primary");
  const surfacePrimary = useMaterialTextColor("surface", "primary");
  const surfaceSecondary = useMaterialTextColor("surface", "secondary");
  const workingPrimary = useMaterialTextColor("working", "primary");
  const workingSecondary = useMaterialTextColor("working", "secondary");
  const workingTertiary = useMaterialTextColor("working", "tertiary");

  // The contrast contract, computed live against the tokens actually loaded.
  // Task 1's test asserts the same pairs in CI; showing them here is what
  // makes AM-15 AC2 checkable by eye on a real device.
  const pairs: readonly { label: string; fg: string; bg: string }[] = [
    { label: "primary / working", fg: theme.color.textPrimary, bg: theme.material.working.solid },
    {
      label: "secondary / working",
      fg: theme.color.textSecondary,
      bg: theme.material.working.solid,
    },
    { label: "tertiary / working", fg: theme.color.textTertiary, bg: theme.material.working.solid },
    { label: "primary / surface", fg: theme.color.textPrimary, bg: theme.material.surface.solid },
    {
      label: "secondary / surface",
      fg: theme.color.textSecondary,
      bg: theme.material.surface.solid,
    },
    { label: "primary / chrome", fg: theme.color.textPrimary, bg: theme.material.chrome.solid },
    { label: "onAccent / accent", fg: theme.color.onAccent, bg: theme.color.accent },
  ];

  return (
    <ScrollView
      contentContainerStyle={{
        padding: theme.pagePadding,
        paddingTop: insets.top + theme.space[4],
        paddingBottom: insets.bottom + theme.space[10],
        gap: theme.space[8],
      }}
    >
      <Section title="Katalog Komponen">
        <AmCard role="working">
          <View style={{ gap: theme.space[3] }}>
            <View style={styles.row}>
              <Text style={[theme.type.body, { color: theme.color.textPrimary }]}>Tema gelap</Text>
              <Switch
                accessibilityLabel="Tema gelap"
                value={resolved === "dark"}
                onValueChange={(on) => setScheme(on ? "dark" : "light")}
              />
            </View>
            <View style={styles.row}>
              <Text style={[theme.type.body, { color: theme.color.textPrimary }]}>
                Paksa tanpa blur
              </Text>
              <Switch
                accessibilityLabel="Paksa tanpa blur"
                value={forceTint}
                onValueChange={setForceTint}
              />
            </View>
            <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>
              Material aktif: {capability}
            </Text>
          </View>
        </AmCard>
      </Section>

      <Section title="Material">
        <AmMaterial role="chrome" style={{ padding: theme.space[4] }}>
          <Text style={[theme.type.label, { color: chromePrimary }]}>
            chrome — hanya teks primer
          </Text>
        </AmMaterial>
        <AmMaterial role="surface" style={{ padding: theme.space[4], gap: theme.space[2] }}>
          <Text style={[theme.type.body, { color: surfacePrimary }]}>surface — primer</Text>
          <Text style={[theme.type.body, { color: surfaceSecondary }]}>surface — sekunder</Text>
        </AmMaterial>
        <AmMaterial role="working" style={{ padding: theme.space[4], gap: theme.space[2] }}>
          <Text style={[theme.type.body, { color: workingPrimary }]}>working — primer</Text>
          <Text style={[theme.type.body, { color: workingSecondary }]}>working — sekunder</Text>
          <Text style={[theme.type.body, { color: workingTertiary }]}>working — tersier</Text>
        </AmMaterial>
      </Section>

      <Section title="Kontras">
        <AmCard role="working">
          <View style={{ gap: theme.space[2] }}>
            {pairs.map((pair) => {
              const ratio = contrastRatio(pair.fg, pair.bg);
              return (
                <View key={pair.label} style={styles.row}>
                  <Text style={[theme.type.caption, { color: theme.color.textSecondary }]}>
                    {pair.label}
                  </Text>
                  <Text
                    style={[
                      theme.type.caption,
                      numeric,
                      {
                        color:
                          ratio >= 4.5
                            ? theme.color.semanticText.success
                            : theme.color.semanticText.danger,
                      },
                    ]}
                  >
                    {ratio.toFixed(2)}:1
                  </Text>
                </View>
              );
            })}
          </View>
        </AmCard>
      </Section>

      <Section title="Tipografi">
        <AmCard role="working">
          <View style={{ gap: theme.space[2] }}>
            <Text style={[theme.type.display, { color: theme.color.textPrimary }]}>Display</Text>
            <Text style={[theme.type.h1, { color: theme.color.textPrimary }]}>H1</Text>
            <Text style={[theme.type.h2, { color: theme.color.textPrimary }]}>H2</Text>
            <Text style={[theme.type.h3, { color: theme.color.textPrimary }]}>H3</Text>
            <Text style={[theme.type.title, { color: theme.color.textPrimary }]}>Title</Text>
            <Text style={[theme.type["body-lg"], { color: theme.color.textPrimary }]}>
              Body Large
            </Text>
            <Text style={[theme.type.body, { color: theme.color.textSecondary }]}>Body</Text>
            <Text style={[theme.type.label, { color: theme.color.textSecondary }]}>Label</Text>
            <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>Caption</Text>
            <Text style={[theme.type.micro, { color: theme.color.textTertiary }]}>Micro</Text>
            <Text style={[theme.type.title, numeric, { color: theme.color.textPrimary }]}>
              18×8.5 ET40
            </Text>
            <Text style={[theme.type.title, numeric, { color: theme.color.textPrimary }]}>
              225/40 R18
            </Text>
            <Text style={[theme.type.title, numeric, { color: theme.color.textPrimary }]}>
              146,120 KM
            </Text>
            <Text style={[theme.type.title, numeric, { color: theme.color.textPrimary }]}>
              Rp 14.500.000
            </Text>
          </View>
        </AmCard>
      </Section>

      <Section title="Tombol">
        <View style={{ gap: theme.space[3] }}>
          <AmButton label="Primary" onPress={() => toast({ message: "Primary ditekan" })} />
          <AmButton
            label="Accent"
            variant="accent"
            onPress={() => toast({ message: "Tersimpan", tone: "success" })}
          />
          <AmButton label="Secondary" variant="secondary" onPress={() => {}} />
          <AmButton label="Ghost" variant="ghost" onPress={() => {}} />
          <AmButton
            label="Destructive"
            variant="destructive"
            onPress={() => toast({ message: "Dihapus", tone: "danger" })}
          />
          <AmButton label="Disabled" disabled onPress={() => {}} />
          <AmButton label="Loading" loading onPress={() => {}} />
          <AmButton label="Small" size="sm" onPress={() => {}} />
          <AmButton label="Large" size="lg" onPress={() => {}} />
        </View>
      </Section>

      <Section title="Masukan">
        <AmTextField
          label="Plat nomor"
          value={text}
          onChangeText={setText}
          placeholder="B 1234 XYZ"
        />
        <AmTextField
          label="Dengan petunjuk"
          value=""
          onChangeText={() => {}}
          hint="Isi sesuai STNK"
        />
        <AmTextField
          label="Dengan kesalahan"
          value="B"
          onChangeText={() => {}}
          error="Plat nomor belum lengkap"
        />
        <AmTextField label="Nonaktif" value="Tidak bisa diubah" onChangeText={() => {}} disabled />
        <AmSelect
          label="Transmisi"
          value={transmission}
          options={TRANSMISSIONS}
          onChange={setTransmission}
        />
      </Section>

      <Section title="Tampilan">
        <AmCard role="surface">
          <Text style={[theme.type.body, { color: theme.color.textPrimary }]}>Kartu surface</Text>
        </AmCard>
        <AmCard role="working">
          <Text style={[theme.type.body, { color: theme.color.textPrimary }]}>Kartu working</Text>
        </AmCard>
        <View style={[styles.wrap, { gap: theme.space[2] }]}>
          {["Daily", "Track", "Stance", "Touring", "Show"].map((label) => (
            <AmChip
              key={label}
              label={label}
              selected={chip === label}
              onPress={() => setChip(label)}
            />
          ))}
        </View>
        <View style={[styles.wrap, { gap: theme.space[2] }]}>
          <AmBadge label="Verified" tone="success" icon="✓" />
          <AmBadge label="Perlu dicek" tone="warning" icon="!" />
          <AmBadge label="Tidak cocok" tone="danger" icon="×" />
          <AmBadge label="Informasi" tone="info" icon="i" />
          <AmBadge label="Netral" />
        </View>
        <View style={[styles.wrap, { gap: theme.space[2] }]}>
          <AmAvatar name="Oksa Satya" />
          <AmAvatar name="Budi" size={56} />
        </View>
      </Section>

      <Section title="Unggah foto">
        {/*
          __DEV__ ONLY, and that is not caution for its own sake. Every other
          section on this screen renders fixtures; this one mints real media
          rows against the signed-in account's MEDIA_PER_USER quota and PUTs
          real photographs to Cloudflare. `/catalog` is a plain route with no
          gate anywhere above it, so in a shipped build anyone who reached it
          could spend their own quota on a component demo. Found by Task 9's
          review.
        */}
        {__DEV__ ? <UploadDemo /> : null}
      </Section>

      <Section title="Beranda — dengan data">
        <View style={styles.row}>
          <Text style={[theme.type.caption, { color: theme.color.textTertiary }]}>
            Data contoh, hanya di layar ini
          </Text>
          <ServiceAlerts reminders={SAMPLE_SUMMARY.reminders} vehicleName={SAMPLE_VEHICLE.name} />
        </View>
        <VehicleHeroCard
          vehicle={SAMPLE_VEHICLE}
          summary={SAMPLE_SUMMARY}
          onSwitch={() => toast({ message: "Ganti mobil aktif" })}
        />
        <HomeSummary summary={SAMPLE_SUMMARY} latestService={SAMPLE_SERVICES[0]} loading={false} />
        <HomeActivity
          records={SAMPLE_SERVICES}
          loading={false}
          error={null}
          onRetry={() => toast({ message: "Mencoba lagi", tone: "info" })}
          onSeeAll={() => toast({ message: "Lihat semua aktivitas" })}
        />
      </Section>

      <Section title="Keadaan">
        <AmCard role="working">
          <View style={{ gap: theme.space[2] }}>
            <AmSkeleton height={20} width="60%" />
            <AmSkeleton height={14} />
            <AmSkeleton height={14} width="80%" />
          </View>
        </AmCard>
        <AmCard role="working">
          <AmEmptyState
            title="Belum ada modifikasi"
            body="Mulai bangun garasi digital kamu."
            actionLabel="Tambah modifikasi pertama"
            onAction={() => toast({ message: "Aksi empty state" })}
          />
        </AmCard>
        <AmCard role="working">
          <AmErrorState
            title="Garasi gagal dimuat"
            body="Data kamu aman. Coba beberapa saat lagi."
            onRetry={() => toast({ message: "Mencoba lagi", tone: "info" })}
          />
        </AmCard>
        <AmButton
          label="Tampilkan toast"
          variant="secondary"
          onPress={() => toast({ message: "Contoh pemberitahuan" })}
        />
      </Section>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  wrap: { flexDirection: "row", flexWrap: "wrap" },
  served: { width: 96, height: 96 },
});
