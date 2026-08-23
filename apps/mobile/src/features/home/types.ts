/**
 * `GET /vehicles/{id}/summary` and `GET /vehicles/{id}/services`, on the wire.
 *
 * Hand-written against `SummaryResponse`, `ReminderResponse`,
 * `CategoryCostResponse` and `ServiceResponse` in
 * apps/api/crates/runtime/src/adapter/http/{summary,services}.rs. None of
 * those structs carries `#[serde(rename_all)]` at the struct level, so every
 * key is the Rust field name unchanged — snake_case. `ServiceCategory` DOES
 * carry `#[serde(rename_all = "snake_case")]`, which is why the union below
 * is snake_case too.
 *
 * `packages/api-types` does not exist yet; when it does, this file is part of
 * what it replaces — alongside features/garage/types.ts, which mirrors the
 * list endpoint for the same reason.
 */

/** The service taxonomy, mirrored from the Postgres enum. */
export type ServiceCategory =
  | "engine_oil"
  | "transmission_oil"
  | "brakes"
  | "suspension"
  | "tune_up"
  | "air_conditioning"
  | "electrical"
  | "bodywork"
  | "other";

/** How close a reminder is. The server decides this, never the client. */
export type ReminderUrgency = "overdue" | "soon" | "later";

export interface Reminder {
  readonly category: ServiceCategory;
  /** ISO `YYYY-MM-DD`. */
  readonly due_on: string;
  /** Negative when the date has passed. */
  readonly days_remaining: number;
  readonly due_at_km: number | null;
  /** Negative when the odometer is already past the interval. */
  readonly km_remaining: number | null;
  readonly urgency: ReminderUrgency;
}

export interface CategoryCost {
  readonly category: ServiceCategory;
  readonly service_count: number;
  readonly total_cost: string | null;
}

export interface VehicleSummary {
  readonly service_count: number;
  /** A decimal string — money, never a JSON number. */
  readonly total_cost: string | null;
  /** Spent in the last twelve months. */
  readonly cost_last_year: string | null;
  /** ISO `YYYY-MM-DD`. Absent (not null) when there is no service history. */
  readonly last_service_date?: string;
  /** The highest reading ever recorded — what the distance reminders measure against. */
  readonly odometer_km: number | null;
  readonly by_category: readonly CategoryCost[];
  readonly reminders: readonly Reminder[];
}

export interface ServiceRecord {
  readonly id: string;
  readonly vehicle_id: string;
  /** ISO `YYYY-MM-DD`. */
  readonly service_date: string;
  readonly mileage_km: number | null;
  readonly category: ServiceCategory;
  readonly parts_replaced: readonly string[];
  readonly garage_name: string | null;
  readonly cost: string | null;
  readonly notes: string | null;
}

/**
 * A cursor page. `next_cursor` is ABSENT on the last page rather than null —
 * the server skips the field when there is nothing after it.
 */
export interface Page<T> {
  readonly items: readonly T[];
  readonly next_cursor?: string;
}
