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
  bannerText: document.getElementById('teleportText'),
};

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
});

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

/* Flight orbit: the middle mouse button is the only orbit control, panning is
   off so the ship stays centred, and the wheel still zooms. */
const flightControls = new OrbitControls(flightCamera, renderer.domElement);
flightControls.enabled = false;
flightControls.enableDamping = true;
flightControls.dampingFactor = 0.08;
flightControls.enablePan = false;
flightControls.enableZoom = true;
flightControls.rotateSpeed = 0.7;
flightControls.zoomSpeed = 0.8;
flightControls.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: null };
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
let flightRadius = 60;
let flightFit = 120;

/* ------------------------------------------------------------------ *
 *  Debris around the hull
 * ------------------------------------------------------------------ */

/**
 * 11 loose cubes a few metres across, plus 5 purple slabs bigger than the hull.
 * The whole field hangs off the ship, so it travels with it: every cube keeps
 * at least 10 m of clear space from the hull, and a slab runs from just over
 * the hull's longest side up to 2.2× it.
 */
const DEBRIS_COUNT = 11;
const DEBRIS_GAP = 10;          // metres of clear space between cube and hull
const SLAB_COUNT = 5;
const SLAB_SCALE = [1.1, 2.2];  // × the hull's longest side

const debris = new THREE.Group();
debris.name = 'debris';

const debrisCubes = [];

const rand = (min, max) => min + Math.random() * (max - min);

function clearDebris() {
  for (const cube of debris.children) {
    cube.geometry?.dispose();
    cube.material?.dispose();
  }
  debris.clear();
  debrisCubes.length = 0;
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

function addDebrisCube(size, color, distance) {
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
  debris.add(cube);

  /* A gentle tumble about every axis, each cube at its own rate. */
  debrisCubes.push({
    mesh: cube,
    spin: new THREE.Vector3(rand(-0.28, 0.28), rand(-0.28, 0.28), rand(-0.28, 0.28)),
  });
}

function scatterDebris({ hullRadius, shipLength }) {
  clearDebris();

  /* 11 cubes, 2 m × 2 m × 2 m up to 6 m × 6 m × 6 m, in random colours. */
  for (let i = 0; i < DEBRIS_COUNT; i++) {
    const size = rand(2, 6);
    const color = new THREE.Color().setHSL(
      rand(0, 1),
      rand(0.55, 0.9),
      rand(0.45, 0.65),
      THREE.SRGBColorSpace,
    );
    addDebrisCube(size, color, debrisDistance(hullRadius, size, rand(0, hullRadius * 1.25)));
  }

  /* 5 violet slabs, each bigger than the hull but never past 2.2× it, held out
     beyond the orbit the camera starts on so they frame the ship. */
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

  ui.bannerText.textContent =
    `locking on to ${selection.hiveName}, awaiting teleport, remain seated.....`;
  ui.banner.hidden = false;

  shipController = new ShipController({
    shipGroup: hitbox,
    shipMesh: selection.shipMesh,
    camera: flightCamera,
    controls: flightControls,
    domElement: renderer.domElement,
    // The hull's nose is +X, so roll is about the model's local X axis.
    forwardAxis: new THREE.Vector3(1, 0, 0),
    rollAxis: 'x',
  });
  shipController.attach();

  ui.dock.style.display = 'none';
  ui.hint.textContent = 'W A S D thrust · middle-drag to orbit · scroll to zoom';
  labelRenderer.domElement.style.display = 'none';

  renderer.render(flightScene, flightCamera);
}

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

/* ------------------------------------------------------------------ *
 *  Loop
 * ------------------------------------------------------------------ */

let lastFrame = performance.now();

function frame(now) {
  requestAnimationFrame(frame);
  const dt = (now - lastFrame) / 1000;
  lastFrame = now;

  if (stage === 'flight') {
    shipController?.update(dt);

    /* The field rides on the hull; undoing the hull's turn keeps every cube
       pointing the way it was scattered while the ship is flown. */
    if (flightShip) debris.quaternion.copy(flightShip.quaternion).invert();
    for (const { mesh, spin } of debrisCubes) {
      mesh.rotation.x += spin.x * dt;
      mesh.rotation.y += spin.y * dt;
      mesh.rotation.z += spin.z * dt;
    }

    renderer.render(flightScene, flightCamera);
    return;
  }

  screen.update(now, Math.min(dt, 0.1));
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (stage === 'flight') {
    renderer.render(flightScene, flightCamera);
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

  if (stage === 'flight') {
    flightCamera.aspect = w / h;
    flightCamera.updateProjectionMatrix();
    fitFlightCamera();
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
