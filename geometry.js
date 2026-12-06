/**
 * Pure geometry for the map generator — no rendering, no dependencies.
 *
 * Every child sphere inflates at the same speed. It freezes at the first of:
 *   · contact with a sibling  → both stop at half the separation
 *   · the mother shell        → it can grow no further
 *
 * Once the children are frozen, each one scatters buds on its skin. A bud is
 * pushed toward the freest direction it can find — away from the mother shell,
 * away from every sibling child and away from the tubes that link the children
 * — and then inflates from that point until it meets the boundary of any child
 * (its own parent included), another bud, a link tube, or the mother shell,
 * which it never pierces.
 *
 * The first child is always the heart: it opens near the centre of the mother
 * sphere, so the innermost nucleus of a generation is a known one.
 */

export const MOTHER_RADIUS = 50;
export const SEED_MIN = 11;
export const SEED_MAX = 33;
export const SEED_MARGIN = 0.96;
export const HEART_RADIUS = 0.1; // km — 100 m around the mother centre

export const HEART_INDEX = 0;

export const GRANDCHILD_MAX = 22;
const GRANDCHILD_MIN = 8;
const BUD_FLOOR = 0.35; // km — smaller buds are not worth drawing
const BUD_FRACTION = 0.62; // a bud never dwarfs its own parent

const length = (p) => Math.hypot(p.x, p.y, p.z);
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function randomInBall(radius) {
  for (;;) {
    const p = {
      x: Math.random() * 2 - 1,
      y: Math.random() * 2 - 1,
      z: Math.random() * 2 - 1,
    };
    if (p.x * p.x + p.y * p.y + p.z * p.z <= 1) {
      return { x: p.x * radius, y: p.y * radius, z: p.z * radius };
    }
  }
}

function unitVector() {
  for (;;) {
    const x = Math.random() * 2 - 1;
    const y = Math.random() * 2 - 1;
    const z = Math.random() * 2 - 1;
    const l2 = x * x + y * y + z * z;
    if (l2 > 1e-4 && l2 <= 1) {
      const l = Math.sqrt(l2);
      return { x: x / l, y: y / l, z: z / l };
    }
  }
}

/**
 * Random nuclei inside the mother sphere, loosely spaced by rejection sampling.
 * The first is the heart, dropped within 100 m of the mother centre; the rest
 * scatter through the shell as before.
 */
export function placeSeeds(count, radius = MOTHER_RADIUS) {
  const cap = radius * SEED_MARGIN;
  const volume = (4 / 3) * Math.PI * cap ** 3;
  const spacing = 1.02 * Math.cbrt(volume / count);
  const minSeparation = spacing * 0.46;
  const seeds = [randomInBall(HEART_RADIUS)];

  for (let i = 1; i < count; i++) {
    let choice = randomInBall(cap);
    let bestGap = -1;

    for (let attempt = 0; attempt < 240; attempt++) {
      const candidate = randomInBall(cap);
      let nearest = Infinity;
      for (const other of seeds) nearest = Math.min(nearest, distance(candidate, other));
      if (nearest >= minSeparation) { choice = candidate; break; }
      if (nearest > bestGap) { bestGap = nearest; choice = candidate; }
    }

    seeds.push(choice);
  }

  return seeds;
}

/** Final radius of every child, given the growth rule. */
export function growChildren(seeds, radius = MOTHER_RADIUS) {
  return seeds.map((p, i) => {
    let grown = radius - length(p);
    for (let j = 0; j < seeds.length; j++) {
      if (i === j) continue;
      grown = Math.min(grown, distance(p, seeds[j]) / 2);
    }
    return Math.max(grown, 0);
  });
}

/**
 * The child sphere(s) whose boundary is closest to the mother boundary. The
 * outward ray gives both the intersection with the shell and, when the child
 * stopped short of it, the line that bridges the gap.
 */
export function findEntries(seeds, radii, radius = MOTHER_RADIUS) {
  const gaps = seeds.map((p, i) => radius - length(p) - radii[i]);
  const minGap = Math.min(...gaps);
  const TIE = 1e-4; // km

  const entries = [];
  gaps.forEach((gap, i) => {
    if (gap - minGap > TIE) return;

    const d = length(seeds[i]);
    const dir = d < 1e-9
      ? { x: 0, y: 1, z: 0 }
      : { x: seeds[i].x / d, y: seeds[i].y / d, z: seeds[i].z / d };

    entries.push({
      index: i,
      gap,
      dir,
      from: {
        x: seeds[i].x + dir.x * radii[i],
        y: seeds[i].y + dir.y * radii[i],
        z: seeds[i].z + dir.z * radii[i],
      },
      to: { x: dir.x * radius, y: dir.y * radius, z: dir.z * radius },
      touching: gap <= 1e-5,
    });
  });

  return entries;
}

/** Distance from a point to a capsule (a segment swept by a sphere). */
function capsuleDistance(p, t) {
  const dx = t.bx - t.ax;
  const dy = t.by - t.ay;
  const dz = t.bz - t.az;
  const len2 = dx * dx + dy * dy + dz * dz;
  let s = 0;
  if (len2 > 1e-12) {
    s = ((p.x - t.ax) * dx + (p.y - t.ay) * dy + (p.z - t.az) * dz) / len2;
    s = Math.min(1, Math.max(0, s));
  }
  return (
    Math.hypot(p.x - (t.ax + dx * s), p.y - (t.ay + dy * s), p.z - (t.az + dz * s)) - t.r
  );
}

/**
 * Scatter buds over the frozen children and inflate them.
 *
 * `blockers` are capsules (see `linkTubeBlockers`) that describe the tubes
 * around the child links; no bud may grow into one.
 *
 * For each child we test random directions. A direction is scored by how much
 * room it leaves, i.e. by its distance from the mother shell and from every
 * other child, so the buds are pushed away from the shell and away from the
 * neighbouring children into whatever free space is left. The bud is then slid
 * in until it is just tangent to its parent, and stops there or wherever it
 * first meets another child or another bud.
 *
 * Returns one flat list: { x, y, z, r, parent }.
 */
export function scatterGrandchildren(
  seeds,
  radii,
  radius = MOTHER_RADIUS,
  maxPerChild = GRANDCHILD_MAX,
  blockers = [],
) {
  const buds = [];

  /** Free room at a point, ignoring the parent it hangs from. */
  const room = (p, skipParent, cutoff, tubes) => {
    let space = radius - length(p);
    if (space <= cutoff) return space;

    for (let j = 0; j < seeds.length; j++) {
      if (j === skipParent) continue;
      space = Math.min(space, distance(p, seeds[j]) - radii[j]);
      if (space <= cutoff) return space;
    }

    for (const b of buds) {
      space = Math.min(space, distance(p, b) - b.r);
      if (space <= cutoff) return space;
    }

    for (const t of tubes) {
      space = Math.min(space, capsuleDistance(p, t));
      if (space <= cutoff) return space;
    }

    return space;
  };

  seeds.forEach((c, i) => {
    const r = radii[i];
    if (r < 0.8) return;

    const ceiling = r * BUD_FRACTION;
    // Only the tubes that could reach this child's skin matter for its buds.
    const tubes = blockers.filter((t) => capsuleDistance(c, t) < r + ceiling * 2);
    const wanted = GRANDCHILD_MIN + Math.floor(Math.random() * (maxPerChild - GRANDCHILD_MIN + 1));

    for (let k = 0; k < wanted; k++) {
      let best = null;

      for (let attempt = 0; attempt < 18; attempt++) {
        const u = unitVector();

        // Slide inward from far out until the bud sits tangent to its parent.
        let d = r + ceiling;
        for (let step = 0; step < 8; step++) {
          const p = { x: c.x + u.x * d, y: c.y + u.y * d, z: c.z + u.z * d };
          const fit = Math.min(d - r, room(p, i, BUD_FLOOR * 0.5, tubes));
          const next = r + Math.min(Math.max(fit, 0.05), ceiling);
          if (Math.abs(next - d) < 0.04) { d = next; break; }
          d = next;
        }

        const spot = { x: c.x + u.x * d, y: c.y + u.y * d, z: c.z + u.z * d };
        const grown = Math.min(d - r, room(spot, i, BUD_FLOOR * 0.5, tubes));
        if (grown < BUD_FLOOR) continue;

        const score = grown * (0.7 + Math.random() * 0.6);
        if (!best || score > best.score) best = { spot, r: grown, score };
        if (best.r > ceiling * 0.82) break;
      }

      if (!best) break;
      buds.push({ x: best.spot.x, y: best.spot.y, z: best.spot.z, parent: i, r: best.r });
    }
  });

  return buds;
}

/**
 * A spanning web over the children: every child draws to its closest fellow
 * child, then the remaining groups are bridged along their shortest links so
 * that all of them end up connected. Returns pairs of seed indices.
 */
export function connectChildren(seeds) {
  const n = seeds.length;
  if (n < 2) return [];

  const nearest = seeds.map((p, i) => {
    let best = -1;
    let bestD = Infinity;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const d = distance(p, seeds[j]);
      if (d < bestD) { bestD = d; best = j; }
    }
    return best;
  });

  const group = seeds.map((_, i) => i);
  const find = (a) => {
    while (group[a] !== a) { group[a] = group[group[a]]; a = group[a]; }
    return a;
  };
  const join = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return false;
    group[rb] = ra;
    return true;
  };

  const edges = [];
  const used = new Set();
  const key = (a, b) => (a < b ? `${a}:${b}` : `${b}:${a}`);

  // 1. each child reaches for its closest neighbour.
  seeds.forEach((_, i) => {
    const j = nearest[i];
    if (j < 0 || used.has(key(i, j))) return;
    used.add(key(i, j));
    edges.push([i, j]);
    join(i, j);
  });

  // 2. short bridges until every child is in the same web.
  const rest = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (!used.has(key(i, j))) rest.push([i, j, distance(seeds[i], seeds[j])]);
    }
  }
  rest.sort((a, b) => a[2] - b[2]);

  for (const [i, j] of rest) {
    if (find(i) === find(j)) continue;
    join(i, j);
    edges.push([i, j]);
  }

  return edges;
}

/**
 * The fewest-hops route through the child web from `from` to `to`, with ties
 * broken by total span. Returns the node indices in travel order (inclusive at
 * both ends), or null when the two are not connected.
 *
 * `positions` is optional; when given, equal-length routes are compared by
 * their physical length so the drawn path is the shortest one that reads.
 */
export function shortestChildPath(edges, from, to, positions = null) {
  let n = Math.max(from, to) + 1;
  for (const [i, j] of edges) n = Math.max(n, i + 1, j + 1);

  const adj = Array.from({ length: n }, () => []);
  for (const [i, j] of edges) {
    adj[i].push(j);
    adj[j].push(i);
  }

  const hops = new Array(n).fill(Infinity);
  const cost = new Array(n).fill(Infinity);
  const prev = new Array(n).fill(-1);
  const done = new Uint8Array(n);

  const span = (a, b) =>
    positions
      ? Math.hypot(
          positions[a].x - positions[b].x,
          positions[a].y - positions[b].y,
          positions[a].z - positions[b].z,
        )
      : 0;

  cost[from] = 0;
  hops[from] = 0;

  for (;;) {
    let best = -1;
    for (let i = 0; i < n; i++) {
      if (done[i] || cost[i] === Infinity) continue;
      if (best < 0 || cost[i] < cost[best]) best = i;
    }
    if (best < 0) break;
    done[best] = 1;
    if (best === to) break;

    for (const next of adj[best]) {
      if (done[next]) continue;
      const c = hops[best] + 1 + span(best, next) * 1e-3;
      if (c < cost[next]) {
        cost[next] = c;
        hops[next] = hops[best] + 1;
        prev[next] = best;
      }
    }
  }

  if (cost[to] === Infinity) return null;

  const path = [];
  for (let at = to; at !== -1; at = prev[at]) {
    path.push(at);
    if (at === from) break;
  }
  return path[path.length - 1] === from ? path.reverse() : null;
}

/**
 * A new, smaller child sphere tangent to two others — the connector used when
 * a route needs to be three to five spheres long.
 *
 * The contact point of the two parents leaves a circle of positions; this
 * walks that circle and keeps the one with the most free space, so the
 * connector never grows into another child, a bud or the mother shell. Returns
 * null when there is no room for it.
 *
 * `solids` is [{ x, y, z, r }] and should not include the two parents.
 */
export function placeConnector(a, ra, b, rb, solids = [], preferredRadius = 0.4, motherRadius = MOTHER_RADIUS) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dz = b.z - a.z;
  const L = Math.hypot(dx, dy, dz);
  if (!(L > 1e-6)) return null;

  const ux = dx / L;
  const uy = dy / L;
  const uz = dz / L;

  /* On the axis there is only room for half the free gap. */
  const onAxis = Math.max(0, (L - ra - rb) / 2);
  const r = Math.max(0.06, Math.min(preferredRadius, onAxis > 1e-3 ? onAxis : preferredRadius));
  if (r >= Math.min(ra, rb) * 0.98) return null;

  const x = (L * L + (ra + r) ** 2 - (rb + r) ** 2) / (2 * L);
  const h2 = (ra + r) ** 2 - x * x;
  const h = Math.sqrt(Math.max(h2, 0));

  /* A perpendicular frame about the link. */
  const helper = Math.abs(uy) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
  const cx = uy * helper.z - uz * helper.y;
  const cy = uz * helper.x - ux * helper.z;
  const cz = ux * helper.y - uy * helper.x;
  const cl = Math.hypot(cx, cy, cz) || 1;
  const e1 = { x: cx / cl, y: cy / cl, z: cz / cl };
  const e2 = {
    x: uy * e1.z - uz * e1.y,
    y: uz * e1.x - ux * e1.z,
    z: ux * e1.y - uy * e1.x,
  };

  const clearance = (p) => {
    let least = motherRadius - Math.hypot(p.x, p.y, p.z);
    for (const s of solids) {
      const d = Math.hypot(p.x - s.x, p.y - s.y, p.z - s.z) - s.r;
      if (d < least) least = d;
    }
    return least;
  };

  const steps = h > 1e-3 ? 16 : 1;
  let best = null;

  for (let k = 0; k < steps; k++) {
    const ang = (k / steps) * Math.PI * 2;
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    const p = {
      x: a.x + ux * x + (e1.x * ca + e2.x * sa) * h,
      y: a.y + uy * x + (e1.y * ca + e2.y * sa) * h,
      z: a.z + uz * x + (e1.z * ca + e2.z * sa) * h,
    };
    const room = clearance(p) - r;
    if (!best || room > best.room) best = { p, room };
  }

  /* Tangent to its two parents is exactly zero room; anything below that means
     the connector would sit inside something. */
  if (!best || best.room < -0.02) return null;
  return { x: best.p.x, y: best.p.y, z: best.p.z, r };
}
