/**
 * ShipController — arcade flight over the ship's invisible body.
 *
 * The hitbox is the physical body: thrust is applied to it and the visible hull
 * hangs off it as a child, so the ship follows every move for free. Thrust is
 * measured in the camera's own frame, so W always pushes the ship away from the
 * viewer. The ship drifts on unless damped, and the camera is locked to it: the
 * camera is translated by the ship's own displacement each frame, so the orbit
 * distance the player picked with the middle mouse button is preserved while
 * the ship flies.
 */

import * as THREE from 'three';

const THRUST_KEYS = new Set(['w', 'a', 's', 'd']);

export class ShipController {
  constructor({
    shipGroup,
    shipMesh,
    camera,
    controls,
    domElement,
    forwardAxis = new THREE.Vector3(1, 0, 0),
    rollAxis = 'z',
    acceleration = 40.0,
    damping = 0.96,
    turnSpeed = 3.5,
    bankAngle = 0.4,
  }) {
    this.shipGroup = shipGroup;
    this.shipMesh = shipMesh;
    this.camera = camera;
    this.controls = controls;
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
      currentBank: 0,
    };

    /* Key states, normalised to lowercase. */
    this.keys = new Set();

    this.enabled = true;
    this.previousPos = shipGroup.position.clone();

    this._forward = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._thrust = new THREE.Vector3();
    this._move = new THREE.Vector3();
    this._targetQuat = new THREE.Quaternion();

    /* ---- input handlers ---- */

    this._onKeyDown = (event) => {
      if (!this.enabled) return;
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      const key = String(event.key || '').toLowerCase();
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
    const { velocity } = this.state;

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
      velocity.addScaledVector(thrust, this.state.acceleration * delta);
    }

    /* ---- drift, then arcade drag (frame-rate independent) ---- */
    this.shipGroup.position.addScaledVector(velocity, delta);
    velocity.multiplyScalar(Math.pow(this.state.damping, delta * 60));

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
    this.controls.target.copy(this.shipGroup.position);
    this.controls.update();
    this.previousPos.copy(this.shipGroup.position);
  }
}
