export function clampHoverIndex(hover: number | null, length: number): number | null {
  if (hover === null || !Number.isInteger(hover) || hover < 0 || hover >= length) {
    return null;
  }
  return hover;
}

export function pointXRatio(t: number, minT: number, span: number, index: number, length: number): number {
  if (length <= 1) {
    return 0.5;
  }
  if (span > 0) {
    return Math.min(1, Math.max(0, (t - minT) / span));
  }
  return index / (length - 1);
}

export function nearestPointIndex(points: ReadonlyArray<{ t: number }>, ratio: number): number | null {
  if (points.length === 0 || !Number.isFinite(ratio)) {
    return null;
  }
  const clamped = Math.min(1, Math.max(0, ratio));
  if (points.length === 1) {
    return 0;
  }
  const minT = points[0]!.t;
  const span = points[points.length - 1]!.t - minT;
  if (span <= 0) {
    return Math.round(clamped * (points.length - 1));
  }
  const targetT = minT + clamped * span;
  let bestIndex = 0;
  let bestDist = Math.abs(points[0]!.t - targetT);
  for (let index = 1; index < points.length; index += 1) {
    const dist = Math.abs(points[index]!.t - targetT);
    if (dist < bestDist) {
      bestDist = dist;
      bestIndex = index;
    }
  }
  return bestIndex;
}
