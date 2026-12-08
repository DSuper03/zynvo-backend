const IST_OFFSET_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function isCalendarDate(value: unknown): value is string {
  return typeof value === "string" && DATE_ONLY.test(value.trim());
}

/** Calendar-only dates are in India time. An end boundary is exclusive. */
export function eventTime(value: string | Date | null | undefined, boundary: "start" | "end"): number | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  const text = value?.trim();
  if (!text) return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(text);
  if (!match) return null;
  const [, date, clock, zone] = match;
  const midnight = Date.parse(date + "T00:00:00Z");
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null;
  if (!clock) return midnight - IST_OFFSET_MS + (boundary === "end" ? DAY_MS : 0);
  const parsed = Date.parse(date + "T" + clock + (zone ?? "+05:30"));
  return Number.isFinite(parsed) ? parsed : null;
}

export function registrationTimingError(
  event: { startDate?: string | null; endDate?: string | null; applicationStartDate?: string | null; applicationEndDate?: string | null; applicationStatus?: string | null },
  now = Date.now(),
): string | null {
  const eventEnd = eventTime(event.endDate, "end");
  if (eventEnd !== null && now >= eventEnd) return "This event has ended";
  const eventStart = eventTime(event.startDate, "start");
  if (eventStart !== null && now >= eventStart) return "Registration is closed for this event";
  const deadline = eventTime(event.applicationEndDate, "end");
  if ((event.applicationStatus && event.applicationStatus.toLowerCase() !== "open") ||
      (deadline !== null && now >= deadline)) return "Registration is closed for this event";
  const opens = eventTime(event.applicationStartDate, "start");
  if (opens !== null && now < opens) return "Registration has not opened yet";
  return null;
}

export function validateEventDates(
  fields: { eventStartDate?: unknown; eventEndDate?: unknown; applicationStartDate?: unknown; applicationEndDate?: unknown },
  now = Date.now(),
) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const parse = (value: unknown, boundary: "start" | "end", label: string) => {
    if (value === undefined || value === null || value === "") return null;
    const time = typeof value === "string" ? eventTime(value, boundary) : null;
    if (time === null) errors.push(`${label} must be a valid date`);
    return time;
  };

  const start = parse(fields.eventStartDate, "start", "Event start date");
  const end = parse(fields.eventEndDate, "end", "Event end date");
  const opens = parse(fields.applicationStartDate, "start", "Application start date");
  const deadline = parse(fields.applicationEndDate, "end", "Application end date");

  if (start !== null && end !== null && start >= end) {
    errors.push("Event start date must be before event end date");
  }
  const startWarningAt = isCalendarDate(fields.eventStartDate) && start !== null ? start + DAY_MS : start;
  if (startWarningAt !== null && now >= startWarningAt) warnings.push("Event start date is in the past");
  if (opens !== null && deadline !== null && opens >= deadline) {
    errors.push("Application start date must be before application end date");
  }
  if (deadline !== null && now >= deadline) warnings.push("Application end date is in the past");
  if (opens !== null && start !== null && opens >= start) {
    warnings.push("Application start date is on or after event start date");
  }
  const sameCalendarDay = start !== null && deadline === start + DAY_MS &&
    isCalendarDate(fields.eventStartDate) && isCalendarDate(fields.applicationEndDate);
  if (deadline !== null && start !== null && deadline > start && !sameCalendarDay) {
    warnings.push("Application end date is after event start date");
  }

  return { start, end, errors, warnings };
}
