/// <reference types="bun-types" />
/**
 * The activity-row rules in `features/home/activity.ts`.
 *
 * Two things worth a net. The category tables must stay exhaustive — a
 * category added to the API and forgotten here would render `undefined` as a
 * service name on the Home screen — and `kmSinceService` must refuse to
 * produce a number from a missing or contradictory reading, because "2.150 km
 * sejak servis" is the kind of figure an owner acts on.
 *
 * `activity.ts` imports Ionicons TYPE-ONLY, which is what lets `bun test`
 * import it; the same trick `features/shell/addActions.ts` uses.
 */
import { expect, test } from "bun:test";

import {
  activityDetail,
  CATEGORY_ICON,
  CATEGORY_LABEL,
  kmSinceService,
} from "@/features/home/activity";
import type { ServiceCategory, ServiceRecord } from "@/features/home/types";

/** Every value the Postgres `service_category` enum can send. */
const CATEGORIES: readonly ServiceCategory[] = [
  "engine_oil",
  "transmission_oil",
  "brakes",
  "suspension",
  "tune_up",
  "air_conditioning",
  "electrical",
  "bodywork",
  "other",
];

function record(over: Partial<ServiceRecord> = {}): ServiceRecord {
  return {
    id: "svc-1",
    vehicle_id: "veh-1",
    service_date: "2026-05-18",
    mileage_km: 17_700,
    category: "engine_oil",
    parts_replaced: [],
    garage_name: null,
    cost: "150000.00",
    notes: null,
    ...over,
  };
}

test("every wire category has a label and an icon", () => {
  for (const category of CATEGORIES) {
    expect(CATEGORY_LABEL[category]).toBeString();
    expect(CATEGORY_LABEL[category].length).toBeGreaterThan(0);
    expect(CATEGORY_ICON[category]).toBeString();
  }
});

test("the tables carry no keys the API cannot send", () => {
  // Guards the other direction: a label left behind after a category is
  // removed from the API is dead copy nobody will notice.
  expect(Object.keys(CATEGORY_LABEL).sort()).toEqual([...CATEGORIES].sort());
  expect(Object.keys(CATEGORY_ICON).sort()).toEqual([...CATEGORIES].sort());
});

test("the detail line prefers the parts over the workshop", () => {
  expect(
    activityDetail(record({ parts_replaced: ["Oli", "Filter Oli"], garage_name: "Bengkel Jaya" })),
  ).toBe("Oli, Filter Oli");
});

test("the detail line falls back to the workshop, then to nothing", () => {
  expect(activityDetail(record({ garage_name: "Bengkel Jaya" }))).toBe("Bengkel Jaya");
  expect(activityDetail(record())).toBeNull();
});

test("distance since the last service needs both readings", () => {
  expect(kmSinceService(19_850, 17_700)).toBe(2150);
  expect(kmSinceService(null, 17_700)).toBeNull();
  expect(kmSinceService(19_850, null)).toBeNull();
  // `odometer_km` is absent, not null, on a summary with no rollup.
  expect(kmSinceService(undefined, 17_700)).toBeNull();
});

test("a service reading above the odometer yields no number at all", () => {
  // A data problem, not a negative distance. "-400 km sejak servis" is not
  // the way to report one.
  expect(kmSinceService(17_300, 17_700)).toBeNull();
});

test("a service recorded at the current odometer is zero, not missing", () => {
  // Zero is falsy, and the card treats null as "no data" — so the difference
  // between "serviced at this exact reading" and "never serviced" has to
  // survive the return type.
  expect(kmSinceService(19_850, 19_850)).toBe(0);
});
