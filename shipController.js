/**
 * ShipController — arcade flight over the ship's invisible body.
 *
 * The hitbox is the physical body: thrust is applied to it and the visible hull
 * hangs off it as a child, so the ship follows every move for free. Thrust is
 * measured in the camera's own frame, so W always pushes the ship away from the
 * viewer. The ship drifts on unless damped, and the camera is locked to it: the
 * camera is translated by the ship's own displacement each frame, so the orbit
 * distance the player picked with the mouse is preserved while the ship flies.
 */

import * as THREE from 'three';

const THRUST_KEYS = new Set(['w', 'a', 's', 'd']);

/* Space boost: a quick push along the direction of travel that fades fast. */
const BOOST_SPEED = 55;          // m/s added along the travel direction
const BOOST_DECAY = 0.92;        // boost speed kept per 1/60 s
const BOOST_DURATION = 0.35;     // s the bars drains after one press
const BOOST_DRAIN_SECONDS = 0.8; // s of boost to empty a full bar
const BOOST_REFILL_SECONDS = 6;  // s to refill an empty bar
const BOOST_PROBE_LENGTH = 3;    // m path probe against walls before boosting

/* Dev speed multiplier limits: thrust and boost scale by the same factor. */
const SPEED_MULTIPLIER_MIN = 0.1;
const SPEED_MULTIPLIER_MAX = 5;
const clampSpeedMultiplier = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 1;
  return Math.min(SPEED_MULTIPLIER_MAX, Math.max(SPEED_MULTIPLIER_MIN, n));
};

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
      acceleration,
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

    this.enabled = true;
    this.previousPos = shipGroup.position.clone();

    this._forward = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._thrust = new THREE.Vector3();
    this._move = new THREE.Vector3();
    this._step = new THREE.Vector3();
    this._targetQuat = new THREE.Quaternion();
    this._boostDir = new THREE.Vector3();
    this._boostProbe = new THREE.Vector3();
    this._boostVelSaved = new THREE.Vector3();
    this._boostVelSaved2 = new THREE.Vector3();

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
      this.keys.delete(String(event.key || '').toLowerCase());
    };

    this._onBlur = () => {
      this.keys.clear();
    };

    /* Middle-click is the orbit button; stop the browser's auto-scroll. */
    this._blockMiddle = (event) => {
      if (event.button === 1) event.preventDefault();
    };
  }

  attach() {
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    this.domElement.addEventListener('auxclick', this._blockMiddle);
    this.domElement.addEventListener('pointerdown', this._blockMiddle);
    this.domElement.addEventListener('mousedown', this._blockMiddle);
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
  }

  /** Set the dev speed multiplier (clamped to 0.1–5). Returns the new value. */
  setSpeedMultiplier(value) {
    this.state.speedMultiplier = clampSpeedMultiplier(value);
    return this.state.speedMultiplier;
  }

  /**
   * Space pressed: push the ship along its direction of travel if the bar has
   * charge and the path ahead is clear of walls.
   */
  tryBoost() {
    if (!this.enabled) return;
    const s = this.state;
    if (s.boostDepleted || s.boostCharge <= 0) return;

    /* Direction of travel: current velocity, or the nose when parked. */
    const dir = this._boostDir;
    if (s.velocity.lengthSq() > 0.25) dir.copy(s.velocity).normalize();
    else dir.copy(this.forwardAxis).applyQuaternion(this.shipGroup.quaternion).normalize();

    /* Only boost where the path is allowed: test the same wall rules. */
    if (this.resolveMove) {
      this.camera.getWorldDirection(this._forward);
      const right = this._right.crossVectors(this._forward, this.camera.up).normalize();
      const probe = this._boostProbe.copy(dir).multiplyScalar(BOOST_PROBE_LENGTH);
      this._boostVelSaved.copy(s.velocity);
      this._boostVelSaved2.copy(s.boostVelocity);
      this.resolveMove(probe, right, this);
      s.velocity.copy(this._boostVelSaved);
      s.boostVelocity.copy(this._boostVelSaved2);
      if (probe.length() < BOOST_PROBE_LENGTH * 0.95) return;
    }

    s.boostVelocity.addScaledVector(dir, BOOST_SPEED * s.speedMultiplier);
    s.boostActive = BOOST_DURATION;
  }

  /** Direction the held keys push the ship in, in the camera's frame. */
  thrustDirection(target = this._thrust) {
    this.camera.getWorldDirection(this._forward);
    this._right.crossVectors(this._forward, this.camera.up).normalize();

    target.set(0, 0, 0);
    if (this.keys.has('w')) target.add(this._forward);
    if (this.keys.has('s')) target.sub(this._forward);
    if (this.keys.has('d')) target.add(this._right);
    if (this.keys.has('a')) target.sub(this._right);

    if (target.lengthSq() > 0) target.normalize();
    return target;
  }

  update(dt) {
    if (!this.enabled) return;

    const delta = Math.min(dt, 0.05);
    const bs = this.state;
    const { velocity } = bs;

    /* ---- boost bar: drain while boosting, refill only when empty ---- */
    if (bs.boostActive > 0) {
      bs.boostCharge = Math.max(0, bs.boostCharge - delta / BOOST_DRAIN_SECONDS);
      bs.boostActive = Math.max(0, bs.boostActive - delta);
      if (bs.boostCharge <= 0) {
        bs.boostActive = 0;
        bs.boostDepleted = true;
        bs.boostVelocity.set(0, 0, 0);
      }
    } else if (bs.boostDepleted) {
      bs.boostCharge = Math.min(1, bs.boostCharge + delta / BOOST_REFILL_SECONDS);
      if (bs.boostCharge >= 1) bs.boostDepleted = false;
    }

    /* ---- camera-relative WASD thrust ---- */
    const forward = this._forward;
    this.camera.getWorldDirection(forward);
    const right = this._right.crossVectors(forward, this.camera.up).normalize();

    const thrust = this._thrust.set(0, 0, 0);
    if (this.keys.has('w')) thrust.add(forward);
    if (this.keys.has('s')) thrust.sub(forward);
    if (this.keys.has('d')) thrust.add(right);
    if (this.keys.has('a')) thrust.sub(right);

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
    bs.boostVelocity.multiplyScalar(Math.pow(BOOST_DECAY, delta * 60));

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
    const strafe = (this.keys.has('d') ? 1 : 0) - (this.keys.has('a') ? 1 : 0);
    const targetBank = thrusting ? strafe * this.state.bankAngle : 0;
    this.state.currentBank +=
      (targetBank - this.state.currentBank) * (1 - Math.exp(-this.state.turnSpeed * delta));
    this.shipMesh.rotation[this.rollAxis] = this.state.currentBank;

    /* ---- camera follow lock: carry the camera along with the ship ---- */
    this._move.subVectors(this.shipGroup.position, this.previousPos);
    this.camera.position.add(this._move);
    /* Target stays shifted right of the hull, so the ship sits left of the
       reticle while the view direction stays parallel to the ship's course. */
    this.controls.target
      .copy(this.shipGroup.position)
      .addScaledVector(right, this.framingLateral);
    this.controls.update();
    if (this.resolveCamera) this.resolveCamera(this);
    this.previousPos.copy(this.shipGroup.position);
  }
}
