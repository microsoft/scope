// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Original observation identity and two coordinates in shared measurement units. */
export type BagPoint = { id: string; x: number; y: number };
type XY = { x: number; y: number };
const EPS = 1e-10;
const cross = (a: XY, b: XY, c: XY) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
const close = (a: XY, b: XY) => Math.hypot(a.x - b.x, a.y - b.y) <= EPS;

/** Deterministic counterclockwise hull, retaining a point or segment for degenerate sets. */
function hull(points: readonly XY[]): XY[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y)
    .filter((point, index, all) => !index || !close(point, all[index - 1]!));
  if (sorted.length < 3) return sorted;
  const half = (values: XY[]) => {
    const result: XY[] = [];
    for (const point of values) {
      while (result.length > 1 && cross(result.at(-2)!, result.at(-1)!, point) <= 0) result.pop();
      result.push(point);
    }
    return result;
  };
  const result = [...half(sorted).slice(0, -1), ...half([...sorted].reverse()).slice(0, -1)];
  // Simplify only vertices BETWEEN their neighbors, never a near-vertical extreme reordered by roundoff.
  while (result.length > 2) {
    const index = result.findIndex((point, index) => {
      const a = result[(index + result.length - 1) % result.length]!, b = result[(index + 1) % result.length]!;
      return Math.abs(cross(a, b, point)) <= EPS &&
        (point.x - a.x) * (point.x - b.x) + (point.y - a.y) * (point.y - b.y) <= 0;
    });
    if (index === -1) break;
    result.splice(index, 1);
  }
  return result;
}

/** Closed membership includes boundary ties; a collapsed region never becomes a fabricated polygon. */
function contains(polygon: readonly XY[], point: XY) {
  if (!polygon.length) return false;
  if (polygon.length === 1) return close(polygon[0]!, point);
  if (polygon.length === 2) {
    const [a, b] = polygon as [XY, XY];
    return Math.abs(cross(a, b, point)) <= EPS &&
      point.x >= Math.min(a.x, b.x) - EPS && point.x <= Math.max(a.x, b.x) + EPS &&
      point.y >= Math.min(a.y, b.y) - EPS && point.y <= Math.max(a.y, b.y) + EPS;
  }
  return polygon.every((a, index) => cross(a, polygon[(index + 1) % polygon.length]!, point) >= -EPS);
}

/** Clip a closed convex region by u.x*x + u.y*y <= bound, including limiting lines/points. */
function clip(polygon: XY[], u: XY, bound: number) {
  const result: XY[] = [];
  for (let index = 0; index < polygon.length; index++) {
    const a = polygon[index]!, b = polygon[(index + 1) % polygon.length]!;
    const da = u.x * a.x + u.y * a.y - bound, db = u.x * b.x + u.y * b.y - bound;
    if (da <= EPS) result.push(a);
    if ((da <= EPS) !== (db <= EPS)) {
      const t = Math.max(0, Math.min(1, da / (da - db)));
      result.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
    }
  }
  return hull(result);
}

/** Area centroid is affine-equivariant; degenerate deepest regions use their midpoint or point. */
function centroid(polygon: XY[]): XY {
  if (polygon.length < 3) return { x: polygon.reduce((sum, p) => sum + p.x, 0) / polygon.length,
    y: polygon.reduce((sum, p) => sum + p.y, 0) / polygon.length };
  let twiceArea = 0, x = 0, y = 0;
  for (let index = 0; index < polygon.length; index++) {
    const a = polygon[index]!, b = polygon[(index + 1) % polygon.length]!;
    const weight = a.x * b.y - b.x * a.y;
    twiceArea += weight;
    x += (a.x + b.x) * weight;
    y += (a.y + b.y) * weight;
  }
  return { x: x / (3 * twiceArea), y: y / (3 * twiceArea) };
}

/** Intersection of a ray from the depth median with a nested region's boundary. */
function radialBoundary(polygon: XY[], center: XY, direction: XY): XY {
  if (polygon.length < 3) {
    const projected = polygon.filter(point => Math.abs(cross(center, direction, point)) <= EPS)
      .map(point => ({ point, distance: (point.x - center.x) * (direction.x - center.x) +
        (point.y - center.y) * (direction.y - center.y) }))
      .sort((a, b) => b.distance - a.distance);
    return projected[0] && projected[0].distance > 0 ? projected[0].point : center;
  }
  let t = Infinity;
  const vector = { x: direction.x - center.x, y: direction.y - center.y };
  for (let index = 0; index < polygon.length; index++) {
    const a = polygon[index]!, b = polygon[(index + 1) % polygon.length]!;
    const change = (b.x - a.x) * vector.y - (b.y - a.y) * vector.x;
    if (change < -EPS) t = Math.min(t, Math.max(0, cross(a, b, center)) / -change);
  }
  if (!Number.isFinite(t)) throw new Error("Bagplot radial boundary could not be resolved");
  return { x: center.x + t * vector.x, y: center.y + t * vector.y };
}

/**
 * Deterministic finite-sample Rousseeuw/Ruts/Tukey bagplot in measurement space.
 * Exact critical-direction halfspace intersections, not hull peeling or covariance ellipses.
 * n<15 follows the paper's median/spokes fallback; rank<2 has no bivariate fence.
 */
export function computeBagplot(points: readonly BagPoint[]) {
  if (points.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y)) ||
    new Set(points.map(point => point.id)).size !== points.length) throw new Error("Bagplot needs finite coordinates and distinct observation identities");
  const base = { n: points.length, median: undefined as XY | undefined, depth: 0,
    bag: [] as XY[], fence: [] as XY[], loop: [] as XY[], bag_count: 0,
    inner_depth: 0, inner_count: 0, outer_count: 0, interpolation: 0,
    members: points.map(point => ({ id: point.id, depth: 0, region: "not-classified" })) };
  if (!points.length) return { ...base, method: "empty", note: "No completed paired attempts." };
  if (points.length > 100) return { ...base, method: "unsupported",
    note: "Exact bagplot supports at most 100 completed attempts per configuration; no sampling. Raw scatter is retained." };
  // Independent axis normalization conditions the arithmetic, not the statistical definition.
  const xmin = Math.min(...points.map(p => p.x)), ymin = Math.min(...points.map(p => p.y));
  const sx = Math.max(...points.map(p => p.x)) - xmin || 1, sy = Math.max(...points.map(p => p.y)) - ymin || 1;
  if (!Number.isFinite(sx) || !Number.isFinite(sy)) throw new Error("Bagplot coordinate range exceeds finite precision");
  const normalized = points.map(p => ({ x: (p.x - xmin) / sx, y: (p.y - ymin) / sy }));
  const restore = (p: XY): XY => ({ x: p.x * sx + xmin, y: p.y * sy + ymin });
  const outer = hull(normalized);
  if (outer.length < 3) {
    const axis = outer.length === 2 && outer[0]!.x !== outer[1]!.x ? "x" : "y";
    const sorted = [...normalized].sort((a, b) => a[axis] - b[axis]);
    const middle = [sorted[Math.floor((points.length - 1) / 2)]!, sorted[Math.floor(points.length / 2)]!];
    const median = centroid(middle);
    const depth = (point: XY) => Math.min(normalized.filter(p => p[axis] <= point[axis] + EPS).length,
      normalized.filter(p => p[axis] >= point[axis] - EPS).length);
    return { ...base, median: restore(median), depth: depth(median),
      members: base.members.map((member, index) => ({ ...member, depth: depth(normalized[index]!) })),
      method: outer.length === 1 ? "constant" : "collinear",
      note: "Rank below two: univariate median only; no bivariate bag, fence or geometric outlier classification." };
  }
  // Between successive pair-normal directions, projection ordering is fixed and its bound is linear.
  // Thus both limiting orientations of every distinct pair suffice for the entire exact depth region.
  const planes: Array<{ u: XY; projections: number[] }> = [];
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      const a = normalized[i]!, b = normalized[j]!, length = Math.hypot(b.x - a.x, b.y - a.y);
      if (length <= EPS) continue;
      for (const sign of [-1, 1]) {
        const u = { x: sign * (a.y - b.y) / length, y: sign * (b.x - a.x) / length };
        planes.push({ u, projections: normalized.map(p => u.x * p.x + u.y * p.y).sort((a, b) => a - b) });
      }
    }
  }
  planes.sort((a, b) => a.u.x - b.u.x || a.u.y - b.u.y);
  const regions = [outer];
  for (let k = 2; k <= points.length; k++) {
    let region = outer;
    for (const { u, projections } of planes) {
      region = clip(region, u, projections[points.length - k]!);
      if (!region.length) break;
    }
    if (!region.length) break;
    regions.push(region);
  }
  const center = centroid(regions.at(-1)!);
  base.depth = regions.length;
  base.median = restore(center);
  base.members = points.map((point, index) => ({ id: point.id,
    depth: regions.filter(region => contains(region, normalized[index]!)).length, region: "not-classified" }));
  if (points.length < 15) return { ...base, method: "small-sample",
    note: "n < 15: original paper's depth-median and spokes fallback; no bag, fence or outlier classification." };

  const target = Math.floor(points.length / 2);
  const counts = regions.map(region => normalized.filter(point => contains(region, point)).length);
  let innerIndex = counts.findIndex(count => count <= target);
  if (innerIndex === -1) innerIndex = regions.length;
  const inner = regions[innerIndex] ?? [center], surrounding = regions[innerIndex - 1]!;
  const innerCount = counts[innerIndex] ?? 0, outerCount = counts[innerIndex - 1]!;
  const weight = (target - innerCount) / (outerCount - innerCount);
  // Interpolate both contours along all vertex rays about T*, then retain their convex boundary.
  const vertices = [...inner, ...surrounding].filter(point => !close(point, center)).map(direction => {
    const a = radialBoundary(inner, center, direction), b = radialBoundary(surrounding, center, direction);
    return { x: (1 - weight) * a.x + weight * b.x, y: (1 - weight) * a.y + weight * b.y };
  });
  const bag = hull(vertices.length ? vertices : [center]);
  const fence = bag.map(point => ({ x: center.x + 3 * (point.x - center.x), y: center.y + 3 * (point.y - center.y) }));
  const inliers = normalized.filter(point => contains(fence, point));
  return { ...base, method: "bagplot", inner_depth: innerIndex + 1, inner_count: innerCount, outer_count: outerCount,
    interpolation: weight, bag: bag.map(restore), fence: fence.map(restore),
    loop: hull([...bag, ...inliers]).map(restore), bag_count: normalized.filter(point => contains(bag, point)).length,
    members: base.members.map((member, index) => ({ ...member, region: contains(bag, normalized[index]!) ? "bag"
      : contains(fence, normalized[index]!) ? "loop" : "geometric-outlier" })),
    note: "Depth-contour interpolation targets floor(n/2); actual closed-bag membership is reported, not forced to exactly 50%. Boundary ties are retained. Fence is 3x the bag about the depth median; loop encloses bag and nonoutliers. Geometric labels are not benchmark outcomes or significance." };
}
