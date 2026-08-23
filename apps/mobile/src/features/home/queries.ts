import { useQuery } from "@tanstack/react-query";

import { apiRequest, type ApiError } from "@/shared";

import type { Page, ServiceRecord, VehicleSummary } from "./types";

/**
 * How many activity rows the Home screen asks for.
 *
 * Four, because the section shows four. Fetching the endpoint's default of
 * twenty and slicing would pull sixteen records nobody renders, on every
 * focus, over a phone connection.
 */
export const RECENT_SERVICE_LIMIT = 4;

/** Exported so a later service mutation can invalidate exactly one car. */
export function vehicleSummaryQueryKey(vehicleId: string | null) {
  return ["vehicle-summary", vehicleId] as const;
}

export function recentServicesQueryKey(vehicleId: string | null) {
  return ["vehicle-services", vehicleId, RECENT_SERVICE_LIMIT] as const;
}

/**
 * The active car's cost rollup, odometer, and service reminders.
 *
 * A SECOND request beside `useVehicles`, deliberately. The list endpoint
 * already carries a cut-down summary per car — counts and a total — and the
 * Home screen needs three things it does not have: `cost_last_year`,
 * `odometer_km`, and the reminders themselves rather than a count of them.
 * Widening the list response would send all of that for every car in the
 * garage so one car could use it.
 *
 * `enabled` rather than a conditional hook: the id is null on first paint,
 * while the vehicle list is still in flight, and a hook cannot be skipped.
 * The `?? ""` in the path never executes while the query is disabled.
 */
export function useVehicleSummary(vehicleId: string | null) {
  return useQuery<VehicleSummary, ApiError>({
    queryKey: vehicleSummaryQueryKey(vehicleId),
    queryFn: ({ signal }) =>
      apiRequest<VehicleSummary>(`/vehicles/${encodeURIComponent(vehicleId ?? "")}/summary`, {
        signal,
      }),
    enabled: vehicleId !== null,
  });
}

/**
 * The newest service records for the active car, newest first.
 *
 * The server sorts `service_date DESC, id DESC` (service_repo.rs), so the
 * first item is the latest service — which is also what the "Servis Terakhir"
 * summary card measures distance from. Nothing here re-sorts; a client that
 * re-derives an order the server already guarantees is a second source of
 * truth for it.
 */
export function useRecentServices(vehicleId: string | null) {
  return useQuery<Page<ServiceRecord>, ApiError>({
    queryKey: recentServicesQueryKey(vehicleId),
    queryFn: ({ signal }) =>
      apiRequest<Page<ServiceRecord>>(
        `/vehicles/${encodeURIComponent(vehicleId ?? "")}/services?limit=${RECENT_SERVICE_LIMIT}`,
        { signal },
      ),
    enabled: vehicleId !== null,
  });
}
