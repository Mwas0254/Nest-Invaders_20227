/**
 * The cave interior builder — a reusable, procedural cave *inside* a sphere.
 *
 * One call produces one enclosed cavern of radius `R`: a lumpy rock crust that
 * faces inward (you are standing inside it), stalactites and boulders that grow
 * from the crust toward the middle, and a scatter of faintly glowing specks that
 * give the darkness something to read against.
 *
 * Everything is a ratio of `R`, so the build works at any scale:
 *
 *   rock crust        0.88 R … 0.995 R (displaced inward, lumpy)
 *   spikes            0.08 R … 0.30 R long, tapering inward
 *   boulders          0.03 R … 0.08 R across, sat on the crust
 *   specks            0.012 R … 0.028 R, 90–170 of them
 *
 * `group.userData.cave.clearRadius` is the free radius the ship can occupy: it
 * is where the innermost formation ends. That is what the level builder uses to
 * place the hull in open space.
 *
 * The builder is pure Three.js geometry: the caller owns the scene, camera,
 * renderer and controls. `disposeCaveInterior` (or `group.userData.cave.dispose`)
 * frees everything it created.
 */

import * as THREE from 'three';

const TAU = Math.PI * 2;
const Y_AXIS = new THREE.Vector3(0, 1, 0);

export const CAVE_DEFAULTS = {
  /* the crust sits just inside the child sphere, and dips inward by `shellDepth` */
  shellInset: 0.995,
  shellDepth: 0.11,
  shellSegments: 72,
  shellRings: 48,
  /* inward formations */
  spikes: [70, 120],
  spikeLength: [0.08, 0.3],
  spikeRadius: [0.018, 0.055],
  boulders: [26, 44],
  boulderRadius: [0.03, 0.08],
  /* glowing specks on the crust */
  dots: [90, 170],
  dotRadius: [0.012, 0.028],
  /* how much of the free radius is held back as elbow room */
  clearMargin: 0.06,
};

/** Hash a number or string into a 32-bit unsigned seed. */
export function hashSeed(seed) {
  if (typeof seed === 'number') return seed >>> 0;
  const text = String(seed);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic RNG (mulberry32): every cave built from the same seed comes
 * out identically, so a level can be regenerated exactly.
 */
export function seededRandom(seed) {
  let state = hashSeed(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = (random, min, max) => min + random() * (max - min);
const randInt = (random, min, max) => Math.min(max, Math.floor(rand(random, min, max + 1)));

/** A random unit vector, uniform over the sphere. */
function randomDirection(random, target = new THREE.Vector3()) {
  const y = random() * 2 - 1;
  const angle = TAU * random();
  const ring = Math.sqrt(1 - y * y);
  return target.set(ring * Math.cos(angle), y, ring * Math.sin(angle));
}

/**
 * Build one cave interior.
 *
 * @param {object}   [options]
 * @param {object}   [options.center]  world position of the cave's centre
 * @param {number}   [options.R]       master radius; everything else is a ratio
 * @param {number|string} [options.seed]  determines the whole build
 * @param {function} [options.random]  RNG in [0, 1) when no seed is given
 * @param {object}   [options.params]  overrides for CAVE_DEFAULTS
 * @returns {THREE.Group} the finished cavern, ready to add to a scene
 */
export function buildCaveInterior({
  center = { x: 0, y: 0, z: 0 },
  R = 10,
  seed = null,
  random = Math.random,
  params = {},
} = {}) {
  const p = { ...CAVE_DEFAULTS, ...params };

  /* A seed always wins: it makes the generation reproducible. */
  if (seed !== null && seed !== undefined) random = seededRandom(seed);
  const radius = Math.max(1e-4, R);

  const group = new THREE.Group();
  group.name = 'cave-interior';
  group.position.set(center.x ?? 0, center.y ?? 0, center.z ?? 0);

  /* ---------------------------------------------------------------- *
   *  The lumpy crust
   *
   *  Two octaves of sines over the unit direction give a continuous,
   *  seed-driven surface: no two seeds are alike, but every vertex of one
   *  seed agrees with its neighbours, so the crust stays watertight.
   * ---------------------------------------------------------------- */

  const phase = Array.from({ length: 6 }, () => random() * TAU);
  const lumps = (dir) => {
    const a =
      Math.sin(dir.x * 2.3 + phase[0]) *
      Math.sin(dir.y * 2.9 + phase[1]) *
      Math.sin(dir.z * 3.7 + phase[2]);
    const b =
      Math.sin(dir.x * 5.1 + phase[3]) *
      Math.sin(dir.y * 6.3 + phase[4]) *
      Math.sin(dir.z * 4.7 + phase[5]);
    return Math.min(1, Math.max(0, 0.5 + a * 0.34 + b * 0.16));
  };
  const crustRadiusAt = (dir) => radius * (p.shellInset - p.shellDepth * lumps(dir));

  const shellGeometry = new THREE.SphereGeometry(1, p.shellSegments, p.shellRings);
  const positions = shellGeometry.getAttribute('position');
  const direction = new THREE.Vector3();
  let innermost = radius;

  for (let i = 0; i < positions.count; i++) {
    direction.fromBufferAttribute(positions, i).normalize();
    const r = crustRadiusAt(direction);
    positions.setXYZ(i, direction.x * r, direction.y * r, direction.z * r);
    innermost = Math.min(innermost, r);
  }
  positions.needsUpdate = true;
  shellGeometry.computeVertexNormals();

  const crustMaterial = new THREE.MeshStandardMaterial({
    color: 0x2f2822,
    roughness: 0.97,
    metalness: 0.03,
    emissive: 0x05070c,
    emissiveIntensity: 1,
    /* Back faces: the camera is inside the sphere, looking out at the rock. */
    side: THREE.BackSide,
    flatShading: true,
  });

  const crust = new THREE.Mesh(shellGeometry, crustMaterial);
  crust.name = 'cave-crust';
  crust.frustumCulled = false;
  group.add(crust);

  /* ---------------------------------------------------------------- *
   *  Formations growing inward from the crust
   * ---------------------------------------------------------------- */

  const rockMaterial = new THREE.MeshStandardMaterial({
    color: 0x3b322a,
    roughness: 0.94,
    metalness: 0.04,
    emissive: 0x04060a,
    flatShading: true,
  });

  /* One unit cone, reused for every spike; each instance rotates its apex
     toward the centre and stretches to its own length and girth. */
  const spikeCount = randInt(random, p.spikes[0], p.spikes[1]);
  const spikeGeometry = new THREE.ConeGeometry(1, 1, 7, 1, false);
  const spikes = new THREE.InstancedMesh(spikeGeometry, rockMaterial, spikeCount);
  spikes.name = 'cave-stalactites';

  const matrix = new THREE.Matrix4();
  const quaternion = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  const base = new THREE.Vector3();
  const inward = new THREE.Vector3();
  const spot = new THREE.Vector3();

  for (let i = 0; i < spikeCount; i++) {
    randomDirection(random, direction);
    const length = rand(random, p.spikeLength[0], p.spikeLength[1]) * radius;
    const girth = rand(random, p.spikeRadius[0], p.spikeRadius[1]) * radius;

    /* Base sits on the crust, apex points at the centre. */
    base.copy(direction).multiplyScalar(crustRadiusAt(direction) + length * 0.02);
    inward.copy(direction).negate();
    /* A slight lean keeps the spikes from all looking like fence posts. */
    inward
      .add(
        new THREE.Vector3(
          random() * 2 - 1,
          random() * 2 - 1,
          random() * 2 - 1,
        ).multiplyScalar(0.18),
      )
      .normalize();

    spot.copy(base).addScaledVector(inward, length * 0.5);

    /* Cone's +Y is its apex: turn it along the inward direction. */
    quaternion.setFromUnitVectors(Y_AXIS, inward);
    scale.set(girth, length, girth);
    matrix.compose(spot, quaternion, scale);
    spikes.setMatrixAt(i, matrix);

    innermost = Math.min(innermost, base.length() - length - girth * 0.5);
  }

  spikes.instanceMatrix.needsUpdate = true;
  spikes.frustumCulled = false;
  group.add(spikes);

  /* Boulders sat on the crust, to break the silhouette between spikes. */
  const boulderCount = randInt(random, p.boulders[0], p.boulders[1]);
  const boulderGeometry = new THREE.IcosahedronGeometry(1, 0);
  const boulders = new THREE.InstancedMesh(boulderGeometry, rockMaterial, boulderCount);
  boulders.name = 'cave-boulders';

  for (let i = 0; i < boulderCount; i++) {
    randomDirection(random, direction);
    const size = rand(random, p.boulderRadius[0], p.boulderRadius[1]) * radius;

    base.copy(direction).multiplyScalar(crustRadiusAt(direction) - size * 0.35);
    quaternion.setFromEuler(
      new THREE.Euler(random() * TAU, random() * TAU, random() * TAU),
    );
    scale.setScalar(size);
    /* Squashed and stretched a little, so they read as broken rock. */
    scale.set(size * rand(random, 0.8, 1.5), size * rand(random, 0.6, 1.1), size);
    matrix.compose(base, quaternion, scale);
    boulders.setMatrixAt(i, matrix);

    innermost = Math.min(innermost, base.length() - size);
  }

  boulders.instanceMatrix.needsUpdate = true;
  boulders.frustumCulled = false;
  group.add(boulders);

  /* ---------------------------------------------------------------- *
   *  Faint glowing specks on the rock: the only colour in the dark
   * ---------------------------------------------------------------- */

  const dotCount = randInt(random, p.dots[0], p.dots[1]);
  const dotGeometry = new THREE.SphereGeometry(1, 6, 4);
  const dotMaterial = new THREE.MeshBasicMaterial({ toneMapped: false });
  const dots = new THREE.InstancedMesh(dotGeometry, dotMaterial, dotCount);
  dots.name = 'cave-dots';

  const color = new THREE.Color();
  for (let i = 0; i < dotCount; i++) {
    randomDirection(random, direction);
    const spotRadius = rand(random, p.dotRadius[0], p.dotRadius[1]) * radius;
    spot.copy(direction).multiplyScalar(crustRadiusAt(direction) - spotRadius * 0.6);

    quaternion.identity();
    scale.setScalar(spotRadius);
    matrix.compose(spot, quaternion, scale);
    dots.setMatrixAt(i, matrix);

    /* Cool blues with the odd warm ember. */
    const hue = random() < 0.82 ? rand(random, 0.5, 0.62) : rand(random, 0.05, 0.12);
    color.setHSL(hue, rand(random, 0.5, 0.9), rand(random, 0.55, 0.72), THREE.SRGBColorSpace);
    dots.setColorAt(i, color);
  }

  dots.instanceMatrix.needsUpdate = true;
  if (dots.instanceColor) dots.instanceColor.needsUpdate = true;
  dots.frustumCulled = false;
  group.add(dots);

  const clearRadius = Math.max(radius * 0.3, innermost - p.clearMargin * radius);

  group.userData.cave = {
    R: radius,
    /* the crust's nominal radius (the child sphere wall) */
    shellRadius: radius * p.shellInset,
    /* the free space at the middle: spawn and camera keep inside this */
    clearRadius,
    /* the outermost structure, kept for callers that measure outward */
    structureRadius: radius * p.shellInset,
    shellGap: Math.max(0, radius - radius * p.shellInset),
    spikes: spikeCount,
    boulders: boulderCount,
    dots: dotCount,
    seed: seed ?? null,
    dispose: () => disposeCaveInterior(group),
  };

  return group;
}

/** Free every geometry and material a cave interior created, and unparent it. */
export function disposeCaveInterior(group) {
  if (!group) return;
  group.traverse((node) => {
    node.geometry?.dispose();
    const materials = Array.isArray(node.material)
      ? node.material
      : node.material
        ? [node.material]
        : [];
    for (const material of materials) material.dispose();
  });
  group.removeFromParent();
}
