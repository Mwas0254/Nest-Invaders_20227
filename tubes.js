/**
 * Link tubes — pure geometry, no rendering, no dependencies.
 *
 * A link joins two spheres. Its tube is a surface of revolution about the line
 * between their centres, so the pipe always leaves and enters a sphere straight
 * out of its surface:
 *
 *   · the profile is generated all the way to each sphere's centre so the
 *     fillet and the collar stay exactly where the surfaces are,
 *   · afterwards `clipToSolids` throws away every triangle that falls inside a
 *     child or grandchild sphere, so only the weld and the free span remain,
 *   · where it leaves the sphere a circular fillet runs from the sphere's
 *     surface to the pipe wall, tangent to both, so there is no crease and no
 *     open rim,
 *   · when the two spheres already touch there is no room for a wall or a
 *     fillet, and the one flare runs straight into the other: a single concave
 *     collar that welds the spheres together.
 */

const TAU = Math.PI * 2;

const cross = (a, b) => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});

/**
 * Circular fillet of radius `rho` that is tangent to a sphere of `radius` and
 * to a pipe wall of `r0`. Measured along the link's axis from the sphere's
 * centre: `yc` reaches the wall, `yt` reaches the sphere, at radius `vt`.
 */
function fillet(radius, r0, rho) {
  const outer = radius + rho;
  const inner = r0 + rho;
  const yc = Math.sqrt(Math.max(outer * outer - inner * inner, 0));
  return { yc, yt: (yc * radius) / outer, vt: (radius * inner) / outer };
}

/**
 * Stations from a sphere's centre (radius 0) out to its tangency ring. Kept
 * slender so the part inside the sphere reads as a pipe, not a cone.
 */
function nose(uEnd, vEnd, steps) {
  const out = [{ u: 0, v: 0 }];
  for (let k = 1; k <= steps; k++) {
    const t = k / steps;
    out.push({ u: uEnd * t, v: vEnd * t * t });
  }
  return out;
}

function dedupe(stations) {
  const out = [];
  for (const s of stations) {
    if (!Number.isFinite(s.u) || !Number.isFinite(s.v) || s.v < 0) return null;
    const last = out[out.length - 1];
    if (last && Math.abs(last.u - s.u) < 1e-6 && Math.abs(last.v - s.v) < 1e-6) continue;
    out.push(s);
  }
  return out;
}

/**
 * Profile of one link from the centre of sphere A (u = 0) to the centre of
 * sphere B (u = L). Every station is { u, v }: distance along the axis and
 * radius about it. The first and last stations sit on the axis, which closes
 * the surface at both ends.
 */
export function tubeProfile(ra, rb, L, r0) {
  const gap = Math.max(0, L - ra - rb);
  const stations = [];

  if (gap <= 0.4 * r0) {
    /* Weld collar: one arc tangent to both spheres, no wall in between. */
    const rho = Math.min(
      0.25 * Math.min(ra, rb),
      Math.max(0.55 * r0, gap * 0.5 + 0.03 * r0),
    );
    const yf = (L * L + (ra + rho) ** 2 - (rb + rho) ** 2) / (2 * L);
    const xf = Math.sqrt(Math.max((ra + rho) ** 2 - yf * yf, 1e-9));

    const pa = { u: (yf * ra) / (ra + rho), v: (xf * ra) / (ra + rho) };
    const pb = {
      u: L + ((yf - L) * rb) / (rb + rho),
      v: (xf * rb) / (rb + rho),
    };

    const psiA = Math.atan2(pa.u - yf, pa.v - xf);
    const psiB = Math.atan2(pb.u - yf, pb.v - xf);
    let sweep = psiB - psiA;
    while (sweep < 0) sweep += TAU;

    for (const s of nose(pa.u, pa.v, 4)) stations.push(s);

    const steps = 10;
    for (let k = 1; k <= steps; k++) {
      const psi = psiA + (sweep * k) / steps;
      stations.push({ u: yf + rho * Math.sin(psi), v: xf + rho * Math.cos(psi) });
    }

    const tail = nose(L - pb.u, pb.v, 4);
    for (let k = tail.length - 1; k >= 0; k--) {
      stations.push({ u: L - tail[k].u, v: tail[k].v });
    }
  } else {
    /* Bell-mouthed pipe: fillet, wall, fillet. */
    let rho = 2.4 * r0;
    const width = (p) => fillet(ra, r0, p).yc + fillet(rb, r0, p).yc;
    if (width(rho) > L) {
      let lo = 0;
      let hi = rho;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) / 2;
        if (width(mid) <= L) lo = mid;
        else hi = mid;
      }
      rho = lo;
    }

    const capA = fillet(ra, r0, rho);
    const capB = fillet(rb, r0, rho);

    for (const s of nose(capA.yt, capA.vt, 4)) stations.push(s);

    const tA = Math.atan2(-(r0 + rho), -capA.yc);
    for (let k = 1; k <= 7; k++) {
      const t = tA + (-Math.PI / 2 - tA) * (k / 7);
      stations.push({ u: capA.yc + rho * Math.cos(t), v: r0 + rho + rho * Math.sin(t) });
    }

    stations.push({ u: L - capB.yc, v: r0 });

    const tB = Math.atan2(-(r0 + rho), -capB.yc);
    for (let k = 1; k <= 7; k++) {
      const t = -Math.PI / 2 + (tB + Math.PI / 2) * (k / 7);
      stations.push({
        u: L - (capB.yc + rho * Math.cos(t)),
        v: r0 + rho + rho * Math.sin(t),
      });
    }

    const tail = nose(capB.yt, capB.vt, 4);
    for (let k = tail.length - 1; k >= 0; k--) {
      stations.push({ u: L - tail[k].u, v: tail[k].v });
    }
  }

  return dedupe(stations);
}

/**
 * Revole every link's profile into a single indexed mesh.
 *
 * links: [{ a: {x,y,z}, b: {x,y,z}, ra, rb }] — centres and sphere radii.
 * Returns { positions: Float32Array, indices: TypedArray }.
 */
export function clipToSolids(mesh, solids) {
  const { positions, indices } = mesh;
  const count = positions.length / 3;
  if (!solids?.length || count === 0) return mesh;

  // Strictly inside, with a hair of slack so a ring that is exactly tangent to
  // a sphere (a fillet's landing circle) is never eaten by rounding error.
  const inside = new Uint8Array(count);
  for (const { x, y, z, r } of solids) {
    const rr = r * (1 - 1e-4);
    const r2 = rr * rr;
    for (let i = 0; i < count; i++) {
      if (inside[i]) continue;
      const dx = positions[i * 3] - x;
      const dy = positions[i * 3 + 1] - y;
      const dz = positions[i * 3 + 2] - z;
      if (dx * dx + dy * dy + dz * dz < r2) inside[i] = 1;
    }
  }

  const kept = [];
  const used = new Uint8Array(count);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t];
    const b = indices[t + 1];
    const c = indices[t + 2];
    if (inside[a] || inside[b] || inside[c]) continue;
    kept.push(a, b, c);
    used[a] = used[b] = used[c] = 1;
  }

  if (kept.length === indices.length) return mesh;

  const remap = new Int32Array(count).fill(-1);
  const outPositions = [];
  for (let i = 0; i < count; i++) {
    if (!used[i]) continue;
    remap[i] = outPositions.length / 3;
    outPositions.push(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
  }
  const outIndices = new Array(kept.length);
  for (let i = 0; i < kept.length; i++) outIndices[i] = remap[kept[i]];

  const outCount = outPositions.length / 3;
  return {
    positions: new Float32Array(outPositions),
    indices: outCount > 65535 ? new Uint32Array(outIndices) : new Uint16Array(outIndices),
  };
}

/** The pipe radius a link between two spheres of `ra` and `rb` grows. */
export function linkTubeRadius(ra, rb, options = {}) {
  const ratio = options.ratio ?? 0.16;
  const minRadius = options.minRadius ?? 0.12;
  const maxRadius = options.maxRadius ?? 0.9;
  const r0 = Math.max(minRadius, Math.min(maxRadius, ratio * Math.min(ra, rb)));
  return Math.min(r0, 0.55 * Math.min(ra, rb));
}

/**
 * Solid capsules that cover a set of link tubes, for keeping other geometry
 * out of them. Follows the real profile station by station, so the fillets and
 * the weld collar are included; `options.margin` pads every capsule.
 */
export function linkTubeBlockers(links, options = {}) {
  const margin = options.margin ?? 0.3;
  const out = [];

  for (const { a, b, ra, rb } of links) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const L = Math.hypot(dx, dy, dz);
    if (!(L > 1e-6) || !(ra > 1e-6) || !(rb > 1e-6)) continue;

    const r0 = linkTubeRadius(ra, rb, options);
    if (!(r0 > 1e-4)) continue;

    const stations = tubeProfile(ra, rb, L, r0);
    if (!stations) continue;

    const ux = dx / L;
    const uy = dy / L;
    const uz = dz / L;

    for (let i = 0; i + 1 < stations.length; i++) {
      const s0 = stations[i];
      const s1 = stations[i + 1];
      const r = Math.max(s0.v, s1.v);
      if (r < 1e-4) continue;
      out.push({
        ax: a.x + ux * s0.u,
        ay: a.y + uy * s0.u,
        az: a.z + uz * s0.u,
        bx: a.x + ux * s1.u,
        by: a.y + uy * s1.u,
        bz: a.z + uz * s1.u,
        r: r + margin,
      });
    }
  }

  return out;
}

export function buildLinkTubes(links, options = {}) {
  const radial = options.radial ?? 10;

  const positions = [];
  const indices = [];

  for (const link of links) {
    const { a, b, ra, rb } = link;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const L = Math.hypot(dx, dy, dz);
    if (!(L > 1e-6) || !(ra > 1e-6) || !(rb > 1e-6)) continue;

    const r0 = linkTubeRadius(ra, rb, options);
    if (!(r0 > 1e-4)) continue;

    const stations = tubeProfile(ra, rb, L, r0);
    if (!stations || stations.length < 4) continue;

    const dir = { x: dx / L, y: dy / L, z: dz / L };
    const helper = Math.abs(dir.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
    const raw = cross(dir, helper);
    const len = Math.hypot(raw.x, raw.y, raw.z) || 1;
    const e1 = { x: raw.x / len, y: raw.y / len, z: raw.z / len };
    const e2 = cross(dir, e1);

    const rings = [];
    for (const { u, v } of stations) {
      const cx = a.x + dir.x * u;
      const cy = a.y + dir.y * u;
      const cz = a.z + dir.z * u;

      if (v < 1e-4) {
        rings.push({ start: positions.length / 3, count: 1 });
        positions.push(cx, cy, cz);
        continue;
      }

      rings.push({ start: positions.length / 3, count: radial });
      for (let k = 0; k < radial; k++) {
        const ang = (k / radial) * TAU;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        positions.push(
          cx + (e1.x * ca + e2.x * sa) * v,
          cy + (e1.y * ca + e2.y * sa) * v,
          cz + (e1.z * ca + e2.z * sa) * v,
        );
      }
    }

    for (let i = 0; i + 1 < rings.length; i++) {
      const lo = rings[i];
      const hi = rings[i + 1];

      if (lo.count === 1) {
        for (let k = 0; k < radial; k++) {
          const k1 = (k + 1) % radial;
          indices.push(lo.start, hi.start + k1, hi.start + k);
        }
      } else if (hi.count === 1) {
        for (let k = 0; k < radial; k++) {
          const k1 = (k + 1) % radial;
          indices.push(lo.start + k, lo.start + k1, hi.start);
        }
      } else {
        for (let k = 0; k < radial; k++) {
          const k1 = (k + 1) % radial;
          indices.push(lo.start + k, lo.start + k1, hi.start + k1);
          indices.push(lo.start + k, hi.start + k1, hi.start + k);
        }
      }
    }
  }

  const count = positions.length / 3;
  return {
    positions: new Float32Array(positions),
    indices: count > 65535 ? new Uint32Array(indices) : new Uint16Array(indices),
  };
}
