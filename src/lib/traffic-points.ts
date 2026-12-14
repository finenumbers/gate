export type TrafficPoint = { t: number; rx: number; tx: number };

const MS_HOUR = 60 * 60 * 1000;

export function filterPointsSince(points: TrafficPoint[], sinceMs: number): TrafficPoint[] {
  return points.filter((point) => point.t >= sinceMs);
}

/** Aligns an hourly lookback window to the UTC hour start matching fillHours(). */
export function alignedHourlySince(nowMs: number, windowMs: number): number {
  return Math.floor((nowMs - windowMs) / MS_HOUR) * MS_HOUR;
}
