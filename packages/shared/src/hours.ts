/**
 * Parses an "HH:MM-HH:MM" window and checks whether `now` (evaluated in IST, Asia/Kolkata)
 * falls inside it. Properly handles overnight windows that cross midnight such as "18:00-02:00".
 */
export function getIstMinutesSinceMidnight(now: Date = new Date()): number {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const hourPart = parts.find((p) => p.type === "hour")?.value ?? "0";
  const minutePart = parts.find((p) => p.type === "minute")?.value ?? "0";
  const hour = Number(hourPart) % 24;
  const minute = Number(minutePart);
  return hour * 60 + minute;
}

function parseTimeToMinutes(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function isWithinOpenHours(openHours: string, now: Date = new Date()): boolean {
  const [startStr, endStr] = openHours.split("-");
  if (!startStr || !endStr) return true;
  const start = parseTimeToMinutes(startStr);
  const end = parseTimeToMinutes(endStr);
  if (start === null || end === null) return true;
  if (start === end) return true;

  const current = getIstMinutesSinceMidnight(now);
  if (start < end) {
    // Normal same-day window, e.g. 10:00-23:00
    return current >= start && current < end;
  }
  // Overnight window crossing midnight, e.g. 18:00-02:00
  return current >= start || current < end;
}

