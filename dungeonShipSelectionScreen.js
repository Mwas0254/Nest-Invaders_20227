/**
 * Module: dungeon and ship selection screen  (runs on the client)
 * ------------------------------------------------------------------
 * Owns everything the player does before the ship is handed on: searching a
 * hive, picking an entry point, drawing and locking the route, saving the joint
 * mesh, and rolling / locking a hull in the ship yard.
 *
 * It renders into the scene, camera and controls it is given, and it hands the
 * next module one flat record through `getSelection()` — hive name, entry
 * point, the saved joint mesh and its copy, the ship's name / class / speed /
 * shield, its mesh and its hitbox, and the hull's own forward axis and size so
 * the next module can aim and frame it.
 *
 * Nothing here reaches the network or stores anything: it is a client module.
 */

import * as THREE from 'three';
import { CSS2DObject } from './vendor/jsm/renderers/CSS2DRenderer.js';
import {
  MOTHER_RADIUS as R,
  SEED_MIN,
  SEED_MAX,
  GRANDCHILD_MAX,
  HEART_INDEX,
  placeSeeds,
  growChildren,
  findEntries,
  scatterGrandchildren,
  connectChildren,
  shortestChildPath,
  placeConnector,
} from './geometry.js';
import { mergePieces } from './jointMesh.js';
import { buildLinkTubes, clipToSolids, linkTubeBlockers } from './tubes.js';
import { hiveName } from './names.js';
import { SHIP_CLASSES, rollShipSpec, buildShip, buildShipHitbox } from './ship.js';
import { MotherSphere } from './motherSphere.js';

const CHILD_LINK_TUBE = { ratio: 0.2, minRadius: 0.3, maxRadius: 1.1, radial: 12 };
const GRAND_LINK_TUBE = { ratio: 0.16, minRadius: 0.12, maxRadius: 0.85, radial: 8 };

/* The drawn route is a hair fatter than the web it lies on, so it never
   z-fights the green tubes underneath it. */
const PATH_TUBE = { ratio: 0.2, minRadius: 0.34, maxRadius: 1.2, radial: 14 };
const PATH_MIN_CHILDREN = 3;
const PATH_MAX_CHILDREN = 5;
const PATH_BLUE = new THREE.Color(0x2f7bff);
const PATH_RED = new THREE.Color(0xff3b30);

/**
 * The hull's control envelope. It travels with the record as `shipControl`, so
 * every stage that flies the ship — the flight screen and the level builder —
 * builds its controller from the same numbers and the ship handles identically.
 */
const SHIP_CONTROL = Object.freeze({
  /* the hull's nose in its own space (+X for every yard hull) */
  forwardAxis: Object.freeze({ x: 1, y: 0, z: 0 }),
  /* the hull mesh rolls about its own X while strafing */
  rollAxis: 'x',
  acceleration: 80,
  damping: 0.96,
  turnSpeed: 3.5,
  bankAngle: 0.4,
  speedMultiplier: 1,
});

/* The heart — the innermost child — burns red in x-ray. */
const HEART_RED = new THREE.Color(0xff3b30);
const HEART_EMBER = new THREE.Color(0x8e1208);

const HOME_POS = new THREE.Vector3(96, 76, 132);
const HOME_TARGET = new THREE.Vector3(0, 0, 0);
const YARD_POS = new THREE.Vector3(100, 78, 130);
const YARD_TARGET = new THREE.Vector3(0, 0, 0);
const SLIDE = 300;
const TRANSITION_MS = 950;

const DEV_DEFAULT_DISPLACEMENT = R * 0.05;
const DEV_DEFAULT_OPACITY = 0.62;
const XRAY_OPACITY_FACTOR = 0.26;

const JOINT_LIMIT = 12;

const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const GROW_MS = reduceMotion ? 1 : 1200;
const GRAND_MS = reduceMotion ? 1 : 900;

const clamp01 = (n) => Math.min(1, Math.max(0, n));
const fmt = (n) => (Math.abs(n) < 0.05 ? 0 : n).toFixed(1);
const pathColor = (t) => PATH_BLUE.clone().lerp(PATH_RED, clamp01(t));

export function createDungeonShipSelectionScreen({
  scene,
  camera,
  controls,
  renderer,
  labelRenderer,
  onShipLocked = () => {},
  onSpeedChange = () => {},
}) {
  /* ---------------------------------------------------------------- *
   *  Scene content owned by this screen
   * ---------------------------------------------------------------- */

  const hiveRoot = new THREE.Group();
  scene.add(hiveRoot);

  const mother = new THREE.Group();
  hiveRoot.add(mother);

  const motherSphere = new MotherSphere({
    radius: R,
    anisotropy: Math.min(8, renderer.capabilities.getMaxAnisotropy()),
    autoLoad: false,
    params: { opacity: DEV_DEFAULT_OPACITY },
  });
  mother.add(motherSphere.group);

  const gridMat = new THREE.LineBasicMaterial({
    color: 0x6fb2ff,
    transparent: true,
    opacity: 0.19,
    depthWrite: false,
  });

  /* The grid sits just above the highest displaced peaks so terrain does not
     swallow it. */
  const gridGroup = new THREE.Group();
  gridGroup.scale.setScalar(1 + (motherSphere.params.displacementScale * 0.55) / R);
  mother.add(gridGroup);

  function ringLine(radius, y) {
    const points = [];
    for (let i = 0; i <= 128; i++) {
      const a = (i / 128) * Math.PI * 2;
      points.push(new THREE.Vector3(Math.cos(a) * radius, y, Math.sin(a) * radius));
    }
    return new THREE.Line(new THREE.BufferGeometry().setFromPoints(points), gridMat);
  }

  for (let lat = -75; lat <= 75; lat += 15) {
    const y = R * Math.sin(THREE.MathUtils.degToRad(lat));
    gridGroup.add(ringLine(Math.sqrt(R * R - y * y), y));
  }

  const meridianGeo = (() => {
    const points = [];
    for (let i = 0; i <= 160; i++) {
      const t = (i / 160) * Math.PI * 2;
      points.push(new THREE.Vector3(Math.cos(t) * R, Math.sin(t) * R, 0));
    }
    return new THREE.BufferGeometry().setFromPoints(points);
  })();

  for (let m = 0; m < 12; m++) {
    const line = new THREE.Line(meridianGeo, gridMat);
    line.rotation.y = (m / 12) * Math.PI * 2;
    gridGroup.add(line);
  }

  gridGroup.traverse((o) => { if (o.isLine) o.renderOrder = 11; });

  const sphereGeo = new THREE.SphereGeometry(1, 40, 26);
  const wireGeo = new THREE.WireframeGeometry(new THREE.SphereGeometry(1, 16, 10));
  const dotGeo = new THREE.SphereGeometry(0.5, 10, 8);
  const markerGeo = new THREE.SphereGeometry(1.0, 18, 14);
  const ringGeo = new THREE.RingGeometry(2.0, 2.85, 48);
  const budGeo = new THREE.SphereGeometry(1, 14, 10);
  const entryHitGeo = new THREE.SphereGeometry(3.2, 12, 8);

  function linkTubeGeometry(links, options, solids) {
    const { positions, indices } = clipToSolids(buildLinkTubes(links, options), solids);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();
    geo.userData.disposable = true;
    return geo;
  }

  const world = new THREE.Group();
  hiveRoot.add(world);

  const shipRoot = new THREE.Group();
  shipRoot.visible = false;
  scene.add(shipRoot);

  /* ---------------------------------------------------------------- *
   *  Menu DOM
   * ---------------------------------------------------------------- */

  const ui = {
    hivePanel: document.getElementById('hivePanel'),
    hiveName: document.getElementById('statHiveName'),
    seeds: document.getElementById('statSeeds'),
    entries: document.getElementById('statEntries'),
    loot: document.getElementById('statLoot'),
    search: document.getElementById('searchBtn'),
    toggle: document.getElementById('xrayToggle'),
    childLinks: document.getElementById('childLinkToggle'),
    grandLinks: document.getElementById('grandLinkToggle'),
    entryActions: document.getElementById('entryActions'),
    entryCoord: document.getElementById('entryCoord'),
    continueBtn: document.getElementById('continueBtn'),
    lockBtn: document.getElementById('lockBtn'),
    yardPanel: document.getElementById('yardPanel'),
    yardHive: document.getElementById('yardHive'),
    yardEntry: document.getElementById('yardEntry'),
    yardBack: document.getElementById('yardBackBtn'),
    shipClass: document.getElementById('shipClass'),
    shipClassBadge: document.getElementById('shipClassBadge'),
    shipName: document.getElementById('shipName'),
    shipSpeed: document.getElementById('shipSpeed'),
    shipShield: document.getElementById('shipShield'),
    newShip: document.getElementById('newShipBtn'),
    lockShip: document.getElementById('lockShipBtn'),
    hint: document.getElementById('hint'),
    devConsole: document.getElementById('devConsole'),
    devToggle: document.getElementById('devToggle'),
    devBody: document.getElementById('devBody'),
    devState: document.getElementById('devState'),
    devRowDisplacement: document.getElementById('devRowDisplacement'),
    devRowOpacity: document.getElementById('devRowOpacity'),
    devRowSpeed: document.getElementById('devRowSpeed'),
    devDisplacement: document.getElementById('devDisplacement'),
    devDisplacementValue: document.getElementById('devDisplacementValue'),
    devOpacity: document.getElementById('devOpacity'),
    devOpacityValue: document.getElementById('devOpacityValue'),
    devSpeed: document.getElementById('devSpeed'),
    devSpeedValue: document.getElementById('devSpeedValue'),
    devPath: document.getElementById('devPath'),
    devJoints: document.getElementById('devJoints'),
    devLock: document.getElementById('devLock'),
    devLocked: document.getElementById('devLocked'),
    jointMini: document.getElementById('jointMini'),
    jointMiniCanvas: document.getElementById('jointMiniCanvas'),
    jointMiniName: document.getElementById('jointMiniName'),
  };

  /* ---------------------------------------------------------------- *
   *  State
   * ---------------------------------------------------------------- */

  let generation = 0;
  let xray = false;
  let showChildLinks = true;
  let showGrandLinks = true;
  let current = null;

  let currentHiveName = '';

  let mode = 'hive';          // 'hive' | 'yard'
  let transitioning = false;
  let transitionId = 0;
  let selectedEntry = null;

  const anims = [];
  let cameraMoveId = 0;

  let currentJoint = null;
  const savedJoints = [];

  let shipSpec = null;
  let shipModel = null;
  let shipHitbox = null;
  let shipSize = null;
  let shipClassIndex = -1;

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let pointerStart = null;

  /* ---------------------------------------------------------------- *
   *  Generation
   * ---------------------------------------------------------------- */

  function disposeGeneration() {
    const deadLabels = [];

    world.traverse((o) => {
      if (o.isCSS2DObject && o.element) deadLabels.push(o.element);
      if (o.geometry?.userData?.disposable) o.geometry.dispose();
      if (o.material) {
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for (const m of mats) m.dispose();
      }
    });

    for (const el of deadLabels) el.remove();
    world.clear();
    current = null;
    ui.devPath.textContent = 'path · —';
  }

  function buildGeneration() {
    setSelected(null);
    cameraMoveId += 1;
    disposeGeneration();
    generation += 1;

    /* A new hive, a new mother surface. */
    motherSphere.randomizeTexture();

    const name = hiveName();
    currentHiveName = name;

    const count = SEED_MIN + Math.floor(Math.random() * (SEED_MAX - SEED_MIN + 1));
    const seeds = placeSeeds(count);
    const radii = growChildren(seeds);
    const maxRadius = Math.max(...radii);
    const hueBase = Math.random();

    /* The child web is fixed by the nuclei alone, so it exists before the buds:
       they are grown around its tubes. */
    const childEdges = connectChildren(seeds);
    const childLinkList = childEdges.map(([i, j]) => ({
      a: seeds[i],
      b: seeds[j],
      ra: radii[i],
      rb: radii[j],
    }));

    const spheres = [];

    seeds.forEach((origin, i) => {
      const hue = (hueBase + i * 0.137) % 1;
      const color = new THREE.Color().setHSL(hue, 0.58, 0.54, THREE.SRGBColorSpace);

      const baseEmissive = color.clone().multiplyScalar(0.16);
      const mat = new THREE.MeshStandardMaterial({
        color,
        emissive: baseEmissive,
        roughness: 0.38,
        metalness: 0.12,
        transparent: true,
        opacity: 0.95,
      });

      const mesh = new THREE.Mesh(sphereGeo, mat);
      mesh.position.set(origin.x, origin.y, origin.z);
      mesh.scale.setScalar(1e-4);
      world.add(mesh);

      const wireColor = color.clone().offsetHSL(0, -0.08, 0.22);
      const wireMat = new THREE.LineBasicMaterial({
        color: wireColor,
        transparent: true,
        opacity: 0.4,
        depthWrite: false,
      });
      const wire = new THREE.LineSegments(wireGeo, wireMat);
      wire.position.set(origin.x, origin.y, origin.z);
      wire.scale.setScalar(1e-4);
      wire.visible = false;
      world.add(wire);

      const dotMat = new THREE.MeshBasicMaterial({ color: 0xfff4d6, transparent: true, opacity: 0.75 });
      const dot = new THREE.Mesh(dotGeo, dotMat);
      dot.position.set(origin.x, origin.y, origin.z);
      world.add(dot);

      spheres.push({
        mesh,
        wire,
        dot,
        r: radii[i],
        heart: i === 0,
        baseColor: color.clone(),
        baseEmissive: baseEmissive.clone(),
        wireColor: wireColor.clone(),
      });
    });

    /* Grandchildren: buds scattered over the frozen children, grown into free
       space until they meet a child, a sibling bud, a child-link tube, or the
       mother shell. */
    const buds = scatterGrandchildren(
      seeds,
      radii,
      R,
      GRANDCHILD_MAX,
      linkTubeBlockers(childLinkList, CHILD_LINK_TUBE),
    );

    const budMats = seeds.map((_, i) => {
      const color = new THREE.Color().setHSL((hueBase + i * 0.137) % 1, 0.6, 0.7, THREE.SRGBColorSpace);
      return new THREE.MeshStandardMaterial({
        color,
        emissive: color.clone().multiplyScalar(0.22),
        roughness: 0.45,
        metalness: 0.06,
        transparent: true,
        opacity: 0.92,
      });
    });

    const grandchildren = buds.map((b) => {
      const mesh = new THREE.Mesh(budGeo, budMats[b.parent]);
      mesh.position.set(b.x, b.y, b.z);
      mesh.scale.setScalar(1e-4);
      world.add(mesh);
      return { mesh, r: b.r };
    });

    const maxGrandRadius = grandchildren.reduce((m, g) => Math.max(m, g.r), 1e-3);

    /* Every sphere a tube must not be seen inside of. */
    const solids = [
      ...seeds.map((p, i) => ({ x: p.x, y: p.y, z: p.z, r: radii[i] })),
      ...buds.map((b) => ({ x: b.x, y: b.y, z: b.z, r: b.r })),
    ];

    /* Purple: every grandchild is tied back to the child it sprouted from. */
    const grandLinkMat = new THREE.MeshStandardMaterial({
      color: 0xb070ff,
      emissive: new THREE.Color(0x4a1a94),
      roughness: 0.42,
      metalness: 0.08,
      transparent: true,
      opacity: 0,
    });
    const grandLinks = new THREE.Mesh(
      linkTubeGeometry(
        buds.map((b) => ({
          a: seeds[b.parent],
          b,
          ra: radii[b.parent],
          rb: b.r,
        })),
        GRAND_LINK_TUBE,
        solids,
      ),
      grandLinkMat,
    );
    world.add(grandLinks);

    /* Green: nearest-neighbour web over the children, spanning all of them. */
    const childLinkMat = new THREE.MeshStandardMaterial({
      color: 0x46e08d,
      emissive: new THREE.Color(0x156b41),
      roughness: 0.38,
      metalness: 0.1,
      transparent: true,
      opacity: 0,
    });
    const childLinks = new THREE.Mesh(
      linkTubeGeometry(childLinkList, CHILD_LINK_TUBE, solids),
      childLinkMat,
    );
    world.add(childLinks);

    const entries = findEntries(seeds, radii).map((entry, k) => {
      const group = new THREE.Group();
      group.visible = false;
      const mats = [];

      if (!entry.touching && entry.gap > 0.05) {
        const lineMat = new THREE.LineDashedMaterial({
          color: 0xffd166,
          dashSize: 1.8,
          gapSize: 1.25,
          transparent: true,
          opacity: 0.85,
          depthWrite: false,
        });
        const geo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(entry.from.x, entry.from.y, entry.from.z),
          new THREE.Vector3(entry.to.x, entry.to.y, entry.to.z),
        ]);
        geo.userData.disposable = true;
        const line = new THREE.Line(geo, lineMat);
        line.computeLineDistances();
        group.add(line);
        mats.push(lineMat);
      }

      const markerMat = new THREE.MeshBasicMaterial({
        color: 0xffe6ad,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
      });
      const marker = new THREE.Mesh(markerGeo, markerMat);
      marker.position.set(entry.to.x, entry.to.y, entry.to.z);
      group.add(marker);
      mats.push(markerMat);

      const ringMat = new THREE.MeshBasicMaterial({
        color: 0xffd166,
        transparent: true,
        opacity: 0.5,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.set(entry.to.x, entry.to.y, entry.to.z);
      ring.lookAt(
        entry.to.x + entry.dir.x,
        entry.to.y + entry.dir.y,
        entry.to.z + entry.dir.z,
      );
      group.add(ring);
      mats.push(ringMat);

      const hitMat = new THREE.MeshBasicMaterial({ visible: false });
      const hit = new THREE.Mesh(entryHitGeo, hitMat);
      hit.position.set(entry.to.x, entry.to.y, entry.to.z);
      group.add(hit);

      const el = document.createElement('div');
      el.className = 'entry-label';
      el.innerHTML =
        `<span class="dot"></span><span>entry ${k + 1}</span>` +
        `<span class="coord">(${fmt(entry.to.x)}, ${fmt(entry.to.y)}, ${fmt(entry.to.z)})</span>`;

      const label = new CSS2DObject(el);
      label.position.set(entry.dir.x * (R + 7), entry.dir.y * (R + 7), entry.dir.z * (R + 7));
      group.add(label);

      world.add(group);

      return {
        group,
        index: entry.index,
        marker,
        hit,
        ring,
        mats,
        dir: entry.dir,
        to: entry.to,
        base: mats.map((m) => m.opacity),
        element: el,
        delay: k * 85,
        phase: Math.random() * Math.PI * 2,
      };
    });

    /* The heart's name card — only shown in x-ray, floating over the core. */
    const heartEl = document.createElement('div');
    heartEl.className = 'scene-card heart-card';
    heartEl.innerHTML = `<span class="card-kicker">heart</span><span class="card-title"></span>`;
    heartEl.querySelector('.card-title').textContent = name;

    const heartLabel = new CSS2DObject(heartEl);
    heartLabel.position.set(
      seeds[HEART_INDEX].x,
      seeds[HEART_INDEX].y + radii[HEART_INDEX] + 5,
      seeds[HEART_INDEX].z,
    );
    heartLabel.visible = xray;
    world.add(heartLabel);

    current = {
      spheres,
      heartLabel,
      grandchildren,
      budMats,
      childLinks,
      childLinkMat,
      grandLinks,
      grandLinkMat,
      entries,
      maxRadius,
      maxGrandRadius,
      seeds,
      radii,
      buds,
      solids,
      childLinkList,
      childEdges,
      path: null,
      // A hidden tab never gets animation frames; land it on the finished state.
      start: document.hidden ? performance.now() - GROW_MS - GRAND_MS - 6000 : performance.now(),
    };

    ui.hiveName.textContent = name;
    ui.seeds.textContent = String(count);
    ui.entries.textContent = String(entries.length);
    ui.loot.textContent = String(buds.length);

    applyXray();
    applyLinks();
    moveCamera(HOME_POS, HOME_TARGET, 850);
    renderScene(performance.now());
  }

  function applyXray() {
    motherSphere.setParams({ opacity: baseOpacity() * (xray ? XRAY_OPACITY_FACTOR : 1) });
    gridMat.opacity = xray ? 0.4 : 0.19;
    document.body.classList.toggle('xray', xray);

    if (!current) return;
    for (const s of current.spheres) {
      s.mesh.material.opacity = xray ? (s.heart ? 0.34 : 0.1) : 0.95;
      s.mesh.material.depthWrite = !xray;
      s.mesh.material.roughness = xray ? 0.85 : 0.38;
      s.wire.visible = xray;
      s.wire.material.opacity = xray ? 0.38 : 0;
      s.dot.material.opacity = xray ? 1 : 0.75;

      if (s.heart) {
        s.mesh.material.color.copy(xray ? HEART_RED : s.baseColor);
        s.mesh.material.emissive.copy(xray ? HEART_EMBER : s.baseEmissive);
        s.wire.material.color.copy(xray ? HEART_RED : s.wireColor);
      }
    }
    for (const m of current.budMats) m.opacity = xray ? 0.2 : 0.92;
    if (current.heartLabel) current.heartLabel.visible = xray;

    /* The route keeps its blue → red accent in both views, and in x-ray its
       children stay solid enough to read as the link of the chain. */
    if (current.path) {
      for (const { sphere, t } of current.path.spheres) {
        const accent = pathColor(t);
        sphere.mesh.material.emissive.copy(accent).multiplyScalar(xray ? 0.6 : 0.34);
        if (xray) {
          sphere.mesh.material.opacity = 0.34;
          sphere.wire.material.color.copy(accent);
          sphere.wire.material.opacity = 0.8;
        }
      }
    }
  }

  function applyLinks() {
    if (!current) return;
    current.childLinks.visible = showChildLinks;
    current.grandLinks.visible = showGrandLinks;
  }

  /* ---------------------------------------------------------------- *
   *  dev_console — live surface controls
   * ---------------------------------------------------------------- */

  /* A figure set here stays set until it is changed here again. Locking in holds
     the current pair: it then survives the console being powered off (and every
     new hive) until a slider moves it again. */
  const dev = {
    enabled: false,
    displacement: DEV_DEFAULT_DISPLACEMENT,
    opacity: DEV_DEFAULT_OPACITY,
    speed: 1,
    locked: null, // { displacement, opacity, speed } while the values are held
  };

  /* Which stage the console serves: 'selection' (hive + yard), 'flight' or
     'level'. The displacement/opacity rows act on the hive surface, so they
     show only in the selection stage; the ship speed row is only needed in
     flight and in the level. */
  let devStage = 'selection';

  const baseDisplacement = () =>
    dev.locked ? dev.locked.displacement : dev.enabled ? dev.displacement : DEV_DEFAULT_DISPLACEMENT;
  const baseOpacity = () =>
    dev.locked ? dev.locked.opacity : dev.enabled ? dev.opacity : DEV_DEFAULT_OPACITY;
  const baseSpeed = () =>
    dev.locked ? dev.locked.speed : dev.enabled ? dev.speed : 1;

  /** The ship-speed multiplier this screen hands to the flight and the level. */
  function getSpeedMultiplier() {
    return baseSpeed();
  }

  function applyDev() {
    const scale = baseDisplacement();
    motherSphere.setParams({ displacementScale: scale });
    gridGroup.scale.setScalar(1 + (scale * 0.55) / R);
    motherSphere.setParams({ opacity: baseOpacity() * (xray ? XRAY_OPACITY_FACTOR : 1) });

    ui.devDisplacement.value = String(dev.displacement);
    ui.devDisplacementValue.textContent = dev.displacement.toFixed(2);
    ui.devOpacity.value = String(dev.opacity);
    ui.devOpacityValue.textContent = dev.opacity.toFixed(2);
    ui.devSpeed.value = String(dev.speed);
    ui.devSpeedValue.textContent = `${dev.speed.toFixed(2)}×`;

    ui.devLock.setAttribute('aria-pressed', String(Boolean(dev.locked)));
    ui.devLock.textContent = dev.locked ? 'Locked in' : 'Lock in values';
    ui.devLocked.textContent = dev.locked
      ? `held · ${dev.locked.displacement.toFixed(2)} / ${dev.locked.opacity.toFixed(2)} / ${dev.locked.speed.toFixed(2)}×`
      : 'held · —';

    /* The ship's speed stat follows the effective multiplier. */
    if (shipSpec && ui.shipSpeed) {
      ui.shipSpeed.textContent = `${Math.round(shipSpec.speed * baseSpeed())} km/s`;
    }
    onSpeedChange(baseSpeed());

    if (devStage === 'selection') renderScene(performance.now());
  }

  /** Switch the console to the given stage: 'selection' | 'flight' | 'level'. */
  function setStage(stage) {
    devStage = stage === 'flight' ? 'flight' : stage === 'level' ? 'level' : 'selection';
    const onShip = devStage !== 'selection';
    if (ui.devRowDisplacement) ui.devRowDisplacement.hidden = onShip;
    if (ui.devRowOpacity) ui.devRowOpacity.hidden = onShip;
    if (ui.devRowSpeed) ui.devRowSpeed.hidden = !onShip;
    ui.devConsole.classList.toggle('ship-only', onShip);
    applyDev();
  }

  /* Locking snapshots the values; moving a slider afterwards changes the held
     values too, so the surface and the ship always show the console's last set. */
  function toggleDevLock() {
    dev.locked = dev.locked
      ? null
      : { displacement: dev.displacement, opacity: dev.opacity, speed: dev.speed };
    applyDev();
  }

  function setDevEnabled(on) {
    dev.enabled = on;
    if (on && dev.locked) {
      dev.displacement = dev.locked.displacement;
      dev.opacity = dev.locked.opacity;
      dev.speed = dev.locked.speed;
    }
    ui.devToggle.setAttribute('aria-pressed', String(on));
    ui.devConsole.classList.toggle('on', on);
    ui.devBody.hidden = !on;
    ui.devState.textContent = on ? 'live' : 'off';
    ui.devDisplacement.disabled = !on || devStage !== 'selection';
    ui.devOpacity.disabled = !on || devStage !== 'selection';
    ui.devSpeed.disabled = !on || devStage === 'selection';
    applyDev();
  }

  /* ---------------------------------------------------------------- *
   *  The drawn path: entry child → heart
   * ---------------------------------------------------------------- */

  /**
   * The route from a child to the heart, held to the three-to-five child range.
   * The child web is the shortest route; when it is too direct a connector is
   * grown on the widest hop, and when it is too long the route is short-cut
   * through fresh connectors off the entry sphere.
   */
  function planChildPath(startIndex) {
    if (!current) return null;
    const { seeds, radii, childEdges, solids } = current;
    if (!Number.isFinite(startIndex)) return null;

    const nodes = shortestChildPath(childEdges, startIndex, HEART_INDEX, seeds);
    if (!nodes) return null;

    const chain = nodes.map((index) => ({
      index,
      pos: seeds[index],
      r: radii[index],
      spawned: false,
    }));

    const added = [...solids];
    const connectorRadius = (a, b) => Math.min(a.r, b.r) * 0.42;

    let guard = 0;
    while (chain.length < PATH_MIN_CHILDREN && guard++ < 6) {
      let placed = false;
      for (let i = 0; i + 1 < chain.length && !placed; i++) {
        const a = chain[i];
        const b = chain[i + 1];
        const spot = placeConnector(a.pos, a.r, b.pos, b.r, added, connectorRadius(a, b));
        if (!spot) continue;
        chain.splice(i + 1, 0, { index: -1, pos: spot, r: spot.r, spawned: true });
        added.push({ x: spot.x, y: spot.y, z: spot.z, r: spot.r });
        placed = true;
      }
      if (!placed) break;
    }

    if (chain.length > PATH_MAX_CHILDREN) {
      const heart = chain[chain.length - 1];
      const short = [chain[0]];
      let tail = chain[0];
      let tries = 0;

      while (short.length < PATH_MAX_CHILDREN - 1 && tries++ < 4) {
        const spot = placeConnector(
          tail.pos,
          tail.r,
          heart.pos,
          heart.r,
          added,
          Math.min(tail.r, heart.r) * 0.42,
        );
        if (!spot) break;
        const node = { index: -1, pos: spot, r: spot.r, spawned: true };
        short.push(node);
        added.push({ x: spot.x, y: spot.y, z: spot.z, r: spot.r });
        tail = node;
      }

      short.push(heart);
      if (short.length >= PATH_MIN_CHILDREN) {
        chain.length = 0;
        chain.push(...short);
      }
    }

    return { chain, added };
  }

  function clearPath() {
    const path = current?.path;
    if (!path) return;

    current.path = null;
    path.group.traverse((o) => {
      if (o.geometry?.userData?.disposable) o.geometry.dispose();
      if (o.material) o.material.dispose();
    });
    world.remove(path.group);
    path.tubeGeo.dispose();
    ui.devPath.textContent = 'path · —';
    applyXray();
  }

  function buildPath(entry) {
    clearPath();
    if (!current || !entry) return null;

    const plan = planChildPath(entry.index);
    if (!plan) return null;

    const { chain, added } = plan;
    const spans = Math.max(1, chain.length - 1);

    const group = new THREE.Group();
    group.name = 'path';

    /* The links of the route, clipped like the rest of the web and coloured
       entry-blue → heart-red. */
    const pieces = [];
    for (let i = 0; i < spans; i++) {
      const from = chain[i];
      const to = chain[i + 1];
      const geometry = linkTubeGeometry(
        [{ a: from.pos, b: to.pos, ra: from.r, rb: to.r }],
        PATH_TUBE,
        added,
      );

      const dx = to.pos.x - from.pos.x;
      const dy = to.pos.y - from.pos.y;
      const dz = to.pos.z - from.pos.z;
      const L = Math.hypot(dx, dy, dz) || 1;
      const ux = dx / L;
      const uy = dy / L;
      const uz = dz / L;

      pieces.push({
        geometry,
        colorAt: (x, y, z) => {
          const s = clamp01(
            ((x - from.pos.x) * ux + (y - from.pos.y) * uy + (z - from.pos.z) * uz) / L,
          );
          return pathColor((i + s) / spans);
        },
      });
    }

    const tubeGeo = mergePieces(pieces);
    const tubes = new THREE.Mesh(
      tubeGeo,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.96,
        toneMapped: false,
      }),
    );
    tubes.name = 'path-links';
    tubes.renderOrder = 12;
    group.add(tubes);

    /* Connectors are real child spheres, so they get real shells. */
    chain.forEach((node, i) => {
      if (!node.spawned) return;
      const color = pathColor(i / spans);
      const mesh = new THREE.Mesh(
        sphereGeo,
        new THREE.MeshStandardMaterial({
          color,
          emissive: color.clone().multiplyScalar(0.3),
          roughness: 0.38,
          metalness: 0.12,
        }),
      );
      mesh.position.set(node.pos.x, node.pos.y, node.pos.z);
      mesh.scale.setScalar(node.r);
      mesh.renderOrder = 12;
      group.add(mesh);
    });

    world.add(group);

    const spheres = chain
      .map((node, i) =>
        node.spawned ? null : { sphere: current.spheres[node.index], t: i / spans },
      )
      .filter(Boolean);

    current.path = { group, chain, spans, tubeGeo, added, spheres };
    ui.devPath.textContent = `path · ${chain.length} children`;
    applyXray();
    return current.path;
  }

  /* ---------------------------------------------------------------- *
   *  Saved joints — the record handed to the next modules
   * ---------------------------------------------------------------- */

  /**
   * The locked-in chunk: the route's children, the route's links, and every
   * grandchild hanging off those children with the tube that holds it, baked
   * into one mesh. It is kept (not added to the scene) so the hive keeps its
   * saved route without drawing it twice.
   *
   * The record carries both the mesh the screen built and `copy`, an
   * independent clone for the modules that come after this one.
   */
  function saveJointMesh() {
    const path = current?.path;
    if (!path) return null;

    const pieces = [];
    const matrix = new THREE.Matrix4();
    const rotation = new THREE.Quaternion();
    const one = new THREE.Vector3();
    const at = new THREE.Vector3();

    const addSphere = (pos, r, color) => {
      at.set(pos.x, pos.y, pos.z);
      one.set(r, r, r);
      matrix.compose(at, rotation, one);
      pieces.push({ geometry: sphereGeo, matrix: matrix.clone(), color });
    };

    /* 1. the child spheres of the route, connectors included */
    path.chain.forEach((node, i) => {
      const color = node.spawned
        ? pathColor(i / path.spans)
        : current.spheres[node.index].baseColor;
      addSphere(node.pos, node.r, color);
    });

    /* 2. the route's links, already coloured blue → red */
    pieces.push({ geometry: path.tubeGeo });

    /* 3. the grandchildren of those children and their own tubes */
    /* Route child index → its position along the route (chain index). */
    const onPath = new Map();
    path.chain.forEach((node, i) => {
      if (!node.spawned) onPath.set(node.index, i);
    });

    current.buds.forEach((bud) => {
      if (!onPath.has(bud.parent)) return;
      addSphere(bud, bud.r, current.budMats[bud.parent].color);

      pieces.push({
        geometry: linkTubeGeometry(
          [
            {
              a: current.seeds[bud.parent],
              b: bud,
              ra: current.radii[bud.parent],
              rb: bud.r,
            },
          ],
          GRAND_LINK_TUBE,
          current.solids,
        ),
        color: current.grandLinkMat.color,
      });
    });

    const geometry = mergePieces(pieces);
    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.42,
      metalness: 0.1,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `joint-${currentHiveName}`;
    mesh.userData.hive = currentHiveName;

    /* The copy: its own geometry and material, so a later module can keep,
       move or fade it without touching the record's original. */
    const copy = new THREE.Mesh(
      geometry.clone(),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.42,
        metalness: 0.1,
        emissive: new THREE.Color(0x0a1630),
      }),
    );
    copy.name = `${mesh.name}-copy`;

    /* The grandchildren that hang off the route's children, as simple spheres. */
    const grandchildren = current.buds
      .filter((bud) => onPath.has(bud.parent))
      .map((bud) => ({
        x: bud.x,
        y: bud.y,
        z: bud.z,
        r: bud.r,
        /* Index of the route child this bud hangs from (chain order). */
        parent: onPath.get(bud.parent),
      }));

    const head = path.chain[0].pos;
    const tail = path.chain[path.chain.length - 1].pos;

    const joint = {
      hive: currentHiveName,
      mesh,
      geometry,
      copy,
      triangles: geometry.getAttribute('position').count / 3,
      entry: { x: head.x, y: head.y, z: head.z },
      heart: { x: tail.x, y: tail.y, z: tail.z },
      route: path.chain.map((node) => ({ x: node.pos.x, y: node.pos.y, z: node.pos.z })),
      /* The route's child spheres as { centre, radius } — the starting points
         for whatever builds the level inside them. */
      children: path.chain.map((node) => ({
        x: node.pos.x,
        y: node.pos.y,
        z: node.pos.z,
        r: node.r,
      })),
      /* The route's grandchild spheres (buds on the route's children), in the
         same baked space, so the level can build and spawn inside them too. */
      grandchildren,
    };

    savedJoints.push(joint);

    while (savedJoints.length > JOINT_LIMIT) {
      const old = savedJoints.shift();
      old.mesh.geometry.dispose();
      old.mesh.material.dispose();
      old.copy.geometry.dispose();
      old.copy.material.dispose();
    }

    ui.devJoints.textContent = `joints saved · ${savedJoints.length}`;
    return joint;
  }

  /* ---------------------------------------------------------------- *
   *  The saved joint, spinning in the corner of the next menu
   * ---------------------------------------------------------------- */

  const mini = {
    renderer: null,
    scene: null,
    camera: null,
    group: null,
    glow: null,
    markers: [],
    visible: false,
    hover: false,
  };

  function initJointMini() {
    if (mini.renderer) return;

    const miniRenderer = new THREE.WebGLRenderer({
      canvas: ui.jointMiniCanvas,
      antialias: true,
      alpha: true,
    });
    miniRenderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    miniRenderer.toneMapping = THREE.ACESFilmicToneMapping;
    miniRenderer.toneMappingExposure = 1.2;

    const miniScene = new THREE.Scene();
    miniScene.add(new THREE.HemisphereLight(0xa9c9ff, 0x080e18, 1.8));

    const sun = new THREE.DirectionalLight(0xffffff, 2.8);
    sun.position.set(3.4, 5.2, 4.2);
    miniScene.add(sun);

    const rim = new THREE.DirectionalLight(0x4f8cff, 2.4);
    rim.position.set(-4.2, -1.6, -3.4);
    miniScene.add(rim);

    mini.renderer = miniRenderer;
    mini.scene = miniScene;
    mini.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 4000);
    mini.group = new THREE.Group();
    miniScene.add(mini.group);
  }

  /** Where a point sits on the route: 0 at the entry, 1 at the heart. */
  function routeProgress(x, y, z, head, tail) {
    const ax = tail.x - head.x;
    const ay = tail.y - head.y;
    const az = tail.z - head.z;
    const lengthSq = ax * ax + ay * ay + az * az;
    if (lengthSq < 1e-6) return 0;
    return clamp01(((x - head.x) * ax + (y - head.y) * ay + (z - head.z) * az) / lengthSq);
  }

  /** The route's own blue → red, sampled per vertex along entry → heart. */
  function paintGradient(geometry, head, tail) {
    const pos = geometry.getAttribute('position');
    const colors = new Float32Array(pos.count * 3);
    const color = new THREE.Color();

    for (let i = 0; i < pos.count; i++) {
      const t = routeProgress(pos.getX(i), pos.getY(i), pos.getZ(i), head, tail);
      color.copy(PATH_BLUE).lerp(PATH_RED, t);
      colors[i * 3] = color.r;
      colors[i * 3 + 1] = color.g;
      colors[i * 3 + 2] = color.b;
    }

    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  }

  /** A shell pushed out along the normals, so the glow hugs the saved silhouette. */
  function glowShell(geometry, push) {
    const shell = geometry.clone();
    const pos = shell.getAttribute('position');
    const nrm = shell.getAttribute('normal');

    if (nrm) {
      for (let i = 0; i < pos.count; i++) {
        pos.setXYZ(
          i,
          pos.getX(i) + nrm.getX(i) * push,
          pos.getY(i) + nrm.getY(i) * push,
          pos.getZ(i) + nrm.getZ(i) * push,
        );
      }
      pos.needsUpdate = true;
      shell.computeVertexNormals();
      shell.computeBoundingSphere();
    }

    return shell;
  }

  /** A bead that reads on top of the mesh, so the route's two ends stay visible. */
  function miniMarker(color, radius) {
    const marker = new THREE.Group();

    const core = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 16, 12),
      new THREE.MeshBasicMaterial({ color, toneMapped: false, depthTest: false }),
    );
    core.renderOrder = 8;
    core.userData.ownGeometry = true;
    marker.add(core);

    const halo = new THREE.Mesh(
      new THREE.SphereGeometry(radius * 2.4, 16, 12),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.26,
        blending: THREE.AdditiveBlending,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    halo.renderOrder = 7;
    halo.userData.ownGeometry = true;
    marker.add(halo);

    /* A ring that always faces the camera, so the mark reads against the
       hive's own spheres instead of looking like one more of them. */
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(radius * 1.8, radius * 2.15, 40),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.85,
        side: THREE.DoubleSide,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    ring.renderOrder = 10;
    ring.userData.ownGeometry = true;
    marker.add(ring);

    marker.userData.halo = halo;
    marker.userData.ring = ring;
    return marker;
  }

  /** Drop the previous card's meshes; the record's own geometry is never owned. */
  function clearJointMini() {
    for (const child of mini.group.children) {
      child.traverse((node) => {
        if (node.userData.ownGeometry) node.geometry?.dispose();
        node.material?.dispose();
      });
    }
    mini.group.clear();
    mini.markers = [];
  }

  function showJointMini(joint) {
    if (!joint) return;
    initJointMini();

    clearJointMini();
    mini.group.rotation.set(0, 0, 0);

    /* The copy is what the corner shows, so the record's own mesh stays
       untouched for the modules that come next. */
    const geometry = joint.copy ? joint.copy.geometry : joint.geometry;
    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const bounds = geometry.boundingSphere;
    const radius = Math.max(1e-3, bounds.radius);
    const centered = bounds.center.clone().negate();

    /* The saved mesh itself — same geometry, same vertex colours, so this is the
       locked chunk scaled down rather than a stand-in. */
    const body = new THREE.Mesh(
      geometry,
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.4,
        metalness: 0.14,
        emissive: new THREE.Color(0x0a1630),
      }),
    );
    body.position.copy(centered);
    mini.group.add(body);

    const shell = glowShell(geometry, radius * 0.014);
    paintGradient(shell, joint.entry, joint.heart);

    mini.glow = new THREE.Mesh(
      shell,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.32,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    mini.glow.position.copy(centered);
    mini.glow.userData.ownGeometry = true;
    mini.glow.renderOrder = 2;
    mini.group.add(mini.glow);

    /* The connecting path: a bright blue → red cable through the route's own
       children, from the picked entrance to the heart of the hive. */
    const route =
      joint.route && joint.route.length > 1 ? joint.route : [joint.entry, joint.heart];
    const curve = new THREE.CatmullRomCurve3(
      route.map((node) => new THREE.Vector3(node.x, node.y, node.z).add(centered)),
      false,
      'catmullrom',
      0.35,
    );

    const threadGeometry = new THREE.TubeGeometry(
      curve,
      Math.max(48, route.length * 18),
      radius * 0.032,
      8,
      false,
    );
    paintGradient(threadGeometry, joint.entry, joint.heart);

    const thread = new THREE.Mesh(
      threadGeometry,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        toneMapped: false,
        depthTest: false,
        depthWrite: false,
      }),
    );
    thread.renderOrder = 9;
    thread.userData.ownGeometry = true;
    mini.group.add(thread);

    /* Mark the picked entrance and the heart, at the ends of that cable. */
    [
      { at: joint.entry, color: 0x4f9dff },
      { at: joint.heart, color: 0xff4a38 },
    ].forEach(({ at, color }) => {
      const marker = miniMarker(color, radius * 0.085);
      marker.position.set(at.x, at.y, at.z).add(centered);
      mini.group.add(marker);
      mini.markers.push(marker);
    });

    const half = THREE.MathUtils.degToRad(mini.camera.fov) / 2;
    const distance = (radius / Math.sin(half)) * 1.18;
    mini.camera.near = Math.max(0.1, radius * 0.02);
    mini.camera.far = radius * 12;
    mini.camera.position
      .set(0.34, 0.42, 0.84)
      .normalize()
      .multiplyScalar(distance);
    mini.camera.lookAt(0, 0, 0);
    mini.camera.updateProjectionMatrix();

    ui.jointMiniName.textContent = joint.hive;
    ui.jointMini.hidden = false;
    mini.visible = true;
    document.body.classList.add('joint-preview-open');
    resizeJointMini();
  }

  function hideJointMini() {
    if (!mini.visible) return;
    mini.visible = false;
    mini.hover = false;
    ui.jointMini.hidden = true;
    document.body.classList.remove('joint-preview-open');
  }

  function resizeJointMini() {
    if (!mini.renderer) return;
    const w = ui.jointMiniCanvas.clientWidth || 178;
    const h = ui.jointMiniCanvas.clientHeight || w;
    mini.renderer.setSize(w, h, false);
    mini.camera.aspect = w / h;
    mini.camera.updateProjectionMatrix();
  }

  function renderJointMini(now, dt) {
    if (!mini.visible || !mini.renderer || !mini.glow) return;

    mini.group.rotation.y += (mini.hover ? 0.95 : 0.5) * dt;

    const breathe = Math.sin(now * 0.0021);
    mini.glow.material.opacity = (mini.hover ? 0.58 : 0.32) + breathe * (mini.hover ? 0.16 : 0.09);
    mini.glow.scale.setScalar(1 + breathe * 0.006);

    mini.group.updateMatrixWorld(true);
    mini.markers.forEach((marker, i) => {
      const pulse = Math.sin(now * 0.0032 + i * 2.2);
      marker.scale.setScalar(1 + pulse * 0.14);
      marker.userData.halo.material.opacity =
        (mini.hover ? 0.4 : 0.22) + pulse * 0.08;
      marker.userData.ring.lookAt(mini.camera.position);
    });

    mini.renderer.render(mini.scene, mini.camera);
  }

  /* ---------------------------------------------------------------- *
   *  Camera moves
   * ---------------------------------------------------------------- */

  const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);

  function animate(props) {
    const anim = { start: performance.now(), ...props };
    anims.push(anim);
    return anim;
  }

  function runAnims(now) {
    for (let i = anims.length - 1; i >= 0; i--) {
      const a = anims[i];
      const t = Math.min(1, (now - a.start) / a.ms);
      a.onUpdate?.(t);
      if (t >= 1) {
        anims.splice(i, 1);
        a.onDone?.();
      }
    }
  }

  function moveCamera(pos, target, ms = 900) {
    const id = ++cameraMoveId;
    const fromPos = camera.position.clone();
    const fromTarget = controls.target.clone();

    animate({
      ms,
      onUpdate: (t) => {
        if (id !== cameraMoveId) return;
        const e = easeInOut(t);
        camera.position.lerpVectors(fromPos, pos, e);
        controls.target.lerpVectors(fromTarget, target, e);
      },
      onDone: () => {
        if (id !== cameraMoveId) return;
        controls.autoRotate = mode === 'hive' && !selectedEntry;
      },
    });
  }

  /* ---------------------------------------------------------------- *
   *  Entry selection
   * ---------------------------------------------------------------- */

  function setSelected(entry) {
    selectedEntry = entry;
    if (entry) {
      ui.entryCoord.textContent = `(${fmt(entry.to.x)}, ${fmt(entry.to.y)}, ${fmt(entry.to.z)})`;
      ui.entryActions.hidden = false;
      ui.entryActions.classList.remove('show');
      void ui.entryActions.offsetWidth;
      ui.entryActions.classList.add('show');
    } else {
      ui.entryActions.hidden = true;
      ui.entryActions.classList.remove('show');
    }
  }

  function selectEntry(entry) {
    setSelected(entry);
    buildPath(entry);
    controls.autoRotate = false;
    const target = new THREE.Vector3(entry.to.x, entry.to.y, entry.to.z);
    const dir = new THREE.Vector3(entry.dir.x, entry.dir.y, entry.dir.z);
    moveCamera(target.clone().addScaledVector(dir, 74), target, 950);
  }

  function continueExplore() {
    clearPath();
    setSelected(null);
    moveCamera(HOME_POS, HOME_TARGET, 900);
    controls.autoRotate = true;
  }

  function visibleEntryHits() {
    if (!current) return [];
    return current.entries.filter((e) => e.group.visible).map((e) => e.hit);
  }

  function aim(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    return raycaster.intersectObjects(visibleEntryHits(), false);
  }

  function pickEntry(event) {
    if (mode !== 'hive' || transitioning || !current) return;
    const hits = aim(event);
    if (!hits.length) return;
    const entry = current.entries.find((e) => e.hit === hits[0].object);
    if (entry) selectEntry(entry);
  }

  function updateHover(event) {
    if (mode !== 'hive' || transitioning || !current) {
      renderer.domElement.style.cursor = '';
      return;
    }
    renderer.domElement.style.cursor = aim(event).length ? 'pointer' : '';
  }

  /* ---------------------------------------------------------------- *
   *  Ship yard
   * ---------------------------------------------------------------- */

  /* Bumped on every roll, so a slow model load from an old roll is dropped. */
  let rollToken = 0;

  function disposeShip() {
    rollToken += 1;
    if (shipHitbox) {
      shipRoot.remove(shipHitbox);
      shipHitbox.geometry?.dispose();
      shipHitbox.material?.dispose();
      shipHitbox = null;
    }
    shipSize = null;
    /* The visible hull shares the cached model geometries and materials with
       other rolls, so it is only detached, never disposed. */
    shipModel?.removeFromParent();
    shipModel = null;
  }

  /** Cycle the class A → B → C and roll a fresh hull for it. */
  async function rollShip() {
    shipClassIndex = (shipClassIndex + 1) % SHIP_CLASSES.length;
    disposeShip();
    const token = rollToken;

    const spec = rollShipSpec(SHIP_CLASSES[shipClassIndex]);
    let model;
    try {
      model = await buildShip(spec);
    } catch (err) {
      console.warn('[ship yard] ship model failed to load', err);
      return;
    }
    if (token !== rollToken) return;

    shipSpec = spec;
    shipModel = model;

    const bounds = new THREE.Box3().setFromObject(shipModel);
    shipSize = bounds.getSize(new THREE.Vector3());
    shipHitbox = buildShipHitbox(shipModel, bounds);
    shipRoot.add(shipHitbox);

    ui.shipClass.textContent = shipSpec.cls;
    ui.shipClassBadge.textContent = `CLASS ${shipSpec.cls}`;
    ui.shipName.textContent = shipSpec.name;
    ui.shipSpeed.textContent = `${Math.round(shipSpec.speed * baseSpeed())} km/s`;
    ui.shipShield.textContent = `${shipSpec.shield} MJ`;
  }

  /* The selection record the next module reads. */
  function getSelection() {
    return {
      hiveName: currentJoint?.hive ?? currentHiveName ?? null,
      entryPoint: currentJoint ? { ...currentJoint.entry } : null,
      savedMesh: currentJoint?.mesh ?? null,
      savedMeshCopy: currentJoint?.copy ?? null,
      childCenters: currentJoint?.children ?? [],
      grandchildCenters: currentJoint?.grandchildren ?? [],
      shipName: shipSpec?.name ?? null,
      shipClass: shipSpec?.cls ?? null,
      shipSpeed: shipSpec ? Math.round(shipSpec.speed * baseSpeed()) : null,
      shipShield: shipSpec?.shield ?? null,
      shipCargoCapacity: shipSpec?.cargoCapacity ?? null,
      shipMesh: shipModel,
      shipHitbox,
      /* The hull's nose is +X in the yard, and this is the box that encloses
         the whole model — the next module aims and frames it from these. */
      shipForward: { x: 1, y: 0, z: 0 },
      shipSize: shipSize ? { x: shipSize.x, y: shipSize.y, z: shipSize.z } : null,
      /* How this hull is flown: thrust, drift, turn and bank. A fresh object
         every call, so a consumer may keep or edit it freely. */
      shipControl: {
        ...SHIP_CONTROL,
        speedMultiplier: baseSpeed(),
        forwardAxis: { ...SHIP_CONTROL.forwardAxis },
      },
      shipSpeedMultiplier: baseSpeed(),
    };
  }

  /** Lock the hull in and hand the whole screen record to the next module. */
  function lockShip() {
    if (mode !== 'yard' || transitioning || !shipSpec || !shipHitbox) return;

    hideJointMini();
    controls.enabled = false;
    controls.autoRotate = false;
    onShipLocked(getSelection());
  }

  function enterYard() {
    if (mode !== 'hive' || transitioning || !selectedEntry) return;

    const entry = selectedEntry;

    /* Locking in saves the route and its bulk as one joint mesh, which the next
       menu shows spinning in the corner. */
    const joint = saveJointMesh();
    currentJoint = joint;

    ui.yardHive.textContent = currentHiveName;
    ui.yardEntry.textContent = `(${fmt(entry.to.x)}, ${fmt(entry.to.y)}, ${fmt(entry.to.z)})`;
    ui.hint.textContent = 'drag to orbit · scroll to zoom';

    setSelected(null);
    clearPath();
    controls.autoRotate = false;
    controls.enabled = false;
    transitioning = true;
    mode = 'yard';

    ui.hivePanel.hidden = true;
    ui.yardPanel.hidden = false;
    ui.yardPanel.classList.remove('enter');
    void ui.yardPanel.offsetWidth;
    ui.yardPanel.classList.add('enter');
    ui.lockShip.hidden = false;

    showJointMini(joint);

    if (!shipSpec) rollShip();

    hiveRoot.visible = true;
    hiveRoot.position.x = 0;
    shipRoot.visible = true;
    shipRoot.position.x = SLIDE;

    moveCamera(YARD_POS, YARD_TARGET, TRANSITION_MS);

    /* A background tab gets no animation frames: the timer guarantees the
       transition still lands on the finished state. */
    const id = ++transitionId;
    let finished = false;
    let slide = null;
    const finish = () => {
      if (finished || id !== transitionId) return;
      finished = true;
      if (slide) {
        const at = anims.indexOf(slide);
        if (at >= 0) anims.splice(at, 1);
      }
      hiveRoot.visible = false;
      hiveRoot.position.x = 0;
      shipRoot.position.x = 0;
      transitioning = false;
      controls.enabled = true;
    };

    slide = animate({
      ms: TRANSITION_MS,
      onUpdate: (t) => {
        hiveRoot.position.x = -SLIDE * easeInOut(Math.min(1, t / 0.75));
        shipRoot.position.x = SLIDE * (1 - easeOut(Math.max(0, (t - 0.22) / 0.78)));
      },
      onDone: finish,
    });

    setTimeout(finish, TRANSITION_MS + 120);
  }

  function leaveYard() {
    if (mode !== 'yard' || transitioning) return;

    hideJointMini();
    mode = 'hive';
    transitioning = true;
    controls.enabled = false;
    controls.autoRotate = false;

    ui.yardPanel.hidden = true;
    ui.lockShip.hidden = true;
    ui.hivePanel.hidden = false;
    ui.hivePanel.classList.remove('enter');
    void ui.hivePanel.offsetWidth;
    ui.hivePanel.classList.add('enter');
    ui.hint.textContent = 'drag to orbit · scroll to zoom · click an entry point';

    setSelected(null);

    hiveRoot.visible = true;
    hiveRoot.position.x = -SLIDE;
    shipRoot.visible = true;

    moveCamera(HOME_POS, HOME_TARGET, TRANSITION_MS);

    const id = ++transitionId;
    let finished = false;
    let slide = null;
    const finish = () => {
      if (finished || id !== transitionId) return;
      finished = true;
      if (slide) {
        const at = anims.indexOf(slide);
        if (at >= 0) anims.splice(at, 1);
      }
      shipRoot.visible = false;
      shipRoot.position.x = 0;
      hiveRoot.position.x = 0;
      transitioning = false;
      controls.enabled = true;
      controls.autoRotate = true;
    };

    slide = animate({
      ms: TRANSITION_MS,
      onUpdate: (t) => {
        hiveRoot.position.x = -SLIDE * (1 - easeInOut(t));
        shipRoot.position.x = SLIDE * easeInOut(Math.max(0, (t - 0.3) / 0.7));
      },
      onDone: finish,
    });

    setTimeout(finish, TRANSITION_MS + 120);
  }

  /* ---------------------------------------------------------------- *
   *  Draw
   * ---------------------------------------------------------------- */

  function renderScene(now) {
    if (current) {
      const elapsed = now - current.start;
      const t = Math.min(elapsed / GROW_MS, 1);
      const reach = current.maxRadius * t;

      // Equal growth speed: each child freezes at its own contact radius.
      for (const s of current.spheres) {
        const shown = Math.max(1e-4, Math.min(s.r, reach));
        s.mesh.scale.setScalar(shown);
        s.wire.scale.setScalar(shown);
      }

      // Grandchildren inflate only once the children have stopped.
      const grand = clamp01((elapsed - GROW_MS * 0.86) / GRAND_MS);
      const reach2 = current.maxGrandRadius * grand;
      for (const gs of current.grandchildren) {
        gs.mesh.scale.setScalar(Math.max(1e-4, Math.min(gs.r, reach2)));
      }

      // The tubes are cut to the finished spheres, so they may only surface once
      // the inflation is all but done — until then their mouths hang in space.
      const linkFade = clamp01((elapsed - GROW_MS * 0.94) / 420);
      const grandLinkFade = clamp01((grand - 0.92) / 0.08);
      current.childLinkMat.opacity = 0.95 * linkFade;
      current.grandLinkMat.opacity = 0.92 * grandLinkFade;

      // Only label entry points on the hemisphere facing the camera; the rest
      // come into view as the globe is orbited.
      const camLength = Math.hypot(camera.position.x, camera.position.y, camera.position.z) || 1;
      const camX = camera.position.x / camLength;
      const camY = camera.position.y / camLength;
      const camZ = camera.position.z / camLength;

      for (const e of current.entries) {
        const a = clamp01((elapsed - GROW_MS * 0.92 - e.delay) / 420);
        const facing = clamp01((e.dir.x * camX + e.dir.y * camY + e.dir.z * camZ - 0.06) / 0.3);
        const selected = e === selectedEntry;

        e.group.visible = a > 0.02;
        e.mats.forEach((m, i) => { m.opacity = e.base[i] * a; });
        e.element.style.opacity = String(clamp01((a - 0.3) / 0.7) * facing);
        e.element.classList.toggle('selected', selected);
        e.marker.material.color.set(selected ? 0xffb020 : 0xffe6ad);
        e.ring.material.color.set(selected ? 0xffa53c : 0xffd166);
        e.ring.scale.setScalar((1 + 0.09 * Math.sin(now * 0.0035 + e.phase)) * (selected ? 1.4 : 1));
      }
    }

    renderer.render(scene, camera);
    labelRenderer.render(scene, camera);
  }

  /* ---------------------------------------------------------------- *
   *  Menu wiring
   * ---------------------------------------------------------------- */

  ui.search.addEventListener('click', () => buildGeneration());

  ui.devToggle.addEventListener('click', () => setDevEnabled(!dev.enabled));
  ui.devLock.addEventListener('click', toggleDevLock);
  ui.devDisplacement.addEventListener('input', (event) => {
    dev.displacement = Number(event.target.value);
    if (dev.locked) dev.locked.displacement = dev.displacement;
    applyDev();
  });
  ui.devOpacity.addEventListener('input', (event) => {
    dev.opacity = Number(event.target.value);
    if (dev.locked) dev.locked.opacity = dev.opacity;
    applyDev();
  });
  ui.devSpeed.addEventListener('input', (event) => {
    dev.speed = Number(event.target.value);
    if (dev.locked) dev.locked.speed = dev.speed;
    applyDev();
  });

  ui.jointMini.addEventListener('pointerenter', () => { mini.hover = true; });
  ui.jointMini.addEventListener('pointerleave', () => { mini.hover = false; });
  ui.continueBtn.addEventListener('click', continueExplore);
  ui.lockBtn.addEventListener('click', enterYard);
  ui.yardBack.addEventListener('click', leaveYard);
  ui.newShip.addEventListener('click', rollShip);
  ui.lockShip.addEventListener('click', lockShip);

  ui.toggle.addEventListener('change', (event) => {
    xray = event.target.checked;
    applyXray();
  });
  ui.childLinks.addEventListener('change', (event) => {
    showChildLinks = event.target.checked;
    applyLinks();
  });
  ui.grandLinks.addEventListener('change', (event) => {
    showGrandLinks = event.target.checked;
    applyLinks();
  });

  /* ---------------------------------------------------------------- *
   *  What the app shell drives
   * ---------------------------------------------------------------- */

  return {
    /** First hive, dev console at its default. */
    start() {
      setStage('selection');
      setDevEnabled(false);
      buildGeneration();
    },

    /** One animation step of the selection screen. */
    update(now, dt) {
      runAnims(now);
      controls.update();
      renderScene(now);
      renderJointMini(now, dt);
    },

    /** A single draw, for a console change or a returning tab. */
    renderOnce(now = performance.now()) {
      renderScene(now);
    },

    resize() {
      resizeJointMini();
    },

    pointerDown(event) {
      pointerStart = { x: event.clientX, y: event.clientY };
      cameraMoveId += 1;
    },

    pointerUp(event) {
      const start = pointerStart;
      pointerStart = null;
      if (!start) return;
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6) return;
      pickEntry(event);
    },

    pointerMove(event) {
      updateHover(event);
    },

    /** The record the next modules consume. */
    getSelection,

    /** The locked (or live) ship speed multiplier from the dev console. */
    getSpeedMultiplier,

    /** Which stage the dev console serves: 'selection' | 'flight' | 'level'. */
    setStage,

    /** The corner preview, in case the next module wants it gone. */
    hidePreview: hideJointMini,

    /** Back to the hive select screen after a mission is aborted. */
    returnToHive() {
      if (mode === 'yard') leaveYard();
    },
  };
}
