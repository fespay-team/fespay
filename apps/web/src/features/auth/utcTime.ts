const utcFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export function isUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !utcFormat.test(value)) return false;
  const date = new Date(value);
  // Date.parse alone rolls impossible calendar dates into the next month.
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

function subMillisecondDigits(utc: string): string {
  const fraction = utc.split('.')[1];
  // Discard the three millisecond digits already counted by Date.parse and the final Z.
  return fraction?.slice(3, -1).replace(/0+$/, '') ?? '';
}

/** Floor the elapsed time between two validated UTC timestamps; never round a lifetime up. */
export function wholeMillisecondsBetween(start: string, end: string): number {
  const difference = Date.parse(end) - Date.parse(start);
  return subMillisecondDigits(end) < subMillisecondDigits(start) ? difference - 1 : difference;
}

export function isBeforeUtc(left: string, right: string): boolean {
  // Even a fraction of a millisecond before right gives a negative whole difference.
  return wholeMillisecondsBetween(right, left) < 0;
}
