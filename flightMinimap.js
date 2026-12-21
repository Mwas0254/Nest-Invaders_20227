/**
 * Module: joint minimap
 * ------------------------------------------------------------------
 * The saved-route minimap card: a small viewport holding the locked joint
 * chunk — the chosen path and the hive structure around it — floating and
 * turning in the corner. It is the same card the ship selection yard shows
 * under "joint saved", reused in the flight stage and the in-game HUD.
 *
 * It owns its own renderer, scene and camera, draws only the geometry it is
 * handed (never the record's mesh itself), and is driven with `show`, `hide`,
 * `update`, `resize` and `dispose`.
 */

import * as THREE from 'three';

const PATH_BLUE = new THREE.Color(0x2f7bff);
const PATH_RED = new THREE.Color(0xff3b30);
const SHIP_GREEN = 0x3dff92;
const clamp01 = (n) => Math.min(1, Math.max(0, n));

export function createJointMinimap({ canvas, card, nameEl } = {}) {
  if (!canvas) return null;

  const mini = {
    renderer: null,
    scene: null,
    camera: null,
    group: null,
    glow: null,
    markers: [],
    shipDot: null,
    visible: false,
    hover: false,
  };

  function init() {
    if (mini.renderer) return;

    const miniRenderer = new THREE.WebGLRenderer({
      canvas,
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
  function clear() {
    if (!mini.group) return;
    for (const child of mini.group.children) {
      child.traverse((node) => {
        if (node.userData.ownGeometry) node.geometry?.dispose();
        node.material?.dispose();
      });
    }
    mini.group.clear();
    mini.glow = null;
    mini.markers = [];
    mini.shipDot = null;
  }

  /** Show a copy of the locked joint mesh with its chosen route, in the card. */
  function show(joint) {
    if (!joint) return;

    const geometry = joint.copy ? joint.copy.geometry : joint.geometry;
    if (!geometry) return;

    init();
    clear();
    mini.group.rotation.set(0, 0, 0);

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
    if (joint.entry && joint.heart) paintGradient(shell, joint.entry, joint.heart);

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
    if (joint.entry && joint.heart) paintGradient(threadGeometry, joint.entry, joint.heart);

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
      if (!at) return;
      const marker = miniMarker(color, radius * 0.085);
      marker.position.set(at.x, at.y, at.z).add(centered);
      mini.group.add(marker);
      mini.markers.push(marker);
    });

    /* The player's hull in the level: a green dot that tracks its position. */
    const shipDot = miniMarker(SHIP_GREEN, radius * 0.09);
    shipDot.visible = false;
    mini.group.add(shipDot);
    mini.shipDot = shipDot;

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

    if (nameEl) nameEl.textContent = joint.hive ?? '—';
    if (card) card.hidden = false;
    mini.visible = true;
    document.body.classList.add('joint-preview-open');
    resize();
    update(performance.now(), 0);
  }

  /** Put the green ship dot at a point in the minimap's own mesh space. */
  function setShip(position) {
    if (!mini.shipDot) return;
    if (!position) {
      mini.shipDot.visible = false;
      return;
    }
    mini.shipDot.position.set(position.x, position.y, position.z);
    mini.shipDot.visible = true;
  }

  function hide() {
    if (!mini.visible) return;
    mini.visible = false;
    mini.hover = false;
    if (card) card.hidden = true;
    document.body.classList.remove('joint-preview-open');
  }

  function resize() {
    if (!mini.renderer) return;
    const w = canvas.clientWidth || 178;
    const h = canvas.clientHeight || w;
    mini.renderer.setSize(w, h, false);
    mini.camera.aspect = w / h;
    mini.camera.updateProjectionMatrix();
  }

  function update(now, dt) {
    if (!mini.visible || !mini.renderer || !mini.glow) return;

    mini.group.rotation.y += (mini.hover ? 0.95 : 0.5) * (dt || 0);

    const breathe = Math.sin((now || 0) * 0.0021);
    mini.glow.material.opacity = (mini.hover ? 0.58 : 0.32) + breathe * (mini.hover ? 0.16 : 0.09);
    mini.glow.scale.setScalar(1 + breathe * 0.006);

    mini.group.updateMatrixWorld(true);
    mini.markers.forEach((marker, i) => {
      const pulse = Math.sin((now || 0) * 0.0032 + i * 2.2);
      marker.scale.setScalar(1 + pulse * 0.14);
      marker.userData.halo.material.opacity =
        (mini.hover ? 0.4 : 0.22) + pulse * 0.08;
      marker.userData.ring.lookAt(mini.camera.position);
    });
    if (mini.shipDot?.visible) {
      const pulse = Math.sin((now || 0) * 0.0032);
      mini.shipDot.scale.setScalar(1 + pulse * 0.14);
      mini.shipDot.userData.halo.material.opacity = 0.26 + pulse * 0.08;
      mini.shipDot.userData.ring.lookAt(mini.camera.position);
    }

    mini.renderer.render(mini.scene, mini.camera);
  }

  function dispose() {
    clear();
    mini.renderer?.dispose();
    mini.renderer = null;
  }

  if (card) {
    card.addEventListener('pointerenter', () => { mini.hover = true; });
    card.addEventListener('pointerleave', () => { mini.hover = false; });
  }

  return { show, hide, setShip, update, resize, dispose };
}
