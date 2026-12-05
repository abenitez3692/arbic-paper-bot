// New York (ET) calendar helpers. DST is handled by Intl, not by hand.

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  weekday: "short",
  hourCycle: "h23",
});

export interface EtParts {
  date: string; // YYYY-MM-DD in New York
  minutes: number; // minutes after midnight, New York
  weekday: number; // 0 = Sunday
}

const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function et(t: number): EtParts {
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(t))) p[part.type] = part.value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    minutes: Number(p.hour) * 60 + Number(p.minute),
    weekday: WD[p.weekday ?? "Sun"] ?? 0,
  };
}

export const REG_OPEN = 9 * 60 + 30;
export const REG_CLOSE = 16 * 60;
/** 23/5 stock trading (from Sunday Dec 6, 2026): the day session ends at 8:00 PM and the overnight session opens at 9:00 PM New York. */
export const EXT_CLOSE = 20 * 60;
export const EXT_OPEN = 21 * 60;

/** True while US stocks can trade on the 23/5 schedule: Sunday 9 PM to Friday 8 PM New York, paused 8 to 9 PM Monday to Thursday. */
export function inStockSession(t: number): boolean {
  const p = et(t);
  if (p.weekday === 6) return false;
  if (p.weekday === 0) return p.minutes >= EXT_OPEN;
  if (p.weekday === 5) return p.minutes < EXT_CLOSE;
  return p.minutes < EXT_CLOSE || p.minutes >= EXT_OPEN;
}

/** True during the regular US stock session (9:30 to 16:00 ET, Monday to Friday). Holidays are caught by bar freshness. */
export function inRegularSession(t: number): boolean {
  const p = et(t);
  return p.weekday >= 1 && p.weekday <= 5 && p.minutes >= REG_OPEN && p.minutes < REG_CLOSE;
}

/** Stock session key: the New York date. Crypto session key: the UTC date (standard crypto daily VWAP anchor). */
export const stockSessionKey = (t: number): string => et(t + 4 * 3_600_000).date; // overnight trades from 8 PM count toward the next trading day
export const cryptoSessionKey = (t: number): string => new Date(t).toISOString().slice(0, 10);

/** Calendar key for daily recaps and daily loss limits: the New York date. */
export const dayKey = (t: number): string => et(t).date;

/** ISO week key (Monday-start) in New York time, e.g. 2026-W49. */
export function weekKey(t: number): string {
  const d = et(t).date;
  const [y, m, day] = d.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, day));
  const dow = (date.getUTCDay() + 6) % 7; // Monday = 0
  date.setUTCDate(date.getUTCDate() - dow + 3); // Thursday of this week
  const firstThu = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((date.getTime() - firstThu.getTime()) / 86400000 - 3 + ((firstThu.getUTCDay() + 6) % 7)) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
