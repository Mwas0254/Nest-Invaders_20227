/**
 * App shell — the stage around the modules.
 *
 * It owns the renderer, the scene and the camera, mounts the "dungeon and ship
 * selection screen" module, and runs the stage that follows it: the flight scene
 * the player is handed to once a hull is locked in.
 */

import * as THREE from 'three';
import { OrbitControls } from './vendor/jsm/controls/OrbitControls.js';
import { CSS2DRenderer } from './vendor/jsm/renderers/CSS2DRenderer.js';
import { ShipController } from './shipController.js';
import { createDungeonShipSelectionScreen } from './dungeonShipSelectionScreen.js';
import { createLevelBuilderModule } from './levelBuilder.js';
import { createJointMinimap } from './flightMinimap.js';
import { loadShieldTemplate } from './ship.js';
import { createRadarDisplay } from './radarDisplay.js';

/* ------------------------------------------------------------------ *
 *  Renderer / scene
 * ------------------------------------------------------------------ */

const canvas = document.getElementById('scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;

const labelRenderer = new CSS2DRenderer();
labelRenderer.setSize(window.innerWidth, window.innerHeight);
labelRenderer.domElement.className = 'label-layer';
document.body.appendChild(labelRenderer.domElement);

const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.5, 4000);
camera.position.set(96, 76, 132);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.075;
controls.enablePan = false;
controls.minDistance = 64;
controls.maxDistance = 420;
controls.rotateSpeed = 0.75;
controls.zoomSpeed = 0.8;
/* 20° breathing room off both poles stops camera spin at the poles. */
controls.minPolarAngle = THREE.MathUtils.degToRad(20);
controls.maxPolarAngle = THREE.MathUtils.degToRad(160);
controls.autoRotate = true;
controls.autoRotateSpeed = 0.3;
controls.addEventListener('start', () => { controls.autoRotate = false; });

scene.add(new THREE.HemisphereLight(0xa9c9ff, 0x080e18, 1.16));

const keyLight = new THREE.DirectionalLight(0xffffff, 2.3);
keyLight.position.set(70, 120, 90);
scene.add(keyLight);

const rimLight = new THREE.DirectionalLight(0x5f9bff, 1.7);
rimLight.position.set(-110, -50, -85);
scene.add(rimLight);

const fillLight = new THREE.DirectionalLight(0xffc48a, 0.75);
fillLight.position.set(-45, 70, -120);
scene.add(fillLight);

const ui = {
  dock: document.querySelector('.dock'),
  hint: document.getElementById('hint'),
  banner: document.getElementById('teleportBanner'),
  bannerKicker: document.querySelector('#teleportBanner .teleport-kicker'),
  bannerText: document.getElementById('teleportText'),
  levelFade: document.getElementById('levelFade'),
  loadPanel: document.getElementById('loadPanel'),
  loadBar: document.getElementById('loadBar'),
  loadFill: document.getElementById('loadFill'),
  loadPct: document.getElementById('loadPct'),
  loadNote: document.getElementById('loadNote'),
  flightStartBtn: document.getElementById('flightStartBtn'),
  levelHud: document.getElementById('levelHud'),
  escBtn: document.querySelector('.hud-esc'),
  fireBtn: document.getElementById('hudFireBtn'),
  boostBtn: document.getElementById('hudBoostBtn'),
  mobileTouchZone: document.getElementById('mobileTouchZone'),
  mobileJoystick: document.getElementById('mobileJoystick'),
  mobileJoystickBase: document.getElementById('mobileJoystickBase'),
  mobileJoystickKnob: document.getElementById('mobileJoystickKnob'),
  pauseMenu: document.getElementById('pauseMenu'),
  pauseReturn: document.getElementById('pauseReturnBtn'),
  pauseAbort: document.getElementById('pauseAbortBtn'),
  minimap: document.getElementById('flightMinimap'),
  minimapCanvas: document.getElementById('minimapCanvas'),
  minimapName: document.getElementById('minimapName'),
  radarPanel: document.getElementById('radarPanel'),
  boostRow: document.getElementById('hudBoostRow'),
  boostBar: document.getElementById('hudBoostBar'),
  boostValue: document.getElementById('hudBoostValue'),
  shieldValue: document.getElementById('hudShieldValue'),
  shieldBar: document.getElementById('hudShieldBar'),
  crosshair: document.getElementById('hudCrosshair'),
  lockHint: document.getElementById('hudLockHint'),
  lockHintLabel: document.getElementById('hudLockHintLabel'),
  ammoPulse: document.getElementById('hudAmmoPulse'),
  ammoMissile: document.getElementById('hudAmmoMissile'),
  ammoHeavy: document.getElementById('hudAmmoHeavy'),
  ammoMiner: document.getElementById('hudAmmoMiner'),
  ammoIndicator: document.getElementById('hudAmmoIndicator'),
  ammoRows: [...document.querySelectorAll('.hud-ammo-row')],
  cargoBtn: document.getElementById('hudCargoBtn'),
  cargoMenu: document.getElementById('cargoMenu'),
  cargoCapacity: document.getElementById('cargoCapacity'),
  cargoLoot: document.getElementById('cargoLoot'),
  cargoAmmoList: document.getElementById('cargoAmmoList'),
  cargoDebrisList: document.getElementById('cargoDebrisList'),
};

const WEAPON_LABELS = [
  ['pulse', 'pulse'],
  ['missile', 'missile'],
  ['heavy', 'heavy'],
  ['miner', 'miner'],
];
let lastWeaponIndex = -1;

/** Mirror the pilot's boost bar into the HUD (blue bar under the shield). */
function updateBoostHud() {
  const s = levelBuilder.getPilot()?.state;
  if (!s || !ui.boostBar) return;
  const charge = Math.max(0, Math.min(1, s.boostCharge ?? 1));
  const pct = Math.round(charge * 100);
  ui.boostBar.style.width = `${pct}%`;
  ui.boostValue.textContent = s.boostDepleted ? 'recharging' : `${pct}%`;
  ui.boostRow?.classList.toggle('is-depleted', Boolean(s.boostDepleted));
}

/** Mirror the shield health into the HUD shield value and bar. */
function updateShieldHud() {
  const raw = Number(levelBuilder.getShieldHealth?.() ?? 100);
  const health = Math.max(0, Math.min(100, Number.isFinite(raw) ? raw : 100));
  if (ui.shieldValue) ui.shieldValue.textContent = `${Math.round(health)}%`;
  if (ui.shieldBar) ui.shieldBar.style.width = `${health}%`;
}

/** Ammo readout for the HUD and cargo menu; endless ammo shows an infinity symbol. */
function ammoText(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '\u221e';
  return String(Math.max(0, Math.round(n)));
}

/** Mirror the cargo hold's ammo into the HUD rows and move the selector. */
function updateAmmoHud() {
  const cargo = levelBuilder.getCargo?.();
  const ammo = cargo?.ammo && typeof cargo.ammo === 'object'
    ? cargo.ammo
    : { pulse: 0, missile: 0, heavy: 0, miner: 0 };
  if (ui.ammoPulse) ui.ammoPulse.textContent = String(Math.max(0, Math.round(ammo.pulse ?? 0)));
  if (ui.ammoMissile) ui.ammoMissile.textContent = String(Math.max(0, Math.round(ammo.missile ?? 0)));
  if (ui.ammoHeavy) ui.ammoHeavy.textContent = String(Math.max(0, Math.round(ammo.heavy ?? 0)));
  if (ui.ammoMiner) ui.ammoMiner.textContent = ammoText(ammo.miner);

  const index = Math.max(0, Math.min(ui.ammoRows.length - 1, levelBuilder.getWeaponIndex?.() ?? 0));
  const row = ui.ammoRows[index];
  if (
    ui.ammoIndicator
    && row
    && (index !== lastWeaponIndex || !ui.ammoIndicator.style.getPropertyValue('--h'))
  ) {
    ui.ammoIndicator.style.setProperty('--y', `${row.offsetTop}px`);
    ui.ammoIndicator.style.setProperty('--h', `${row.offsetHeight}px`);
  }
  lastWeaponIndex = index;
  if (ui.cargoMenu && !ui.cargoMenu.hidden) renderCargo();
}

/** Mirror the current aim target into the centre crosshair's style. */
function updateCrosshairState() {
  const crosshair = ui.crosshair;
  if (!crosshair) return;
  crosshair.classList.remove('is-enemy', 'is-debris', 'is-lock-enemy', 'is-lock-debris');
  const aim = levelBuilder.getAimTarget?.();
  if (aim?.kind === 'enemy') crosshair.classList.add('is-enemy');
  else if (aim?.kind === 'debris') crosshair.classList.add('is-debris');
  const lock = levelBuilder.getTargetLock?.();
  const locked = Boolean(lock);
  crosshair.classList.toggle('is-locked', locked);
  if (locked) {
    crosshair.classList.add(lock.kind === 'enemy' ? 'is-lock-enemy' : 'is-lock-debris');
  }
  /* The hint shows only while the crosshair is on an enemy or debris. */
  const onTarget = aim?.kind === 'enemy' || aim?.kind === 'debris';
  if (ui.lockHint) {
    ui.lockHint.classList.toggle('is-visible', locked || onTarget);
    ui.lockHint.classList.toggle('is-locked', locked);
    if (ui.lockHintLabel) ui.lockHintLabel.textContent = locked ? 'unlock' : 'lock on';
  }
}

/** Paint the floating cargo bay / hold panel from the level's cargo record. */
function renderCargo() {
  const cargo = levelBuilder.getCargo?.();
  if (!cargo) return;
  const ammo = cargo.ammo && typeof cargo.ammo === 'object' ? cargo.ammo : {};
  if (ui.cargoCapacity) {
    ui.cargoCapacity.textContent = `${Math.round(Number(cargo.capacity) || 0)} t`;
  }
  if (ui.cargoLoot) ui.cargoLoot.textContent = `${Math.round(Number(cargo.loot) || 0)} t`;
  if (ui.cargoAmmoList) {
    ui.cargoAmmoList.replaceChildren(...WEAPON_LABELS.map(([key, label]) => {
      const item = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = label;
      const count = document.createElement('b');
      count.textContent = ammoText(ammo[key]);
      item.append(name, count);
      return item;
    }));
  }
  if (ui.cargoDebrisList) {
    const list = Array.isArray(cargo.debris) ? cargo.debris : [];
    if (!list.length) {
      const empty = document.createElement('li');
      empty.className = 'is-empty';
      empty.textContent = 'none yet';
      ui.cargoDebrisList.replaceChildren(empty);
    } else {
      /* Group the same debris kind into one row with a count. */
      const counts = new Map();
      for (const piece of list) {
        const key = `${piece.name ?? piece.label ?? 'debris'}\u0000${piece.type ?? ''}`;
        const entry = counts.get(key) ?? {
          name: piece.name ?? piece.label ?? 'debris',
          type: piece.type ?? '',
          count: 0,
        };
        entry.count += 1;
        counts.set(key, entry);
      }
      ui.cargoDebrisList.replaceChildren(...[...counts.values()].map((entry) => {
        const item = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = entry.name;
        const count = document.createElement('span');
        count.className = 'cargo-debris-count';
        count.textContent = `×${entry.count}`;
        item.append(name, count);
        return item;
      }));
    }
  }
}

/* The saved joint route, floating in the bottom-right corner of flight and level. */
const minimap = createJointMinimap({
  canvas: ui.minimapCanvas,
  card: ui.minimap,
  nameEl: ui.minimapName,
});

/* The landing sequence: green banner, banner fade, black, level fade-in. */
const LOCK_HOLD_MS = 1000;
const BANNER_FADE_MS = 540;
const FADE_BLACK_MS = 460;

/* ------------------------------------------------------------------ *
 *  Module: dungeon and ship selection screen
 * ------------------------------------------------------------------ */

let stage = 'selection'; // 'selection' | 'flight'

const screen = createDungeonShipSelectionScreen({
  scene,
  camera,
  controls,
  renderer,
  labelRenderer,
  onShipLocked: enterFlight,
  onSpeedChange: (multiplier) => applyShipSpeedMultiplier(multiplier),
});

/** Apply the dev console's ship-speed multiplier to the active controller. */
function applyShipSpeedMultiplier(multiplier) {
  const n = Number(multiplier);
  if (!Number.isFinite(n)) return;
  shipController?.setSpeedMultiplier(n);
  levelBuilder.getPilot()?.setSpeedMultiplier(n);
}

/* ------------------------------------------------------------------ *
 *  The stage after it — the flight scene
 * ------------------------------------------------------------------ */

const FLIGHT_FAR = 4000;

const flightScene = new THREE.Scene();
flightScene.background = new THREE.Color(0x000000);

const flightCamera = new THREE.PerspectiveCamera(
  42,
  window.innerWidth / window.innerHeight,
  0.5,
  FLIGHT_FAR,
);

/* Flight orbit matches the level's orbit controls: left-drag orbits, the
   wheel zooms, panning is off, and damping, rotate and zoom speeds are the
   same as the level camera. */
const flightControls = new OrbitControls(flightCamera, renderer.domElement);
flightControls.enabled = false;
flightControls.enableDamping = true;
flightControls.dampingFactor = 0.08;
flightControls.enablePan = false;
flightControls.enableZoom = true;
flightControls.rotateSpeed = 0.7;
flightControls.zoomSpeed = 0.8;
/* 20° breathing room off both poles stops camera spin at the poles. */
flightControls.minPolarAngle = THREE.MathUtils.degToRad(20);
flightControls.maxPolarAngle = THREE.MathUtils.degToRad(160);
flightControls.target.set(0, 0, 0);

flightScene.add(new THREE.HemisphereLight(0xbcd4ff, 0x05080f, 1.0));

const flightSun = new THREE.DirectionalLight(0xffffff, 2.6);
flightSun.position.set(140, 200, 110);
flightScene.add(flightSun);

const flightRim = new THREE.DirectionalLight(0x6d9dff, 1.3);
flightRim.position.set(-170, -70, -140);
flightScene.add(flightRim);

/* Point light mirrored across the ship from the camera: same distance as the
   camera, on the opposite side of the hull, so it sits on the line of sight.
   Decay 0 keeps it bright at any camera distance. */
const flightBackLight = new THREE.PointLight(0xcfe0ff, 2.8, 0, 0);
flightBackLight.name = 'camera-back-light';
flightScene.add(flightBackLight);

/** Put the flight point light opposite the camera, mirrored through the ship. */
function updateFlightBackLight() {
  const shipPos = flightShip ? flightShip.position : flightControls.target;
  flightBackLight.position.copy(shipPos).multiplyScalar(2).sub(flightCamera.position);
}

/**
 * White stars scattered just inside the camera's far clipping plane. They are
 * a child of the camera, so they stay pinned to the backdrop — near enough to
 * the far plane to hold focus, far enough to sit still while the ship moves.
 */
function buildStarfield(count, radius) {
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);

  for (let i = 0; i < count; i++) {
    const y = Math.random() * 2 - 1;
    const angle = Math.random() * Math.PI * 2;
    const ring = Math.sqrt(1 - y * y);
    const r = radius * (0.9 + Math.random() * 0.1);

    positions[i * 3] = ring * Math.cos(angle) * r;
    positions[i * 3 + 1] = y * r;
    positions[i * 3 + 2] = ring * Math.sin(angle) * r;

    const brightness = 0.55 + Math.random() * 0.45;
    colors[i * 3] = brightness;
    colors[i * 3 + 1] = brightness;
    colors[i * 3 + 2] = brightness;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const mat = new THREE.PointsMaterial({
    size: 1.8,
    sizeAttenuation: false,
    vertexColors: true,
    transparent: true,
    opacity: 0.95,
    depthWrite: false,
  });

  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  return points;
}

const stars = buildStarfield(1800, FLIGHT_FAR * 0.93);
stars.visible = false;
flightCamera.add(stars);
flightScene.add(flightCamera);

let shipController = null;
let flightShip = null;
let flightSelection = null;
let flightRadius = 60;
let flightFit = 120;

/* The bottom-left level HUD: a small 3D radar, fed by the level's radar. */
const radarDisplay = createRadarDisplay({ container: ui.radarPanel });

/* The stage after the flight: the level built from the selection record. */
const levelBuilder = createLevelBuilderModule({
  renderer,
  onRadarDetect: (contact) => radarDisplay?.addContact(contact),
});

/* ------------------------------------------------------------------ *
 *  Debris around the hull
 * ------------------------------------------------------------------ */

/**
 * 11 loose cubes a few metres across ride with the hull, plus 5 purple slabs
 * bigger than the hull that are not attached to it at all: they are their own
 * free bodies in the flight scene, left behind as soon as the ship thrusts.
 * Every cube keeps at least 10 m of clear space from the hull, and a slab runs
 * from just over the hull's longest side up to 2.2× it.
 */
const DEBRIS_COUNT = 11;
const DEBRIS_GAP = 10;          // metres of clear space between cube and hull
const SLAB_COUNT = 5;
const SLAB_SCALE = [1.1, 2.2];  // × the hull's longest side

/* The small cubes are children of the hull, so they travel with the ship. */
const debris = new THREE.Group();
debris.name = 'debris';
const debrisCubes = [];

/* The purple slabs live in world space, with nobody to carry them. */
const freeDebris = new THREE.Group();
freeDebris.name = 'free-debris';
const freeSlabs = [];
flightScene.add(freeDebris);

const rand = (min, max) => min + Math.random() * (max - min);

function clearDebris() {
  for (const group of [debris, freeDebris]) {
    for (const cube of group.children) {
      cube.geometry?.dispose();
      cube.material?.dispose();
    }
    group.clear();
  }
  debrisCubes.length = 0;
  freeSlabs.length = 0;
}

function randomDirection() {
  return new THREE.Vector3(
    Math.random() * 2 - 1,
    Math.random() * 2 - 1,
    Math.random() * 2 - 1,
  ).normalize();
}

/**
 * Distance from the hull's centre at which a cube of edge `size` keeps its
 * nearest corner `DEBRIS_GAP` metres off the hull: the hull's bounding radius,
 * plus the cube's own half-diagonal on the way out, plus the gap.
 */
function debrisDistance(hullRadius, size, extra) {
  return hullRadius + DEBRIS_GAP + (size * Math.SQRT2) / 2 + extra;
}

function addDebrisCube(size, color, distance, { free = false } = {}) {
  const cube = new THREE.Mesh(
    new THREE.BoxGeometry(size, size, size),
    new THREE.MeshStandardMaterial({
      color,
      emissive: color.clone().multiplyScalar(0.22),
      roughness: 0.55,
      metalness: 0.2,
    }),
  );

  cube.position.copy(randomDirection()).multiplyScalar(distance);
  cube.rotation.set(
    Math.random() * Math.PI,
    Math.random() * Math.PI,
    Math.random() * Math.PI,
  );

  if (free) {
    /* A free slab keeps its own slow heading and tumble in world space. */
    freeDebris.add(cube);
    freeSlabs.push({
      mesh: cube,
      velocity: randomDirection().multiplyScalar(rand(0.2, 1.4)),
      spin: new THREE.Vector3(rand(-0.12, 0.12), rand(-0.12, 0.12), rand(-0.12, 0.12)),
    });
    return;
  }

  debris.add(cube);

  /* A gentle tumble about every axis, each cube at its own rate. */
  debrisCubes.push({
    mesh: cube,
    spin: new THREE.Vector3(rand(-0.28, 0.28), rand(-0.28, 0.28), rand(-0.28, 0.28)),
  });
}

function scatterDebris({ hullRadius, shipLength }) {
  clearDebris();

  /* The small cubes that used to hover around the hull are removed; the hull
     now carries a shield model instead (see enterFlight). */

  /* 5 violet slabs, each bigger than the hull but never past 2.2× it, held out
     beyond the orbit the camera starts on so they frame the ship. They are
     free bodies in the scene, not passengers on the hull. */
  for (let i = 0; i < SLAB_COUNT; i++) {
    const size = shipLength * rand(SLAB_SCALE[0], SLAB_SCALE[1]);
    const color = new THREE.Color().setHSL(
      0.74 + rand(-0.03, 0.03),
      rand(0.68, 0.88),
      rand(0.36, 0.5),
      THREE.SRGBColorSpace,
    );
    addDebrisCube(
      size,
      color,
      debrisDistance(hullRadius, size, hullRadius * rand(2.2, 4)),
      { free: true },
    );
  }
}

/* ------------------------------------------------------------------ *
 *  Flight helpers
 * ------------------------------------------------------------------ */

/** Orbit distance at which the whole hull always fits in frame. */
function computeFlightFit() {
  const vHalf = THREE.MathUtils.degToRad(flightCamera.fov) / 2;
  const hHalf = Math.atan(Math.tan(vHalf) * flightCamera.aspect);
  const half = Math.min(vHalf, hHalf);
  return (flightRadius / Math.sin(half)) * 1.12;
}

/** Reframe after a resize: the hull may never leave the frame or clip. */
function fitFlightCamera() {
  flightFit = computeFlightFit();
  flightControls.minDistance = flightFit;
  flightControls.maxDistance = flightFit * 4;

  const offset = flightCamera.position.clone().sub(flightControls.target);
  if (offset.length() < flightFit) {
    flightCamera.position.copy(flightControls.target).add(offset.setLength(flightFit));
  }
}

/** The selection screen handed its record over: fly that hull. */
function enterFlight(selection) {
  if (stage === 'flight' || !selection?.shipHitbox) return;

  stage = 'flight';
  flightSelection = selection;
  controls.enabled = false;
  controls.autoRotate = false;

  const hitbox = selection.shipHitbox;
  hitbox.position.set(0, 0, 0);
  flightScene.add(hitbox);
  flightShip = hitbox;

  /* Measured before the debris is hung on the hull, so the encounter's framing
     stays the ship's own size. */
  const bounds = new THREE.Box3().setFromObject(hitbox);
  const hull = bounds.getBoundingSphere(new THREE.Sphere());
  const hullSize = bounds.getSize(new THREE.Vector3());
  flightRadius = Math.max(40, hull.radius);

  /* Shield model around the hull (3dmodels/shield.glb): invisible after a
     blue flash. The old flight shield, if any, is removed first. */
  hitbox.getObjectByName('ship-shield')?.removeFromParent();
  /* The flight camera sits closer to the hull than the level camera, so the
     shield radius is capped to fit the flight frame. This keeps it the same
     on-screen size as the level shield instead of filling the view. */
  const vHalf = THREE.MathUtils.degToRad(flightCamera.fov) / 2;
  const flightFitDistance = (flightRadius / Math.sin(vHalf)) * 1.12;
  const flightShieldRadius = Math.min(
    Math.max(2, hull.radius * 1.25),
    flightFitDistance * Math.sin(vHalf) * 0.9,
  );
  const addFlightShield = (template) => {
    if (flightShip !== hitbox || stage !== 'flight') return;
    const material = new THREE.MeshStandardMaterial({
      color: 0x3fa9ff,
      emissive: 0x2f9bff,
      emissiveIntensity: 2,
      transparent: true,
      opacity: 1,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false,
    });
    let shield;
    if (template) {
      shield = template.clone(true);
      shield.traverse((o) => { if (o.isMesh) o.material = material; });
      shield.scale.setScalar(flightShieldRadius);
    } else {
      shield = new THREE.Mesh(new THREE.IcosahedronGeometry(flightShieldRadius, 1), material);
    }
    shield.name = 'ship-shield';
    hitbox.add(shield);
    setTimeout(() => { material.opacity = 0; }, 1600);
  };
  loadShieldTemplate()
    .then(addFlightShield)
    .catch(() => addFlightShield(null));

  /* Start behind and above the stern, far enough out that the whole hull is in
     frame, with the orbit limits pinned to that framing. */
  flightFit = computeFlightFit();
  flightControls.minDistance = flightFit;
  flightControls.maxDistance = flightFit * 4;
  flightControls.target.set(0, 0, 0);
  flightCamera.position.set(-0.74, 0.36, 0.58).normalize().multiplyScalar(flightFit);
  flightCamera.updateMatrixWorld(true);
  flightControls.update();
  stars.visible = true;
  flightControls.enabled = true;

  /* The whole field is a child of the hull, so it flies with the ship. */
  hitbox.add(debris);
  scatterDebris({
    hullRadius: hull.radius,
    shipLength: Math.max(hullSize.x, hullSize.y, hullSize.z),
  });

  ui.bannerKicker.textContent = 'lock acquired';
  ui.banner.classList.remove('is-locked', 'is-fading');
  ui.bannerText.textContent =
    `locking on to ${selection.hiveName}, awaiting teleport, remain seated.....`;
  ui.banner.hidden = false;

  /* The record carries the hull's control envelope; the flight screen flies
     those numbers rather than hard-coding its own. */
  const shipControl = selection.shipControl ?? {};
  shipController = new ShipController({
    shipGroup: hitbox,
    shipMesh: selection.shipMesh,
    camera: flightCamera,
    controls: flightControls,
    domElement: renderer.domElement,
    forwardAxis: shipControl.forwardAxis
      ? new THREE.Vector3(
          shipControl.forwardAxis.x,
          shipControl.forwardAxis.y,
          shipControl.forwardAxis.z,
        )
      : new THREE.Vector3(1, 0, 0),
    rollAxis: shipControl.rollAxis,
    acceleration: shipControl.acceleration,
    damping: shipControl.damping,
    turnSpeed: shipControl.turnSpeed,
    bankAngle: shipControl.bankAngle,
    speedMultiplier: selection.shipSpeedMultiplier ?? shipControl.speedMultiplier ?? 1,
  });
  shipController.attach();
  screen.setStage('flight');

  /* The corner minimap: the locked joint route and the hive around it, the same
     card the ship yard shows, floating and turning while the hull flies. */
  minimap?.show({
    hive: selection.hiveName,
    geometry: (selection.savedMeshCopy ?? selection.savedMesh)?.geometry,
    entry: selection.entryPoint,
    heart: selection.heart,
    route: selection.route,
  });

  /* The load bar waits under the menu until the level builder is started. */
  ui.loadPanel.hidden = false;
  setLoadProgress(0, 'dungeon assets · queued');
  if (ui.flightStartBtn) {
    ui.flightStartBtn.hidden = false;
    ui.flightStartBtn.disabled = false;
  }

  ui.dock.style.display = 'none';
  ui.hint.textContent = 'W A S D thrust · hold space boost · drag to orbit · scroll to zoom · Enter to teleport';
  labelRenderer.domElement.style.display = 'none';

  updateFlightBackLight();
  renderer.render(flightScene, flightCamera);
}

/**
 * The teleport lands: every asset is loaded into the level scene first, then
 * the banner turns green, fades out, and the black sheet hands the view over
 * to the new level as it fades in.
 */
let levelEntry = null;

/** Paint the load bar under the menu and its percentage. */
function setLoadProgress(pct, note) {
  const value = Math.max(0, Math.min(100, Math.round(pct)));
  ui.loadFill.style.width = `${value}%`;
  ui.loadPct.textContent = `${value}%`;
  ui.loadBar.setAttribute('aria-valuenow', String(value));
  if (note) ui.loadNote.textContent = note;
}

async function enterLevel() {
  if (stage !== 'flight' || !flightSelection || levelEntry) return;

  if (ui.flightStartBtn) {
    ui.flightStartBtn.hidden = true;
    ui.flightStartBtn.disabled = true;
  }

  const token = Symbol('level-entry');
  levelEntry = token;

  shipController?.detach();
  shipController = null;
  mobileThrustKeys.clear();
  flightControls.enabled = false;
  controls.enabled = false;

  /* Pick up a speed change made in the dev console while in flight. */
  const speedMultiplier = screen.getSpeedMultiplier();
  flightSelection.shipSpeedMultiplier = speedMultiplier;
  if (flightSelection.shipControl) flightSelection.shipControl.speedMultiplier = speedMultiplier;

  /* The level builder streams its assets in over the next frames and reports
     how far it has got; the bar follows that percentage until every asset is
     loaded, and only then does the banner turn green. */
  ui.loadPanel.hidden = false;
  setLoadProgress(0, 'dungeon assets · queued');
  radarDisplay?.reset();

  await levelBuilder.load(flightSelection, {
    onProgress: (pct, note) => {
      if (levelEntry !== token) return;
      setLoadProgress(pct, note);
    },
  });

  if (levelEntry !== token) return;

  /* Everything the level needs is in place before the banner says so. */
  levelBuilder.resize();

  ui.bannerKicker.textContent = 'locked in';
  ui.bannerText.textContent =
    `locked in · ${flightSelection.hiveName ?? 'cave'} · entering dungeon....`;
  ui.banner.classList.remove('is-fading');
  ui.banner.classList.add('is-locked');
  ui.banner.hidden = false;

  const fadeOutBanner = () => {
    if (levelEntry !== token) return;
    ui.banner.classList.add('is-fading');
  };

  const hideUnderBlack = () => {
    if (levelEntry !== token) return;
    ui.banner.hidden = true;
    ui.banner.classList.remove('is-locked', 'is-fading');
    ui.loadPanel.hidden = true;
    ui.levelFade.classList.add('is-on');
  };

  const revealLevel = () => {
    if (levelEntry !== token) return;
    stage = 'level';
    screen.setStage('level');
    levelBuilder.resize();
    levelBuilder.render();
    ui.levelFade.classList.remove('is-on');
    ui.hint.textContent = 'W A S D thrust · hold space boost · right click fire · wheel changes weapon · F lock target · drag to orbit';
    labelRenderer.domElement.style.display = 'none';
    document.body.classList.add('in-level');
    if (ui.levelHud) ui.levelHud.hidden = false;
    lastWeaponIndex = -1;
    updateBoostHud();
    updateShieldHud();
    updateAmmoHud();
    if (ui.cargoMenu) ui.cargoMenu.hidden = true;
    ui.cargoBtn?.setAttribute('aria-pressed', 'false');
    updateCrosshairState();
    radarDisplay?.resize();
    radarDisplay?.update(0, levelBuilder.getRadar());
    minimap?.resize();
    updateMinimapShip();
    minimap?.update(performance.now(), 0);
  };

  setTimeout(fadeOutBanner, LOCK_HOLD_MS);
  setTimeout(hideUnderBlack, LOCK_HOLD_MS + BANNER_FADE_MS);
  setTimeout(revealLevel, LOCK_HOLD_MS + BANNER_FADE_MS + FADE_BLACK_MS);
  setTimeout(() => {
    if (levelEntry === token) levelEntry = null;
  }, LOCK_HOLD_MS + BANNER_FADE_MS + FADE_BLACK_MS + 440);
}

/* ------------------------------------------------------------------ *
 *  In-level pause menu: Esc or the Esc button freezes the mission
 * ------------------------------------------------------------------ */

let paused = false;

/** Feed the player's level position to the minimap as a green dot. */
function updateMinimapShip() {
  const scale = levelBuilder.getLevel()?.levelScale;
  const position = levelBuilder.getPlayerPosition?.();
  if (!position || !(scale > 0)) {
    minimap?.setShip(null);
    return;
  }
  /* levelRoot scales the baked hive by `scale` and moves its centre to the
     origin; the minimap holds the same centred mesh, so divide by the scale. */
  minimap?.setShip({ x: position.x / scale, y: position.y / scale, z: position.z / scale });
}

/** Open or close the floating mission menu; the level is frozen while open. */
function setPaused(on) {
  if (stage !== 'level') return;
  paused = Boolean(on);
  ui.pauseMenu.hidden = !paused;
  const pilot = levelBuilder.getPilot();
  if (pilot) {
    pilot.enabled = !paused;
    if (paused) { pilot.keys.clear(); pilot.mobileKeys?.clear(); }
  }
  levelBuilder.render();
}

/** Abort: drop the level and hand the screen back to the hive select menu. */
function abortMission() {
  if (stage !== 'level') return;
  paused = false;
  ui.pauseMenu.hidden = true;
  if (ui.cargoMenu) ui.cargoMenu.hidden = true;
  ui.cargoBtn?.setAttribute('aria-pressed', 'false');
  levelBuilder.unload();
  clearMobileThrust();
  releaseMobileBoost();
  radarDisplay?.reset();
  minimap?.hide();
  ui.levelHud.hidden = true;
  if (ui.flightStartBtn) ui.flightStartBtn.hidden = true;
  document.body.classList.remove('in-level');
  ui.levelFade.classList.remove('is-on');
  stage = 'selection';
  screen.setStage('selection');
  levelEntry = null;
  flightSelection = null;

  ui.dock.style.display = '';
  ui.hint.textContent = 'drag to orbit · scroll to zoom · click an entry point';
  labelRenderer.domElement.style.display = '';
  screen.returnToHive();
  lastFrame = performance.now();
  screen.renderOnce(performance.now());
}

ui.escBtn?.addEventListener('click', () => setPaused(true));
ui.pauseReturn?.addEventListener('click', () => setPaused(false));
ui.pauseAbort?.addEventListener('click', abortMission);

/* Cargo bay / hold button shows or hides the floating cargo menu. */
ui.cargoBtn?.addEventListener('click', () => {
  if (!ui.cargoMenu) return;
  ui.cargoMenu.hidden = !ui.cargoMenu.hidden;
  ui.cargoBtn.setAttribute('aria-pressed', String(!ui.cargoMenu.hidden));
  if (!ui.cargoMenu.hidden) renderCargo();
});

window.addEventListener('keydown', (event) => {
  if (stage !== 'level' || event.key !== 'Escape') return;
  event.preventDefault();
  setPaused(!paused);
});

/* F toggles target lock on the closest enemy or debris under the crosshair. */
window.addEventListener('keydown', (event) => {
  if (stage !== 'level' || paused || event.repeat) return;
  if (String(event.key || '').toLowerCase() !== 'f') return;
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  event.preventDefault();
  levelBuilder.toggleTargetLock?.();
  updateCrosshairState();
});

/* ------------------------------------------------------------------ *
 *  Pointer input — the selection screen picks the entries
 * ------------------------------------------------------------------ */

renderer.domElement.addEventListener('pointerdown', (event) => {
  if (stage !== 'selection') return;
  screen.pointerDown(event);
});

renderer.domElement.addEventListener('pointerup', (event) => {
  if (stage !== 'selection') return;
  screen.pointerUp(event);
});

renderer.domElement.addEventListener('pointermove', (event) => {
  if (stage !== 'selection') return;
  screen.pointerMove(event);
});

/* Right click fires the turrets while in the level. */
renderer.domElement.addEventListener('contextmenu', (event) => {
  if (stage === 'level') event.preventDefault();
});

renderer.domElement.addEventListener('pointerdown', (event) => {
  if (stage !== 'level' || event.button !== 2) return;
  event.preventDefault();
  levelBuilder.startFiring?.();
});

window.addEventListener('pointerup', (event) => {
  if (stage !== 'level' || event.button !== 2) return;
  levelBuilder.stopFiring?.();
});

/* Mouse wheel in the level changes the weapon; the ammo selector scrolls too.
   Window capture runs before OrbitControls, so the wheel does not zoom. */
window.addEventListener('wheel', (event) => {
  if (stage !== 'level' || paused) return;
  const dir = Math.sign(event.deltaY);
  if (!dir) return;
  event.preventDefault();
  event.stopPropagation();
  levelBuilder.cycleWeapon?.(dir);
  updateAmmoHud();
}, { capture: true, passive: false });

/* The flight stage's Start button does the same as Enter. */
ui.flightStartBtn?.addEventListener('click', () => {
  if (stage !== 'flight') return;
  enterLevel();
});

/* Enter teleports out of the flight and into the level. */
window.addEventListener('keydown', (event) => {
  if (stage !== 'flight' || event.key !== 'Enter') return;
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  enterLevel();
});

/* ------------------------------------------------------------------ *
 *  Ammo tap-to-select: tapping a row in the ammo HUD picks that weapon.
 * ------------------------------------------------------------------ */

ui.ammoRows.forEach((row, index) => {
  row.style.cursor = 'pointer';
  row.addEventListener('click', () => {
    if (stage !== 'level' || paused) return;
    levelBuilder.setWeaponIndex?.(index);
    updateAmmoHud();
  });
});

/* ------------------------------------------------------------------ *
 *  Mobile fire button: hold to fire while the level is running.
 * ------------------------------------------------------------------ */

let mobileFireHeld = false;
const releaseMobileFire = () => {
  if (!mobileFireHeld) return;
  mobileFireHeld = false;
  if (stage === 'level') levelBuilder.stopFiring?.();
};
ui.fireBtn?.addEventListener('pointerdown', (event) => {
  if (stage !== 'level' || paused) return;
  event.preventDefault();
  mobileFireHeld = true;
  levelBuilder.startFiring?.();
});
ui.fireBtn?.addEventListener('pointerup', releaseMobileFire);
ui.fireBtn?.addEventListener('pointerleave', releaseMobileFire);
ui.fireBtn?.addEventListener('pointercancel', releaseMobileFire);
window.addEventListener('blur', releaseMobileFire);

/* ------------------------------------------------------------------ *
 *  Mobile boost button: hold to boost while flying or in a mission.
 * ------------------------------------------------------------------ */

let mobileBoostHeld = false;
const releaseMobileBoost = () => {
  if (!mobileBoostHeld) return;
  mobileBoostHeld = false;
  const pilot = activePilot();
  pilot?.stopBoost?.();
};
ui.boostBtn?.addEventListener('pointerdown', (event) => {
  const inPlay = stage === 'flight' || stage === 'level';
  if (!inPlay || paused) return;
  event.preventDefault();
  mobileBoostHeld = true;
  activePilot()?.startBoost?.();
});
ui.boostBtn?.addEventListener('pointerup', releaseMobileBoost);
ui.boostBtn?.addEventListener('pointerleave', releaseMobileBoost);
ui.boostBtn?.addEventListener('pointercancel', releaseMobileBoost);
window.addEventListener('blur', releaseMobileBoost);

/* ------------------------------------------------------------------ *
 *  Mobile floating joystick on the left half of the screen.
 * ------------------------------------------------------------------ */

const MOBILE_JOYSTICK_RADIUS = 52;
let mobileJoystickTouchId = null;
const mobileJoystickOrigin = { x: 0, y: 0 };
const mobileThrustKeys = new Set();

function mobileControlsEnabled() {
  return (
    window.matchMedia('(pointer: coarse)').matches &&
    (navigator.maxTouchPoints || 0) > 0
  );
}

function activePilot() {
  if (stage === 'level') return levelBuilder.getPilot?.() ?? null;
  if (stage === 'flight') return shipController ?? null;
  return null;
}

function setMobileThrust(keys) {
  const pilot = activePilot();
  if (!pilot?.mobileKeys) return;
  for (const key of mobileThrustKeys) pilot.mobileKeys.delete(key);
  mobileThrustKeys.clear();
  for (const key of keys) {
    mobileThrustKeys.add(key);
    pilot.mobileKeys.add(key);
  }
}

function clearMobileThrust() {
  setMobileThrust(new Set());
}

function showMobileJoystick(x, y) {
  const el = ui.mobileJoystick;
  if (!el) return;
  el.style.left = `${x - MOBILE_JOYSTICK_RADIUS}px`;
  el.style.top = `${y - MOBILE_JOYSTICK_RADIUS}px`;
  el.hidden = false;
  el.classList.add('is-active');
  if (ui.mobileJoystickKnob) {
    ui.mobileJoystickKnob.style.transform = 'translate(0px, 0px)';
  }
}

function hideMobileJoystick() {
  const el = ui.mobileJoystick;
  if (!el) return;
  el.hidden = true;
  el.classList.remove('is-active');
  if (ui.mobileJoystickKnob) {
    ui.mobileJoystickKnob.style.transform = 'translate(0px, 0px)';
  }
}

function updateMobileJoystick(clientX, clientY) {
  const dx = clientX - mobileJoystickOrigin.x;
  const dy = clientY - mobileJoystickOrigin.y;
  const dist = Math.hypot(dx, dy);
  const scale = dist > MOBILE_JOYSTICK_RADIUS ? MOBILE_JOYSTICK_RADIUS / dist : 1;
  const knobX = dx * scale;
  const knobY = dy * scale;
  if (ui.mobileJoystickKnob) {
    ui.mobileJoystickKnob.style.transform = `translate(${knobX}px, ${knobY}px)`;
  }
  const threshold = 12;
  const keys = new Set();
  if (dy < -threshold) keys.add('w');
  if (dy > threshold) keys.add('s');
  if (dx < -threshold) keys.add('a');
  if (dx > threshold) keys.add('d');
  setMobileThrust(keys);
}

window.addEventListener('touchstart', (event) => {
  if (!mobileControlsEnabled()) return;
  if (stage !== 'flight' && stage !== 'level') return;
  if (mobileJoystickTouchId !== null) return;
  if (paused) return;
  for (const touch of event.changedTouches) {
    if (touch.clientX < window.innerWidth * 0.5) {
      mobileJoystickTouchId = touch.identifier;
      mobileJoystickOrigin.x = touch.clientX;
      mobileJoystickOrigin.y = touch.clientY;
      showMobileJoystick(touch.clientX, touch.clientY);
      updateMobileJoystick(touch.clientX, touch.clientY);
      event.preventDefault();
      break;
    }
  }
}, { passive: false });

window.addEventListener('touchmove', (event) => {
  if (mobileJoystickTouchId === null) return;
  for (const touch of event.changedTouches) {
    if (touch.identifier === mobileJoystickTouchId) {
      updateMobileJoystick(touch.clientX, touch.clientY);
      event.preventDefault();
      break;
    }
  }
}, { passive: false });

function endMobileJoystick(touch) {
  if (touch.identifier !== mobileJoystickTouchId) return;
  mobileJoystickTouchId = null;
  hideMobileJoystick();
  clearMobileThrust();
}

window.addEventListener('touchend', (event) => {
  for (const touch of event.changedTouches) endMobileJoystick(touch);
});

window.addEventListener('touchcancel', (event) => {
  for (const touch of event.changedTouches) endMobileJoystick(touch);
});

/* ------------------------------------------------------------------ *
 *  Loop
 * ------------------------------------------------------------------ */

let lastFrame = performance.now();

function frame(now) {
  requestAnimationFrame(frame);
  const dt = (now - lastFrame) / 1000;
  lastFrame = now;

  /* Keep the mobile touch zone active only while a mission is being flown. */
  if (ui.mobileTouchZone) {
    const mobile = mobileControlsEnabled();
    const inPlay = stage === 'flight' || stage === 'level';
    ui.mobileTouchZone.style.display = mobile ? 'block' : 'none';
    ui.mobileTouchZone.style.pointerEvents =
      mobile && inPlay && !paused ? 'auto' : 'none';
  }

  if (stage === 'level') {
    /* The paused mission keeps its last frame: nothing moves and nothing is
       redrawn until the menu closes. */
    if (paused) return;
    levelBuilder.update(dt);
    updateBoostHud();
    updateShieldHud();
    updateAmmoHud();
    updateCrosshairState();
    radarDisplay?.update(dt, levelBuilder.getRadar());
    updateMinimapShip();
    minimap?.update(now, dt);
    levelBuilder.render();
    return;
  }

  if (stage === 'flight') {
    shipController?.update(dt);
    updateFlightBackLight();

    /* Free slabs still drift and tumble in world space. */

    /* The purple slabs are not on the hull: they drift and tumble where they
       were left, so thrusting away from them is what moves the ship. */
    for (const { mesh, velocity, spin } of freeSlabs) {
      mesh.position.addScaledVector(velocity, dt);
      mesh.rotation.x += spin.x * dt;
      mesh.rotation.y += spin.y * dt;
      mesh.rotation.z += spin.z * dt;
    }

    minimap?.update(now, dt);
    renderer.render(flightScene, flightCamera);
    return;
  }

  screen.update(now, Math.min(dt, 0.1));
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (stage === 'level') {
    updateMinimapShip();
    minimap?.update(performance.now(), 0);
    levelBuilder.render();
    return;
  }
  if (stage === 'flight') {
    renderer.render(flightScene, flightCamera);
    minimap?.update(performance.now(), 0);
    return;
  }
  screen.renderOnce(performance.now());
});

window.addEventListener('orientationchange', () => {
  setTimeout(() => window.dispatchEvent(new Event('resize')), 150);
});

window.addEventListener('resize', () => {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h);
  labelRenderer.setSize(w, h);
  screen.resize();

  if (stage === 'level') {
    levelBuilder.resize();
    radarDisplay?.resize();
    radarDisplay?.update(0, levelBuilder.getRadar());
    minimap?.resize();
    updateMinimapShip();
    minimap?.update(performance.now(), 0);
    lastWeaponIndex = -1;
    updateAmmoHud();
    levelBuilder.render();
    return;
  }

  if (stage === 'flight') {
    flightCamera.aspect = w / h;
    flightCamera.updateProjectionMatrix();
    fitFlightCamera();
    minimap?.resize();
    renderer.render(flightScene, flightCamera);
    return;
  }

  screen.renderOnce(performance.now());
});

/* ------------------------------------------------------------------ *
 *  Start
 * ------------------------------------------------------------------ */

screen.start();
requestAnimationFrame(frame);
