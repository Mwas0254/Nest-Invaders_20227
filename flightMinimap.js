/**
 * Module: flight minimap
 * ------------------------------------------------------------------
 * The flight screen's bottom-right corner: a small viewport holding a copy of
 * the saved joint mesh, floating and turning so the hive the player is about to
 * drop into stays in sight while they fly the hull.
 *
 * It owns its own renderer, scene and camera, draws only the geometry it is
 * handed (never the record's mesh itself), and is driven by the app shell with
 * `show`, `hide`, `update`, `resize` and `dispose`.
 */

import * as THREE from 'three';

export function createFlightMinimap({ canvas, card, nameEl } = {}) {
  if (!canvas) return null;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.2;

  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xa9c9ff, 0x080e18, 1.8));

  const sun = new THREE.DirectionalLight(0xffffff, 2.8);
  sun.position.set(3.4, 5.2, 4.2);
  scene.add(sun);

  const rim = new THREE.DirectionalLight(0x4f8cff, 2.4);
  rim.position.set(-4.2, -1.6, -3.4);
  scene.add(rim);

  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 4000);
  const group = new THREE.Group();
  scene.add(group);

  let radius = 1;
  let markers = [];
  let visible = false;

  /**
   * Drop the previous mesh. The body shares the record's geometry and never
   * owns it; only the glow and the marker beads are built here, and only those
   * are disposed.
   */
  function clear() {
    for (const child of group.children) {
      child.traverse((node) => {
        if (node.userData.ownGeometry) node.geometry?.dispose();
        if (node.userData.ownMaterial) node.material?.dispose();
      });
    }
    group.clear();
    markers = [];
  }

  /** A bead that reads against the hive's own silhouette in the small view. */
  function marker(color) {
    const bead = new THREE.Mesh(
      new THREE.SphereGeometry(radius * 0.08, 14, 10),
      new THREE.MeshBasicMaterial({ color, toneMapped: false, depthTest: false }),
    );
    bead.userData.ownGeometry = true;
    bead.userData.ownMaterial = true;
    bead.renderOrder = 6;
    return bead;
  }

  /** Show a copy of `mesh`, with the picked entry marked, floating in the card. */
  function show({ mesh, entryPoint, heartPoint, name } = {}) {
    const geometry = mesh?.geometry;
    if (!geometry) return;

    clear();
    group.rotation.set(0, 0, 0);
    group.position.set(0, 0, 0);

    if (!geometry.boundingSphere) geometry.computeBoundingSphere();
    const bounds = geometry.boundingSphere;
    radius = Math.max(1e-3, bounds.radius ?? 1);
    const centered = bounds.center.clone().negate();

    /* The saved mesh itself — same geometry, same baked vertex colours, so the
       corner shows the locked hive rather than a stand-in. */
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
    body.userData.ownMaterial = true;
    group.add(body);

    if (entryPoint) {
      const entry = marker(0x4f9dff);
      entry.position.set(entryPoint.x, entryPoint.y, entryPoint.z).add(centered);
      group.add(entry);
      markers.push(entry);
    }

    if (heartPoint) {
      const heart = marker(0xff4a38);
      heart.position.set(heartPoint.x, heartPoint.y, heartPoint.z).add(centered);
      group.add(heart);
      markers.push(heart);
    }

    const half = THREE.MathUtils.degToRad(camera.fov) / 2;
    const distance = (radius / Math.sin(half)) * 1.18;
    camera.near = Math.max(0.1, radius * 0.02);
    camera.far = radius * 12;
    camera.position.set(0.34, 0.42, 0.84).normalize().multiplyScalar(distance);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();

    if (nameEl) nameEl.textContent = name ?? '—';
    if (card) card.hidden = false;
    document.body.classList.add('minimap-open');

    visible = true;
    resize();
    update(performance.now(), 0);
  }

  function hide() {
    if (!visible) return;
    visible = false;
    if (card) card.hidden = true;
    document.body.classList.remove('minimap-open');
  }

  function resize() {
    if (!visible) return;
    const w = canvas.clientWidth || 178;
    const h = canvas.clientHeight || w;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  /** Turn the hive slowly and bob it, so it reads as floating in the corner. */
  function update(now, dt) {
    if (!visible) return;

    group.rotation.y += 0.42 * Math.max(0, dt);
    group.position.y = Math.sin((now || 0) * 0.0012) * radius * 0.028;

    group.updateMatrixWorld(true);
    markers.forEach((bead, i) => {
      bead.scale.setScalar(1 + Math.sin((now || 0) * 0.003 + i * 2.1) * 0.12);
    });

    renderer.render(scene, camera);
  }

  function dispose() {
    clear();
    renderer.dispose();
  }

  return { show, hide, update, resize, dispose };
}
