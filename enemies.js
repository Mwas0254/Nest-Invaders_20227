/**
 * Enemies — the things that live in the empty space between the core and the
 * dungeon walls.
 *
 * `Enemy` is the base class. Each type is a child class that picks the type's
 * size band and its 3D model (drone.glb, mine.glb or soldier.glb, loaded by
 * `loadEnemyTemplates()`):
 *
 *   Drone    smallest  body sphere radius 4.0 – 4.5 m
 *   Mine     medium    body sphere radius 4.8 – 5.4 m
 *   Soldier  largest   body sphere radius 5.7 – 6.0 m
 *
 * Every enemy body is a clone of its type's model, fitted inside the type's
 * body sphere. Without a template, a primitive shape is used as fallback.
 * Around the body sits an invisible sphere of `DETECTION_FACTOR` (1.5) times
 * that radius: the player detection zone.
 * When the player's hitbox crosses the zone boundary the enemy sees the player
 * and flashes red.
 *
 * Flocking: `setFlock(flock, orbit, role)` puts an enemy on a tilted circle
 * around `flock.anchor` (a debris record with a `.group`). The level builder
 * assigns every enemy its role and circle (mines at 100 m, outer soldiers at
 * 120 m, drones and inner soldiers between the debris and the mines).
 *
 * Drone stream: a drone's `mode` is 'flock' on its circle, 'waiting' before a
 * planned departure, 'toCore' flying to the core, 'hoverCore' hovering off the
 * core for `DRONE_HOVER_SECONDS`, or 'toFlock' flying back to a flock slot.
 * `free` enemies (no flock) keep their old slow drift.
 */

import * as THREE from 'three';
import { GLTFLoader } from './vendor/jsm/loaders/GLTFLoader.js';

export const DETECTION_FACTOR = 1.5;
/* Enemy body radii use the base 4.0–6.0 m bands at multiplier 1: half the
   earlier doubled size, so enemies match the halved ship against the core
   and dungeon. */
export const ENEMY_SIZE_MULTIPLIER = 1;
/* Visual size of each 3D enemy model relative to its body sphere. */
export const ENEMY_MODEL_SCALES = {
  drone: 0.25,
  mine: 0.5,
  soldier: 0.25,
};

/* Aggression: how fiercely an enemy fights. */
export const ENEMY_AGGRESSION = { drone: 0.8, mine: 0.4, soldier: 1.0 };
/* Persist: how long an enemy keeps chasing after losing the player. */
export const ENEMY_PERSIST = { drone: 0.5, mine: 0.2, soldier: 0.8 };
/* Chase speed in metres per second for each enemy type. */
export const ENEMY_CHASE_SPEED = { drone: 24, mine: 12, soldier: 40 };
/* Seconds an enemy keeps chasing after the player leaves its detection zone. */
export const ENEMY_GIVE_UP = { drone: 8, mine: 5, soldier: 10 };
const FLASH_SECONDS = 1.1;

/* Drone stream: a few drones leave their flock for the core, stop a few meters
   off its surface, hover for 30 seconds, then fly back to the nearest flock
   that has a drone to swap out. */
export const DRONE_HOVER_SECONDS = 30;
const DRONE_CORE_CLEARANCE = [4, 7];
const DRONE_TRAVEL_SPEED = [18, 28];

/* 3D models for the three enemy types, loaded once and cloned per enemy. */
export const ENEMY_MODEL_FILES = {
  drone: '3dmodels/drone.glb',
  mine: '3dmodels/mine.glb',
  soldier: '3dmodels/soldier.glb',
};

/* Wrap a loaded model in a group centred on its bounds and scaled so its
   bounding sphere has radius 1, ready to fit inside any body sphere. */
function normalizeTemplate(scene) {
  scene.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(scene);
  const center = box.getCenter(new THREE.Vector3());
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius || 1;
  const shift = new THREE.Group();
  shift.add(scene);
  shift.position.copy(center).negate();
  const unit = new THREE.Group();
  unit.add(shift);
  unit.scale.setScalar(1 / radius);
  unit.updateMatrixWorld(true);
  return unit;
}

let enemyTemplatesPromise = null;

/** Load and cache the drone, mine and soldier models. Resolves to { type: unit template }. */
export function loadEnemyTemplates() {
  if (!enemyTemplatesPromise) {
    const entries = Object.entries(ENEMY_MODEL_FILES);
    enemyTemplatesPromise = Promise.all(
      entries.map(([type, file]) => new Promise((resolve, reject) => {
        new GLTFLoader().load(
          file,
          (gltf) => resolve([type, normalizeTemplate(gltf.scene)]),
          undefined,
          reject,
        );
      })),
    )
      .then((list) => Object.fromEntries(list))
      .catch((err) => {
        enemyTemplatesPromise = null;
        throw err;
      });
  }
  return enemyTemplatesPromise;
}

let nextEnemyId = 1;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const lerp = (a, b, t) => a + (b - a) * t;

/* ---------------------------------------------------------------- *
 *  Primitive shapes, fitted to the unit sphere
 * ---------------------------------------------------------------- */

const SHAPES = {
  sphere: () => new THREE.SphereGeometry(1, 18, 14),
  torus: () => new THREE.TorusGeometry(0.7, 0.26, 12, 24),
  torusKnot: () => new THREE.TorusKnotGeometry(0.62, 0.2, 72, 10),
  octahedron: () => new THREE.OctahedronGeometry(1, 0),
  icosahedron: () => new THREE.IcosahedronGeometry(1, 0),
  dodecahedron: () => new THREE.DodecahedronGeometry(1, 0),
  cone: () => new THREE.ConeGeometry(0.85, 1.5, 7),
  star: () => {
    const shape = new THREE.Shape();
    const points = 5;
    for (let i = 0; i < points * 2; i++) {
      const angle = (i / (points * 2)) * Math.PI * 2 - Math.PI / 2;
      const r = i % 2 === 0 ? 1 : 0.45;
      const x = Math.cos(angle) * r;
      const y = Math.sin(angle) * r;
      if (i === 0) shape.moveTo(x, y);
      else shape.lineTo(x, y);
    }
    shape.closePath();
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth: 0.35,
      bevelEnabled: true,
      bevelThickness: 0.08,
      bevelSize: 0.07,
      bevelSegments: 1,
    });
    geo.center();
    return geo;
  },
};

/** Recentre a geometry on its bounding sphere and scale it to radius 1. */
function fitToUnitSphere(geometry) {
  geometry.computeBoundingSphere();
  const c = geometry.boundingSphere.center;
  geometry.translate(-c.x, -c.y, -c.z);
  geometry.computeBoundingSphere();
  const r = geometry.boundingSphere.radius || 1;
  geometry.scale(1 / r, 1 / r, 1 / r);
  geometry.computeBoundingSphere();
  return geometry;
}

/* ---------------------------------------------------------------- *
 *  Type definitions
 * ---------------------------------------------------------------- */

const TYPE_DEFS = {
  drone: {
    radius: [4.0, 4.5],
    hue: [0.45, 0.62],
    shapes: ['sphere', 'octahedron', 'torus', 'icosahedron'],
  },
  mine: {
    radius: [4.8, 5.4],
    hue: [0.02, 0.13],
    shapes: ['torus', 'star', 'icosahedron', 'dodecahedron'],
  },
  soldier: {
    radius: [5.7, 6.0],
    hue: [0.7, 0.88],
    shapes: ['star', 'cone', 'torusKnot', 'dodecahedron'],
  },
};

/* Shared invisible material for the detection-zone spheres. */
const ZONE_MATERIAL = new THREE.MeshBasicMaterial({ visible: false, fog: false });

const _redColor = new THREE.Color(0xff2a1a);
const _redEmissive = new THREE.Color(0xff2412);
const _next = new THREE.Vector3();
const _local = new THREE.Vector3();

/* ---------------------------------------------------------------- *
 *  Base class
 * ---------------------------------------------------------------- */

export class Enemy {
  constructor(type, def, random = Math.random, template = null) {
    this.type = type;
    this.id = nextEnemyId++;

    this.bodyRadius = lerp(def.radius[0], def.radius[1], clamp01(random())) * ENEMY_SIZE_MULTIPLIER;
    this.detectionRadius = this.bodyRadius * DETECTION_FACTOR;

    this.group = new THREE.Group();
    this.group.name = `enemy-${type}-${this.id}`;
    this.group.rotation.set(
      clamp01(random()) * Math.PI * 2,
      clamp01(random()) * Math.PI * 2,
      clamp01(random()) * Math.PI * 2,
    );

    /* Every material this enemy owns, with its un-flashed colour, so the red
       alert flash can blend from the base look and dispose can free them. */
    this.parts = [];
    this.geometry = null;
    this.material = null;
    this.baseColor = null;
    this.baseEmissive = null;

    /* Red glowing silhouette material: back faces of a slightly larger copy
       of the body show as a soft additive rim around the whole shape. */
    this.glowMaterial = new THREE.MeshBasicMaterial({
      color: 0xff2a1a,
      side: THREE.BackSide,
      transparent: true,
      opacity: 0.525,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
      fog: false,
    });

    if (template) {
      /* Visible 3D model body, fitted inside the body sphere and drawn at
         the type's model scale. Each mesh gets its own material copies so the
         alert flash tints only this enemy. */
      const modelScale = ENEMY_MODEL_SCALES[type] ?? 0.5;
      this.body = template.clone(true);
      this.body.name = `enemy-body-${type}`;
      this.body.scale.setScalar(this.bodyRadius * modelScale);
      this.body.traverse((node) => {
        if (!node.isMesh) return;
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        const owned = mats.map((mat) => this.ownMaterial(mat));
        node.material = Array.isArray(node.material) ? owned : owned[0];
      });
      this.material = this.parts[0]?.material ?? null;
      this.baseColor = this.parts[0]?.baseColor ?? null;
      this.baseEmissive = this.parts[0]?.baseEmissive ?? null;
      this.group.add(this.body);

      /* The glow silhouette is a second copy of the model with the shared red
         back-face material. */
      this.glow = template.clone(true);
      this.glow.name = `enemy-glow-${type}`;
      this.glow.traverse((node) => {
        if (node.isMesh) node.material = this.glowMaterial;
      });
      this.glow.scale.setScalar(1.14);
      this.body.add(this.glow);
    } else {
      /* Fallback primitive body, fitted inside the body sphere. */
      const shapeName = def.shapes[Math.floor(clamp01(random()) * def.shapes.length) % def.shapes.length];
      this.geometry = fitToUnitSphere(SHAPES[shapeName]());
      const hue = lerp(def.hue[0], def.hue[1], clamp01(random()));
      this.baseColor = new THREE.Color().setHSL(hue, 0.72, 0.52, THREE.SRGBColorSpace);
      this.baseEmissive = this.baseColor.clone().multiplyScalar(0.22);
      this.material = new THREE.MeshStandardMaterial({
        color: this.baseColor.clone(),
        emissive: this.baseEmissive.clone(),
        roughness: 0.45,
        metalness: 0.35,
        flatShading: true,
      });
      this.parts.push({
        material: this.material,
        baseColor: this.baseColor,
        baseEmissive: this.baseEmissive,
      });
      this.body = new THREE.Mesh(this.geometry, this.material);
      this.body.name = `enemy-body-${type}`;
      this.body.scale.setScalar(this.bodyRadius);
      this.group.add(this.body);

      this.glow = new THREE.Mesh(this.geometry, this.glowMaterial);
      this.glow.name = `enemy-glow-${type}`;
      this.glow.scale.setScalar(1.14);
      this.body.add(this.glow);
    }

    /* The player detection zone: an invisible sphere of 1.5× body radius. */
    this.detectionZone = new THREE.Mesh(
      new THREE.SphereGeometry(this.detectionRadius, 12, 8),
      ZONE_MATERIAL,
    );
    this.detectionZone.name = 'player-detection-zone';
    this.detectionZone.visible = false;
    this.group.add(this.detectionZone);

    /* Motion: slow random drift and spin. */
    this.velocity = new THREE.Vector3();
    this.spin = new THREE.Vector3();
    this.setMotion(random);

    /* Alert state. */
    this.age = 0;
    this.seesPlayer = false;
    this.flash = 0;
    this._lit = false;
    this.revealed = false;
    this.revealedSweep = -1;

    /* Free cave sphere the enemy drifts in, set by the level builder. */
    this.cave = null;
    /* Seconds until this enemy may ray-test the rock again. */
    this.probeTimer = 0;

    /* Flock assignment: { anchor, enemies, ... } and the enemy's own circle
       { radius, u, v, angle, speed, direction }. Null for drift mode. */
    this.flock = null;
    this.flockOrbit = null;
    this.flockRole = null;

    /* Drone stream state. */
    this.mode = 'free'; // 'free' | 'flock' | 'waiting' | 'toCore' | 'hoverCore' | 'toFlock'
    this.pendingLeave = 0;
    this.coreCenter = null;
    this.coreRadius = 0;
    this.hoverAnchor = new THREE.Vector3();
    this.hoverAxisU = new THREE.Vector3(1, 0, 0);
    this.hoverAxisV = new THREE.Vector3(0, 0, 1);
    this.hoverRadius = 0;
    this.hoverAngle = 0;
    this.hoverSpeed = 0;
    this.hoverTime = 0;
    this.travelSpeed = 0;

    /* General attributes. */
    this.aggression = ENEMY_AGGRESSION[type] ?? 0.5;
    this.persist = ENEMY_PERSIST[type] ?? 0.5;
    this.health = 100;
    this.chaseState = 'none'; // 'none' | 'chasing' | 'returning'
    this.lostTimer = 0;
    this.chaseSpeed = ENEMY_CHASE_SPEED[type] ?? 12;
    this.giveUpSeconds = ENEMY_GIVE_UP[type] ?? 5;
    this.returnTarget = null;
    this.dead = false;
    this.explosionPosition = null;
  }

  /** Clone one model material for this enemy and remember its base colour. */
  ownMaterial(source) {
    const material = source.clone();
    const baseColor = material.color ? material.color.clone() : null;
    const baseEmissive = material.emissive ? material.emissive.clone() : null;
    this.parts.push({ material, baseColor, baseEmissive });
    return material;
  }

  /**
   * Assign a flock circle around the flock's anchor debris. The enemy stops
   * drifting and starts orbiting the anchor at `orbit.radius`.
   */
  setFlock(flock, orbit, role = '') {
    this.flock = flock;
    this.flockOrbit = orbit;
    this.flockRole = role;
    this.mode = 'flock';
    this.pendingLeave = 0;
    this.velocity.set(0, 0, 0);
    this.applyFlockOrbit();
    return this;
  }

  /** Write this enemy's place on its flock circle into `out`. */
  computeFlockSlot(out) {
    const orbit = this.flockOrbit;
    const anchorGroup = this.flock?.anchor?.group;
    if (!orbit || !anchorGroup) return false;
    const c = Math.cos(orbit.angle);
    const s = Math.sin(orbit.angle);
    out.copy(anchorGroup.position)
      .addScaledVector(orbit.u, orbit.radius * c)
      .addScaledVector(orbit.v, orbit.radius * s);
    return true;
  }

  /** Put the group on its flock circle, measured from the anchor's centre. */
  applyFlockOrbit() {
    if (this.computeFlockSlot(_next)) this.group.position.copy(_next);
  }

  /**
   * Tell a drone to leave its flock for the core after `delay` seconds (0 = at
   * once). Only drones take part in the stream.
   */
  sendToCore(coreCenter, coreRadius, delay = 0) {
    if (this.type !== 'drone' || !coreCenter) return;
    if (!this.coreCenter) this.coreCenter = new THREE.Vector3();
    this.coreCenter.copy(coreCenter);
    this.coreRadius = Math.max(0, coreRadius || 0);
    if (delay > 0) {
      this.pendingLeave = delay;
      if (this.mode === 'flock') this.mode = 'waiting';
    } else {
      this.beginTripToCore();
    }
  }

  /** Peel off the flock orbit and fly to a hover spot a few meters off the core. */
  beginTripToCore() {
    if (!this.coreCenter) return;
    this.pendingLeave = 0;
    _local.copy(this.group.position).sub(this.coreCenter);
    if (_local.lengthSq() < 1e-6) _local.set(1, 0, 0);
    _local.normalize();
    const clearance = lerp(DRONE_CORE_CLEARANCE[0], DRONE_CORE_CLEARANCE[1], Math.random());
    this.hoverAnchor
      .copy(this.coreCenter)
      .addScaledVector(_local, this.coreRadius + this.bodyRadius + clearance);
    /* A small tilted hover circle around the hover spot. */
    const ref = Math.abs(_local.y) > 0.9 ? _next.set(1, 0, 0) : _next.set(0, 1, 0);
    this.hoverAxisU.crossVectors(ref, _local).normalize();
    this.hoverAxisV.crossVectors(_local, this.hoverAxisU).normalize();
    this.hoverRadius = 1.5 + Math.random() * 2;
    this.hoverAngle = Math.random() * Math.PI * 2;
    this.hoverSpeed = (0.35 + Math.random() * 0.4) * (Math.random() < 0.5 ? -1 : 1);
    this.hoverTime = 0;
    this.travelSpeed = lerp(DRONE_TRAVEL_SPEED[0], DRONE_TRAVEL_SPEED[1], Math.random());
    this.mode = 'toCore';
    this.flock = null;
    this.flockOrbit = null;
  }

  /** Move a travelling or hovering drone along its stream path. */
  updateDroneTrip(dt, ctx) {
    if (this.mode === 'toCore') {
      const dist = _next.copy(this.hoverAnchor).sub(this.group.position).length();
      const step = this.travelSpeed * dt;
      if (dist <= Math.max(step, 0.75)) {
        this.group.position.copy(this.hoverAnchor);
        this.mode = 'hoverCore';
        this.hoverTime = DRONE_HOVER_SECONDS;
      } else {
        _next.divideScalar(dist);
        this.group.position.addScaledVector(_next, step);
      }
      return;
    }

    if (this.mode === 'hoverCore') {
      this.hoverTime -= dt;
      this.hoverAngle = (this.hoverAngle + this.hoverSpeed * dt) % (Math.PI * 2);
      const c = Math.cos(this.hoverAngle);
      const s = Math.sin(this.hoverAngle);
      this.group.position
        .copy(this.hoverAnchor)
        .addScaledVector(this.hoverAxisU, this.hoverRadius * c)
        .addScaledVector(this.hoverAxisV, this.hoverRadius * s);
      this.group.position.y += Math.sin(this.age * 1.4 + this.id) * 0.6;
      if (this.hoverTime <= 0) ctx.requestReturn?.(this);
      return;
    }

    if (this.mode === 'toFlock') {
      if (!this.flock || !this.flockOrbit || !this.computeFlockSlot(_next)) {
        /* No slot any more: hover by the core and try again a bit later. */
        this.mode = 'hoverCore';
        this.hoverTime = 5;
        return;
      }
      const dist = _next.distanceTo(this.group.position);
      const step = this.travelSpeed * dt;
      if (dist <= Math.max(step, 2)) {
        this.group.position.copy(_next);
        this.mode = 'flock';
      } else {
        _next.sub(this.group.position).divideScalar(dist);
        this.group.position.addScaledVector(_next, step);
      }
    }
  }

  /** Give the enemy a fresh slow drift heading and spin rates. */
  setMotion(random = Math.random) {
    const dir = new THREE.Vector3(
      clamp01(random()) * 2 - 1,
      clamp01(random()) * 2 - 1,
      clamp01(random()) * 2 - 1,
    );
    if (dir.lengthSq() < 1e-6) dir.set(0, 1, 0);
    dir.normalize();
    this.velocity.copy(dir).multiplyScalar(lerp(0.25, 0.95, clamp01(random())));
    this.spin.set(
      lerp(-0.55, 0.55, clamp01(random())),
      lerp(-0.55, 0.55, clamp01(random())),
      lerp(-0.55, 0.55, clamp01(random())),
    );
    return this;
  }

  /**
   * One frame: spin, drift if the next spot is free, and check whether the
   * player's hitbox has crossed the detection zone boundary.
   */
  update(dt, ctx) {
    const g = this.group;
    g.rotation.x += this.spin.x * dt;
    g.rotation.y += this.spin.y * dt;
    g.rotation.z += this.spin.z * dt;

    /* Slow pulse on the red silhouette; brighter while the enemy sees the ship. */
    this.age += dt;
    const pulse = 0.5 + 0.5 * Math.sin(this.age * 3.2 + this.id * 1.7);
    this.glowMaterial.opacity = Math.min(1, 0.315 + 0.3 * pulse + (this.seesPlayer ? 0.3 : 0));

    /* Detect the player first, so chase logic can use the new state. */
    this.updateAlert(dt, ctx);

    const shipPos = ctx.shipPosition || (ctx.shipHitbox ? ctx.shipHitbox.position : null);
    if (shipPos && this.seesPlayer && this.chaseState !== 'chasing' && !this.dead) {
      this.startChase(shipPos);
    }
    if (this.chaseState === 'chasing' && !this.dead) {
      if (!this.seesPlayer) {
        this.lostTimer += dt;
        if (this.lostTimer >= this.giveUpSeconds) this.giveUpChase(ctx);
      } else {
        this.lostTimer = 0;
      }
    }

    if (this.dead) {
      /* Dead enemies do not move. */
    } else if (this.mode === 'chase' && shipPos) {
      this.updateChase(dt, ctx, shipPos);
    } else if (this.mode === 'returning' && this.returnTarget) {
      this.updateReturn(dt, ctx);
    } else if (this.flock && this.flockOrbit && (this.mode === 'flock' || this.mode === 'waiting')) {
      /* Flock mode: keep the fixed distance from the anchor debris. */
      const orbit = this.flockOrbit;
      orbit.angle = (orbit.angle + orbit.direction * orbit.speed * dt) % (Math.PI * 2);
      this.applyFlockOrbit();
      if (this.mode === 'waiting') {
        this.pendingLeave -= dt;
        if (this.pendingLeave <= 0) this.beginTripToCore();
      }
    } else if (this.mode === 'toCore' || this.mode === 'hoverCore' || this.mode === 'toFlock') {
      this.updateDroneTrip(dt, ctx);
    } else if (this.velocity.lengthSq() > 0) {
      _next.copy(g.position).addScaledVector(this.velocity, dt);
      if (ctx.canOccupy(_next, this.bodyRadius)) g.position.copy(_next);
      else this.setMotion(ctx.random);
    }
  }

  /** Detect a boundary crossing into the player detection zone. */
  updateAlert(dt, ctx) {
    let inside = false;
    const hit = ctx.shipHitbox;
    if (hit) {
      hit.updateWorldMatrix(true, false);
      _local.copy(this.group.position);
      hit.worldToLocal(_local);
      const h = ctx.shipHalf;
      const dx = Math.max(Math.abs(_local.x) - h.x, 0);
      const dy = Math.max(Math.abs(_local.y) - h.y, 0);
      const dz = Math.max(Math.abs(_local.z) - h.z, 0);
      inside = dx * dx + dy * dy + dz * dz <= this.detectionRadius * this.detectionRadius;
    }

    if (inside && !this.seesPlayer) this.flash = 1;
    this.seesPlayer = inside;
    if (this.flash > 0) this.flash = Math.max(0, this.flash - dt / FLASH_SECONDS);
    this.applyFlash();
  }

  /** Start chasing the player. */
  startChase(shipPosition) {
    this.chaseState = 'chasing';
    this.lostTimer = 0;
    if (this.flock) {
      if (this.flock.enemies) this.flock.enemies = this.flock.enemies.filter((e) => e !== this);
      this.flock = null;
    }
    this.flockOrbit = null;
    this.mode = 'chase';
    this.velocity.set(0, 0, 0);
    if (shipPosition) {
      this.returnTarget = shipPosition.clone();
    }
  }

  /** Stop chasing and, for drones and soldiers, head back to a flock. */
  giveUpChase(ctx) {
    this.chaseState = 'none';
    this.lostTimer = 0;
    if (this.type === 'mine') {
      this.mode = 'free';
      this.velocity.set(0, 0, 0);
      return;
    }
    const anchor = this.findNearestFlockAnchor(ctx);
    if (anchor) this.returnTarget = anchor;
    this.mode = 'returning';
    this.velocity.set(0, 0, 0);
  }

  /** Move toward the player following this type's rules. */
  updateChase(dt, ctx, shipPos) {
    const g = this.group;
    const dist = g.position.distanceTo(shipPos);
    /* The live shield stops every incoming enemy at its surface. */
    const shieldActive = Boolean(ctx.shieldActive) && ctx.shieldRadius > 0;
    const shieldStop = shieldActive ? ctx.shieldRadius + this.bodyRadius : 0;

    if (this.type === 'mine') {
      /* Mines explode on the shield surface (or at 10 m when it is down). */
      const trigger = shieldActive ? shieldStop : 10;
      if (dist <= trigger) {
        this.dead = true;
        this.explosionPosition = g.position.clone();
        this.mode = 'dead';
        ctx.onHitPlayer?.();
        return;
      }
      const dir = _next.copy(shipPos).sub(g.position);
      if (dir.lengthSq() < 1e-6) return;
      dir.normalize();
      const next = g.position.clone().addScaledVector(dir, this.chaseSpeed * dt);
      if (shieldActive && next.distanceTo(shipPos) < shieldStop) return;
      if (ctx.canOccupy(next, this.bodyRadius)) g.position.copy(next);
      return;
    }
    if (this.type === 'drone') {
      if (shieldActive && dist <= shieldStop) return;
      const hitDist = (ctx.shipRadius || 0) + this.bodyRadius + 4;
      if (!shieldActive && dist <= hitDist) {
        this.dead = true;
        this.explosionPosition = g.position.clone();
        this.mode = 'dead';
        return;
      }
      const dir = _next.copy(shipPos).sub(g.position);
      if (dir.lengthSq() < 1e-6) return;
      dir.normalize();
      const next = g.position.clone().addScaledVector(dir, this.chaseSpeed * dt);
      if (shieldActive && next.distanceTo(shipPos) < shieldStop) return;
      if (ctx.canOccupy(next, this.bodyRadius)) g.position.copy(next);
      return;
    }
    /* soldier */
    if (shieldActive && dist <= shieldStop) return;
    if (dist > 20) {
      const dir = _next.copy(shipPos).sub(g.position);
      if (dir.lengthSq() < 1e-6) return;
      dir.normalize();
      const next = g.position.clone().addScaledVector(dir, this.chaseSpeed * dt);
      if (shieldActive && next.distanceTo(shipPos) < shieldStop) return;
      if (ctx.canOccupy(next, this.bodyRadius)) g.position.copy(next);
    }
  }

  /** Move back toward the nearest flock anchor. */
  updateReturn(dt, ctx) {
    if (!this.returnTarget) {
      this.mode = 'free';
      this.chaseState = 'none';
      return;
    }
    const dist = this.group.position.distanceTo(this.returnTarget);
    if (dist <= 6) {
      this.mode = 'free';
      this.velocity.set(0, 0, 0);
      this.chaseState = 'none';
      return;
    }
    const dir = _next.copy(this.returnTarget).sub(this.group.position);
    if (dir.lengthSq() < 1e-6) return;
    dir.normalize();
    const next = this.group.position.clone().addScaledVector(dir, this.chaseSpeed * dt);
    if (ctx.canOccupy(next, this.bodyRadius)) this.group.position.copy(next);
  }

  /** Find the nearest flock anchor position. */
  findNearestFlockAnchor(ctx) {
    const flocks = ctx?.enemyFlocks || [];
    let best = null;
    let bestDist = Infinity;
    for (const flock of flocks) {
      const pos = flock?.anchor?.group?.position;
      if (!pos) continue;
      const d = pos.distanceTo(this.group.position);
      if (d < bestDist) {
        bestDist = d;
        best = pos.clone();
      }
    }
    return best;
  }

  /** Blend the body colour and glow toward red while the flash lasts. */
  applyFlash() {
    const lit = this.flash > 0;
    if (!lit && !this._lit) return;
    const k = Math.min(1, this.flash * 1.15);
    for (const part of this.parts) {
      if (part.material.color && part.baseColor) {
        part.material.color.copy(part.baseColor).lerp(_redColor, k);
      }
      if (part.material.emissive && part.baseEmissive) {
        part.material.emissive.copy(part.baseEmissive).lerp(_redEmissive, k);
      }
    }
    this._lit = lit;
  }

  dispose() {
    this.group.removeFromParent();
    /* Model geometries belong to the shared templates; only primitive
       geometries are owned by one enemy. Materials are always per enemy. */
    this.geometry?.dispose();
    for (const part of this.parts) part.material.dispose();
    this.parts = [];
    this.glowMaterial.dispose();
    this.detectionZone.geometry.dispose();
  }
}

/* ---------------------------------------------------------------- *
 *  Enemy types
 * ---------------------------------------------------------------- */

export class Drone extends Enemy {
  constructor(random = Math.random, template = null) {
    super('drone', TYPE_DEFS.drone, random, template);
  }
}

export class Mine extends Enemy {
  constructor(random = Math.random, template = null) {
    super('mine', TYPE_DEFS.mine, random, template);
  }
}

export class Soldier extends Enemy {
  constructor(random = Math.random, template = null) {
    super('soldier', TYPE_DEFS.soldier, random, template);
  }
}

/** Build one random enemy type: 40% drones, 35% mines, 25% soldiers. */
export function createEnemy(random = Math.random, type = null) {
  if (type === 'drone') return new Drone(random);
  if (type === 'mine') return new Mine(random);
  if (type === 'soldier') return new Soldier(random);
  const roll = clamp01(random());
  if (roll < 0.4) return new Drone(random);
  if (roll < 0.75) return new Mine(random);
  return new Soldier(random);
}
