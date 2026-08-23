import { formatKilometreValue } from "@/features/garage/format";

import type { Reminder } from "./types";

/**
 * Service reminders, turned into the one line a person reads.
 *
 * Pure and free of anything React Native, for the same reason
 * `features/shell/addActions.ts` is: this is the part of the Home screen
 * worth a test, and `bun test` cannot render a component. Every rule here —
 * which reminder wins, whether it reads in kilometres or in days, what
 * "overdue" says — is decided in this file and nowhere else.
 *
 * Nothing here invents a number. `urgency`, `days_remaining`, and
 * `km_remaining` all come from the server (garage::policy), which owns the
 * intervals; this file only chooses which of them to show.
 */

/** A reminder that needs attention: overdue, or due soon. */
export function isAlert(reminder: Reminder): boolean {
  return reminder.urgency !== "later";
}

/** The reminders worth a badge, most urgent first. */
export function alerts(reminders: readonly Reminder[]): Reminder[] {
  return reminders.filter(isAlert).sort(byUrgency);
}

/**
 * The one reminder the hero card shows.
 *
 * Sorted by `days_remaining` ascending, so the MOST overdue wins over the
 * merely overdue, and an overdue one always wins over an upcoming one.
 * Distance is deliberately not part of the ordering: a reminder can be past
 * its date and short of its interval at the same time, and mixing the two
 * units into one comparison invents a ranking neither field supports.
 */
export function nextReminder(reminders: readonly Reminder[]): Reminder | null {
  return [...reminders].sort(byUrgency)[0] ?? null;
}

function byUrgency(a: Reminder, b: Reminder): number {
  return a.days_remaining - b.days_remaining;
}

/**
 * "3.150 km lagi", "12 hari lagi", "Terlambat 8 hari".
 *
 * Distance is preferred over days when the server sent one, because a service
 * interval is how a car is actually tracked and it is the figure an owner
 * checks against the odometer they can see. Days are the fallback, and the
 * only unit an overdue reminder uses when the distance does not say so
 * itself.
 */
export function reminderCountdown(reminder: Reminder): string {
  if (reminder.urgency === "overdue") return overdueText(reminder);

  const { km_remaining: km, days_remaining: days } = reminder;
  if (km !== null && km >= 0) return `${formatKilometreValue(km)} km lagi`;
  if (days === 0) return "Jatuh tempo hari ini";
  if (days > 0) return `${days} hari lagi`;
  // days < 0 with urgency "soon"/"later" is a server contradiction rather
  // than a state to render a number for. Say the honest thing instead of
  // computing "-3 hari lagi".
  return "Jatuh tempo";
}

/**
 * Split out so `reminderCountdown` stays inside Sonar's S3776 budget, and
 * because "how late is it" is genuinely a different question from "how far
 * away is it".
 */
function overdueText(reminder: Reminder): string {
  const { km_remaining: km, days_remaining: days } = reminder;
  if (km !== null && km < 0) return `Lewat ${formatKilometreValue(-km)} km`;
  if (days < 0) return `Terlambat ${-days} hari`;
  return "Sudah jatuh tempo";
}
