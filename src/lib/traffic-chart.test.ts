import assert from "node:assert/strict";
import { test } from "node:test";

import { clampHoverIndex, nearestPointIndex, pointXRatio } from "@/lib/traffic-chart";

test("clampHoverIndex rejects out-of-range, negative, and NaN indices", () => {
  assert.equal(clampHoverIndex(100, 10), null);
  assert.equal(clampHoverIndex(10, 10), null);
  assert.equal(clampHoverIndex(-1, 10), null);
  assert.equal(clampHoverIndex(Number.NaN, 10), null);
  assert.equal(clampHoverIndex(null, 10), null);
  assert.equal(clampHoverIndex(0, 0), null);
  assert.equal(clampHoverIndex(3, 10), 3);
  assert.equal(clampHoverIndex(9, 10), 9);
});

test("pointXRatio positions points by timestamp when span is positive", () => {
  assert.equal(pointXRatio(1000, 0, 4000, 2, 3), 0.25);
  assert.equal(pointXRatio(0, 0, 4000, 0, 3), 0);
  assert.equal(pointXRatio(4000, 0, 4000, 2, 3), 1);
  assert.equal(pointXRatio(1000, 1000, 0, 1, 3), 0.5);
  assert.equal(pointXRatio(1000, 1000, 0, 0, 1), 0.5);
});

test("nearestPointIndex finds closest point by timestamp ratio", () => {
  const points = [{ t: 0 }, { t: 1000 }, { t: 4000 }];
  assert.equal(nearestPointIndex(points, 0), 0);
  assert.equal(nearestPointIndex(points, 0.2), 1);
  assert.equal(nearestPointIndex(points, 0.8), 2);
  assert.equal(nearestPointIndex(points, 1.5), 2);
  assert.equal(nearestPointIndex(points, -0.5), 0);
  assert.equal(nearestPointIndex([], 0.5), null);
  assert.equal(nearestPointIndex(points, Number.NaN), null);
  assert.equal(nearestPointIndex([{ t: 100 }, { t: 100 }, { t: 100 }], 0.5), 1);
});
