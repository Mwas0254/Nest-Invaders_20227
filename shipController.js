/**
 * ShipController — arcade flight over the ship's invisible body.
 *
 * The hitbox is the physical body: thrust is applied to it and the visible hull
 * hangs off it as a child, so the ship follows every move for free. Thrust is
 * measured in the camera's own frame, so W always pushes the ship away from the
 * viewer. The ship drifts on unless damped, and the camera is locked to it: the
 * camera is translated by the ship's own displacement each frame, so the orbit
 * distance the player picked with the mouse is preserved while the ship flies.
 *
 * Engine exhaust: every `ship-engine` node on the hull gets a blue tear-drop
 * flame (open-ended tapered cylinder, wide end opaque, tapered tip clear). The
 * flame grows from the engine when the ship moves forward and grows longer
 * while the forward boost is held.
 */

import * as THREE from 'three';

const THRUST_KEYS = new Set(['w', 'a', 's', 'd']);

/* All ships fly at double speed: thrust and boost both scale by this factor. */
const SHIP_SPEED_SCALE = 2;

/* Space boost: held down, it pushes along the travel direction until the bar
   is empty, then the bar refills over time. */
const BOOST_SPEED = 110;          // m/s added along the travel direction
const BOOST_RESPONSE = 10;        // how fast the boost velocity reaches target
const BOOST_DECAY = 0.92;         // boost speed kept per 1/60 s when released
const BOOST_DRAIN_SECONDS = 1.6;  // s of held boost to empty a full bar
const BOOST_REFILL_SECONDS = 6;   // s to refill an empty bar
const BOOST_PROBE_LENGTH = 3;     // m path probe against walls before boosting

/* Dev speed multiplier limits: thrust and boost scale by the same factor. */
const SPEED_MULTIPLIER_MIN = 0.1;
const SPEED_MULTIPLIER_MAX = 5;
const clampSpeedMultiplier = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(SPEED_MULTIPLIER_MAX, Math.max(SPEED_MULTIPLIER_MIN, n));
};

/* Shared exhaust geometry: wide bottom (y = -0.5), tapered top (y = +0.5). */
const exhaustGeometry = new THREE.CylinderGeometry(0.05, 1, 1, 16, 1, true);

/** Emissive blue flame material with an alpha gradient along the flame. */
function createExhaustMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(0x3fa9ff) },
      uOpacity: { value: 0 },
      uBoost: { value: 0 },
    },
    vertexShader: `
      varying float vT;
      void main() {
        vT = position.y + 0.5;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uBoost;
      varying float vT;
      void main() {
        float t = clamp(vT, 0.0, 1.0);
        float fade = pow(1.0 - t, 1.6);
        vec3 col = mix(uColor, vec3(0.78, 0.94, 1.0), 0.35 * (1.0 - t));
        col *= 1.5 + uBoost * 1.5;
        gl_FragColor = vec4(col, fade * uOpacity);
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

export class ShipController {
  constructor({
    shipGroup,
    shipMesh,
    camera,
    controls,
    domElement,
    forwardAxis = new THREE.Vector3(1, 0, 0),
    rollAxis = 'z',
    acceleration = 80.0,
    damping = 0.96,
    turnSpeed = 3.5,
    bankAngle = 0.4,
    speedMultiplier = 1,
    framingLateral = 0,
    resolveMove = null,
    resolveCamera = null,
  }) {
    this.shipGroup = shipGroup;
    this.shipMesh = shipMesh;
    this.camera = camera;
    this.controls = controls;
    this.framingLateral = framingLateral;
    this.resolveMove = resolveMove;
    this.resolveCamera = resolveCamera;
    this.domElement = domElement;

    this.forwardAxis = forwardAxis.clone().normalize();
    this.rollAxis = rollAxis;

    /* Everything that moves the ship lives in one state object. */
    this.state = {
      velocity: new THREE.Vector3(),
      acceleration: acceleration * SHIP_SPEED_SCALE,
      damping,
      turnSpeed,
      bankAngle,
      speedMultiplier: clampSpeedMultiplier(speedMultiplier),
      currentBank: 0,
      boostVelocity: new THREE.Vector3(),
      boostCharge: 1,
      boostActive: 0,
      boostDepleted: false,
    };

    /* Key states, normalised to lowercase. */
    this.keys = new Set();
    this.mobileKeys = new Set();
    this._boostHeld = false;

    this.enabled = true;
    /* Set while a camera ease drives the camera; the pilot then leaves
       OrbitControls.update() to that ease. */
    this.orbitOverride = false;
    this.previousPos = shipGroup.position.clone();

    this._forward = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._thrust = new THREE.Vector3();
    this._move = new THREE.Vector3();
    this._step = new THREE.Vector3();
    this._targetQuat = new THREE.Quaternion();
    this._boostDir = new THREE.Vector3();
    this._boostTarget = new THREE.Vector3();
    this._boostProbe = new THREE.Vector3();
    this._boostVelSaved = new THREE.Vector3();
    this._boostVelSaved2 = new THREE.Vector3();
    this._exhaustDir = new THREE.Vector3();
    this._exhaustFactor = 0;
    this.exhaust = [];
    this.exhaustBuilt = false;
    this.exhaustBaseLength = 1;

    /* ---- input handlers ---- */

    this._onKeyDown = (event) => {
      if (!this.enabled) return;
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      const key = String(event.key || '').toLowerCase();
      if (key === ' ' || key === 'spacebar') {
        event.preventDefault();
        if (!event.repeat) this.tryBoost();
        return;
      }
      if (!THRUST_KEYS.has(key)) return;
      this.keys.add(key);
    };

    this._onKeyUp = (event) => {
      const key = String(event.key || '').toLowerCase();
      if (key === ' ' || key === 'spacebar') this._boostHeld = false;
      this.keys.delete(key);
    };

    this._onBlur = () => {
      this.keys.clear();
      this.mobileKeys.clear();
      this._boostHeld = false;
    };

    /* Middle-click is the orbit button; stop the browser's auto-scroll. */
    this._blockMiddle = (event) => {
      if (event.button === 1) event.preventDefault();
    };
  }

  /** True if a thrust key is held by keyboard or mobile joystick. */
  hasKey(key) {
    return this.keys.has(key) || this.mobileKeys.has(key);
  }

  attach() {
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    this.domElement.addEventListener('auxclick', this._blockMiddle);
    this.domElement.addEventListener('pointerdown', this._blockMiddle);
    this.domElement.addEventListener('mousedown', this._blockMiddle);
    this.buildExhaust();
    return this;
  }

  detach() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    this.domElement.removeEventListener('auxclick', this._blockMiddle);
    this.domElement.removeEventListener('pointerdown', this._blockMiddle);
    this.domElement.removeEventListener('mousedown', this._blockMiddle);
    this.keys.clear();
    this.mobileKeys.clear();
    this._boostHeld = false;
    this.disposeExhaust();
  }

  /** Find every engine on the hull and give each one an exhaust flame. */
  buildExhaust() {
    if (this.exhaustBuilt || !this.shipMesh) return;
    this.exhaustBuilt = true;
    const engines = [];
    this.shipMesh.traverse((node) => {
      if (node.name === 'ship-engine') engines.push(node);
    });
    if (!engines.length) return;

    this.shipGroup.updateMatrixWorld(true);
    const bounds = new THREE.Box3().setFromObject(this.shipMesh);
    const sphere = bounds.getBoundingSphere(new THREE.Sphere());
    const hullRadius = Math.max(1, sphere.radius || 1);
    const width = Math.max(0.05, hullRadius * 0.12);
    this.exhaustBaseLength = hullRadius * 0.9;

    /* Local backward direction of the ship group. */
    const backLocal = this.forwardAxis.clone().multiplyScalar(-1).normalize();
    const quat = new THREE.Quaternion().setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      backLocal,
    );

    for (const engine of engines) {
      const worldPos = engine.getWorldPosition(new THREE.Vector3());
      const localPos = this.shipGroup.worldToLocal(worldPos.clone());
      const material = createExhaustMaterial();
      const mesh = new THREE.Mesh(exhaustGeometry, material);
      mesh.name = 'engine-exhaust';
      mesh.quaternion.copy(quat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 6;
      this.shipGroup.add(mesh);
      this.exhaust.push({ mesh, material, localPos, width });
    }
  }

  disposeExhaust() {
    for (const ex of this.exhaust) {
      ex.mesh.removeFromParent();
      ex.material.dispose();
    }
    this.exhaust = [];
    this.exhaustBuilt = false;
  }

  /** Set the dev speed multiplier (clamped to 0.1–5). Returns the new value. */
  setSpeedMultiplier(value) {
    this.state.speedMultiplier = clampSpeedMultiplier(value);
    return this.state.speedMultiplier;
  }

  /**
   * Space pressed: start the continuous boost. It keeps firing while the key
   * is held, until the bar is empty or the key is released.
   */
  tryBoost() {
    if (!this.enabled) return;
    const s = this.state;
    if (s.boostDepleted || s.boostCharge <= 0) return;
    this._boostHeld = true;
  }

  /** Mobile boost button helpers. */
  startBoost() { this.tryBoost(); }
  stopBoost() { this._boostHeld = false; }

  /** Direction the held keys push the ship in, in the camera's frame. */
  thrustDirection(target = this._thrust) {
    this.camera.getWorldDirection(this._forward);
    this._right.crossVectors(this._forward, this.camera.up).normalize();

    target.set(0, 0, 0);
    if (this.hasKey('w')) target.add(this._forward);
    if (this.hasKey('s')) target.sub(this._forward);
    if (this.hasKey('d')) target.add(this._right);
    if (this.hasKey('a')) target.sub(this._right);

    if (target.lengthSq() > 0) target.normalize();
    return target;
  }

  /** Update each engine flame: hidden when parked, long when boosting. */
  updateExhaust(dt, boostingForward) {
    if (!this.exhaust.length) return;
    const bs = this.state;
    this._exhaustDir.copy(this.forwardAxis).applyQuaternion(this.shipGroup.quaternion).normalize();
    const forwardSpeed = bs.velocity.dot(this._exhaustDir);
    const reference = Math.max(1e-3, 12 * bs.speedMultiplier);

    let factor = Math.max(0, Math.min(1, forwardSpeed / reference));
    if (this.hasKey('w')) factor = Math.max(factor, 0.35);
    if (boostingForward) factor = Math.max(factor, 1) + 0.9;

    this._exhaustFactor += (factor - this._exhaustFactor) * (1 - Math.exp(-8 * dt));
    const f = this._exhaustFactor;

    for (const ex of this.exhaust) {
      if (f < 0.02) {
        ex.mesh.visible = false;
        continue;
      }
      const length = this.exhaustBaseLength * f;
      ex.mesh.visible = true;
      ex.mesh.scale.set(ex.width, length, ex.width);
      /* Wide end sits at the engine; tapered tip trails behind the hull. */
      ex.mesh.position.copy(ex.localPos).addScaledVector(this.forwardAxis, -length / 2);
      ex.material.uniforms.uOpacity.value = Math.min(1, f * 1.4);
      ex.material.uniforms.uBoost.value = boostingForward ? 1 : 0;
    }
  }

  update(dt) {
    if (!this.enabled) return;

    const delta = Math.min(dt, 0.05);
    const bs = this.state;
    const { velocity } = bs;

    /* ---- camera-relative WASD thrust ---- */
    const forward = this._forward;
    this.camera.getWorldDirection(forward);
    const right = this._right.crossVectors(forward, this.camera.up).normalize();

    /* ---- continuous boost while space is held ---- */
    let boosting = false;
    if (this._boostHeld && !bs.boostDepleted && bs.boostCharge > 0) {
      const dir = this._boostDir;
      if (velocity.lengthSq() > 0.25) dir.copy(velocity).normalize();
      else dir.copy(this.forwardAxis).applyQuaternion(this.shipGroup.quaternion).normalize();

      let blocked = false;
      if (this.resolveMove) {
        const probe = this._boostProbe.copy(dir).multiplyScalar(BOOST_PROBE_LENGTH);
        this._boostVelSaved.copy(velocity);
        this._boostVelSaved2.copy(bs.boostVelocity);
        this.resolveMove(probe, right, this);
        velocity.copy(this._boostVelSaved);
        bs.boostVelocity.copy(this._boostVelSaved2);
        if (probe.length() < BOOST_PROBE_LENGTH * 0.95) blocked = true;
      }

      if (!blocked) {
        boosting = true;
        bs.boostCharge = Math.max(0, bs.boostCharge - delta / BOOST_DRAIN_SECONDS);
        const targetSpeed = BOOST_SPEED * bs.speedMultiplier;
        this._boostTarget.copy(dir).multiplyScalar(targetSpeed);
        bs.boostVelocity.lerp(this._boostTarget, 1 - Math.exp(-BOOST_RESPONSE * delta));
        if (bs.boostCharge <= 0) {
          bs.boostDepleted = true;
          this._boostHeld = false;
          bs.boostVelocity.set(0, 0, 0);
          boosting = false;
        }
      }
    }
    bs.boostActive = boosting ? 1 : 0;

    if (!boosting) {
      if (bs.boostDepleted || bs.boostCharge < 1) {
        bs.boostCharge = Math.min(1, bs.boostCharge + delta / BOOST_REFILL_SECONDS);
      }
      if (bs.boostCharge >= 1) bs.boostDepleted = false;
    }

    const thrust = this._thrust.set(0, 0, 0);
    if (this.hasKey('w')) thrust.add(forward);
    if (this.hasKey('s')) thrust.sub(forward);
    if (this.hasKey('d')) thrust.add(right);
    if (this.hasKey('a')) thrust.sub(right);

    const thrusting = thrust.lengthSq() > 0;

    if (thrusting) {
      thrust.normalize();
      velocity.addScaledVector(
        thrust,
        this.state.acceleration * this.state.speedMultiplier * delta,
      );
    }

    /* ---- drift + boost, then arcade drag (frame-rate independent) ---- */
    this._step.copy(velocity).add(bs.boostVelocity).multiplyScalar(delta);
    /* Wall rules may shorten or cancel this step (ship clearance, camera). */
    if (this.resolveMove) this.resolveMove(this._step, right, this);
    this.shipGroup.position.add(this._step);
    velocity.multiplyScalar(Math.pow(this.state.damping, delta * 60));
    if (!boosting) bs.boostVelocity.multiplyScalar(Math.pow(BOOST_DECAY, delta * 60));

    /* ---- orientation: only while under thrust, so a parked ship is free to
       inspect from any orbit angle ---- */
    if (thrusting) {
      this._targetQuat.setFromUnitVectors(this.forwardAxis, forward);
      this.shipGroup.quaternion.slerp(
        this._targetQuat,
        1 - Math.exp(-this.state.turnSpeed * delta),
      );
    }

    /* ---- banking while strafing, easing back to level ---- */
    const strafe = (this.hasKey('d') ? 1 : 0) - (this.hasKey('a') ? 1 : 0);
    const targetBank = thrusting ? strafe * this.state.bankAngle : 0;
    this.state.currentBank +=
      (targetBank - this.state.currentBank) * (1 - Math.exp(-this.state.turnSpeed * delta));
    this.shipMesh.rotation[this.rollAxis] = this.state.currentBank;

    /* ---- engine exhaust ---- */
    this._exhaustDir.copy(this.forwardAxis).applyQuaternion(this.shipGroup.quaternion).normalize();
    const boostingForward = boosting && bs.boostVelocity.dot(this._exhaustDir) > 0;
    this.updateExhaust(delta, boostingForward);

    /* ---- camera follow lock: carry the camera along with the ship ---- */
    this._move.subVectors(this.shipGroup.position, this.previousPos);
    this.camera.position.add(this._move);
    /* Target stays shifted right of the hull, so the ship sits left of the
       reticle while the view direction stays parallel to the ship's course. */
    this.controls.target
      .copy(this.shipGroup.position)
      .addScaledVector(right, this.framingLateral);
    if (!this.orbitOverride) this.controls.update();
    if (this.resolveCamera) this.resolveCamera(this);
    this.previousPos.copy(this.shipGroup.position);
  }
}
