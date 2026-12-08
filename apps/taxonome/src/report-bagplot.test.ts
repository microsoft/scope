// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { expect, it } from "vitest";
import { computeBagplot, type BagPoint } from "./report-bagplot.js";

const grid = (): BagPoint[] => [-2, -1, 0, 1, 2].flatMap(x => [-2, -1, 0, 1, 2]
  .map(y => ({ id: `${x}/${y}`, x, y })));

/** Match polygon vertices without assuming hull starting point or orientation after reflection. */
function sameGeometry(actual: readonly { x: number; y: number }[], expected: readonly { x: number; y: number }[]) {
  expect(actual).toHaveLength(expected.length);
  for (const point of expected) expect(actual.some(candidate => Math.hypot(candidate.x - point.x, candidate.y - point.y) < 1e-6)).toBe(true);
}

it("uses the deepest halfspace region centroid and the 3x fence, not hull peeling", () => {
  const result = computeBagplot(grid());
  expect(result.depth).toBe(13);
  expect(result.median!.x).toBeCloseTo(0);
  expect(result.median!.y).toBeCloseTo(0);
  expect(result.method).toBe("bagplot");
  expect(result.bag.length).toBeGreaterThan(2);
  expect(result.members.find(point => point.id === "0/0")!.depth).toBe(13);
  expect(result.members.find(point => point.id === "2/2")!.depth).toBe(1);
  for (const [index, point] of result.bag.entries()) {
    expect(result.fence[index]!.x).toBeCloseTo(3 * point.x);
    expect(result.fence[index]!.y).toBeCloseTo(3 * point.y);
  }
});

it("retains tied observations and reports actual bag mass instead of handpicking half", () => {
  const corners = [-1, 1].flatMap(x => [-1, 1].flatMap(y =>
    Array.from({ length: 4 }, (_, index) => ({ id: `${x}/${y}/${index}`, x, y }))));
  const result = computeBagplot(corners);
  expect(result.depth).toBe(8);
  expect(result.inner_count).toBe(0);
  expect(result.outer_count).toBe(16);
  expect(result.interpolation).toBe(0.5);
  sameGeometry(result.bag, [-0.5, 0.5].flatMap(x => [-0.5, 0.5].map(y => ({ x, y }))));
  expect(result.bag_count).toBe(0);
  expect(result.members).toHaveLength(16);
  expect(result.members.every(member => member.depth === 4 && member.region === "loop")).toBe(true);
  expect(result.note).toContain("not forced to exactly 50%");
});

it("preserves the paper's n<15 median/spokes fallback and switches at n=15", () => {
  const below = computeBagplot(grid().slice(0, 14)), threshold = computeBagplot(grid().slice(0, 15));
  expect(below.method).toBe("small-sample");
  expect(below.median).toBeDefined();
  expect(below.bag).toEqual([]);
  expect(below.fence).toEqual([]);
  expect(below.members.every(member => member.region === "not-classified")).toBe(true);
  expect(threshold.method).toBe("bagplot");
  expect(threshold.bag.length).toBeGreaterThan(2);
});

it("handles empty, singleton, duplicates and collinear cohorts without invented polygons", () => {
  expect(computeBagplot([]).method).toBe("empty");
  const singleton = computeBagplot([{ id: "one", x: 5, y: 30 }]);
  expect(singleton).toMatchObject({ method: "constant", median: { x: 5, y: 30 }, bag: [], fence: [] });
  const identical = computeBagplot(Array.from({ length: 20 }, (_, id) => ({ id: String(id), x: 5, y: 30 })));
  expect(identical).toMatchObject({ method: "constant", median: { x: 5, y: 30 }, loop: [] });
  const line = computeBagplot(Array.from({ length: 20 }, (_, id) => ({ id: String(id), x: id, y: 2 * id + 3 })));
  expect(line).toMatchObject({ method: "collinear", median: { x: 9.5, y: 22 }, bag: [], fence: [] });
  expect(line.members.every(member => member.region === "not-classified")).toBe(true);
  expect(computeBagplot(Array.from({ length: 101 }, (_, id) => ({ id: String(id), x: id, y: id }))).method).toBe("unsupported");
  expect(() => computeBagplot([{ id: "bad", x: Infinity, y: 0 }])).toThrow("finite coordinates");
  expect(() => computeBagplot([{ id: "same", x: 0, y: 0 }, { id: "same", x: 1, y: 1 }])).toThrow("distinct");
});

it("keeps geometric outliers separate, with permutation and nonsingular affine equivariance", () => {
  const points = [...grid(), { id: "far", x: 30, y: 40 }], before = JSON.stringify(points);
  const original = computeBagplot(points), reversed = computeBagplot([...points].reverse());
  expect(original.members.find(member => member.id === "far")!.region).toBe("geometric-outlier");
  sameGeometry(original.bag, reversed.bag);
  sameGeometry(original.loop, reversed.loop);
  expect(JSON.stringify(points)).toBe(before);
  // Anisotropic units, rotation/shear, reflection and translation must not change classifications.
  const transformations = [
    ({ x, y }: { x: number; y: number }) => ({ x: x * 1000 + 50000, y: y * 0.002 - 0.3 }),
    ({ x, y }: { x: number; y: number }) => ({ x: 2 * x + 3 * y + 100, y: -x + 4 * y - 70 }),
    ({ x, y }: { x: number; y: number }) => ({ x: -y, y: x }),
  ];
  for (const transform of transformations) {
    const changed = computeBagplot(points.map(point => ({ ...transform(point), id: point.id })));
    expect(changed.depth).toBe(original.depth);
    sameGeometry([changed.median!], [transform(original.median!)]);
    sameGeometry(changed.bag, original.bag.map(transform));
    sameGeometry(changed.fence, original.fence.map(transform));
    sameGeometry(changed.loop, original.loop.map(transform));
    expect(changed.bag_count).toBe(original.bag_count);
    expect(changed.members).toEqual(original.members);
  }
});
