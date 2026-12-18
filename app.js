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
import { createFlightMinimap } from './flightMinimap.js';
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
controls.autoRotate = true;
controls.autoRotateSpeed = 0.3;
controls.addEventListener('start', () => { controls.autoRotate = false; });

scene.add(new THREE.HemisphereLight(0xa9c9ff, 0x080e18, 1.45));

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
  levelHud: document.getElementById('levelHud'),
  escBtn: document.querySelector('.hud-esc'),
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
};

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

/* The saved hive, floating in the flight screen's bottom-right corner. */
const minimap = createFlightMinimap({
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
flightControls.target.set(0, 0, 0);

flightScene.add(new THREE.HemisphereLight(0xbcd4ff, 0x05080f, 1.25));

const flightSun = new THREE.DirectionalLight(0xffffff, 2.6);
flightSun.position.set(140, 200, 110);
flightScene.add(flightSun);

const flightRim = new THREE.DirectionalLight(0x6d9dff, 1.3);
flightRim.position.set(-170, -70, -140);
flightScene.add(flightRim);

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
     now carries a shield icosahedron instead (see enterFlight). */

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

  /* Shield icosahedron around the hull: invisible after a blue flash. */
  const flightShieldGeometry = new THREE.IcosahedronGeometry(Math.max(2, hull.radius * 1.25), 1);
  const flightShieldMaterial = new THREE.MeshBasicMaterial({
    color: 0x3fa9ff,
    transparent: true,
    opacity: 1,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
  const flightShield = new THREE.Mesh(flightShieldGeometry, flightShieldMaterial);
  flightShield.name = 'ship-shield';
  hitbox.add(flightShield);
  setTimeout(() => { flightShieldMaterial.opacity = 0; }, 1600);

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

  /* The corner minimap: the locked hive as an independent copy, floating and
     turning while the hull flies. */
  minimap?.show({
    mesh: selection.savedMeshCopy ?? selection.savedMesh,
    entryPoint: selection.entryPoint,
    name: selection.hiveName,
  });

  /* The load bar waits under the menu until the level builder is started. */
  ui.loadPanel.hidden = false;
  setLoadProgress(0, 'dungeon assets · queued');

  ui.dock.style.display = 'none';
  ui.hint.textContent = 'W A S D thrust · space boost · drag to orbit · scroll to zoom · Enter to teleport';
  labelRenderer.domElement.style.display = 'none';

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

  const token = Symbol('level-entry');
  levelEntry = token;

  shipController?.detach();
  shipController = null;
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
    minimap?.hide();
    ui.levelFade.classList.add('is-on');
  };

  const revealLevel = () => {
    if (levelEntry !== token) return;
    stage = 'level';
    screen.setStage('level');
    levelBuilder.resize();
    levelBuilder.render();
    ui.levelFade.classList.remove('is-on');
    ui.hint.textContent = 'W A S D thrust · space boost · drag to orbit · scroll to zoom';
    labelRenderer.domElement.style.display = 'none';
    document.body.classList.add('in-level');
    if (ui.levelHud) ui.levelHud.hidden = false;
    updateBoostHud();
    radarDisplay?.resize();
    radarDisplay?.update(0, levelBuilder.getRadar());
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

/** Open or close the floating mission menu; the level is frozen while open. */
function setPaused(on) {
  if (stage !== 'level') return;
  paused = Boolean(on);
  ui.pauseMenu.hidden = !paused;
  const pilot = levelBuilder.getPilot();
  if (pilot) {
    pilot.enabled = !paused;
    if (paused) pilot.keys.clear();
  }
  levelBuilder.render();
}

/** Abort: drop the level and hand the screen back to the hive select menu. */
function abortMission() {
  if (stage !== 'level') return;
  paused = false;
  ui.pauseMenu.hidden = true;
  levelBuilder.unload();
  radarDisplay?.reset();
  ui.levelHud.hidden = true;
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

window.addEventListener('keydown', (event) => {
  if (stage !== 'level' || event.key !== 'Escape') return;
  event.preventDefault();
  setPaused(!paused);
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

/* Enter teleports out of the flight and into the level. */
window.addEventListener('keydown', (event) => {
  if (stage !== 'flight' || event.key !== 'Enter') return;
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  enterLevel();
});

/* ------------------------------------------------------------------ *
 *  Loop
 * ------------------------------------------------------------------ */

let lastFrame = performance.now();

function frame(now) {
  requestAnimationFrame(frame);
  const dt = (now - lastFrame) / 1000;
  lastFrame = now;

  if (stage === 'level') {
    /* The paused mission keeps its last frame: nothing moves and nothing is
       redrawn until the menu closes. */
    if (paused) return;
    levelBuilder.update(dt);
    updateBoostHud();
    radarDisplay?.update(dt, levelBuilder.getRadar());
    levelBuilder.render();
    return;
  }

  if (stage === 'flight') {
    shipController?.update(dt);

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
