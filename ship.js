/**
 * Ship yard hulls — one cuboid per generation, grown from a spec.
 *
 * Classes run A → B → C, each class larger than the last. Dimensions stay
 * inside 50×20×10 m … 100×50×40 m (length × height × width). Turrets sit on
 * the front face, engine bells on the back, and a dark command cube caps the
 * top-rear of the hull.
 */

import * as THREE from 'three';
import { shipName } from './names.js';

export const SHIP_CLASSES = ['A', 'B', 'C'];

const TABLE = {
  A: {
    length: [50, 64], height: [20, 26], width: [10, 16],
    turrets: [2, 3], engines: [2, 3], speed: [80, 130], shield: [150, 320],
  },
  B: {
    length: [66, 82], height: [30, 38], width: [20, 28],
    turrets: [3, 4], engines: [3, 4], speed: [120, 180], shield: [360, 640],
  },
  C: {
    length: [88, 100], height: [44, 50], width: [34, 40],
    turrets: [4, 4], engines: [4, 4], speed: [170, 240], shield: [700, 1150],
  },
};

const rand = (min, max) => min + Math.random() * (max - min);
const randInt = (min, max) => Math.floor(rand(min, max + 1));

export function rollShipSpec(cls) {
  const t = TABLE[cls];
  return {
    cls,
    name: shipName(),
    length: Math.round(rand(...t.length)),
    height: Math.round(rand(...t.height)),
    width: Math.round(rand(...t.width)),
    turretCount: randInt(...t.turrets),
    engineCount: randInt(...t.engines),
    speed: Math.round(rand(...t.speed)),
    shield: Math.round(rand(...t.shield) / 10) * 10,
  };
}

/**
 * An invisible box that encloses the whole hull, turrets, engines and all.
 * It is the ship's physical body: the hull becomes its child and the box is
 * what the flight controller pushes around. `bounds` may be passed in when the
 * caller already measured the finished model.
 */
export function buildShipHitbox(model, bounds = new THREE.Box3().setFromObject(model)) {
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());

  const hitbox = new THREE.Mesh(
    new THREE.BoxGeometry(size.x, size.y, size.z),
    new THREE.MeshBasicMaterial({ visible: false }),
  );
  hitbox.name = 'ship-hitbox';

  // Keep the hull centred inside the box, which is the body being flown.
  model.position.sub(center);
  hitbox.add(model);

  return hitbox;
}

export function buildShip(spec) {
  const group = new THREE.Group();

  const hullMat = new THREE.MeshStandardMaterial({ color: 0xb7c6dd, metalness: 0.55, roughness: 0.4 });
  const turretMat = new THREE.MeshStandardMaterial({ color: 0x8999b0, metalness: 0.7, roughness: 0.35 });
  const engineMat = new THREE.MeshStandardMaterial({ color: 0x5c6b82, metalness: 0.85, roughness: 0.28 });
  const glowMat = new THREE.MeshStandardMaterial({
    color: 0x3d8fd8,
    emissive: 0x1d5fa8,
    emissiveIntensity: 1.6,
    roughness: 0.3,
  });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x0e131b, metalness: 0.4, roughness: 0.65 });
  const edgeMat = new THREE.LineBasicMaterial({ color: 0x9fd4ff, transparent: true, opacity: 0.3 });

  /* 1. The hull cuboid. */
  const hullGeo = new THREE.BoxGeometry(spec.length, spec.height, spec.width);
  group.add(new THREE.Mesh(hullGeo, hullMat));
  group.add(new THREE.LineSegments(new THREE.EdgesGeometry(hullGeo), edgeMat));

  /* 2. Guns on the front face: 2 m × 1 m × 1 m cuboids. */
  const turretGeo = new THREE.BoxGeometry(2, 1, 1);
  const spread = spec.width * 0.66;
  for (let i = 0; i < spec.turretCount; i++) {
    const turret = new THREE.Mesh(turretGeo, turretMat);
    const z = spec.turretCount === 1 ? 0 : -spread / 2 + (spread / (spec.turretCount - 1)) * i;
    turret.position.set(spec.length / 2 + 0.4, spec.height * 0.22, z);
    turret.rotation.y = rand(-0.16, 0.16);
    group.add(turret);
  }

  /* 3. Engine bells on the back face: 5 m radius cylinders. */
  const engineGeo = new THREE.CylinderGeometry(5, 5, 9, 20);
  engineGeo.rotateZ(Math.PI / 2);
  const glowGeo = new THREE.CylinderGeometry(3.6, 3.6, 0.8, 20);
  glowGeo.rotateZ(Math.PI / 2);

  const spacing = 10.6;
  const startZ = -((spec.engineCount - 1) * spacing) / 2;
  for (let i = 0; i < spec.engineCount; i++) {
    const z = startZ + i * spacing;

    const engine = new THREE.Mesh(engineGeo, engineMat);
    engine.position.set(-spec.length / 2 - 2, 0, z);
    group.add(engine);

    const glow = new THREE.Mesh(glowGeo, glowMat);
    glow.position.set(-spec.length / 2 - 6.2, 0, z);
    group.add(glow);
  }

  /* 4. The dark command cube at the top rear: 4 m × 3 m × 4 m. */
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(4, 3, 4), darkMat);
  bridge.position.set(-spec.length / 2 + 6, spec.height / 2 + 1.5, 0);
  group.add(bridge);

  return group;
}
