/**
 * Ship yard hulls — one of ten 3D ship designs per roll, scaled to the rolled
 * class and fitted with engines and turrets.
 *
 * Classes run A → B → C, each class larger than the last. Dimensions stay
 * inside 50×20×10 m … 100×50×40 m (length × height × width). Every ship model
 * in `3dmodels/` has its nose along +Z and its engine mount circle at the
 * rear (−Z); the builder turns the nose to +X, puts `engineCount` copies of
 * `engine.glb` on the mount circle, and puts turrets on the nose (the side
 * opposite the engines), flush against the hull mesh.
 */

import * as THREE from 'three';
import { GLTFLoader } from './vendor/jsm/loaders/GLTFLoader.js';
import { ConvexGeometry } from './vendor/jsm/geometries/ConvexGeometry.js';
import { shipName } from './names.js';

export const SHIP_CLASSES = ['A', 'B', 'C'];

/* The ten ship designs and the one engine design. */
export const SHIP_DESIGNS = [
  'ship1.glb', 'ship2.glb', 'ship3.glb', 'ship4.glb', 'ship5.glb',
  'ship6.glb', 'ship7.glb', 'ship8.glb', 'ship9.glb', 'ship10.glb',
];
const ENGINE_DESIGN = 'engine.glb';
const MODEL_DIR = '3dmodels/';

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

/* Turrets: 2 m × 1 m × 1 m boxes, shared by every hull. */
const TURRET_LENGTH = 2;
const TURRET_GEO = new THREE.BoxGeometry(TURRET_LENGTH, 1, 1);
const TURRET_MAT = new THREE.MeshStandardMaterial({ color: 0x8999b0, metalness: 0.7, roughness: 0.35 });

export function rollShipSpec(cls) {
  const t = TABLE[cls];
  return {
    cls,
    name: shipName(),
    design: randInt(0, SHIP_DESIGNS.length - 1),
    length: Math.round(rand(...t.length)),
    height: Math.round(rand(...t.height)),
    width: Math.round(rand(...t.width)),
    turretCount: randInt(...t.turrets),
    engineCount: randInt(...t.engines),
    speed: Math.round(rand(...t.speed)),
    shield: Math.round(rand(...t.shield) / 10) * 10,
    cargoCapacity: Math.round(rand(...({ A: [100, 2000], B: [2000, 6000], C: [6000, 10000] }[cls])) / 10) * 10,
  };
}

/* ---------------------------------------------------------------- *
 *  Model loading (cached; each roll clones a loaded template)
 * ---------------------------------------------------------------- */

function loadGltfScene(file) {
  return new Promise((resolve, reject) => {
    new GLTFLoader().load(`${MODEL_DIR}${file}`, (gltf) => resolve(gltf.scene), undefined, reject);
  });
}

function materialName(mesh) {
  const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  return mat?.name ?? '';
}

/* Shield model, normalised to a centred sphere of radius 1. */
let shieldTemplatePromise = null;
export function loadShieldTemplate() {
  if (!shieldTemplatePromise) {
    shieldTemplatePromise = loadGltfScene('shield.glb').then((scene) => {
      scene.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(scene);
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      const wrap = new THREE.Group();
      wrap.name = 'shield-template';
      scene.position.sub(sphere.center);
      wrap.add(scene);
      wrap.scale.setScalar(1 / Math.max(sphere.radius, 1e-3));
      return wrap;
    });
  }
  return shieldTemplatePromise;
}

let engineTemplatePromise = null;

/**
 * Engine model, normalised: axis along Z, attach face at z = 0, body and
 * flame toward −Z, centred on x = y = 0. Rotating it +90° about Y puts the
 * flame toward −X, ready to sit on a rear-facing mount.
 */
function loadEngineTemplate() {
  if (!engineTemplatePromise) {
    engineTemplatePromise = loadGltfScene(ENGINE_DESIGN).then((scene) => {
      const box = new THREE.Box3().setFromObject(scene);
      const center = box.getCenter(new THREE.Vector3());
      const wrap = new THREE.Group();
      wrap.add(scene);
      scene.position.x -= center.x;
      scene.position.y -= center.y;
      scene.position.z -= box.max.z;
      return { scene: wrap, size: box.getSize(new THREE.Vector3()) };
    });
  }
  return engineTemplatePromise;
}

const shipTemplatePromises = new Map();

/** Ship model, turned so its nose (+Z in the file) points along +X. */
function loadShipTemplate(index) {
  const i = ((index % SHIP_DESIGNS.length) + SHIP_DESIGNS.length) % SHIP_DESIGNS.length;
  if (!shipTemplatePromises.has(i)) {
    shipTemplatePromises.set(i, loadGltfScene(SHIP_DESIGNS[i]).then((scene) => {
      scene.rotation.y += Math.PI / 2;
      scene.updateMatrixWorld(true);

      const hullMeshes = [];
      const mountMeshes = [];
      scene.traverse((o) => {
        if (!o.isMesh) return;
        if (materialName(o) === 'enginemount') mountMeshes.push(o);
        else {
          o.userData.hull = true;
          hullMeshes.push(o);
        }
      });

      const hullBox = new THREE.Box3();
      for (const mesh of hullMeshes) hullBox.union(new THREE.Box3().setFromObject(mesh));
      if (hullBox.isEmpty()) hullBox.setFromObject(scene);
      const mountBox = new THREE.Box3();
      for (const mesh of mountMeshes) mountBox.union(new THREE.Box3().setFromObject(mesh));

      return { scene, hullMeshes, mountMeshes, hullBox, mountBox };
    }));
  }
  return shipTemplatePromises.get(i);
}

/** Start loading every ship and engine model (optional warm-up). */
export function preloadShipModels() {
  return Promise.all([
    loadEngineTemplate(),
    ...SHIP_DESIGNS.map((_, i) => loadShipTemplate(i)),
  ]);
}

let debrisPoolPromise = null;

/**
 * Separable pieces for dungeon debris, taken from all ten ship designs and
 * the engine model. Each pool entry is `{ design, type, label, intactHull,
 * make() }`:
 *
 *   hull          intact ship hull: the largest hull mesh of its design
 *   hull-section  any other hull mesh of the design
 *   engine-mount  a mesh whose material is `enginemount`
 *   engine        a lone copy of `engine.glb`
 *
 * `make()` returns a fresh clone. It shares geometry with the cached model,
 * so the caller clones materials before changing or disposing them. The
 * returned mesh has its source world transform baked in (the nose already
 * points along +X), ready to be centred and scaled.
 */
export function buildDebrisPiecePool() {
  if (!debrisPoolPromise) {
    debrisPoolPromise = (async () => {
      const engineTemplate = await loadEngineTemplate();
      const pool = [];

      const addMeshPiece = (mesh, design, type, label, intactHull) => {
        pool.push({
          design,
          type,
          label,
          intactHull,
          make() {
            const piece = mesh.clone();
            piece.matrix.copy(mesh.matrixWorld);
            piece.matrix.decompose(piece.position, piece.quaternion, piece.scale);
            piece.name = `${type}-${design.replace('.glb', '')}`;
            return piece;
          },
        });
      };

      for (let i = 0; i < SHIP_DESIGNS.length; i++) {
        const template = await loadShipTemplate(i);
        template.scene.updateMatrixWorld(true);

        /* The largest hull mesh (by bounding-box volume) is the intact hull. */
        let largest = null;
        let largestVolume = -1;
        for (const mesh of template.hullMeshes) {
          const box = new THREE.Box3().setFromObject(mesh);
          const size = box.getSize(new THREE.Vector3());
          const volume = size.x * size.y * size.z;
          if (volume > largestVolume) {
            largestVolume = volume;
            largest = mesh;
          }
        }

        for (const mesh of template.hullMeshes) {
          if (mesh === largest) {
            addMeshPiece(mesh, SHIP_DESIGNS[i], 'hull', 'Intact hull', true);
          } else {
            addMeshPiece(mesh, SHIP_DESIGNS[i], 'hull-section', 'Hull section', false);
          }
        }
        for (const mesh of template.mountMeshes) {
          addMeshPiece(mesh, SHIP_DESIGNS[i], 'engine-mount', 'Engine mount', false);
        }
        /* One engine entry per design keeps lone engines fairly common. */
        pool.push({
          design: 'engine.glb',
          type: 'engine',
          label: 'Lone engine',
          intactHull: false,
          make() {
            const piece = engineTemplate.scene.clone(true);
            piece.name = 'engine-debris';
            return piece;
          },
        });

        /* A fully assembled ship of this design: hull, engines and turrets,
           kept whole and given its own ship name. */
        const shipSpec = rollShipSpec('A');
        shipSpec.design = i;
        shipSpec.name = shipName();
        const assembled = await buildShip(shipSpec);
        pool.push({
          design: SHIP_DESIGNS[i],
          type: 'ship',
          label: 'Intact ship',
          shipName: shipSpec.name,
          intactHull: false,
          intactShip: true,
          make() {
            return assembled.clone(true);
          },
        });
      }

      return pool;
    })();
  }
  return debrisPoolPromise;
}

/* ---------------------------------------------------------------- *
 *  Assembly
 * ---------------------------------------------------------------- */

/**
 * Put `count` engines on the mount circle. The engines sit in a row across
 * the circle, each scaled to its share of the circle width, with the flame
 * pointing aft (−X).
 */
function attachEngines(group, template, hullCenter, scale, engineCount, engineTemplate) {
  if (!(engineCount > 0) || template.mountBox.isEmpty()) return;
  const min = template.mountBox.min.clone().sub(hullCenter).multiplyScalar(scale);
  const max = template.mountBox.max.clone().sub(hullCenter).multiplyScalar(scale);
  const radius = Math.min(max.y - min.y, max.z - min.z) / 2;
  if (!(radius > 0)) return;

  const centerY = (min.y + max.y) / 2;
  const centerZ = (min.z + max.z) / 2;
  const faceX = min.x;
  const pitch = (2 * radius) / engineCount;
  const engineWidth = Math.max(engineTemplate.size.x, engineTemplate.size.y);
  const engineScale = (pitch / engineWidth) * 0.94;

  for (let i = 0; i < engineCount; i++) {
    const engine = engineTemplate.scene.clone(true);
    engine.name = 'ship-engine';
    engine.position.set(faceX, centerY, centerZ - radius + pitch * (i + 0.5));
    engine.rotation.y = Math.PI / 2;
    engine.scale.setScalar(engineScale);
    group.add(engine);
  }
}

/**
 * Put turrets on the nose (+X), opposite the engines, with the back of each
 * turret flush on the hull mesh. A ray from the front finds the surface.
 */
function attachTurrets(group, template, hullSize, turretCount) {
  const count = Math.max(0, turretCount | 0);
  if (!count) return;

  group.updateMatrixWorld(true);
  const hullMeshes = [];
  group.traverse((o) => {
    if (o.isMesh && o.userData.hull) hullMeshes.push(o);
  });

  const raycaster = new THREE.Raycaster();
  const origin = new THREE.Vector3();
  const forward = new THREE.Vector3(-1, 0, 0);
  const spread = hullSize.z * 0.5;
  const yTries = [0, 0.15, -0.15, 0.3, -0.3].map((k) => k * hullSize.y);
  const frontX = hullSize.x / 2 + 5;
  const far = hullSize.x + 10;
  let hitX = null;

  for (let i = 0; i < count; i++) {
    const z = count === 1 ? 0 : -spread / 2 + (spread / (count - 1)) * i;
    let point = null;
    if (hullMeshes.length) {
      for (const y of yTries) {
        origin.set(frontX, y, z);
        raycaster.set(origin, forward);
        raycaster.far = far;
        const hits = raycaster.intersectObjects(hullMeshes, false);
        if (hits.length) {
          point = hits[0].point;
          break;
        }
      }
    }
    hitX = point ? point.x : hullSize.x / 2;

    const turret = new THREE.Mesh(TURRET_GEO, TURRET_MAT);
    turret.name = 'ship-turret';
    turret.position.set(hitX + TURRET_LENGTH / 2, point ? point.y : 0, z);
    turret.rotation.y = rand(-0.08, 0.08);
    group.add(turret);
  }
}

/**
 * Build one ship from a rolled spec, loading its model files as needed.
 * Returns a `THREE.Group` with local axes +X = nose, +Y = up, Z = width.
 */
export async function buildShip(spec) {
  const index = Number.isFinite(spec.design) ? spec.design : randInt(0, SHIP_DESIGNS.length - 1);
  const [template, engineTemplate] = await Promise.all([
    loadShipTemplate(index),
    loadEngineTemplate(),
  ]);

  const hullBox = template.hullBox;
  const hullSize = hullBox.getSize(new THREE.Vector3());
  const hullCenter = hullBox.getCenter(new THREE.Vector3());
  const scale = spec.length / Math.max(hullSize.x, 1e-6);

  const group = new THREE.Group();
  group.name = 'ship-hull';

  const model = template.scene.clone(true);
  model.scale.setScalar(scale);
  model.position.copy(hullCenter).multiplyScalar(-scale);
  group.add(model);

  const shipHullSize = hullSize.clone().multiplyScalar(scale);

  attachEngines(group, template, hullCenter, scale, spec.engineCount, engineTemplate);
  attachTurrets(group, template, shipHullSize, spec.turretCount);

  return group;
}

/* ---------------------------------------------------------------- *
 *  Hitbox
 * ---------------------------------------------------------------- */

/**
 * Low-poly copy of the ship mesh: the convex hull of the hull mesh vertices,
 * as an invisible mesh. `bounds` may be passed in when the caller already
 * measured the finished model.
 */
export function buildShipHitbox(model, bounds = new THREE.Box3().setFromObject(model)) {
  const size = bounds.getSize(new THREE.Vector3());
  const center = bounds.getCenter(new THREE.Vector3());

  model.updateMatrixWorld(true);
  const toLocal = new THREE.Matrix4().copy(model.matrixWorld).invert();
  const meshMatrix = new THREE.Matrix4();
  const v = new THREE.Vector3();
  const points = [];

  model.traverse((o) => {
    if (!o.isMesh || !o.userData.hull) return;
    const pos = o.geometry?.attributes?.position;
    if (!pos) return;
    meshMatrix.multiplyMatrices(toLocal, o.matrixWorld);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(meshMatrix).sub(center);
      points.push(v.clone());
    }
  });

  let geometry;
  try {
    geometry = points.length >= 4
      ? new ConvexGeometry(points)
      : new THREE.BoxGeometry(size.x, size.y, size.z);
  } catch (err) {
    console.warn('[ship] convex hitbox failed, using a box', err);
    geometry = new THREE.BoxGeometry(size.x, size.y, size.z);
  }

  const hitbox = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ visible: false }));
  hitbox.name = 'ship-hitbox';

  // Keep the hull centred inside the hitbox, which is the body being flown.
  model.position.sub(center);
  hitbox.add(model);

  return hitbox;
}
