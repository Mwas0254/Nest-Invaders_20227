/**
 * Radar display — the small 3D scene in the bottom-left corner of the level HUD.
 *
 * It owns its own tiny WebGL renderer and scene:
 *   - a point at the centre stands for the ship;
 *   - a wireframe sphere around it marks the radar's maximum range;
 *   - a transparent green sphere pulses outward, in step with the ship's
 *     real radar in the level (same progress, same relative opacity);
 *   - each enemy the radar detects leaves a red dot at the enemy's position
 *     relative to the ship. Dots fade away slowly.
 */

import * as THREE from 'three';

const WIRE_COLOR = 0x4dffb2;
const PULSE_COLOR = 0x3dff92;
const DOT_COLOR = 0xff3b30;
const DOT_FADE_SECONDS = 9;
const PULSE_OPACITY = 0.42;
/* The tile is small and turns slowly: 20 frames per second is smooth enough. */
const FRAME_INTERVAL = 1 / 20;

export function createRadarDisplay({ container } = {}) {
  if (!container) return null;

  const canvas = document.createElement('canvas');
  canvas.className = 'radar-canvas';
  container.replaceChildren(canvas);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setClearColor(0x000000, 0);
  let sinceRender = FRAME_INTERVAL;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 50);
  camera.position.set(2.55, 1.8, 2.85);
  camera.lookAt(0, 0, 0);

  const world = new THREE.Group();
  world.name = 'radar-world';
  scene.add(world);

  /* Maximum-range wireframe sphere. */
  const wire = new THREE.Mesh(
    new THREE.SphereGeometry(1, 10, 6),
    new THREE.MeshBasicMaterial({
      color: WIRE_COLOR,
      wireframe: true,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    }),
  );
  world.add(wire);

  /* The ship: one point at the centre. */
  const point = new THREE.Mesh(
    new THREE.SphereGeometry(0.06, 12, 10),
    new THREE.MeshBasicMaterial({ color: 0xbdffd9 }),
  );
  world.add(point);

  /* The growing pulse, driven by the real radar's state. */
  const pulseMaterial = new THREE.MeshBasicMaterial({
    color: PULSE_COLOR,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const pulse = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), pulseMaterial);
  pulse.visible = false;
  world.add(pulse);

  /* Detected enemies: red dots that fade away. */
  const dotGeometry = new THREE.SphereGeometry(0.055, 10, 8);
  const contacts = [];

  function size() {
    const w = container.clientWidth || 128;
    const h = container.clientHeight || w;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  /** Add (or refresh) the red dot for one radar contact. */
  function addContact(contact) {
    if (!contact?.offset) return;
    const maxRange = contact.maxRadius > 0 ? contact.maxRadius : 1;
    const x = contact.offset.x / maxRange;
    const y = contact.offset.y / maxRange;
    const z = contact.offset.z / maxRange;
    const length = Math.hypot(x, y, z);
    const k = length > 1 ? 1 / length : 1;

    let entry = contacts.find((c) => c.id === contact.id);
    if (!entry) {
      const material = new THREE.MeshBasicMaterial({
        color: DOT_COLOR,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
      });
      const mesh = new THREE.Mesh(dotGeometry, material);
      world.add(mesh);
      entry = { id: contact.id, mesh, material, life: DOT_FADE_SECONDS };
      contacts.push(entry);
    }
    entry.mesh.position.set(x * k, y * k, z * k);
    entry.life = DOT_FADE_SECONDS;
  }

  /** Drop every contact dot. */
  function reset() {
    for (const entry of contacts) {
      entry.mesh.removeFromParent();
      entry.material.dispose();
    }
    contacts.length = 0;
  }

  /**
   * Advance the display. `dt` is 0 while the mission is paused.
   * `radar` is the level's radar state: { active, progress }.
   */
  function update(dt, radar) {
    if (dt > 0) world.rotation.y += dt * 0.22;

    const progress = radar?.active ? Math.max(0, Math.min(1, radar.progress)) : 0;
    const visible = progress > 0.001 && progress < 1;
    pulse.visible = visible;
    if (visible) {
      pulse.scale.setScalar(Math.max(1e-4, progress));
      pulseMaterial.opacity = PULSE_OPACITY * (1 - progress);
    }

    for (let i = contacts.length - 1; i >= 0; i--) {
      const entry = contacts[i];
      entry.life -= dt;
      if (entry.life <= 0) {
        entry.mesh.removeFromParent();
        entry.material.dispose();
        contacts.splice(i, 1);
        continue;
      }
      entry.material.opacity = 0.95 * Math.min(1, entry.life / DOT_FADE_SECONDS);
    }

    /* Draw at most every FRAME_INTERVAL; dt = 0 always draws (resize, reveal). */
    sinceRender += dt;
    if (dt === 0 || sinceRender >= FRAME_INTERVAL) {
      sinceRender = 0;
      renderer.render(scene, camera);
    }
  }

  size();

  return {
    addContact,
    reset,
    update,
    resize: size,
  };
}
