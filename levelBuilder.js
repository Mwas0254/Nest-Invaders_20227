/**
 * Module: level builder  (runs on the client)
 * ------------------------------------------------------------------
 * Consumes the record the dungeon and ship selection screen hands on and turns
 * it into a playable level:
 *
 *   { hiveName, entryPoint, savedMesh,
 *     shipName, shipClass, shipSpeed, shipShield, shipMesh, shipHitbox,
 *     shipForward, shipSize, shipControl, childCenters }
 *
 * It builds a fresh black scene, spawns the saved joint mesh at its centre, and
 * then runs the cave interior builder once per child and grandchild sphere,
 * using the centre of each sphere as the centre of its own enclosed cavern.
 *
 * SCALE. The hive is baked in kilometres while the yard's hull is model-sized,
 * so the level meshes are scaled off the hull instead of shrinking the ship:
 * the sphere the ship spawns in (child or grandchild) is scaled so its cavern
 * volume is `DUNGEON_TO_SHIP_VOLUME` (26,509) times the hull's volume. Every
 * other sphere and the saved mesh scale with it. The hull itself always keeps
 * scale 1, so in the level the ship is a real object between real walls.
 *
 * CAMERA LENS. The level camera is a 24 mm lens on a full-frame 36 mm sensor;
 * Three.js derives the field of view from the focal length.
 *
 * PILOTING. The record's `shipControl` envelope — the same numbers the flight
 * screen flies with — builds this level's ShipController, so W A S D thrust,
 * drift, turn and bank behave identically in the cave.
 *
 * WALLS. The ship and camera detect the real rock meshes. The ship keeps the
 * max zoom-in distance off every wall. The camera pulls in to a wall instead
 * of clipping through it, down to the max zoom-in distance, and the ship stops
 * moving toward a wall when the camera reaches that limit.
 *
 * The module owns no renderer: it draws through the one it is given, and it is
 * driven by the app shell with `load`, `update`, `render`, `resize` and
 * `dispose`.
 */

import * as THREE from 'three';
import { OrbitControls } from './vendor/jsm/controls/OrbitControls.js';
import { GLTFLoader } from './vendor/jsm/loaders/GLTFLoader.js';
import {
  buildCaveInterior,
  disposeCaveInterior,
  hashSeed,
  seededRandom,
} from './caveInteriorBuilder.js';
import { ShipController } from './shipController.js';
import { Drone, Mine, Soldier, loadEnemyTemplates } from './enemies.js';
import { buildDebrisPiecePool, loadShieldTemplate } from './ship.js';

/**
 * In-game camera lens: 24 mm focal length on a full-frame 36 mm wide sensor.
 * Three.js derives the vertical FOV from these numbers; at 16:9 the horizontal
 * view is about 74°.
 */
const CAMERA_FOCAL_LENGTH_MM = 24;
const CAMERA_FILM_GAUGE_MM = 36;

/**
 * Spawn-dungeon volume : ship volume = 26,509 : 1. The level is scaled so the
 * sphere room the ship spawns in (child or grandchild) is 26,509 times the
 * hull's bounding-box volume (about 29.82× the hull in each linear direction).
 */
const DUNGEON_TO_SHIP_VOLUME = 26509;

/**
 * Half size for the hull against the core and the dungeon. The dungeon scale
 * and the core keep the full-size hull numbers, so the ship, its debris and
 * the enemies read as half-size inside a much larger world.
 */
const OBJECT_SCALE = 0.5;

/**
 * Third-person camera framing. The camera starts behind, above and slightly
 * to the side of the stern, at a distance of this many hull bounding radii,
 * so every ship fills the same part of the 24 mm view.
 */
const CAMERA_DISTANCE_HULL_RADII = 6;
const CAMERA_UP_OFFSET = 0.5;
const CAMERA_SIDE_OFFSET = 0.18;
/* Sideways shift of camera and target, in hull radii; moves the ship left. */
const CAMERA_SIDE_SHIFT = 0.85;
/* Zoom limits sit 20% either side of the camera-to-ship distance. */
const CAMERA_ZOOM_FRACTION = 0.2;
/* Gap the camera keeps off the rock when it is pulled in by a wall. */
const CAMERA_WALL_SKIN_FRACTION = 0.05;

/**
 * Dungeon core: a model dropped at the very centre of the cavern the ship
 * spawns in. It is fitted to `CORE_DIAMETER_HULL_RADII` hull bounding radii,
 * then scaled up by `CORE_MODEL_SCALE` (5), so its largest side is 12 hull
 * bounding radii in every spawn room.
 */
const CORE_MODEL_FILE = '3dmodels/core_1.glb';
const CORE_MODEL_SCALE = 5;
const CORE_DIAMETER_HULL_RADII = 2.4;

/* Green halo sprite texture used by the intact-hull debris glow. */
const ORBIT_GLOW_COLOR = 0x39ff8f;

/* Ways the ship probes rock around a candidate spawn point. */
const WALL_TEST_DIRS = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  [1, 1, 1], [1, 1, -1], [1, -1, 1], [1, -1, -1],
  [-1, 1, 1], [-1, 1, -1], [-1, -1, 1], [-1, -1, -1],
].map((d) => new THREE.Vector3(d[0], d[1], d[2]).normalize());

/* Debris orbits: 9 tilted circles around the core, each holding 1–3 pieces
   cut from the ship models (hull, hull section, engine mount, lone engine). */
const DEBRIS_ORBIT_COUNT = 9;
const DEBRIS_PER_ORBIT_MIN = 1;
const DEBRIS_PER_ORBIT_MAX = 3;
const DEBRIS_ORBIT_SPEED_MIN = 0.018;
const DEBRIS_ORBIT_SPEED_MAX = 0.04;
const DEBRIS_TUMBLE_SPEED_MIN = 0.08;
const DEBRIS_TUMBLE_SPEED_MAX = 0.22;
const DEBRIS_GLOW_COLOR = 0x39ff8f;
const DEBRIS_GLOW_DIAMETER_FACTOR = 2.8;
/* Debris orbits prefer the middle of the core-to-wall annulus, leaving room
   for the flock envelope around each debris mesh. */
const DEBRIS_ORBIT_RADIUS_JITTER = 0.04;
const DEBRIS_ORBIT_OUTER_FRACTION = 0.97;
/* Piece size as a fraction of hull radius, by debris type. */
const DEBRIS_SIZE_BY_TYPE = {
  ship: [0.7, 1.05],
  hull: [0.5, 0.75],
  'hull-section': [0.25, 0.42],
  'engine-mount': [0.22, 0.36],
  engine: [0.18, 0.3],
};
/* A single debris piece with at least this health may anchor a flock when no
   intact ship or intact hull is left. */
const FLOCK_GOOD_HEALTH = 70;

/* Enemy flocks: 3 flocks, each exactly 10 mines + 7 drones + 3 soldiers
   (half the earlier 120 total, now 60). Two soldiers stay between the debris
   and the mines; one orbits farther out. */
const ENEMY_FLOCK_COUNT = 3;
const FLOCK_MINES = 10;
const FLOCK_DRONES = 7;
const FLOCK_INNER_SOLDIERS = 2;
const FLOCK_OUTER_SOLDIERS = 1;
const FLOCK_MINE_RADIUS = 100;
const FLOCK_OUTER_SOLDIER_RADIUS = 120;
const ENEMY_COUNT = ENEMY_FLOCK_COUNT
  * (FLOCK_MINES + FLOCK_DRONES + FLOCK_INNER_SOLDIERS + FLOCK_OUTER_SOLDIERS);
/* Drones leaving their flock for the core at any one time, per flock. */
const FLOCK_WANDER_DRONES = 2;

/* Enemies and radar. */
const RADAR_PERIOD = 5;
const RADAR_RANGE_SHIP_LENGTHS = 1.5;

/* Weapons. Ammo sits in the cargo hold and feeds the HUD. */
const WEAPON_ORDER = ['pulse', 'missile', 'heavy', 'miner'];
const WEAPON_AMMO_INITIAL = { pulse: 500, missile: 100, heavy: 10, miner: Infinity };
/* Emissive glow colour per weapon. */
const WEAPON_BULLET_COLORS = {
  pulse: 0x4da6ff,
  missile: 0xff9a2e,
  heavy: 0xff3b30,
  miner: 0x39ff8f,
};
/* Fire cadence while firing is held: seconds per round for each weapon. */
const WEAPON_FIRE_INTERVALS = { pulse: 2.4, missile: 3, heavy: 30, miner: 0.5 };
const BULLET_LIFE = 0.6;            // s a shot beam stays visible
const FIRE_INTERVAL_FALLBACK = 0.5; // s between rounds for an unknown weapon
const MINER_DAMAGE = 10;            // debris health removed per 0.5 s of miner beam
const MINER_AMMO_INTERVAL = 0.5;    // s of miner beam per ammo round

/* Shield: 100% health, 10% lost per mine explosion, refills after 10 s calm. */
const SHIELD_HEALTH_MAX = 100;
const SHIELD_DAMAGE_PER_MINE = 10;
const SHIELD_RADIUS_HULL_FACTOR = 1.25;
const SHIELD_REFILL_DELAY_SECONDS = 10;
const SHIELD_REFILL_RATE = 25;      // % per second once the calm delay is over
const SHIELD_FLASH_SECONDS = 0.6;
const SHIELD_ENTRY_FLASH_SECONDS = 1.6;
const RADAR_OPACITY = 0.42;
const RADAR_COLOR = 0x39ff8f;
/* Enemy drift skips rock raycasts far inside the cave's free sphere. Near the
   edge each enemy probes the real rock at most once per interval. */
const ENEMY_CAVE_MARGIN = 0.5;
const ENEMY_PROBE_INTERVAL = 0.25;

/* Chamber link markers. Colours mirror the hive selector screen: route child
   links run blue → red, grandchild links are purple. Each link is a glowing
   column that starts on the cavern wall where the link meets it and points
   inward at the dungeon centre: brightest at the wall base, transparent at
   the tip. */
const PATH_BLUE = new THREE.Color(0x2f7bff);
const PATH_RED = new THREE.Color(0xff3b30);
const GRAND_LINK_COLOR = new THREE.Color(0xb070ff);
/* World-space size of a link column (meters). */
const LINK_BEAM_RADIUS = 30;
const LINK_BEAM_MAX_HEIGHT = 200;
/* Small glowing sphere on the inner tip of each link column. */
const LINK_TIP_RADIUS = 9;
const LINK_WALL_OFFSET = 0.35;
/* Room gate: hovering near a glowing wall cylinder asks to teleport through
   it. Range is the cylinder radius plus this many hull radii. */
const ROOM_GATE_ENTER_HULL_RADII = 1.6;
const ROOM_GATE_LEAVE_HULL_RADII = 3.4;
/* Seconds the ship stays hidden after a teleport lands. */
const ROOM_TELEPORT_HIDE_SECONDS = 0.45;
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const linkBeamGeometry = new THREE.CylinderGeometry(1, 1, 1, 20, 1, true);
const linkTipGeometry = new THREE.SphereGeometry(1, 16, 12);

const clamp01 = (n) => Math.min(1, Math.max(0, n));
const routeColor = (t) => PATH_BLUE.clone().lerp(PATH_RED, clamp01(t));

/** Glowing beam material: bright at the cylinder's bottom, clear at the top. */
function createLinkBeamMaterial(color) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: color.clone() },
      uPulse: { value: 1 },
    },
    vertexShader: `
      varying float vHeight;
      void main() {
        vHeight = position.y + 0.5;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uPulse;
      varying float vHeight;
      void main() {
        float t = clamp(vHeight, 0.0, 1.0);
        float fade = pow(1.0 - t, 1.8);
        gl_FragColor = vec4(uColor * (0.75 + 1.15 * fade), fade * uPulse);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    fog: false,
  });
}

export function createLevelBuilderModule({ renderer, onRadarDetect = null } = {}) {
  /* ---------------------------------------------------------------- *
   *  The level's own black scene
   * ---------------------------------------------------------------- */

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  scene.name = 'level';

  const camera = new THREE.PerspectiveCamera(
    45,
    window.innerWidth / window.innerHeight,
    0.1,
    60000,
  );
  camera.filmGauge = CAMERA_FILM_GAUGE_MM;
  camera.setFocalLength(CAMERA_FOCAL_LENGTH_MM);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enabled = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.enablePan = false;
  controls.rotateSpeed = 0.7;
  controls.zoomSpeed = 0.8;
  /* 20° breathing room off both poles stops camera spin at the poles. */
  controls.minPolarAngle = THREE.MathUtils.degToRad(20);
  controls.maxPolarAngle = THREE.MathUtils.degToRad(160);

  /* Dim, cool light: enough to read the rock, never enough to feel bright. */
  scene.add(new THREE.HemisphereLight(0x5d7896, 0x04060a, 0.336));

  const keyLight = new THREE.DirectionalLight(0xcfe0ff, 0.85);
  keyLight.position.set(0.4, 1, 0.3);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0x4f7fbf, 0.5);
  rimLight.position.set(-0.6, -0.5, -0.7);
  scene.add(rimLight);

  /* Point light mirrored across the ship from the camera: same distance as
     the camera, on the opposite side of the hull, so it stays on the line of
     sight in every view. Decay 0 keeps it bright at any camera distance. */
  const cameraBackLight = new THREE.PointLight(0xcfe0ff, 2.1, 0, 0);
  cameraBackLight.name = 'camera-back-light';
  scene.add(cameraBackLight);

  const levelRoot = new THREE.Group();
  levelRoot.name = 'level-root';
  scene.add(levelRoot);

  /* Enemies live in world space, outside the scaled level root. */
  const enemiesGroup = new THREE.Group();
  enemiesGroup.name = 'enemies';
  scene.add(enemiesGroup);

  /* Debris orbits around the core, also in world space. */
  const debrisOrbitsGroup = new THREE.Group();
  debrisOrbitsGroup.name = 'debris-orbits';
  scene.add(debrisOrbitsGroup);

  /* The expanding radar sphere, centred on the ship. One-sided so each pixel
     is blended once, not twice. */
  const radarMaterial = new THREE.MeshBasicMaterial({
    color: RADAR_COLOR,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.BackSide,
    fog: false,
  });
  const radarSphere = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), radarMaterial);
  radarSphere.name = 'radar-pulse';
  radarSphere.visible = false;
  scene.add(radarSphere);
  const _radarOffset = new THREE.Vector3();
  const _aimDir = new THREE.Vector3();
  const _aimTo = new THREE.Vector3();
  const _lockDir = new THREE.Vector3();
  const _lockTo = new THREE.Vector3();
  const _lockTargetPos = new THREE.Vector3();
  const _lockCamPos = new THREE.Vector3();
  const _lockUp = new THREE.Vector3();
  const _lockQuat = new THREE.Quaternion();
  const _easeCamPos = new THREE.Vector3();
  const _easeTarget = new THREE.Vector3();

  /* Target lock: seconds to ease the camera back to orbit framing, and
     seconds until the player gets orbit control back. */
  const LOCK_EASE_SECONDS = 1.4;
  const LOCK_EASE_CONTROL_SECONDS = 0.3;

  const radar = {
    active: false,
    elapsed: 0,
    progress: 0,
    radius: 0,
    maxRadius: 0,
    sweepId: 0,
  };

  /* The record's fields, kept as the level's own state. */
  const level = {
    hiveName: null,
    entryPoint: null,
    savedMesh: null,
    shipName: null,
    shipClass: null,
    shipSpeed: null,
    shipSpeedMultiplier: 1,
    shipShield: null,
    shipMesh: null,
    shipHitbox: null,
    shipForward: new THREE.Vector3(1, 0, 0),
    shipSize: null,
    shipControl: null,
    childCenters: [],
    grandchildCenters: [],
    caves: [],
    /* Rock meshes per cavern and their world bounds, for wall detection. */
    wallCaves: [],
    /* Ship keeps this distance (the max zoom-in distance) off every wall. */
    shipClearance: 0,
    wallSkin: 0,
    /* Core models: one at the centre of every child cavern and of the spawn
       cavern. `core` is the spawn cavern's core. */
    core: null,
    cores: [],
    coreRadius: 0,
    /* Emissive core materials, pulsed around their base intensity. */
    coreGlow: [],
    corePulseTime: 0,
    /* Enemies in the play volume, their flocks, and the radar state. */
    enemies: [],
    enemyFlocks: [],
    /* Debris orbit records and the debris pieces around the core. */
    debrisOrbits: [],
    debris: [],
    /* Chamber links between the route's caverns, and the live markers. */
    links: [],
    linkMarkers: { group: null, materials: [], glows: [], entrances: [], chamberIndex: -1, time: 0 },
    shipLength: 0,
    shipHalf: new THREE.Vector3(1, 1, 1),
    shipCargoCapacity: null,
    cargo: { capacity: 0, ammo: { pulse: 0, missile: 0, heavy: 0, miner: 0 }, loot: 0, debris: [] },
    turrets: [],
    shieldMaterials: [],
    weaponIndex: 0,
    aimTarget: null,
    /* Target lock: { kind, id, cameraDistance, orbit } while F has locked a target. */
    targetLock: null,
    shield: null,
    shieldRadius: 0,
    shieldHealth: 100,
    shieldCombatTimer: 0,
    shieldFlashMax: SHIELD_ENTRY_FLASH_SECONDS,
    bullets: [],
    explosions: [],
    firing: false,
    fireCooldown: 0,
    minerBeam: null,
    minerTargetId: null,
    minerAmmoTimer: 0,
    minerLocked: false,
    shieldFlash: 0,
    radar,
    caveChildren: [],
    caveSeeds: [],
    spawn: null,
    spawnSeed: null,
    levelScale: 1,
    hullRadius: 0,
    /* Hull radius before the half-size world scale; the core is sized from
       this so it keeps its full size. */
    referenceHullRadius: 0,
    /* Wrapper group that shrinks the visible hull to half size in the level. */
    shipScaleGroup: null,
    /* Volumes: hull box (ship), dungeon rooms before scaling (baked) and
       after scaling (world), and their actual ratio. */
    volumes: { ship: 0, dungeonBaked: 0, dungeonWorld: 0, ratio: 0 },
    bounds: new THREE.Sphere(new THREE.Vector3(), 1),
  };

  /* The hull's pilot: built from the record, attached while the level is up. */
  let pilot = null;
  /* Ease-out from the lock state: camera and hull blend back to the orbit pose. */
  let lockEase = null;
  /* World centre of the spawn cavern, cached when enemies spawn. */
  let enemyCoreCenter = null;
  /* Normalised shield model, loaded with each level. */
  let shieldTemplate = null;

  /* Room gate: the floating teleport prompt at the glowing wall entrances. */
  const gateUi = typeof document !== 'undefined'
    ? {
        panel: document.getElementById('roomGate'),
        text: document.getElementById('roomGateText'),
        yes: document.getElementById('roomGateYes'),
        no: document.getElementById('roomGateNo'),
        counter: document.getElementById('roomCounterValue'),
      }
    : null;
  const roomGate = {
    open: false,
    caveIndex: -1,
    dismissed: -1,
    suppressed: false,
    hideTimer: 0,
  };
  gateUi?.yes?.addEventListener('click', (event) => {
    event.preventDefault();
    confirmRoomGate();
  });
  gateUi?.no?.addEventListener('click', (event) => {
    event.preventDefault();
    declineRoomGate();
  });

  /* ---------------------------------------------------------------- *
   *  Loading the record
   * ---------------------------------------------------------------- */

  function reportSeeds() {
    const seeds = level.caveSeeds;
    const readout = document.getElementById('devSeeds');
    if (readout) {
      readout.textContent = seeds.length
        ? `cave seeds · ${seeds.map((s, i) => `C${i + 1} ${s}`).join(' · ')}`
        : 'cave seeds · —';
    }
    if (seeds.length) console.info('[level builder] cave seeds', seeds);
    return seeds;
  }

  function load(selection, options) {
    return buildLevel(selection, options);
  }

  /** Let the browser paint the load bar before the next heavy step. */
  function nextPaint() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(finish);
      setTimeout(finish, 60);
    });
  }

  /** Drop everything a previous build left behind. */
  function resetLevel() {
    level.targetLock = null;
    lockEase = null;
    if (pilot) {
      pilot.detach();
      pilot = null;
    }
    /* Put the visible hull back on the hitbox at full size for other stages. */
    if (level.shipScaleGroup && level.shipMesh) {
      level.shipMesh.removeFromParent();
      level.shipHitbox?.add(level.shipMesh);
      level.shipScaleGroup.removeFromParent();
    }
    level.shipScaleGroup = null;
    level.shipHitbox?.removeFromParent();

    for (const cave of level.caves) disposeCaveInterior(cave);
    level.caves = [];
    level.wallCaves = [];
    level.shipClearance = 0;
    level.wallSkin = 0;
    for (const enemy of level.enemies) enemy.dispose();
    level.enemies = [];
    level.enemyFlocks = [];
    enemiesGroup.clear();
    clearDebrisOrbits();
    clearLinkMarkers();
    level.links = [];
    level.linkMarkers.chamberIndex = -1;
    level.linkMarkers.time = 0;
    level.linkMarkers.entrances = [];
    roomGate.open = false;
    roomGate.caveIndex = -1;
    roomGate.dismissed = -1;
    roomGate.suppressed = false;
    roomGate.hideTimer = 0;
    if (gateUi?.panel) gateUi.panel.hidden = true;
    if (gateUi?.counter) gateUi.counter.textContent = '1';
    enemyCoreCenter = null;
    radar.active = false;
    radar.elapsed = 0;
    radar.progress = 0;
    radar.radius = 0;
    radar.maxRadius = 0;
    radar.sweepId = 0;
    radarSphere.visible = false;
    radarSphere.scale.setScalar(1);
    radarMaterial.opacity = 0;
    level.coreRadius = 0;
    level.coreGlow = [];
    level.corePulseTime = 0;
    level.shipLength = 0;
    level.shipHalf.set(1, 1, 1);
    /* Clear bullets, explosions, shield and turrets from the previous build. */
    for (const b of level.bullets) {
      b.beam?.removeFromParent?.();
      b.beam?.geometry?.dispose?.();
      b.beam?.material?.dispose?.();
    }
    level.bullets = [];
    for (const e of level.explosions) e.group?.removeFromParent?.();
    level.explosions = [];
    level.shield?.removeFromParent?.();
    level.shield = null;
    for (const mat of level.shieldMaterials) mat?.dispose?.();
    level.shieldMaterials = [];
    shieldTemplate = null;
    level.shieldRadius = 0;
    level.shieldCombatTimer = 0;
    level.turrets = [];
    level.weaponIndex = 0;
    level.aimTarget = null;
    level.firing = false;
    level.fireCooldown = 0;
    resetMiner();
    level.shieldFlash = 0;
    level.cargo = { capacity: 0, ammo: { pulse: 0, missile: 0, heavy: 0, miner: 0 }, loot: 0, debris: [] };
    const coreGroups = level.cores.length
      ? level.cores.map((core) => core.group)
      : (level.core ? [level.core] : []);
    for (const core of coreGroups) {
      core.removeFromParent();
      core.traverse((node) => {
        node.geometry?.dispose?.();
        const mats = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
        for (const mat of mats) {
          for (const value of Object.values(mat)) {
            if (value && value.isTexture) value.dispose();
          }
          mat.dispose?.();
        }
      });
    }
    level.cores = [];
    level.core = null;
    level.caveChildren = [];
    level.grandchildCenters = [];
    level.caveSeeds = [];
    level.spawn = null;
    level.spawnSeed = null;
    level.levelScale = 1;
    level.hullRadius = 0;
    level.referenceHullRadius = 0;
    level.shipSpeedMultiplier = 1;
    level.volumes = { ship: 0, dungeonBaked: 0, dungeonWorld: 0, ratio: 0 };
    levelRoot.clear();
    levelRoot.scale.setScalar(1);
    levelRoot.position.set(0, 0, 0);

    controls.enabled = false;
    scene.fog = null;
  }

  /**
   * Build the level from the record. The work is split into stages with a frame
   * between each one, and `onProgress(percent, note)` is called as it goes, so
   * the flight screen's load bar can follow along: the record and the saved
   * mesh first, then one cave per child, then the scaling, the hull's spawn and
   * its pilot.
   */
  async function buildLevel(selection, { onProgress } = {}) {
    if (!selection) return null;

    const report = (pct, note) => {
      if (typeof onProgress !== 'function') return;
      onProgress(Math.max(0, Math.min(100, Math.round(pct))), note);
    };

    report(0, 'clearing stage');
    await nextPaint();

    resetLevel();

    level.hiveName = selection.hiveName ?? null;
    level.entryPoint = selection.entryPoint ? { ...selection.entryPoint } : null;
    level.savedMesh = selection.savedMesh ?? null;
    level.shipName = selection.shipName ?? null;
    level.shipClass = selection.shipClass ?? null;
    level.shipSpeed = selection.shipSpeed ?? null;
    level.shipSpeedMultiplier = Number.isFinite(Number(selection.shipSpeedMultiplier))
      ? Math.min(5, Math.max(0.1, Number(selection.shipSpeedMultiplier)))
      : 1;
    level.shipShield = selection.shipShield ?? null;
    level.shipCargoCapacity = selection.shipCargoCapacity ?? null;
    level.shipMesh = selection.shipMesh ?? null;
    level.shipHitbox = selection.shipHitbox ?? null;
    level.shipForward = selection.shipForward
      ? new THREE.Vector3(
          selection.shipForward.x,
          selection.shipForward.y,
          selection.shipForward.z,
        ).normalize()
      : new THREE.Vector3(1, 0, 0);
    level.shipSize = selection.shipSize ? { ...selection.shipSize } : null;
    level.shipControl = selection.shipControl ? { ...selection.shipControl } : null;
    level.childCenters = Array.isArray(selection.childCenters)
      ? selection.childCenters.map((c) => ({ x: c.x, y: c.y, z: c.z, r: c.r }))
      : [];
    /* Shield model (cached after the first load). */
    try {
      shieldTemplate = await loadShieldTemplate();
    } catch (err) {
      console.warn('[level builder] shield model failed to load', err);
    }

    level.grandchildCenters = Array.isArray(selection.grandchildCenters)
      ? selection.grandchildCenters.map((c) => ({
          x: c.x,
          y: c.y,
          z: c.z,
          r: c.r,
          parent: Number.isFinite(c.parent) ? c.parent : null,
        }))
      : [];

    report(8, 'record read');
    await nextPaint();

    /* 1. Spawn the saved joint mesh. Its vertices are baked in the hive's own
          space, so it is only reparented, never rebuilt. */
    const mesh = level.savedMesh;
    let center = new THREE.Vector3();
    let radius = 1;

    if (mesh) {
      mesh.removeFromParent();
      mesh.position.set(0, 0, 0);
      mesh.quaternion.identity();
      mesh.scale.setScalar(1);
      levelRoot.add(mesh);

      if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
      if (mesh.geometry.boundingSphere) {
        center = mesh.geometry.boundingSphere.center.clone();
        radius = Math.max(1e-4, mesh.geometry.boundingSphere.radius);
      } else {
        const bounds = new THREE.Box3().setFromObject(mesh);
        bounds.getBoundingSphere(level.bounds);
        center = level.bounds.center.clone();
        radius = Math.max(1e-4, level.bounds.radius);
      }
    }

    level.bounds.center.copy(center);
    level.bounds.radius = radius;

    report(16, 'saved mesh');
    await nextPaint();

    /* 2. Run the cave interior builder once per child and grandchild sphere,
          centred on that sphere, scaled by its own radius, with its own seed. */
    const baseSeed = hashSeed(level.hiveName || level.savedMesh?.name || 'level');
    const anchors = [
      ...level.childCenters.map((c) => ({ ...c, kind: 'child' })),
      ...level.grandchildCenters.map((c) => ({ ...c, kind: 'grandchild' })),
    ].filter((c) => Number.isFinite(c.r) && c.r > 0);

    for (let index = 0; index < anchors.length; index++) {
      const child = anchors[index];
      const seed = (baseSeed + Math.imul(index + 1, 0x9e3779b9)) >>> 0;
      level.caveSeeds.push(seed);
      const cave = buildCaveInterior({
        center: { x: child.x, y: child.y, z: child.z },
        R: child.r,
        seed,
      });
      level.caves.push(cave);
      level.caveChildren.push(child);
      levelRoot.add(cave);

      report(16 + ((index + 1) / anchors.length) * 68, `cave ${index + 1}/${anchors.length}`);
      await nextPaint();
    }

    /* No child list in the record: still build one cavern around the mesh. */
    if (!anchors.length) {
      const seed = (baseSeed ^ 0x9e3779b9) >>> 0;
      level.caveSeeds.push(seed);
      const cave = buildCaveInterior({
        center: { x: center.x, y: center.y, z: center.z },
        R: radius * 0.55,
        seed,
      });
      level.caves.push(cave);
      level.caveChildren.push({
        x: center.x,
        y: center.y,
        z: center.z,
        r: radius * 0.55,
      });
      levelRoot.add(cave);

      report(84, 'cave 1/1');
      await nextPaint();
    }

    reportSeeds();
    report(88, 'spawn seed');
    await nextPaint();

    /* 3. Scale the level off the hull, drop the ship inside a cavern, and hand
          it the record's controls. */
    level.spawnSeed = (baseSeed ^ 0x7f4a7c15) >>> 0;
    const spawn = spawnShip(seededRandom(level.spawnSeed));
    if (spawn) {
      console.info('[level builder] ship spawn', spawn);
      const readout = document.getElementById('devSeeds');
      if (readout && spawn.caveIndex >= 0) {
        readout.textContent += ` · ship C${spawn.caveIndex + 1}`;
      }
    } else {
      frameLevel(radius);
    }

    report(96, spawn ? 'ship spawn' : 'framing level');
    await nextPaint();

    /* Chamber links: mark every link of the cavern the ship is in. */
    buildChamberLinks();
    refreshLinkMarkers();

    /* 4. Drop the core model at the very centre of the spawn cavern and of
          every child cavern. Grandchild caverns stay without a core. */
    await placeCores(spawn);

    /* 4b. Nine debris orbits around the core, filled from the ship models. */
    report(99, 'debris orbits');
    await nextPaint();
    await placeDebrisOrbits(spawn);

    /* 5. Load the enemy models, scatter the enemy flocks, start radar. */
    report(99, 'enemy models');
    await nextPaint();
    let enemyTemplates = null;
    try {
      enemyTemplates = await loadEnemyTemplates();
    } catch (err) {
      console.warn('[level builder] enemy models failed to load; using primitives', err);
    }
    spawnEnemies(enemyTemplates);
    startRadar();
    report(100, 'ready');

    return level;
  }

  /** True when rock is closer than `gap` to `point` in any test direction. */
  function wallWithin(point, gap) {
    for (const dir of WALL_TEST_DIRS) {
      if (castWall(point, dir, gap)) return true;
    }
    return false;
  }

  /**
   * Distance from the room's centre (baked units) along `direction` to the
   * farthest world point that keeps the hull `clearance` off every wall. The
   * point starts at the free-space edge (`clearRadius`) and steps inward until
   * it fits, so the hull lands as close to the wall as the rules allow. The
   * room centre is the entry point, so it always fits when nothing else does.
   */
  function wallSpawnRadial(band, direction, clearance) {
    const centerWorld = levelRoot.localToWorld(band.center.clone());
    const freeWorld = band.clearRadius * level.levelScale;
    const point = new THREE.Vector3();
    const steps = 24;
    for (let i = 0; i <= steps; i++) {
      const t = freeWorld * (1 - i / steps);
      point.copy(centerWorld).addScaledVector(direction, t);
      if (!wallWithin(point, clearance)) return t / level.levelScale;
    }
    return 0;
  }

  /**
   * Load the core model once and clone it into every child cavern, plus the
   * cavern the ship spawned into. Grandchild caverns get no core. Cores are
   * never scaled with the level, so they are added to the scene directly,
   * sized off the hull.
   */
  async function placeCores(spawn) {
    if (!level.spawn) return;
    const targets = [];
    const seenIndices = new Set();
    level.caveChildren.forEach((child, index) => {
      if (child.kind !== 'child') return;
      seenIndices.add(index);
      targets.push({
        index,
        center: levelRoot.localToWorld(new THREE.Vector3(child.x, child.y, child.z)),
        spawn: Boolean(spawn && spawn.caveIndex === index),
      });
    });
    /* Always keep a core in the spawn cavern, even when it is not a child. */
    if (spawn && !seenIndices.has(spawn.caveIndex)) {
      const spawnCenter = spawn.center
        ? levelRoot.localToWorld(spawn.center.clone())
        : (spawn.position?.clone() ?? new THREE.Vector3());
      targets.push({ index: spawn.caveIndex ?? -1, center: spawnCenter, spawn: true });
    }
    if (!targets.length) return;

    try {
      const gltf = await new Promise((resolve, reject) => {
        new GLTFLoader().load(CORE_MODEL_FILE, resolve, undefined, reject);
      });
      const source = gltf.scene;
      source.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(source);
      const size = box.getSize(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z);
      if (!(maxDim > 0)) return;
      const coreHullRadius = level.referenceHullRadius || level.hullRadius;
      const scale =
        ((coreHullRadius * CORE_DIAMETER_HULL_RADII) / maxDim) * CORE_MODEL_SCALE;
      const mid = box.getCenter(new THREE.Vector3());
      /* Half the core's largest side: the radius enemies keep clear of. */
      const coreRadius = (maxDim * scale) / 2;

      for (const target of targets) {
        const model = source.clone(true);
        model.traverse((node) => {
          if (!node.material) return;
          node.material = Array.isArray(node.material)
            ? node.material.map((mat) => mat.clone())
            : node.material.clone();
        });

        /* Recentre on the model's own bounds so its middle sits on the centre. */
        model.scale.setScalar(scale);
        model.position.copy(mid).multiplyScalar(-scale);

        const core = new THREE.Group();
        core.name = 'dungeon-core';
        core.add(model);
        core.position.copy(target.center);
        scene.add(core);
        level.cores.push({ group: core, radius: coreRadius, caveIndex: target.index });
        if (target.spawn) {
          level.core = core;
          level.coreRadius = coreRadius;
        }

        /* The core does not glow: black emissive and zero intensity. */
        model.traverse((node) => {
          const mats = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
          for (const mat of mats) {
            if (!mat.emissive) continue;
            mat.emissive.setRGB(0, 0, 0);
            mat.emissiveIntensity = 0;
            if ('emissiveMap' in mat) mat.emissiveMap = null;
            mat.needsUpdate = true;
          }
        });
      }
    } catch (err) {
      console.warn('[level builder] core model failed to load', err);
    }
  }

  /* ---------------------------------------------------------------- *
   *  Shared orbit helpers and the green debris glow texture
   * ---------------------------------------------------------------- */

  const _orbitForward = new THREE.Vector3();
  const _orbitUp = new THREE.Vector3();
  const _orbitSide = new THREE.Vector3();
  const _orbitBasis = new THREE.Matrix4();
  const _worldUp = new THREE.Vector3(0, 1, 0);
  const _tumbleStep = new THREE.Quaternion();
  let orbitGlowMaterial = null;

  /** Shared soft green halo texture, drawn once and used by intact hull debris. */
  function getOrbitGlowMaterial() {
    if (orbitGlowMaterial) return orbitGlowMaterial;
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    const half = size / 2;
    const gradient = ctx.createRadialGradient(half, half, 0, half, half, half);
    gradient.addColorStop(0, 'rgba(190, 255, 220, 0.95)');
    gradient.addColorStop(0.2, 'rgba(95, 255, 170, 0.62)');
    gradient.addColorStop(0.45, 'rgba(45, 240, 140, 0.3)');
    gradient.addColorStop(0.72, 'rgba(20, 150, 85, 0.1)');
    gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    orbitGlowMaterial = new THREE.SpriteMaterial({
      map: texture,
      color: ORBIT_GLOW_COLOR,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    return orbitGlowMaterial;
  }

  /* ---------------------------------------------------------------- *
   *  Debris orbits: 9 tilted circles of ship wreckage around the core
   * ---------------------------------------------------------------- */

  const _cardProjection = new THREE.Vector3();
  let debrisPulseTime = 0;

  /** Drop every debris piece, its cloned materials, and its info card. */
  function clearDebrisOrbits() {
    for (const debris of level.debris) {
      debris.card?.remove();
      debris.group.removeFromParent();
      for (const mat of debris.materials) mat.dispose?.();
    }
    debrisOrbitsGroup.clear();
    level.debris = [];
    level.debrisOrbits = [];
    debrisPulseTime = 0;
    const cardRoot = typeof document !== 'undefined' ? document.getElementById('debrisCards') : null;
    cardRoot?.replaceChildren();
  }

  /** A random tilted circle plane: two unit axes u and v in that plane. */
  function randomOrbitPlane(random) {
    const normal = new THREE.Vector3(
      random() * 2 - 1,
      random() * 2 - 1,
      random() * 2 - 1,
    );
    if (normal.lengthSq() < 1e-4) normal.set(0.3, 1, 0.2);
    normal.normalize();
    const ref = Math.abs(normal.y) > 0.9
      ? new THREE.Vector3(1, 0, 0)
      : new THREE.Vector3(0, 1, 0);
    const u = new THREE.Vector3().crossVectors(normal, ref).normalize();
    const v = new THREE.Vector3().crossVectors(normal, u).normalize();
    return { u, v };
  }

  /** Put one debris piece at its orbit angle, then turn it by its own tumble. */
  function applyDebrisTransform(debris) {
    const orbit = debris.orbit;
    const a = orbit.angle + debris.phase;
    const c = Math.cos(a);
    const s = Math.sin(a);
    debris.group.position
      .copy(orbit.center)
      .addScaledVector(orbit.u, orbit.radius * c)
      .addScaledVector(orbit.v, orbit.radius * s);

    _orbitForward.copy(orbit.u).multiplyScalar(-s).addScaledVector(orbit.v, c);
    if (orbit.direction < 0) _orbitForward.negate();
    _orbitForward.normalize();

    _orbitUp.copy(_worldUp).addScaledVector(_orbitForward, -_worldUp.dot(_orbitForward));
    if (_orbitUp.lengthSq() < 1e-6) _orbitUp.crossVectors(orbit.u, orbit.v);
    _orbitUp.normalize();
    _orbitSide.crossVectors(_orbitForward, _orbitUp).normalize();
    _orbitBasis.makeBasis(_orbitForward, _orbitUp, _orbitSide);
    debris.group.quaternion.setFromRotationMatrix(_orbitBasis).multiply(debris.tumble);
  }

  /**
   * Build one debris piece from a pool entry: clone the mesh, clone its
   * materials, centre and scale it, and give intact hulls their green glow.
   */
  function createDebrisPiece(entry, orbit, phase, random, id, cardRoot) {
    const group = new THREE.Group();
    const body = new THREE.Group();
    body.name = 'debris-body';
    group.add(body);

    const model = entry.make();
    body.add(model);

    const materials = [];
    const glowMaterials = [];
    const isIntactHull = Boolean(entry.intactHull);
    const isIntactShip = Boolean(entry.intactShip);
    const displayName = entry.shipName ?? entry.label;
    const cloneMaterial = (source) => {
      const copy = source.clone();
      materials.push(copy);
      if (isIntactHull && copy.emissive?.isColor) {
        copy.emissive.setHex(DEBRIS_GLOW_COLOR);
        copy.emissiveIntensity = 1;
        glowMaterials.push(copy);
      }
      return copy;
    };
    model.traverse((node) => {
      if (!node.isMesh || !node.material) return;
      node.material = Array.isArray(node.material)
        ? node.material.map(cloneMaterial)
        : cloneMaterial(node.material);
    });

    /* Centre the model on the group's origin. */
    body.updateMatrixWorld(true);
    let box = new THREE.Box3().setFromObject(body);
    const center = box.getCenter(new THREE.Vector3());
    model.position.sub(center);

    /* Scale to a type-sized piece, relative to the player's hull radius. */
    body.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(body);
    const rawSize = box.getSize(new THREE.Vector3());
    const rawMax = Math.max(rawSize.x, rawSize.y, rawSize.z);
    const range = DEBRIS_SIZE_BY_TYPE[entry.type] ?? DEBRIS_SIZE_BY_TYPE['hull-section'];
    const targetSize = level.hullRadius * (range[0] + (range[1] - range[0]) * random());
    const scale = rawMax > 1e-6 ? targetSize / rawMax : 1;
    body.scale.setScalar(scale);
    body.updateMatrixWorld(true);
    box = new THREE.Box3().setFromObject(body);
    const reach = box.getSize(new THREE.Vector3()).length() * 0.5;

    /* Tumble about one fixed random local axis. */
    const tumbleAxis = new THREE.Vector3(
      random() * 2 - 1,
      random() * 2 - 1,
      random() * 2 - 1,
    );
    if (tumbleAxis.lengthSq() < 1e-4) tumbleAxis.set(0.3, 0.8, 0.5);
    tumbleAxis.normalize();
    const tumble = new THREE.Quaternion().setFromAxisAngle(tumbleAxis, random() * Math.PI * 2);
    const tumbleSpeed = (
      DEBRIS_TUMBLE_SPEED_MIN
      + (DEBRIS_TUMBLE_SPEED_MAX - DEBRIS_TUMBLE_SPEED_MIN) * random()
    ) * (random() < 0.5 ? -1 : 1);

    /* Health percentage is rolled once when the piece is made. */
    const health = 1 + Math.floor(random() * 100);

    /* Only intact hull pieces pulse with a green glow: their cloned
       materials glow green, and a soft halo sprite pulses with them. */
    let glowSprite = null;
    if (isIntactHull) {
      const glowMaterial = getOrbitGlowMaterial().clone();
      glowMaterial.opacity = 0.55;
      materials.push(glowMaterial);
      glowSprite = new THREE.Sprite(glowMaterial);
      glowSprite.name = 'debris-glow';
      glowSprite.scale.setScalar(DEBRIS_GLOW_DIAMETER_FACTOR * reach);
      glowSprite.renderOrder = 3;
      group.add(glowSprite);
    }

    group.name = `debris-${id}-${entry.type}`;

    /* Floating info card, hidden until the radar detects this piece. */
    let card = null;
    if (cardRoot) {
      card = document.createElement('div');
      card.className = 'debris-card';
      card.hidden = true;
      card.dataset.debrisId = String(id);
      card.dataset.debrisType = entry.type;
      const typeEl = document.createElement('span');
      typeEl.className = 'debris-card-type';
      /* An intact assembled ship shows its own ship name; other debris shows
         its object name (Intact hull, Engine mount, Lone engine). */
      typeEl.textContent = displayName;
      const healthEl = document.createElement('span');
      healthEl.className = 'debris-card-health';
      healthEl.textContent = `health ${health}%`;
      card.setAttribute('aria-label', entry.shipName
        ? `${entry.shipName}, intact ship, health ${health} percent`
        : `${entry.label}, health ${health} percent`);
      card.append(typeEl, healthEl);
      cardRoot.appendChild(card);
    }

    return {
      id,
      type: entry.type,
      label: entry.label,
      shipName: entry.shipName ?? null,
      isIntactHull,
      isIntactShip,
      health,
      group,
      body,
      orbit,
      phase,
      reach,
      tumbleAxis,
      tumble,
      tumbleSpeed,
      glowMaterials,
      glowSprite,
      materials,
      card,
      revealed: false,
    };
  }

  /**
   * Advance the 9 debris orbits and every piece's tumble, and pulse the green
   * glow on intact hull pieces only.
   */
  function updateDebrisOrbits(dt) {
    for (const orbit of level.debrisOrbits) {
      orbit.angle = (orbit.angle + orbit.direction * orbit.speed * dt) % (Math.PI * 2);
    }
    debrisPulseTime += dt;
    for (const debris of level.debris) {
      _tumbleStep.setFromAxisAngle(debris.tumbleAxis, debris.tumbleSpeed * dt);
      debris.tumble.multiply(_tumbleStep);
      applyDebrisTransform(debris);
      if (!debris.isIntactHull) continue;
      const wave = 0.5 + 0.5 * Math.sin(debrisPulseTime * 2.8 + debris.phase);
      for (const mat of debris.glowMaterials) {
        mat.emissiveIntensity = 0.35 + 1.15 * wave;
      }
      if (debris.glowSprite) debris.glowSprite.material.opacity = 0.18 + 0.5 * wave;
    }
  }

  /**
   * Create the 9 debris orbits around the core and fill each with 1–3 pieces
   * from the ship piece pool. Composition, phases, sizes, health and glow
   * layout use a fresh random seed on every load, so each dungeon and each
   * new game gets a different mix.
   */
  async function placeDebrisOrbits(spawn) {
    if (!spawn) return;
    const center = spawn.center
      ? levelRoot.localToWorld(spawn.center.clone())
      : spawn.position.clone();
    const caveFree = spawn.clearRadius > 0 ? spawn.clearRadius * level.levelScale : 0;
    const coreRadius = level.coreRadius > 0
      ? level.coreRadius
      : (level.referenceHullRadius || level.hullRadius)
        * CORE_DIAMETER_HULL_RADII * CORE_MODEL_SCALE * 0.5;

    let pool;
    try {
      pool = await buildDebrisPiecePool();
    } catch (err) {
      console.warn('[level builder] debris piece pool failed', err);
      return;
    }
    if (!pool?.length) return;

    const random = seededRandom(
      ((level.spawnSeed ^ 0x9e3779b9) ^ Math.floor(Math.random() * 0xffffffff)) >>> 0,
    );
    const cardRoot = typeof document !== 'undefined' ? document.getElementById('debrisCards') : null;
    cardRoot?.replaceChildren();

    let nextId = 1;
    let placed = 0;
    const orbitSlot = (Math.PI * 2) / DEBRIS_ORBIT_COUNT;
    for (let o = 0; o < DEBRIS_ORBIT_COUNT; o++) {
      const count = DEBRIS_PER_ORBIT_MIN
        + Math.floor(random() * (DEBRIS_PER_ORBIT_MAX - DEBRIS_PER_ORBIT_MIN + 1));
      const { u, v } = randomOrbitPlane(random);
      const orbit = {
        index: o,
        center: center.clone(),
        radius: 0,
        u,
        v,
        angle: o * orbitSlot + random() * orbitSlot * 0.5,
        speed: DEBRIS_ORBIT_SPEED_MIN
          + (DEBRIS_ORBIT_SPEED_MAX - DEBRIS_ORBIT_SPEED_MIN) * random(),
        direction: random() < 0.5 ? -1 : 1,
      };

      const pieces = [];
      const phaseSlot = (Math.PI * 2) / count;
      for (let j = 0; j < count; j++) {
        const entry = pool[Math.floor(random() * pool.length)];
        const phase = j * phaseSlot + random() * phaseSlot * 0.35;
        const debris = createDebrisPiece(entry, orbit, phase, random, nextId++, cardRoot);
        pieces.push(debris);
        placed++;
      }

      /* Orbit radius: near the middle of the annulus between core and wall.
         If the cavern is too tight for the debris itself, shrink the pieces
         on this orbit just enough to fit. */
      const gap = level.hullRadius * 0.4;
      let maxReach = Math.max(...pieces.map((d) => d.reach));
      const outerLimit = caveFree > 0 ? caveFree * DEBRIS_ORBIT_OUTER_FRACTION : 0;
      let safeMin = coreRadius + maxReach + gap;
      let safeMax = caveFree > 0 ? outerLimit - maxReach - gap : safeMin + level.hullRadius * 4;
      if (caveFree > 0 && safeMax < safeMin) {
        const fitReach = Math.max(0, (outerLimit - coreRadius) / 2 - gap);
        const shrink = maxReach > 0 ? Math.max(0.05, fitReach / maxReach) : 1;
        for (const debris of pieces) {
          debris.body.scale.multiplyScalar(shrink);
          debris.reach *= shrink;
          if (debris.glowSprite) {
            debris.glowSprite.scale.setScalar(DEBRIS_GLOW_DIAMETER_FACTOR * debris.reach);
          }
        }
        maxReach *= shrink;
        safeMin = coreRadius + maxReach + gap;
        safeMax = outerLimit - maxReach - gap;
        if (safeMax < safeMin) safeMax = safeMin;
      }

      let radius;
      if (caveFree > 0) {
        const annulus = Math.max(0, outerLimit - coreRadius);
        const preferred = coreRadius + annulus
          * (0.5 + (random() * 2 - 1) * DEBRIS_ORBIT_RADIUS_JITTER);
        radius = Math.min(safeMax, Math.max(safeMin, preferred));
      } else {
        radius = safeMin + (safeMax - safeMin) * random();
      }
      orbit.radius = radius;
      level.debrisOrbits.push(orbit);

      for (const debris of pieces) {
        applyDebrisTransform(debris);
        debrisOrbitsGroup.add(debris.group);
        level.debris.push(debris);
      }
    }

    debrisPulseTime = 0;
    console.info(`[level builder] debris orbits placed ${DEBRIS_ORBIT_COUNT} orbits / ${placed} pieces`);
  }

  /** Hide every floating debris card and clear its detected state. */
  function hideDebrisCards() {
    for (const debris of level.debris) {
      debris.revealed = false;
      if (debris.card && !debris.card.hidden) debris.card.hidden = true;
    }
  }

  /**
   * Show a floating info card for every debris piece inside the radar range
   * and hide it as soon as that piece leaves the range. A piece is in range
   * when its nearest edge is within radar.maxRadius of the ship.
   */
  function updateDebrisCards(ship) {
    for (const debris of level.debris) {
      _cardProjection.copy(debris.group.position).sub(ship);
      const inRange = radar.active
        && radar.maxRadius > 0
        && _cardProjection.length() - debris.reach <= radar.maxRadius;
      debris.revealed = inRange;
      const card = debris.card;
      if (!card) continue;
      if (!inRange) {
        if (!card.hidden) card.hidden = true;
        continue;
      }

      /* Project the debris position to screen space for the card anchor. */
      _cardProjection.copy(debris.group.position).project(camera);
      const onScreen = _cardProjection.z > -1 && _cardProjection.z < 1
        && Math.abs(_cardProjection.x) <= 1.02
        && Math.abs(_cardProjection.y) <= 1.02;
      if (!onScreen) {
        if (!card.hidden) card.hidden = true;
        continue;
      }
      const w = window.innerWidth;
      const h = window.innerHeight;
      card.style.left = `${((_cardProjection.x * 0.5 + 0.5) * w).toFixed(1)}px`;
      card.style.top = `${((-_cardProjection.y * 0.5 + 0.5) * h).toFixed(1)}px`;
      if (card.hidden) card.hidden = false;
    }
  }

  /* ---------------------------------------------------------------- *
   *  Chamber links: glowing beams on the links of the current cavern
   * ---------------------------------------------------------------- */

  const _chamberProbe = new THREE.Vector3();
  const _linkDir = new THREE.Vector3();
  const _beamAxis = new THREE.Vector3();

  function clearLinkMarkers() {
    const state = level.linkMarkers;
    if (state.group) {
      state.group.removeFromParent();
      state.group.clear();
      state.group = null;
    }
    for (const mat of state.materials) mat.dispose();
    state.materials = [];
    for (const mat of state.glows) mat.dispose();
    state.glows = [];
    state.entrances = [];
  }

  /** Links of the route: child -> child along the route, grandchild -> parent. */
  function buildChamberLinks() {
    level.links = [];
    const childCaves = [];
    level.caveChildren.forEach((child, i) => {
      if (child.kind === 'child') childCaves.push(i);
    });

    const spans = Math.max(1, childCaves.length - 1);
    for (let k = 0; k + 1 < childCaves.length; k++) {
      level.links.push({
        a: childCaves[k],
        b: childCaves[k + 1],
        color: routeColor((k + 0.5) / spans),
      });
    }

    level.caveChildren.forEach((child, i) => {
      if (child.kind !== 'grandchild' || !childCaves.length) return;
      let parentChain = Number.isFinite(child.parent) ? child.parent : null;
      if (parentChain === null || !childCaves[parentChain]) {
        /* No parent on the record: link to the nearest route child. */
        let best = Infinity;
        parentChain = 0;
        childCaves.forEach((ci, k) => {
          const c = level.caveChildren[ci];
          const d2 = (c.x - child.x) ** 2 + (c.y - child.y) ** 2 + (c.z - child.z) ** 2;
          if (d2 < best) {
            best = d2;
            parentChain = k;
          }
        });
      }
      level.links.push({
        a: childCaves[parentChain],
        b: i,
        color: GRAND_LINK_COLOR.clone(),
      });
    });
  }

  /** Index of the cavern the ship currently sits in. */
  function currentChamberIndex() {
    const ship = level.shipHitbox?.position;
    if (!ship || !level.caveChildren.length) return level.spawn?.caveIndex ?? -1;
    levelRoot.updateMatrixWorld();
    levelRoot.worldToLocal(_chamberProbe.copy(ship));
    let best = -1;
    let bestT = Infinity;
    level.caveChildren.forEach((child, i) => {
      if (!(child.r > 0)) return;
      const d = Math.hypot(child.x - _chamberProbe.x, child.y - _chamberProbe.y, child.z - _chamberProbe.z);
      if (d > child.r) return;
      const t = d / child.r;
      if (t < bestT) {
        bestT = t;
        best = i;
      }
    });
    return best >= 0 ? best : (level.spawn?.caveIndex ?? -1);
  }

  /** Rebuild the markers when the ship enters another cavern. */
  function refreshLinkMarkers(force = false) {
    const chamber = currentChamberIndex();
    const state = level.linkMarkers;
    if (!force && chamber === state.chamberIndex) return;
    if (chamber !== state.chamberIndex) closeRoomGate();
    clearLinkMarkers();
    state.chamberIndex = chamber;
    syncRoomCounter(chamber);
    const here = level.caveChildren[chamber];
    if (!here || !(here.r > 0)) return;

    const group = new THREE.Group();
    group.name = 'chamber-links';
    scene.add(group);
    state.group = group;

    const hereCenter = levelRoot.localToWorld(new THREE.Vector3(here.x, here.y, here.z));
    const hereRadius = here.r * level.levelScale;
    const otherCenter = new THREE.Vector3();
    const base = new THREE.Vector3();

    for (const link of level.links) {
      let otherIndex;
      if (link.a === chamber) otherIndex = link.b;
      else if (link.b === chamber) otherIndex = link.a;
      else continue;
      const other = level.caveChildren[otherIndex];
      if (!other) continue;

      otherCenter.copy(levelRoot.localToWorld(new THREE.Vector3(other.x, other.y, other.z)));
      _linkDir.copy(otherCenter).sub(hereCenter);
      const dist = _linkDir.length();
      if (!(dist > 1e-6)) continue;
      _linkDir.divideScalar(dist);

      /* The link mouth on the wall of the current cavern. */
      const hit = castWall(hereCenter, _linkDir, hereRadius * 1.2);
      if (hit) base.copy(hit.point);
      else base.copy(hereCenter).addScaledVector(_linkDir, hereRadius * 0.9);
      /* Stand just off the rock; the column points inward at the dungeon centre. */
      base.addScaledVector(_linkDir, -LINK_WALL_OFFSET);
      _beamAxis.copy(hereCenter).sub(base);
      const reach = _beamAxis.length();
      if (!(reach > 1e-6)) continue;
      _beamAxis.divideScalar(reach);

      let height = Math.min(LINK_BEAM_MAX_HEIGHT, reach);
      const ahead = castWall(base, _beamAxis, height + 0.2);
      if (ahead) height = Math.min(height, Math.max(0, ahead.distance - 0.2));
      if (!(height > 0.2)) continue;

      const mat = createLinkBeamMaterial(link.color);
      const mesh = new THREE.Mesh(linkBeamGeometry, mat);
      mesh.name = 'chamber-link';
      mesh.position.copy(base).addScaledVector(_beamAxis, height / 2);
      mesh.quaternion.setFromUnitVectors(Y_AXIS, _beamAxis);
      mesh.scale.set(LINK_BEAM_RADIUS, height, LINK_BEAM_RADIUS);
      mesh.frustumCulled = false;
      mesh.renderOrder = 4;
      group.add(mesh);
      state.materials.push(mat);
      /* Small glowing sphere at the inner tip of the column. */
      const glowMat = new THREE.MeshBasicMaterial({
        color: link.color.clone().multiplyScalar(1.4),
        transparent: true,
        opacity: 0.9,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
        fog: false,
      });
      const glow = new THREE.Mesh(linkTipGeometry, glowMat);
      glow.name = 'chamber-link-tip';
      glow.position.copy(base).addScaledVector(_beamAxis, height);
      glow.scale.setScalar(LINK_TIP_RADIUS);
      glow.renderOrder = 4;
      group.add(glow);
      state.glows.push(glowMat);
      /* Remember this glowing cylinder as an entrance to the room beyond it. */
      state.entrances.push({
        caveIndex: otherIndex,
        base: base.clone(),
        axis: _beamAxis.clone(),
        height,
      });
    }
  }

  function updateLinkMarkers(dt) {
    refreshLinkMarkers();
    const state = level.linkMarkers;
    if (!state.materials.length) return;
    state.time += dt;
    const pulse = 0.82 + 0.18 * Math.sin(state.time * 3.2);
    for (const mat of state.materials) mat.uniforms.uPulse.value = pulse;
    const glowOpacity = 0.55 + 0.45 * pulse;
    for (const mat of state.glows) mat.opacity = glowOpacity;
  }

  /* ---------------------------------------------------------------- *
   *  Room gate: prompt to teleport through a glowing wall entrance
   * ---------------------------------------------------------------- */

  /** Room number shown in the HUD; the room the ship spawned in is room 1. */
  function roomNumberFor(caveIndex) {
    const count = level.caveChildren.length;
    if (!(count > 0) || !(caveIndex >= 0)) return 1;
    const spawnIndex = level.spawn && level.spawn.caveIndex >= 0 ? level.spawn.caveIndex : 0;
    return ((caveIndex - spawnIndex + count) % count) + 1;
  }

  function syncRoomCounter(chamber) {
    if (!gateUi?.counter) return;
    const index = chamber ?? level.linkMarkers.chamberIndex;
    gateUi.counter.textContent = String(roomNumberFor(index));
  }

  function closeRoomGate() {
    roomGate.open = false;
    roomGate.caveIndex = -1;
    if (gateUi?.panel) gateUi.panel.hidden = true;
  }

  function openRoomGate(caveIndex) {
    roomGate.open = true;
    roomGate.caveIndex = caveIndex;
    if (gateUi?.text) {
      gateUi.text.textContent = `Teleport to room ${roomNumberFor(caveIndex)}?`;
    }
    if (gateUi?.panel) gateUi.panel.hidden = false;
  }

  /** Distance from the ship to the glowing cylinder of one entrance. */
  const _gateProbe = new THREE.Vector3();
  const _gateClosest = new THREE.Vector3();
  function entranceDistance(position, entrance) {
    _gateProbe.copy(position).sub(entrance.base);
    const t = THREE.MathUtils.clamp(_gateProbe.dot(entrance.axis), 0, entrance.height);
    _gateClosest.copy(entrance.base).addScaledVector(entrance.axis, t);
    return _gateClosest.distanceTo(position);
  }

  /** "No": stay in this room until the ship leaves this entrance. */
  function declineRoomGate() {
    if (roomGate.caveIndex >= 0) roomGate.dismissed = roomGate.caveIndex;
    closeRoomGate();
  }

  /** "Yes": hide the ship and spawn it inside the picked room. */
  function confirmRoomGate() {
    const destIndex = roomGate.caveIndex;
    if (destIndex < 0) return;
    closeRoomGate();
    teleportShipToCave(destIndex);
  }

  /**
   * Show the prompt while the ship hovers near an entrance cylinder, and close
   * it when the ship flies away. A dismissed entrance stays quiet until the
   * ship has left its range.
   */
  function updateRoomGate() {
    const ship = level.shipHitbox?.position;
    if (!ship) return;
    const entrances = level.linkMarkers.entrances;
    if (roomGate.hideTimer > 0) {
      closeRoomGate();
      return;
    }
    if (!entrances.length) {
      closeRoomGate();
      return;
    }

    const hull = Math.max(0.5, level.hullRadius);
    const enterRange = LINK_BEAM_RADIUS + hull * ROOM_GATE_ENTER_HULL_RADII;
    const leaveRange = LINK_BEAM_RADIUS + hull * ROOM_GATE_LEAVE_HULL_RADII;

    let near = null;
    let nearDist = Infinity;
    for (const entrance of entrances) {
      const d = entranceDistance(ship, entrance);
      if (d <= enterRange && d < nearDist) {
        nearDist = d;
        near = entrance;
      }
    }

    const active = entrances.find((e) => e.caveIndex === roomGate.caveIndex) ?? null;
    if (active && entranceDistance(ship, active) > leaveRange) {
      /* Flew away: close the prompt and stay in this room. */
      if (roomGate.dismissed === active.caveIndex) roomGate.dismissed = -1;
      closeRoomGate();
      return;
    }

    if (roomGate.suppressed) {
      /* After a teleport, wait until the ship leaves every entrance. */
      let insideAny = false;
      for (const entrance of entrances) {
        if (entranceDistance(ship, entrance) <= leaveRange) {
          insideAny = true;
          break;
        }
      }
      if (!insideAny) roomGate.suppressed = false;
      closeRoomGate();
      return;
    }

    if (roomGate.open) return;

    if (roomGate.dismissed >= 0) {
      const dismissed = entrances.find((e) => e.caveIndex === roomGate.dismissed) ?? null;
      if (!dismissed || entranceDistance(ship, dismissed) > leaveRange) {
        roomGate.dismissed = -1;
      } else if (near && near.caveIndex === roomGate.dismissed) {
        return;
      }
    }

    if (near && near.caveIndex !== roomGate.dismissed) openRoomGate(near.caveIndex);
  }

  /**
   * Move the ship to the picked room: it disappears, lands beside that room's
   * entrance and is shown again after a short hide. The camera is rebuilt
   * behind the hull, nose toward the room centre.
   */
  function teleportShipToCave(caveIndex) {
    const hitbox = level.shipHitbox;
    const destCave = level.caves[caveIndex];
    const destChild = level.caveChildren[caveIndex];
    if (!hitbox || !destCave || !destChild) return;
    clearTargetLock(true);

    levelRoot.updateMatrixWorld(true);
    const fromChild = level.caveChildren[level.linkMarkers.chamberIndex];
    const destCenter = levelRoot.localToWorld(
      new THREE.Vector3(destChild.x, destChild.y, destChild.z),
    );

    /* Land beside the entrance that links the two rooms. */
    const inward = destCenter.clone();
    if (fromChild) {
      const fromCenter = levelRoot.localToWorld(
        new THREE.Vector3(fromChild.x, fromChild.y, fromChild.z),
      );
      inward.copy(fromCenter).sub(destCenter);
    } else {
      inward.negate();
    }
    if (inward.lengthSq() < 1e-9) inward.set(0, 0, 1);
    inward.normalize();

    const info = destCave.userData.cave ?? {};
    const band = {
      center: destCave.position.clone(),
      R: info.R ?? destChild.r,
      clearRadius: info.clearRadius ?? (info.R ?? destChild.r) * 0.6,
    };
    const radial = wallSpawnRadial(band, inward, level.shipClearance * 1.001);
    const baked = band.center.clone().addScaledVector(inward, radial);
    const pos = levelRoot.localToWorld(baked.clone());

    /* The ship disappears ... */
    hitbox.visible = false;
    hitbox.position.copy(pos);
    if (pilot) {
      pilot.state.velocity.set(0, 0, 0);
      pilot.state.boostVelocity.set(0, 0, 0);
      pilot.state.boostActive = 0;
      pilot.keys.clear();
      pilot._boostHeld = false;
    }

    const nose = destCenter.clone().sub(pos).normalize();
    hitbox.quaternion.setFromUnitVectors(level.shipForward, nose);

    /* Rebuild the camera framing behind the hull in the new room. */
    const hullRadius = level.hullRadius;
    const fit = hullRadius * CAMERA_DISTANCE_HULL_RADII;
    const up = new THREE.Vector3(0, 1, 0);
    const side = new THREE.Vector3().crossVectors(nose, up);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    const startDir = new THREE.Vector3()
      .addScaledVector(nose, -1)
      .addScaledVector(side, CAMERA_SIDE_OFFSET)
      .addScaledVector(up, CAMERA_UP_OFFSET)
      .normalize();
    const lateral = hullRadius * CAMERA_SIDE_SHIFT;
    const viewRight = new THREE.Vector3().crossVectors(startDir.clone().negate(), up);
    if (viewRight.lengthSq() < 1e-6) viewRight.set(1, 0, 0);
    viewRight.normalize();
    camera.position.copy(pos).addScaledVector(startDir, fit).addScaledVector(viewRight, lateral);
    controls.target.copy(pos).addScaledVector(viewRight, lateral);
    controls.update();
    clampCameraToWalls();
    if (pilot) pilot.previousPos.copy(pos);

    /* ... and is spawned in the picked room after a short hide. */
    roomGate.hideTimer = ROOM_TELEPORT_HIDE_SECONDS;
    roomGate.suppressed = true;
    roomGate.dismissed = -1;
    closeRoomGate();
    refreshLinkMarkers(true);
    syncRoomCounter(caveIndex);
  }

  /* ---------------------------------------------------------------- *
   *  Enemies and radar
   * ---------------------------------------------------------------- */

  /**
   * Build the enemy flocks. Each of 3 flocks is anchored to a different debris
   * mesh: fully intact assembled ships first, then complete ship hulls, and
   * only rarely (when neither is left) a single good-health debris piece.
   * 10 mines orbit at 100 m, 7 drones and 2 soldiers orbit inside that radius
   * (between the debris and the mines), and 1 soldier orbits at 120 m. Every
   * enemy keeps its distance from the anchor, so each flock travels with its
   * debris mesh around the core. A few drones per flock stream to the core and
   * back.
   */
  function spawnEnemies(enemyTemplates = null) {
    if (!level.spawn || !level.debris.length) return;
    const coreCenter = level.spawn.center
      ? levelRoot.localToWorld(level.spawn.center.clone())
      : level.spawn.position.clone();
    enemyCoreCenter = coreCenter;

    const random = seededRandom((level.spawnSeed ^ 0x1b873593) >>> 0);
    const intactShips = level.debris.filter((d) => d.isIntactShip && !d.flock);
    const intactHulls = level.debris.filter((d) => !d.isIntactShip && d.isIntactHull && !d.flock);
    const goodPieces = level.debris.filter(
      (d) => !d.isIntactShip && !d.isIntactHull && d.health >= FLOCK_GOOD_HEALTH && !d.flock,
    );
    const restPieces = level.debris.filter(
      (d) => !d.isIntactShip && !d.isIntactHull && d.health < FLOCK_GOOD_HEALTH && !d.flock,
    );
    const anchors = [];
    const takeRandom = (list) => {
      if (!list.length) return null;
      return list.splice(Math.floor(random() * list.length), 1)[0];
    };
    while (anchors.length < ENEMY_FLOCK_COUNT) {
      const anchor = takeRandom(intactShips)
        ?? takeRandom(intactHulls)
        ?? takeRandom(goodPieces)
        ?? takeRandom(restPieces);
      if (!anchor) break;
      anchors.push(anchor);
    }
    if (!anchors.length) {
      console.warn('[level builder] no debris anchor for enemy flocks');
      return;
    }

    let placed = 0;
    const addEnemy = (flock, anchor, kind, role, options) => {
      const enemy = kind === 'mine'
        ? new Mine(random, enemyTemplates?.mine ?? null)
        : kind === 'drone'
          ? new Drone(random, enemyTemplates?.drone ?? null)
          : new Soldier(random, enemyTemplates?.soldier ?? null);

      /* Inner ring: between the debris surface and the mine ring. */
      let radius = options.distance;
      if (options.insideDebrisAndMines) {
        const inner = anchor.reach + enemy.bodyRadius + 3;
        const outer = Math.max(inner, FLOCK_MINE_RADIUS - enemy.bodyRadius - 4);
        radius = inner + (outer - inner) * (0.1 + 0.9 * random());
      }

      const { u, v } = randomOrbitPlane(random);
      const orbit = {
        radius,
        u,
        v,
        angle: options.phase,
        speed: options.speed[0] + (options.speed[1] - options.speed[0]) * random(),
        direction: random() < 0.5 ? -1 : 1,
      };
      enemy.cave = null;
      enemy.setFlock(flock, orbit, role);
      enemiesGroup.add(enemy.group);
      level.enemies.push(enemy);
      flock.enemies.push(enemy);
      placed++;
    };

    for (let fi = 0; fi < anchors.length; fi++) {
      const anchor = anchors[fi];
      const flock = {
        index: fi,
        anchor,
        debrisId: anchor.id,
        enemies: [],
        counts: { mine: 0, drone: 0, soldier: 0 },
      };
      level.enemyFlocks.push(flock);
      anchor.flock = flock;

      const ring = (count, index) => (index / count) * Math.PI * 2;

      /* 20 mines: fixed circle 100 m from the debris mesh. */
      for (let i = 0; i < FLOCK_MINES; i++) {
        addEnemy(flock, anchor, 'mine', 'mine', {
          distance: FLOCK_MINE_RADIUS,
          speed: [0.03, 0.07],
          phase: ring(FLOCK_MINES, i) + random() * 0.3,
        });
        flock.counts.mine++;
      }

      /* 15 drones: orbit in the volume between the debris and the mines. */
      for (let i = 0; i < FLOCK_DRONES; i++) {
        addEnemy(flock, anchor, 'drone', 'drone', {
          insideDebrisAndMines: true,
          speed: [0.08, 0.18],
          phase: ring(FLOCK_DRONES, i) + random() * 0.35,
        });
        flock.counts.drone++;
      }

      /* 3 soldiers: also between the debris and the mines. */
      for (let i = 0; i < FLOCK_INNER_SOLDIERS; i++) {
        addEnemy(flock, anchor, 'soldier', 'innerSoldier', {
          insideDebrisAndMines: true,
          speed: [0.06, 0.12],
          phase: ring(FLOCK_INNER_SOLDIERS, i) + 0.5 + random() * 0.3,
        });
        flock.counts.soldier++;
      }

      /* 2 soldiers: fixed circle 120 m from the debris mesh. */
      for (let i = 0; i < FLOCK_OUTER_SOLDIERS; i++) {
        addEnemy(flock, anchor, 'soldier', 'outerSoldier', {
          distance: FLOCK_OUTER_SOLDIER_RADIUS,
          speed: [0.04, 0.08],
          phase: ring(FLOCK_OUTER_SOLDIERS, i) + 0.4 + random() * 0.3,
        });
        flock.counts.soldier++;
      }
    }

    /* Start the drone stream: a few drones per flock peel off for the core on
       staggered timers, hover there, then fly back to the nearest flock. */
    const coreRadius = level.coreRadius > 0
      ? level.coreRadius
      : (level.referenceHullRadius || level.hullRadius)
        * CORE_DIAMETER_HULL_RADII * CORE_MODEL_SCALE * 0.5;
    let streamed = 0;
    if (coreRadius > 0) {
      for (const flock of level.enemyFlocks) {
        const drones = flock.enemies.filter((e) => e.type === 'drone');
        const count = Math.min(FLOCK_WANDER_DRONES, Math.max(0, drones.length - 1));
        for (let i = 0; i < count; i++) {
          const delay = 0.5 + i * (4 + random() * 3) + random() * 2;
          drones[i].sendToCore(coreCenter, coreRadius, delay);
          streamed++;
        }
      }
    }

    const counts = level.enemyFlocks
      .map((f) => `${f.counts.mine}/${f.counts.drone}/${f.counts.soldier}`)
      .join(' · ');
    console.info(`[level builder] enemy flocks placed ${level.enemyFlocks.length} · enemies ${placed}/${ENEMY_COUNT} · ${counts} · ${streamed} drones streaming`);
  }

  /**
   * A hovering drone wants to go back. Pick the nearest flock that has a drone
   * on its orbit, hand that slot to the arriving drone, and send the old member
   * to the core at once so the flock numbers stay the same (one joins, one
   * leaves; two join, two leave).
   */
  function requestDroneReturn(enemy) {
    let best = null;
    let bestDist = Infinity;
    for (const flock of level.enemyFlocks) {
      const anchorPos = flock.anchor?.group?.position;
      if (!anchorPos) continue;
      const d = anchorPos.distanceTo(enemy.group.position);
      if (d >= bestDist) continue;
      const member = flock.enemies.find((e) => e !== enemy
        && e.type === 'drone'
        && e.mode === 'flock'
        && e.flock === flock
        && e.flockOrbit);
      if (!member) continue;
      bestDist = d;
      best = { flock, member };
    }
    if (!best) {
      /* Every nearby flock is already short of a free slot: hover a bit more. */
      enemy.hoverTime = 5;
      return;
    }
    const { flock, member } = best;
    const orbit = member.flockOrbit;
    enemy.flock = flock;
    enemy.flockOrbit = orbit;
    enemy.flockRole = 'drone';
    enemy.travelSpeed = 18 + Math.random() * 10;
    enemy.mode = 'toFlock';

    if (!member.coreCenter) member.coreCenter = new THREE.Vector3();
    member.coreCenter.copy(enemyCoreCenter);
    member.coreRadius = level.coreRadius > 0 ? level.coreRadius : 0;
    member.beginTripToCore();
  }

  /** Arm the radar sweep for the current ship. */
  function startRadar() {
    radar.maxRadius = level.shipLength * RADAR_RANGE_SHIP_LENGTHS;
    radar.active = radar.maxRadius > 0 && Boolean(level.shipHitbox);
    radar.elapsed = 0;
    radar.progress = 0;
    radar.radius = 0;
    radar.sweepId++;
    radarSphere.visible = radar.active;
    radarMaterial.opacity = 0;
    for (const enemy of level.enemies) enemy.revealedSweep = -1;
    hideDebrisCards();
  }

  /** Spin and drift every enemy, and run their player-detection check. */
  function updateEnemies(dt) {
    const hitbox = level.shipHitbox;
    const coreCenter = enemyCoreCenter;
    let current = null;
    const ctx = {
      shipHitbox: pilot ? hitbox : null,
      shipHalf: level.shipHalf,
      shipPosition: pilot ? hitbox.position : null,
      shipRadius: level.hullRadius || 0,
      enemyFlocks: level.enemyFlocks,
      random: Math.random,
      requestReturn: (enemy) => requestDroneReturn(enemy),
      onEnemyDestroyed: (enemy) => destroyEnemy(enemy),
      onHitPlayer: () => damageShield(SHIELD_DAMAGE_PER_MINE),
      shieldRadius: level.shieldRadius,
      shieldActive: level.shieldHealth > 0,
      canOccupy: (pos, radius) => {
        if (coreCenter && level.coreRadius > 0
          && pos.distanceTo(coreCenter) < level.coreRadius + radius) return false;
        const cave = current?.cave;
        if (cave) {
          /* Far inside the cave's free sphere no rock can be near. */
          if (pos.distanceTo(cave.center) + radius + ENEMY_CAVE_MARGIN <= cave.free) return true;
          /* Near the edge: test the real rock, but at most once per interval. */
          if (current.probeTimer > 0) return false;
          current.probeTimer = ENEMY_PROBE_INTERVAL;
        }
        return !wallWithin(pos, radius);
      },
    };
    const alive = [];
    for (const enemy of level.enemies) {
      if (enemy.probeTimer > 0) enemy.probeTimer -= dt;
      current = enemy;
      if (enemy.dead) {
        if (enemy.explosionPosition) spawnExplosion(enemy.explosionPosition.clone());
        enemy.dispose();
        if (enemy.flock?.enemies) enemy.flock.enemies = enemy.flock.enemies.filter((e) => e !== enemy);
        continue;
      }
      enemy.update(dt, ctx);
      if (enemy.dead) {
        if (enemy.explosionPosition) spawnExplosion(enemy.explosionPosition.clone());
        enemy.dispose();
        if (enemy.flock?.enemies) enemy.flock.enemies = enemy.flock.enemies.filter((e) => e !== enemy);
        continue;
      }
      alive.push(enemy);
    }
    level.enemies = alive;
    current = null;
  }

  /** Grow the radar sphere, fade it, reveal enemies, and update debris cards. */
  function updateRadar(dt) {
    if (!radar.active) {
      hideDebrisCards();
      return;
    }
    radar.elapsed += dt;
    if (radar.elapsed >= RADAR_PERIOD) {
      radar.elapsed %= RADAR_PERIOD;
      radar.sweepId++;
      for (const enemy of level.enemies) enemy.revealedSweep = -1;
    }

    const progress = Math.min(1, radar.elapsed / RADAR_PERIOD);
    radar.progress = progress;
    radar.radius = radar.maxRadius * progress;
    const ship = level.shipHitbox?.position;
    if (!ship) {
      hideDebrisCards();
      return;
    }

    radarSphere.position.copy(ship);
    radarSphere.scale.setScalar(Math.max(1e-4, radar.radius));
    radarMaterial.opacity = RADAR_OPACITY * (1 - progress);

    if (radar.radius > 0) {
      const offset = _radarOffset;
      for (const enemy of level.enemies) {
        if (enemy.revealedSweep === radar.sweepId) continue;
        offset.copy(enemy.group.position).sub(ship);
        const distance = offset.length();
        if (distance > radar.radius + enemy.bodyRadius) continue;
        enemy.revealedSweep = radar.sweepId;
        enemy.revealed = true;
        onRadarDetect?.({
          id: enemy.id,
          type: enemy.type,
          offset: { x: offset.x, y: offset.y, z: offset.z },
          distance,
          maxRadius: radar.maxRadius,
          sweepId: radar.sweepId,
        });
      }
    }

    /* Debris cards show while a piece is inside the radar's maximum range. */
    updateDebrisCards(ship);
  }

  /* ---------------------------------------------------------------- *
   *  The ship's landing point and the level's scale
   * ---------------------------------------------------------------- */

  /** Every cave with enough free space in it to hold the hull. */
  function spawnBands() {
    return level.caves
      .map((cave, index) => {
        const info = cave.userData.cave ?? {};
        const R = info.R ?? 0;
        const clearRadius = info.clearRadius ?? R * 0.6;
        return {
          index,
          child: level.caveChildren[index] ?? null,
          center: cave.position.clone(),
          R,
          clearRadius,
        };
      })
      .filter((band) => band.R > 0 && band.clearRadius > band.R * 0.15);
  }

  /** The hull's own size, measured at model scale (it is never shrunk here). */
  function hullMetrics(hitbox) {
    let size;
    if (level.shipSize) {
      size = new THREE.Vector3(level.shipSize.x, level.shipSize.y, level.shipSize.z);
    } else {
      size = new THREE.Box3().setFromObject(hitbox).getSize(new THREE.Vector3());
    }
    const length = Math.max(size.x, size.y, size.z) || 1;
    const radius = Math.max(1e-3, size.length() / 2);
    return { size, length, radius };
  }

  /** Hull volume: the volume of the hull's bounding box (model units³). */
  function shipVolume(size) {
    return Math.max(1e-9, size.x * size.y * size.z);
  }

  /** Volume of one spherical room of baked radius `r` (baked units³). */
  function roomVolumeBaked(r) {
    return Number.isFinite(r) && r > 0 ? (4 / 3) * Math.PI * r * r * r : 0;
  }

  /**
   * Scale so the spawn room's volume : ship volume = DUNGEON_TO_SHIP_VOLUME:
   *   s³ × roomBaked = ratio × shipVolume
   * The room is the sphere the ship spawns in, child or grandchild.
   */
  function volumeScale(size, roomRadius) {
    const baked = roomVolumeBaked(roomRadius);
    if (!(baked > 0)) return 1;
    return Math.cbrt((DUNGEON_TO_SHIP_VOLUME * shipVolume(size)) / baked);
  }

  /**
   * Park the hull in a cavern and start piloting it.
   *
   * The level root is scaled so the spawn room (the child or grandchild sphere
   * the hull lands in) is `DUNGEON_TO_SHIP_VOLUME` times the hull's volume,
   * which turns the baked hive kilometres into a cave the ship can fly around
   * inside. The hull is then placed in the free space of that cavern, nose
   * toward the sphere's centre, and given a ShipController built from the
   * record's control envelope.
   */
  function spawnShip(random) {
    const hitbox = level.shipHitbox;
    if (!hitbox) return null;

    const hull = hullMetrics(hitbox);
    /* The dungeon and core keep the scale of the full-size hull; the ship
       itself shrinks to half, so the world feels much larger. */
    const referenceHullRadius = hull.radius;
    const hullRadius = referenceHullRadius * OBJECT_SCALE;
    level.shipLength = hull.length * OBJECT_SCALE;
    level.shipHalf.set(
      (hull.size.x * OBJECT_SCALE) / 2,
      (hull.size.y * OBJECT_SCALE) / 2,
      (hull.size.z * OBJECT_SCALE) / 2,
    );
    const bands = spawnBands();
    /* Spawn in the cavern that the picked entry point sits in: the entry point
       is the centre of the route's first child sphere. */
    let band = null;
    if (bands.length) {
      if (level.entryPoint) {
        let best = Infinity;
        for (const candidate of bands) {
          const c = candidate.center;
          const e = level.entryPoint;
          const d2 = (c.x - e.x) ** 2 + (c.y - e.y) ** 2 + (c.z - e.z) ** 2;
          if (d2 < best) {
            best = d2;
            band = candidate;
          }
        }
      } else {
        band = bands[Math.floor(random() * bands.length)];
      }
    }
    /* The ship keeps the max zoom-in distance off every wall: 80% of the
       starting camera-to-ship distance (6 hull radii). */
    const shipClearance =
      hullRadius * CAMERA_DISTANCE_HULL_RADII * (1 - CAMERA_ZOOM_FRACTION);
    level.shipClearance = shipClearance;

    /* ---- scale the level off the hull, by the spawn room's volume ---- */
    level.levelScale = band ? volumeScale(hull.size, band.R) : 1;
    level.hullRadius = hullRadius;
    level.referenceHullRadius = referenceHullRadius;
    {
      const ship = shipVolume(hull.size);
      const baked = band ? roomVolumeBaked(band.R) : 0;
      const world = baked * level.levelScale ** 3;
      level.volumes = { ship, dungeonBaked: baked, dungeonWorld: world, ratio: world / ship };
    }
    levelRoot.scale.setScalar(level.levelScale);
    levelRoot.position.copy(level.bounds.center).multiplyScalar(-level.levelScale);
    levelRoot.updateMatrixWorld(true);

    /* ---- wall colliders: the real rock meshes of every cavern ---- */
    level.wallCaves = [];
    for (const cave of level.caves) {
      const info = cave.userData.cave ?? {};
      const meshes = [];
      cave.traverse((node) => {
        if (!node.isMesh) return;
        if (node.name === 'cave-crust' || node.name === 'cave-stalactites' || node.name === 'cave-boulders') {
          meshes.push(node);
        }
      });
      if (!meshes.length) continue;
      level.wallCaves.push({
        center: cave.getWorldPosition(new THREE.Vector3()),
        radius: (info.shellRadius ?? info.R ?? 1) * level.levelScale,
        meshes,
      });
    }

    /* ---- where the hull lands ---- */
    let spawn = null;

    if (band) {
      /* Uniform over the sphere, so the ship can land anywhere in the cavern. */
      const y = random() * 2 - 1;
      const angle = Math.PI * 2 * random();
      const ring = Math.sqrt(Math.max(0, 1 - y * y));
      const direction = new THREE.Vector3(
        ring * Math.cos(angle),
        y,
        ring * Math.sin(angle),
      );

      /* As close to the rock as the wall clearance allows: walk out from the
         room's centre along the direction and take the farthest point that
         still keeps `shipClearance` between the hull and every wall. */
      const radial = wallSpawnRadial(band, direction, shipClearance * 1.001);
      const baked = band.center.clone().addScaledVector(direction, radial);

      spawn = {
        caveIndex: band.index,
        child: band.child,
        center: band.center.clone(),
        direction,
        radial,
        radius: band.R,
        clearRadius: band.clearRadius,
        baked,
        position: levelRoot.localToWorld(baked.clone()),
      };
    } else {
      const at = level.entryPoint
        ? new THREE.Vector3(level.entryPoint.x, level.entryPoint.y, level.entryPoint.z)
        : new THREE.Vector3(0, 0, 0);
      spawn = {
        caveIndex: -1,
        child: null,
        center: null,
        direction: new THREE.Vector3(0, 1, 0),
        radial: 0,
        radius: 0,
        clearRadius: 0,
        baked: at,
        position: levelRoot.localToWorld(at.clone()),
      };
    }

    /* The hull joins the scene directly: it is never scaled with the level. */
    hitbox.removeFromParent();
    scene.add(hitbox);
    hitbox.position.copy(spawn.position);
    hitbox.visible = true;
    hitbox.scale.setScalar(1);

    /* Shrink the visible hull to half size around the hitbox centre. The
       hitbox stays at scale 1, so wall checks, camera framing and the shield
       use the smaller hull numbers directly. */
    if (level.shipMesh) {
      let scaleGroup = hitbox.getObjectByName('ship-scale');
      if (!scaleGroup) {
        scaleGroup = new THREE.Group();
        scaleGroup.name = 'ship-scale';
        scaleGroup.scale.setScalar(OBJECT_SCALE);
        hitbox.add(scaleGroup);
      }
      level.shipMesh.removeFromParent();
      scaleGroup.add(level.shipMesh);
      level.shipMesh.rotation.set(0, 0, 0);
      level.shipScaleGroup = scaleGroup;
    }

    /* Collect the hull's turrets for firing. */
    level.turrets = [];
    if (level.shipMesh) {
      level.shipMesh.traverse((o) => {
        if (o.isMesh && o.name === 'ship-turret') level.turrets.push(o);
      });
    }

    /* Cargo: capacity by ship class, starting ammo for every weapon. */
    level.cargo = {
      capacity: Number.isFinite(level.shipCargoCapacity) ? level.shipCargoCapacity : 100,
      ammo: { ...WEAPON_AMMO_INITIAL },
      loot: 0,
      debris: [],
    };

    /* Shield model around the hull (3dmodels/shield.glb). Invisible after a
       blue flash. The model is normalised to radius 1, so the group scale is
       the shield radius. */
    level.shieldHealth = SHIELD_HEALTH_MAX;
    level.shieldCombatTimer = SHIELD_REFILL_DELAY_SECONDS;
    level.shieldRadius = Math.max(2, hullRadius * SHIELD_RADIUS_HULL_FACTOR);
    const shieldMaterial = new THREE.MeshStandardMaterial({
      color: 0x3fa9ff,
      emissive: 0x2f9bff,
      emissiveIntensity: 2,
      transparent: true,
      opacity: 0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false,
    });
    /* Drop any flight-screen shield still on the hull. */
    hitbox.getObjectByName('ship-shield')?.removeFromParent();
    const shieldGroup = new THREE.Group();
    shieldGroup.name = 'ship-shield';
    if (shieldTemplate) {
      const model = shieldTemplate.clone(true);
      model.traverse((o) => { if (o.isMesh) o.material = shieldMaterial; });
      shieldGroup.add(model);
    } else {
      const fallback = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 1), shieldMaterial);
      shieldGroup.add(fallback);
    }
    shieldGroup.position.set(0, 0, 0);
    shieldGroup.scale.setScalar(level.shieldRadius);
    level.shield = shieldGroup;
    level.shieldMaterials = [shieldMaterial];
    hitbox.add(level.shield);
    level.shieldFlash = SHIELD_ENTRY_FLASH_SECONDS;
    level.shieldFlashMax = SHIELD_ENTRY_FLASH_SECONDS;
    syncShieldHud();

    /* The nose (+X) points down at the child's centre. */
    const nose = spawn.child
      ? levelRoot
          .localToWorld(new THREE.Vector3(spawn.child.x, spawn.child.y, spawn.child.z))
          .sub(spawn.position)
          .normalize()
      : new THREE.Vector3(0, 0, -1);
    hitbox.quaternion.setFromUnitVectors(level.shipForward, nose);

    /* ---- camera: behind, above and to the side, scaled to the hull ---- */
    const freeWorld = spawn.clearRadius * level.levelScale;
    const fit = hullRadius * CAMERA_DISTANCE_HULL_RADII;

    const up = new THREE.Vector3(0, 1, 0);
    const side = new THREE.Vector3().crossVectors(nose, up);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);

    controls.target.copy(spawn.position);
    /* Rear, side and up offsets are combined into one direction so the total
       camera-to-ship distance is exactly `fit`, whatever the ship's size. */
    const startDir = new THREE.Vector3()
      .addScaledVector(nose, -1)
      .addScaledVector(side, CAMERA_SIDE_OFFSET)
      .addScaledVector(up, CAMERA_UP_OFFSET)
      .normalize();
    camera.position.copy(spawn.position).addScaledVector(startDir, fit);

    /* Shift camera and target right together: the view direction stays the
       same, and the ship draws slightly left of the screen centre. */
    const lateral = hullRadius * CAMERA_SIDE_SHIFT;
    const viewRight = new THREE.Vector3()
      .crossVectors(startDir.clone().negate(), up);
    if (viewRight.lengthSq() < 1e-6) viewRight.set(1, 0, 0);
    viewRight.normalize();
    camera.position.addScaledVector(viewRight, lateral);
    controls.target.addScaledVector(viewRight, lateral);

    camera.near = Math.max(0.01, hullRadius * 0.02);
    camera.far = Math.max(level.bounds.radius * level.levelScale * 8, fit * 24, 1);
    camera.updateProjectionMatrix();

    /* Zoom limits: 20% of the camera-to-ship distance either side of the
       starting shot, so min = 80% and max = 120% of that distance. */
    const zoomBase = camera.position.distanceTo(controls.target);
    controls.minDistance = zoomBase * (1 - CAMERA_ZOOM_FRACTION);
    controls.maxDistance = zoomBase * (1 + CAMERA_ZOOM_FRACTION);
    /* Wall rules: the ship keeps the max zoom-in distance off the rock; the
       camera may zoom in to the same distance, then the ship stops. */
    level.shipClearance = controls.minDistance;
    level.wallSkin = hullRadius * CAMERA_WALL_SKIN_FRACTION;
    /* The hull spawns near the rock, so pull the camera in if the rock is
       behind it before the first frame. */
    controls.enabled = true;
    controls.update();
    clampCameraToWalls();

    /* A cave reads dark; the fog stops the far crust from showing as a rim. */
    const fogScale = band ? freeWorld : radius * level.levelScale;
    scene.fog = new THREE.FogExp2(0x02040a, 0.55 / Math.max(1e-3, fogScale));

    /* ---- pilot it with the record's own controls ---- */
    const ctl = level.shipControl ?? {};
    pilot = new ShipController({
      shipGroup: hitbox,
      shipMesh: level.shipMesh,
      camera,
      controls,
      domElement: renderer.domElement,
      forwardAxis: ctl.forwardAxis
        ? new THREE.Vector3(ctl.forwardAxis.x, ctl.forwardAxis.y, ctl.forwardAxis.z)
        : level.shipForward.clone(),
      rollAxis: ctl.rollAxis,
      acceleration: ctl.acceleration,
      damping: ctl.damping,
      turnSpeed: ctl.turnSpeed,
      bankAngle: ctl.bankAngle,
      speedMultiplier: level.shipSpeedMultiplier,
      framingLateral: lateral,
      resolveMove: constrainPilotMove,
      resolveCamera: clampCameraToWalls,
    }).attach();

    level.spawn = {
      ...spawn,
      world: { x: spawn.position.x, y: spawn.position.y, z: spawn.position.z },
      scale: 1,
      hullRadius,
      levelScale: level.levelScale,
      volumes: { ...level.volumes },
    };
    return level.spawn;
  }

  /* ---------------------------------------------------------------- *
   *  Wall detection: ship clearance and camera clipping
   * ---------------------------------------------------------------- */

  const _wallRay = new THREE.Raycaster();
  const _wallProj = new THREE.Vector3();
  const _wallClosest = new THREE.Vector3();
  const _wallDir = new THREE.Vector3();
  const _wallCamDir = new THREE.Vector3();
  const _wallCamEnd = new THREE.Vector3();
  const _wallCandidates = [];

  /**
   * Nearest rock hit along a ray, tested against the real cave meshes.
   * Caverns whose world sphere the ray misses are skipped first, so only the
   * one or two nearby caverns are ever ray-tested.
   */
  function castWall(origin, direction, maxDistance) {
    if (!level.wallCaves.length || !(maxDistance > 0)) return null;
    _wallRay.near = 0;
    _wallRay.far = maxDistance;
    _wallRay.set(origin, direction);
    _wallCandidates.length = 0;
    for (const cave of level.wallCaves) {
      const t = THREE.MathUtils.clamp(
        _wallProj.copy(cave.center).sub(origin).dot(direction),
        0,
        maxDistance,
      );
      _wallClosest.copy(origin).addScaledVector(direction, t);
      if (_wallClosest.distanceTo(cave.center) > cave.radius) continue;
      for (const mesh of cave.meshes) _wallCandidates.push(mesh);
    }
    if (!_wallCandidates.length) return null;
    const hits = _wallRay.intersectObjects(_wallCandidates, false);
    return hits.length ? hits[0] : null;
  }

  /**
   * Shorten a ship step before it is applied:
   *  - the hull stays `level.shipClearance` away from every rock mesh;
   *  - the camera, at its max zoom-in distance, must not move into rock.
   * The second rule is what stops all movement toward a wall once the camera
   * has zoomed all the way in.
   */
  function constrainPilotMove(step, right, pilot) {
    const length = step.length();
    if (length < 1e-9) return;
    const dir = _wallDir.copy(step).divideScalar(length);
    let allowed = length;

    const ship = pilot.shipGroup.position;
    const shipHit = castWall(ship, dir, level.shipClearance + length + 1e-4);
    if (shipHit) {
      allowed = Math.min(allowed, Math.max(0, shipHit.distance - level.shipClearance));
    }

    _wallCamDir.copy(camera.position).sub(controls.target);
    if (_wallCamDir.lengthSq() > 1e-12) {
      _wallCamDir.normalize();
      _wallCamEnd.copy(controls.target).addScaledVector(_wallCamDir, controls.minDistance);
      const camHit = castWall(_wallCamEnd, dir, length + level.wallSkin);
      if (camHit) {
        allowed = Math.min(allowed, Math.max(0, camHit.distance - level.wallSkin));
      }
    }

    if (allowed < length) {
      const keep = allowed / length;
      step.multiplyScalar(keep);
      pilot.state.velocity.multiplyScalar(keep);
      pilot.state.boostVelocity?.multiplyScalar(keep);
    }
  }

  /**
   * Pull the camera in to the nearest wall along the target → camera ray,
   * never closer than the max zoom-in distance. Runs after orbit controls.
   */
  function clampCameraToWalls() {
    _wallCamDir.copy(camera.position).sub(controls.target);
    const distance = _wallCamDir.length();
    if (distance < 1e-6) return;
    _wallCamDir.divideScalar(distance);
    const hit = castWall(controls.target, _wallCamDir, distance + level.wallSkin);
    if (!hit) return;
    const limit = Math.max(controls.minDistance, hit.distance - level.wallSkin);
    if (limit < distance) {
      camera.position.copy(controls.target).addScaledVector(_wallCamDir, limit);
    }
  }

  /** No hull in the record: frame the whole level, as before. */
  function frameLevel(radius) {
    const r = radius * level.levelScale;
    const halfFov = THREE.MathUtils.degToRad(camera.fov) / 2;
    const distance = (r / Math.sin(halfFov)) * 1.15;

    controls.target.set(0, 0, 0);
    camera.position.set(0.42, 0.34, 0.84).normalize().multiplyScalar(distance);
    camera.near = Math.max(0.01, r * 0.01);
    camera.far = Math.max(camera.near + 1, distance * 12);
    camera.updateProjectionMatrix();

    controls.minDistance = distance * 0.05;
    controls.maxDistance = distance * 6;
    controls.enabled = true;
    controls.update();
  }

  /** Pulse the glow of the core's emissive materials. */
  function updateCorePulse(dt) {
    if (!level.coreGlow.length) return;
    level.corePulseTime += dt;
    const t = level.corePulseTime;
    for (const part of level.coreGlow) {
      /* Peak glow is at least 1. */
      const peak = Math.max(part.base, 1);
      const wave = 0.62 + 0.38 * Math.sin(t * 2.6 + part.phase);
      part.material.emissiveIntensity = peak * wave;
    }
  }

  /* ---------------------------------------------------------------- *
   *  Frame / resize / teardown
   * ---------------------------------------------------------------- */

  /** Spawn an expanding, fading ring of shrinking cubes. */
  function spawnExplosion(position, {
    color = 0xffaa44,
    count = 18,
    sizeMin = 0.4,
    sizeMax = 1.6,
    speedMin = 10,
    speedMax = 26,
  } = {}) {
    const group = new THREE.Group();
    group.name = 'explosion';
    const cubes = [];
    for (let i = 0; i < count; i++) {
      const size = sizeMin + Math.random() * (sizeMax - sizeMin);
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(size, size, size),
        new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 1,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      mesh.position.copy(position);
      const dir = new THREE.Vector3(
        Math.random() * 2 - 1,
        Math.random() * 2 - 1,
        Math.random() * 2 - 1,
      );
      if (dir.lengthSq() < 1e-6) dir.set(0, 1, 0);
      dir.normalize();
      group.add(mesh);
      cubes.push({ mesh, dir, speed: speedMin + Math.random() * (speedMax - speedMin), scale: 1 });
    }
    scene.add(group);
    level.explosions.push({ group, cubes, age: 0, life: 1.1 });
  }

  /** Debris destroyed by the miner: a burst of tiny green cubes. */
  function spawnDebrisExplosion(position, reach) {
    const r = Math.max(0.2, reach || 1);
    spawnExplosion(position, {
      color: 0x39ff8f,
      count: 28,
      sizeMin: r * 0.06,
      sizeMax: r * 0.16,
      speedMin: r * 1.2,
      speedMax: r * 3.2,
    });
  }

  function updateExplosions(dt) {
    for (let i = level.explosions.length - 1; i >= 0; i--) {
      const ex = level.explosions[i];
      ex.age += dt;
      const t = Math.min(1, ex.age / ex.life);
      for (const c of ex.cubes) {
        c.mesh.position.addScaledVector(c.dir, c.speed * dt);
        c.scale = Math.max(0, 1 - t);
        c.mesh.scale.setScalar(c.scale);
        c.mesh.material.opacity = Math.max(0, 1 - t);
      }
      if (t >= 1) {
        ex.group.removeFromParent();
        for (const c of ex.cubes) {
          c.mesh.geometry.dispose();
          c.mesh.material.dispose();
        }
        level.explosions.splice(i, 1);
      }
    }
  }

  /** Write the shield's health into the HUD shield value and bar. */
  function syncShieldHud() {
    const health = Math.max(0, Math.min(SHIELD_HEALTH_MAX, level.shieldHealth));
    const value = document.getElementById('hudShieldValue');
    if (value) value.textContent = `${Math.round(health)}%`;
    const bar = document.getElementById('hudShieldBar');
    if (bar) bar.style.width = `${health}%`;
  }

  /** Shield takes damage: lowers health, flashes the shield model, resets calm timer. */
  function damageShield(amount) {
    if (level.shieldHealth <= 0) return;
    level.shieldHealth = Math.max(0, level.shieldHealth - amount);
    level.shieldCombatTimer = 0;
    level.shieldFlash = SHIELD_FLASH_SECONDS;
    level.shieldFlashMax = SHIELD_FLASH_SECONDS;
    syncShieldHud();
  }

  function destroyEnemy(enemy) {
    enemy.dead = true;
    if (!enemy.explosionPosition) enemy.explosionPosition = enemy.group.position.clone();
  }

  function pointToSegmentDistance(point, a, b) {
    const ab = new THREE.Vector3().subVectors(b, a);
    const t = THREE.MathUtils.clamp(new THREE.Vector3().subVectors(point, a).dot(ab) / Math.max(1e-9, ab.lengthSq()), 0, 1);
    const closest = a.clone().addScaledVector(ab, t);
    return closest.distanceTo(point);
  }

  /** Current weapon key, and wheel-driven weapon cycling. */
  function getWeaponIndex() {
    return level.weaponIndex;
  }

  function getWeapon() {
    return WEAPON_ORDER[level.weaponIndex] ?? WEAPON_ORDER[0];
  }

  function cycleWeapon(direction) {
    const n = WEAPON_ORDER.length;
    const step = direction >= 0 ? 1 : -1;
    level.weaponIndex = ((level.weaponIndex + step) % n + n) % n;
    return getWeapon();
  }

  function setWeaponIndex(index) {
    const n = WEAPON_ORDER.length;
    const i = Number(index);
    if (!Number.isFinite(i)) return getWeapon();
    level.weaponIndex = ((Math.round(i) % n) + n) % n;
    return getWeapon();
  }

  /**
   * What sits under the centre of the screen (the crosshair): the nearest
   * enemy or debris piece whose sphere the view ray enters, within radar range.
   */
  function computeAimTarget() {
    level.aimTarget = null;
    if (!level.shipHitbox) return null;
    camera.getWorldDirection(_aimDir);
    const origin = camera.position;
    /* Cast a ray from the centre of the screen (the crosshair) and test it
       against each enemy/debris body sphere. The crosshair reacts whenever
       the ray actually enters a body, no matter how far along the ray that
       body sits (within radar range). */
    let best = null;
    let bestPerp = Infinity;
    let bestT = Infinity;

    for (const enemy of level.enemies) {
      if (enemy.dead) continue;
      _aimTo.copy(enemy.group.position).sub(origin);
      const centerDistSq = _aimTo.lengthSq();
      const t = _aimTo.dot(_aimDir);
      if (t <= 0) continue;
      const r = enemy.bodyRadius;
      /* Ray-sphere intersection: does the view ray enter the body sphere? */
      const perpSq = centerDistSq - t * t;
      if (perpSq > r * r) continue;
      const thc = Math.sqrt(Math.max(0, r * r - perpSq));
      const tEntry = t - thc;
      const tExit = t + thc;
      if (tExit < 0) continue;
      const hitT = tEntry > 0 ? tEntry : 0;
      const perp = Math.sqrt(Math.max(0, perpSq));
      if (perp < bestPerp - 1e-6 || (Math.abs(perp - bestPerp) <= 1e-6 && hitT < bestT)) {
        bestPerp = perp;
        bestT = hitT;
        best = { kind: 'enemy', id: enemy.id };
      }
    }

    for (const debris of level.debris) {
      _aimTo.copy(debris.group.position).sub(origin);
      const centerDistSq = _aimTo.lengthSq();
      const t = _aimTo.dot(_aimDir);
      if (t <= 0) continue;
      const r = Math.max(debris.reach, 0.5);
      const perpSq = centerDistSq - t * t;
      if (perpSq > r * r) continue;
      const thc = Math.sqrt(Math.max(0, r * r - perpSq));
      const tEntry = t - thc;
      const tExit = t + thc;
      if (tExit < 0) continue;
      const hitT = tEntry > 0 ? tEntry : 0;
      const perp = Math.sqrt(Math.max(0, perpSq));
      if (perp < bestPerp - 1e-6 || (Math.abs(perp - bestPerp) <= 1e-6 && hitT < bestT)) {
        bestPerp = perp;
        bestT = hitT;
        best = { kind: 'debris', id: debris.id };
      }
    }

    level.aimTarget = best;
    return best;
  }

  /* ---------------------------------------------------------------- *
   *  Target lock (F)
   * ---------------------------------------------------------------- */

  /** The locked enemy or debris record, or null if it is gone. */
  function lockedTargetEntity() {
    const lock = level.targetLock;
    if (!lock) return null;
    if (lock.kind === 'enemy') {
      return level.enemies.find((e) => e.id === lock.id && !e.dead) ?? null;
    }
    return level.debris.find((d) => d.id === lock.id) ?? null;
  }

  /** The locked target's world position, or null if it is gone. */
  function lockTargetPosition(target = _lockTargetPos) {
    const entity = lockedTargetEntity();
    if (!entity) return null;
    return target.copy(entity.group.position);
  }

  /** Closest enemy or debris whose body the centre crosshair ray enters. */
  function findLockCandidate() {
    if (!level.shipHitbox) return null;
    camera.getWorldDirection(_lockDir);
    const origin = camera.position;
    let best = null;
    let bestT = Infinity;

    const consider = (kind, id, position, radius) => {
      _lockTo.copy(position).sub(origin);
      const centerDistSq = _lockTo.lengthSq();
      const t = _lockTo.dot(_lockDir);
      if (t <= 0) return;
      const perpSq = centerDistSq - t * t;
      if (perpSq > radius * radius) return;
      const thc = Math.sqrt(Math.max(0, radius * radius - perpSq));
      const tExit = t + thc;
      if (tExit < 0) return;
      const tEntry = t - thc;
      const hitT = tEntry > 0 ? tEntry : 0;
      if (hitT < bestT) {
        bestT = hitT;
        best = { kind, id };
      }
    };

    for (const enemy of level.enemies) {
      if (enemy.dead) continue;
      consider('enemy', enemy.id, enemy.group.position, Math.max(enemy.bodyRadius, 0.5));
    }
    for (const debris of level.debris) {
      consider('debris', debris.id, debris.group.position, Math.max(debris.reach, 0.5));
    }
    return best;
  }

  /** Remember the camera orbit pose before a lock. */
  function captureOrbitPose() {
    const shipPos = level.shipHitbox.position;
    return {
      offset: camera.position.clone().sub(shipPos),
      targetOffset: controls.target.clone().sub(shipPos),
    };
  }

  /**
   * Turn the lock off. With `instant` false (the normal case) the camera eases
   * back to the orbit pose and the hull keeps its locked heading; `instant`
   * snaps back for teleports.
   */
  function clearTargetLock(instant = false) {
    if (!level.targetLock) return;
    const lock = level.targetLock;
    /* Read the locked look point before the lock is cleared. */
    const lockedTarget = (lockTargetPosition() ?? controls.target).clone();
    level.targetLock = null;
    if (!pilot || !level.shipHitbox) {
      lockEase = null;
      return;
    }
    if (instant) {
      lockEase = null;
      pilot.orbitOverride = false;
      controls.target.copy(level.shipHitbox.position);
      controls.enabled = true;
      controls.update();
      return;
    }
    /* The locked view looks at the target, not at the ship. */
    lockEase = {
      elapsed: 0,
      duration: LOCK_EASE_SECONDS,
      controlAt: LOCK_EASE_CONTROL_SECONDS,
      orbit: lock.orbit,
      fromCamPos: camera.position.clone(),
      fromTarget: lockedTarget,
    };
    pilot.orbitOverride = true;
    controls.enabled = false;
    controls.target.copy(level.shipHitbox.position);
  }

  /**
   * F toggles target lock. The first press locks the closest enemy or debris
   * under the crosshair; the next press releases it and restores orbit mode.
   */
  function toggleTargetLock() {
    if (level.targetLock) {
      clearTargetLock();
      return false;
    }
    const candidate = findLockCandidate();
    if (!candidate || !level.shipHitbox || !pilot) return false;
    const distance = camera.position.distanceTo(level.shipHitbox.position);
    /* Keep the orbit pose from before the lock, even if an ease is running. */
    const orbit = lockEase?.orbit ?? captureOrbitPose();
    lockEase = null;
    pilot.orbitOverride = false;
    level.targetLock = {
      ...candidate,
      cameraDistance: Math.min(controls.maxDistance, Math.max(controls.minDistance, distance)),
      orbit,
    };
    controls.enabled = false;
    return true;
  }

  /** Ease the camera from the locked pose back to the orbit pose. */
  function updateLockEase(dt) {
    if (!lockEase || !level.shipHitbox) return;
    lockEase.elapsed += dt;
    const t = Math.min(1, lockEase.elapsed / lockEase.duration);
    /* Smootherstep: zero speed and zero acceleration at both ends, so the
       glide starts softly, never jerks, and settles without a bump. */
    const k = t * t * t * (t * (6 * t - 15) + 10);
    const shipPos = level.shipHitbox.position;
    const orbit = lockEase.orbit;

    /* The hull keeps the heading from the locked view; only the camera
       glides back to the orbit position and look target from before the lock. */
    _easeCamPos.copy(shipPos).add(orbit.offset);
    camera.position.lerpVectors(lockEase.fromCamPos, _easeCamPos, k);
    _easeTarget.copy(shipPos).add(orbit.targetOffset);
    controls.target.lerpVectors(lockEase.fromTarget, _easeTarget, k);

    /* Both the eye and the point it looks at glide, so the view turns
       smoothly and matches what orbit control will use when it returns. */
    clampCameraToWalls();
    camera.lookAt(controls.target);

    /* Orbit control returns early, while the camera is still settling. */
    if (!controls.enabled && lockEase.elapsed >= lockEase.controlAt) {
      controls.enabled = true;
    }
    if (controls.enabled) controls.update();

    if (t >= 1) {
      lockEase = null;
      pilot.orbitOverride = false;
      controls.enabled = true;
      controls.update();
    }
  }

  /** While locked: face the ship and camera at the target every frame. */
  function updateTargetLock(dt) {
    const lock = level.targetLock;
    if (!lock || !level.shipHitbox) return;
    const targetPos = lockTargetPosition();
    if (!targetPos) {
      clearTargetLock();
      return;
    }
    const shipPos = level.shipHitbox.position;
    const toTarget = _lockTo.subVectors(targetPos, shipPos);
    if (toTarget.lengthSq() < 1e-6) return;
    toTarget.normalize();

    /* The hull always points its nose at the target. */
    _lockQuat.setFromUnitVectors(pilot?.forwardAxis ?? level.shipForward, toTarget);
    const turn = 1 - Math.exp(-10 * Math.min(dt, 0.05));
    level.shipHitbox.quaternion.slerp(_lockQuat, turn);

    /* The camera sits behind the hull on the ship → target line and looks at
       the target, so the crosshair stays on it. */
    const dist = lock.cameraDistance;
    _lockUp.set(0, 1, 0);
    _lockCamPos.copy(shipPos)
      .addScaledVector(toTarget, -dist)
      .addScaledVector(_lockUp, dist * 0.22);
    controls.target.copy(shipPos);
    const follow = 1 - Math.exp(-12 * Math.min(dt, 0.05));
    camera.position.lerp(_lockCamPos, follow);
    clampCameraToWalls();
    camera.lookAt(targetPos);
  }

  /** Lower one debris piece's health; explode it in green cubes at zero. */
  function damageDebris(debris, amount) {
    debris.health = Math.max(0, debris.health - amount);
    if (debris.card) {
      const healthEl = debris.card.querySelector('.debris-card-health');
      if (healthEl) healthEl.textContent = `health ${Math.ceil(debris.health)}%`;
    }
    if (debris.health > 0) return;
    /* Record the mined debris in the cargo hold. */
    if (level.cargo && Array.isArray(level.cargo.debris)) {
      level.cargo.debris.push({
        id: debris.id,
        type: debris.type,
        label: debris.label,
        name: debris.shipName ?? debris.label,
      });
    }
    spawnDebrisExplosion(debris.group.position.clone(), debris.reach);
    debris.card?.remove();
    debris.card = null;
    debris.group.removeFromParent();
    const index = level.debris.indexOf(debris);
    if (index >= 0) level.debris.splice(index, 1);
    for (const mat of debris.materials) mat.dispose?.();
  }

  /** Point a beam mesh from `start` to `end`. */
  function placeBeam(beam, start, end) {
    const dir = new THREE.Vector3().subVectors(end, start);
    const length = Math.max(0.001, dir.length());
    beam.position.copy(start).addScaledVector(dir, 0.5);
    beam.quaternion.setFromUnitVectors(Y_AXIS, dir.normalize());
    beam.scale.set(1, length, 1);
  }

  /** Remove the live miner beam mesh only; keep the target lock. */
  function clearMinerBeam() {
    const beam = level.minerBeam;
    if (!beam) return;
    beam.removeFromParent();
    beam.geometry.dispose();
    beam.material.dispose();
    level.minerBeam = null;
  }

  /** End the miner beam and clear its target lock (player released fire). */
  function resetMiner() {
    clearMinerBeam();
    level.minerTargetId = null;
    level.minerAmmoTimer = 0;
    level.minerLocked = false;
  }

  /** The miner: one continuous green beam on debris under the crosshair while
      fire is held. It stops when fire is released, the debris is destroyed,
      or the ammo runs out. */
  function updateMiner(dt) {
    const ammo = level.cargo.ammo;
    if (level.minerLocked || (ammo.miner ?? 0) <= 0) {
      clearMinerBeam();
      return;
    }
    let debris = null;
    if (level.minerTargetId != null) {
      debris = level.debris.find((d) => d.id === level.minerTargetId) ?? null;
      if (!debris || debris.health <= 0) {
        level.minerTargetId = null;
        level.minerLocked = true;
        clearMinerBeam();
        return;
      }
    } else {
      const target = level.aimTarget;
      if (!target || target.kind !== 'debris') {
        clearMinerBeam();
        return;
      }
      debris = level.debris.find((d) => d.id === target.id) ?? null;
      if (!debris || debris.health <= 0) {
        clearMinerBeam();
        return;
      }
      level.minerTargetId = debris.id;
      level.minerAmmoTimer = MINER_AMMO_INTERVAL;
    }

    const start = turretMuzzle();
    if (!start) {
      clearMinerBeam();
      return;
    }
    const end = debris.group.position.clone();
    if (!level.minerBeam) {
      const radius = Math.max(0.18, level.hullRadius * 0.018);
      level.minerBeam = spawnBeam(start, end, WEAPON_BULLET_COLORS.miner, radius);
    } else {
      placeBeam(level.minerBeam, start, end);
    }

    /* Spend one ammo round per 0.5 s of beam (miner ammo is endless). */
    if (Number.isFinite(ammo.miner)) {
      level.minerAmmoTimer -= dt;
      while (level.minerAmmoTimer <= 0) {
        ammo.miner = Math.max(0, (ammo.miner ?? 0) - 1);
        level.minerAmmoTimer += MINER_AMMO_INTERVAL;
        if (ammo.miner <= 0) {
          level.minerLocked = true;
          clearMinerBeam();
          return;
        }
      }
    }

    /* Damage flows while the beam stays on the debris. */
    damageDebris(debris, MINER_DAMAGE * (dt / MINER_AMMO_INTERVAL));
    if (debris.health <= 0) {
      level.minerTargetId = null;
      level.minerLocked = true;
      clearMinerBeam();
    }
  }

  /** Muzzle point of one random turret (the hull centre if there are none). */
  function turretMuzzle() {
    if (level.turrets.length) {
      const turret = level.turrets[Math.floor(Math.random() * level.turrets.length)];
      return turret.getWorldPosition(new THREE.Vector3());
    }
    return level.shipHitbox ? level.shipHitbox.getWorldPosition(new THREE.Vector3()) : null;
  }

  /** A glowing narrow beam from `start` to `end` in the given colour. */
  function spawnBeam(start, end, color, radius) {
    const geometry = new THREE.CylinderGeometry(radius, radius, 1, 8, 1, true);
    const material = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false,
    });
    const beam = new THREE.Mesh(geometry, material);
    placeBeam(beam, start, end);
    beam.frustumCulled = false;
    beam.renderOrder = 5;
    scene.add(beam);
    return beam;
  }

  /** Fire interval (seconds per round) for the selected weapon. */
  function fireIntervalFor(weapon) {
    return WEAPON_FIRE_INTERVALS[weapon] ?? FIRE_INTERVAL_FALLBACK;
  }

  function fireTurrets() {
    const weapon = getWeapon();
    if (weapon === 'miner') return; // continuous beam is handled by updateMiner()
    const ammo = level.cargo.ammo;
    if (!level.turrets.length || (ammo[weapon] ?? 0) <= 0) return;
    ammo[weapon] -= 1;
    const color = WEAPON_BULLET_COLORS[weapon] ?? WEAPON_BULLET_COLORS.pulse;
    const dir = new THREE.Vector3();
    camera.getWorldDirection(dir);
    /* Bullets reach the radar's maximum range. */
    const reach = radar.maxRadius > 0 ? radar.maxRadius : 150;

    /* Converge on the aimed target, or on a point along the view ray. */
    let target = null;
    const aim = level.aimTarget;
    if (aim?.kind === 'enemy') {
      target = level.enemies.find((e) => e.id === aim.id)?.group.position?.clone() ?? null;
    } else if (aim?.kind === 'debris') {
      target = level.debris.find((d) => d.id === aim.id)?.group.position?.clone() ?? null;
    }
    if (!target) target = camera.position.clone().addScaledVector(dir, reach);

    /* One random turret fires a beam at the target. */
    const start = turretMuzzle();
    if (!start) return;
    const toTarget = new THREE.Vector3().subVectors(target, start);
    if (toTarget.lengthSq() < 1e-6) return;
    const beamRadius = Math.max(0.25, Math.min(1.2, level.hullRadius * 0.018));
    const end = target.clone();
    const beam = spawnBeam(start, end, color, beamRadius);
    level.bullets.push({
      beam,
      start: start.clone(),
      end,
      age: 0,
      life: BULLET_LIFE,
      hit: false,
      weapon,
    });
  }

  function updateBullets(dt) {
    for (let i = level.bullets.length - 1; i >= 0; i--) {
      const bullet = level.bullets[i];
      bullet.age += dt;
      const t = Math.min(1, bullet.age / bullet.life);
      if (!bullet.hit) {
        for (const enemy of level.enemies) {
          const d = pointToSegmentDistance(enemy.group.position, bullet.start, bullet.end);
          if (d <= enemy.bodyRadius + 2) {
            enemy.health -= 10;
            bullet.hit = true;
            if (enemy.health <= 0) {
              enemy.dead = true;
              enemy.explosionPosition = enemy.group.position.clone();
            }
            break;
          }
        }
      }
      if (bullet.beam) bullet.beam.material.opacity = Math.max(0, 0.9 * (1 - t));
      if (t >= 1) {
        if (bullet.beam) {
          bullet.beam.removeFromParent();
          bullet.beam.geometry.dispose();
          bullet.beam.material.dispose();
        }
        level.bullets.splice(i, 1);
      }
    }
  }

  function startFiring() {
    level.firing = true;
    level.fireCooldown = 0;
    fireTurrets();
    level.fireCooldown = fireIntervalFor(getWeapon());
  }

  function stopFiring() {
    level.firing = false;
    level.fireCooldown = 0;
    resetMiner();
  }

  function updateShield(dt) {
    const shield = level.shield;
    if (!shield) return;

    /* Out of combat for 10 s: the shield refills to 100%. */
    level.shieldCombatTimer = Math.min(SHIELD_REFILL_DELAY_SECONDS, level.shieldCombatTimer + dt);
    if (
      level.shieldHealth < SHIELD_HEALTH_MAX
      && level.shieldCombatTimer >= SHIELD_REFILL_DELAY_SECONDS
    ) {
      level.shieldHealth = Math.min(
        SHIELD_HEALTH_MAX,
        level.shieldHealth + SHIELD_REFILL_RATE * dt,
      );
      syncShieldHud();
    }

    if (level.shieldFlash > 0) {
      level.shieldFlash = Math.max(0, level.shieldFlash - dt);
      const duration = level.shieldFlashMax || SHIELD_ENTRY_FLASH_SECONDS;
      const k = level.shieldFlash / duration;
      for (const mat of level.shieldMaterials) mat.opacity = k * 0.9;
      shield.scale.setScalar(level.shieldRadius * (1 + (1 - k) * 0.08));
    } else {
      for (const mat of level.shieldMaterials) mat.opacity = 0;
      shield.scale.setScalar(level.shieldRadius);
    }
  }

  function updateCameraBackLight() {
    if (!level.shipHitbox) return;
    cameraBackLight.position
      .copy(level.shipHitbox.position)
      .multiplyScalar(2)
      .sub(camera.position);
  }

  function update(dt) {
    if (!level.spawn) {
      controls.update();
      updateCameraBackLight();
      return;
    }

    /* The controller moves the hull and carries the camera with it. */
    pilot?.update(dt);
    if (!pilot) controls.update();

    /* Target lock overrides the ship heading and camera framing; after an
       unlock, the ease glides both back to the normal orbit mode. */
    updateTargetLock(dt);
    updateLockEase(dt);

    /* What sits under the crosshair, for the crosshair state and the miner. */
    computeAimTarget();

    /* Chamber link beams follow the cavern the ship is in. */
    updateLinkMarkers(dt);
    if (roomGate.hideTimer > 0) {
      roomGate.hideTimer = Math.max(0, roomGate.hideTimer - dt);
      if (roomGate.hideTimer <= 0 && level.shipHitbox) level.shipHitbox.visible = true;
    }
    updateRoomGate();
    updateCorePulse(dt);
    updateDebrisOrbits(dt);
    updateShield(dt);

    /* Firing. The miner holds one continuous beam; other weapons fire on cadence. */
    if (getWeapon() === 'miner') {
      if (level.firing) updateMiner(dt);
      else if (level.minerBeam || level.minerTargetId != null || level.minerLocked) resetMiner();
    } else {
      if (level.minerBeam || level.minerTargetId != null || level.minerLocked) resetMiner();
      if (level.firing) {
        level.fireCooldown -= dt;
        if (level.fireCooldown <= 0) {
          fireTurrets();
          level.fireCooldown = fireIntervalFor(getWeapon());
        }
      }
    }
    updateBullets(dt);
    updateExplosions(dt);

    /* Enemies spin, flock and watch for the player; the radar sweeps. */
    updateEnemies(dt);
    updateRadar(dt);
    updateCameraBackLight();
  }

  function render() {
    renderer.render(scene, camera);
  }

  function resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    /* Re-derive the FOV so the 24 mm lens keeps its horizontal view. */
    camera.setFocalLength(CAMERA_FOCAL_LENGTH_MM);
  }

  /** Drop the loaded level but keep the module and its orbit controls alive. */
  function unload() {
    resetLevel();
    scene.fog = null;
  }

  function dispose() {
    unload();
    orbitGlowMaterial?.map?.dispose?.();
    orbitGlowMaterial?.dispose?.();
    orbitGlowMaterial = null;
    controls.dispose();
  }

  /** The loaded record and everything the level built from it. */
  function getLevel() {
    return level;
  }

  /** The hull's controller while the level is being flown, else null. */
  function getPilot() {
    return pilot;
  }

  /** The hull's current world position, or null before it spawns. */
  function getPlayerPosition() {
    return level.shipHitbox ? level.shipHitbox.getWorldPosition(new THREE.Vector3()) : null;
  }

  /** The radar's live state: { active, elapsed, progress, radius, maxRadius }. */
  function getRadar() {
    return radar;
  }

  /** The enemies in the play volume. */
  function getEnemies() {
    return level.enemies;
  }

  return {
    scene,
    camera,
    controls,
    load,
    unload,
    update,
    render,
    resize,
    dispose,
    getLevel,
    getPilot,
    getPlayerPosition,
    getRadar,
    getEnemies,
    startFiring,
    stopFiring,
    cycleWeapon,
    setWeaponIndex,
    getWeapon,
    getWeaponIndex,
    getAimTarget: () => level.aimTarget,
    getTargetLock: () => level.targetLock,
    toggleTargetLock,
    getCargo: () => level.cargo,
    getShieldHealth: () => level.shieldHealth,
  };
}
