/// <reference types="bun-types" />
/**
 * The reminder rules in `features/home/reminders.ts`.
 *
 * Why this exists: the hero card shows exactly ONE reminder and the header
 * badge counts a subset of them, so two silent failures are possible and
 * neither is visible in a screenshot — picking the wrong reminder out of
 * several, and rendering an overdue one as a positive countdown. Both would
 * tell somebody their brakes are fine.
 *
 * Nothing is mocked. `reminders.ts` imports only `garage/format.ts`, which is
 * pure string work — the same reason `onboarding-cascade.test.ts` can import
 * `cascade.ts` while `draft.ts` (which reaches `react-native-mmkv` at module
 * load) cannot be imported by a test at all.
 *
 * NOT covered here, stated rather than implied: the components. `bun test`
 * cannot render one, so the colour a tone maps to and the layout of the strip
 * are verified by opening the screen, not by this file.
 */
import { expect, test } from "bun:test";

import { alerts, isAlert, nextReminder, reminderCountdown } from "@/features/home/reminders";
import type { Reminder, ReminderUrgency } from "@/features/home/types";

function reminder(urgency: ReminderUrgency, days: number, km: number | null = null): Reminder {
  return {
    category: "engine_oil",
    due_on: "2026-09-01",
    days_remaining: days,
    due_at_km: km === null ? null : 20_000,
    km_remaining: km,
    urgency,
  };
}

test("isAlert covers overdue and soon, never later", () => {
  expect(isAlert(reminder("overdue", -3))).toBe(true);
  expect(isAlert(reminder("soon", 5))).toBe(true);
  expect(isAlert(reminder("later", 90))).toBe(false);
});

test("alerts drops 'later' and orders the most overdue first", () => {
  const result = alerts([reminder("soon", 5), reminder("later", 90), reminder("overdue", -40)]);
  expect(result.map((r) => r.days_remaining)).toEqual([-40, 5]);
});

test("nextReminder prefers overdue over upcoming, and the worst overdue of several", () => {
  expect(nextReminder([reminder("soon", 2), reminder("overdue", -1)])?.days_remaining).toBe(-1);
  expect(nextReminder([reminder("overdue", -1), reminder("overdue", -200)])?.days_remaining).toBe(
    -200,
  );
});

test("nextReminder does not mutate the caller's array", () => {
  const input = [reminder("soon", 30), reminder("overdue", -5)];
  nextReminder(input);
  // The screen passes `summary.reminders` straight in. A sort in place would
  // reorder react-query's cached object for every other reader of it.
  expect(input.map((r) => r.days_remaining)).toEqual([30, -5]);
});

test("nextReminder on an empty list is null, not undefined", () => {
  expect(nextReminder([])).toBeNull();
});

test("an upcoming reminder reads in kilometres when the server sent them", () => {
  expect(reminderCountdown(reminder("soon", 30, 3150))).toBe("3.150 km lagi");
});

test("an upcoming reminder falls back to days when there is no distance", () => {
  expect(reminderCountdown(reminder("soon", 12))).toBe("12 hari lagi");
  expect(reminderCountdown(reminder("soon", 0))).toBe("Jatuh tempo hari ini");
});

test("zero kilometres remaining is a real reading, not a missing one", () => {
  // `km === 0` is falsy. A truthiness check here would have skipped straight
  // to the day count on the one reminder that is exactly at its interval.
  expect(reminderCountdown(reminder("soon", 4, 0))).toBe("0 km lagi");
});

test("an overdue reminder never renders a positive countdown", () => {
  expect(reminderCountdown(reminder("overdue", -8))).toBe("Terlambat 8 hari");
  expect(reminderCountdown(reminder("overdue", -8, -420))).toBe("Lewat 420 km");
});

test("an overdue reminder still due today says so rather than 'Terlambat 0 hari'", () => {
  expect(reminderCountdown(reminder("overdue", 0))).toBe("Sudah jatuh tempo");
});

test("a non-overdue reminder with a negative day count is not rendered as a number", () => {
  // A server contradiction — urgency says upcoming, the date says past. The
  // rule is to say the honest thing, never to print "-3 hari lagi".
  expect(reminderCountdown(reminder("soon", -3))).toBe("Jatuh tempo");
});
