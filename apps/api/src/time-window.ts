import { ApiError } from './http-input.js';

type ParsedUtcDateTime = { value: string; epochSeconds: number; fraction: string };

export function utcDateTime(value: unknown): ParsedUtcDateTime {
  if (typeof value !== 'string') throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fractionText, offset] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maxDay = monthDays[month - 1] ?? 0;
  if (year === 0 || day < 1 || day > maxDay || hour > 23 || minute > 59 || second > 59)
    throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  let offsetMinutes = 0;
  if (offset !== 'Z' && offset !== 'z') {
    const offsetHour = Number(offset.slice(1, 3));
    const offsetMinute = Number(offset.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
    const sign = offset[0] === '+' ? 1 : -1;
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  const utcMilliseconds = local.getTime() - offsetMinutes * 60_000;
  const utcDate = new Date(utcMilliseconds);
  const utcYear = utcDate.getUTCFullYear();
  if (!Number.isFinite(utcMilliseconds) || Number.isNaN(utcDate.getTime()) || utcYear < 1 || utcYear > 9999)
    throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  const fraction = fractionText ?? '';
  return {
    value: `${utcDate.toISOString().slice(0, 19)}${fraction ? `.${fraction}` : ''}Z`,
    epochSeconds: Math.floor(utcMilliseconds / 1000),
    fraction: fraction.replace(/0+$/, ''),
  };
}

function compareFractions(left: string, right: string): number {
  const width = Math.max(left.length, right.length);
  const a = left.padEnd(width, '0');
  const b = right.padEnd(width, '0');
  return a < b ? -1 : a > b ? 1 : 0;
}

function atOrAfter(left: ParsedUtcDateTime, right: ParsedUtcDateTime): boolean {
  return left.epochSeconds > right.epochSeconds ||
    (left.epochSeconds === right.epochSeconds && compareFractions(left.fraction, right.fraction) >= 0);
}

export function isExpired(expiresAt: string, checkedAt: string): boolean {
  return atOrAfter(utcDateTime(checkedAt), utcDateTime(expiresAt));
}

export function parseTimeWindow(value: unknown) {
  if (!value || typeof value !== 'object' || !('starts_at' in value) || !('ends_at' in value))
    throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  const start = utcDateTime(value.starts_at);
  const end = utcDateTime(value.ends_at);
  if (atOrAfter(start, end)) throw new ApiError('DEPENDENCY_UNAVAILABLE', 503, true);
  return { start, end };
}

export function withinTimeWindow(instant: string, window: ReturnType<typeof parseTimeWindow>) {
  const time = utcDateTime(instant);
  return atOrAfter(time, window.start) && !atOrAfter(time, window.end);
}
