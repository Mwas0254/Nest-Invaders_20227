/**
 * The mother sphere — a textured, displaced globe.
 *
 * One equirectangular image does three jobs:
 *   · `map`            — the surface colour,
 *   · `displacementMap` — radial elevation, sampled on the GPU by the vertex
 *                         shader (so the sphere must be dense enough to read as
 *                         terrain rather than facets),
 *   · `bumpMap`        — a whisper of micro-relief between the displaced
 *                         vertices, since displacement alone does not perturb
 *                         the shading normals.
 *
 * Seams: the shipped textures are photographic surface close-ups (960×640), not
 * equirectangular panoramas, so their left and right edges do not match (measured
 * edge mismatch is 10–30× a normal column step). Wrapping them with plain
 * `RepeatWrapping` would tear a hard vertical line at u = 0 in both colour and
 * elevation. They are therefore tiled with `MirroredRepeatWrapping` on U, which
 * is continuous at every repeat boundary, and `ClampToEdge` on V so the poles
 * never repeat. `textureRepeat` (default 3) sets how many mirrored tiles go
 * around the globe, which also keeps a close-up photo from being smeared across
 * the whole circumference. A true 360° panorama can be used as-is by passing
 * `textureRepeat: 1`.
 *
 * Five textures ship with the game; `randomizeTexture()` rolls a fresh one for
 * every new mother sphere, which is what the hive generator calls on each
 * search. Textures are cached, so a roll costs no network round trip.
 */

import * as THREE from 'three';

/** The five mother textures, one is picked at random per generation. */
export const MOTHER_TEXTURE_URLS = [
  './textures/mother-01.jpg',
  './textures/mother-02.jpg',
  './textures/mother-03.jpg',
  './textures/mother-04.jpg',
  './textures/mother-05.jpg',
];

export const MOTHER_DEFAULTS = {
  radius: 50,
  /* Dense enough that a 2.5 km displacement over a 50 km sphere stays smooth. */
  widthSegments: 192,
  heightSegments: 192,
  /* Peak-to-trough elevation, and the offset that splits it around `radius`.
     Null means "derive from the radius" (5% of it, centred). */
  displacementScale: null,
  displacementBias: null,
  bumpScale: 0.05,
  roughness: 0.85,
  metalness: 0.1,
  opacity: 0.62,
  /* Mirrored tiles around the globe (see the seam note above). */
  textureRepeat: 3,
};

/** Parameters that may be passed straight to the constructor. */
const SHAPE_KEYS = [
  'radius',
  'widthSegments',
  'heightSegments',
  'displacementScale',
  'displacementBias',
  'bumpScale',
  'roughness',
  'metalness',
  'opacity',
  'textureRepeat',
];

/**
 * Per-URL texture cache. A texture may be shared by every MotherSphere that
 * shows it, so it is deliberately never disposed here.
 */
const textureCache = new Map();

/**
 * Load (once) a mother texture and configure it for an equirectangular wrap.
 * Resolves with the configured THREE.Texture.
 */
export function loadMotherTexture(url, anisotropy = 8) {
  const key = `${url}|${anisotropy}`;
  const cached = textureCache.get(key);
  if (cached) return cached;

  const promise = new Promise((resolve, reject) => {
    new THREE.TextureLoader().load(
      url,
      (texture) => {
        texture.colorSpace = THREE.SRGBColorSpace; // colour-accurate albedo
        texture.wrapS = THREE.MirroredRepeatWrapping; // continuous horizontal tiles
        texture.wrapT = THREE.ClampToEdgeWrapping; // poles never repeat
        texture.anisotropy = anisotropy; // grazing angles keep detail
        texture.needsUpdate = true;
        resolve(texture);
      },
      undefined,
      () => reject(new Error(`Mother texture failed to load: ${url}`)),
    );
  });

  /* A failed load is retried next time instead of being cached forever. */
  promise.catch(() => textureCache.delete(key));
  textureCache.set(key, promise);
  return promise;
}

export class MotherSphere {
  /**
   * @param {object} [options]
   * @param {number} [options.radius]
   * @param {string[]} [options.textureUrls]  candidate images for randomize()
   * @param {number} [options.anisotropy]     usually renderer max anisotropy
   * @param {boolean} [options.autoLoad]      pick a random texture immediately
   * @param {boolean} [options.lights]        add sun + fill light to the group
   * @param {object} [options.params]         overrides for MOTHER_DEFAULTS
   */
  constructor(options = {}) {
    const {
      radius = MOTHER_DEFAULTS.radius,
      textureUrls = MOTHER_TEXTURE_URLS,
      anisotropy = 8,
      autoLoad = true,
      lights = false,
      params = {},
    } = options;

    this.textureUrls = [...textureUrls];
    this.anisotropy = anisotropy;
    this.currentUrl = null;
    this.texture = null;
    this.shader = null;
    this.height = { weights: [1, 0, 0], gamma: 1, invert: false };
    this.token = 0;

    /* Surface parameters may be given directly or under `params`. */
    const inline = {};
    for (const key of SHAPE_KEYS) {
      if (options[key] !== undefined) inline[key] = options[key];
    }
    this.params = this.#resolveParams({ radius, ...inline, ...params });

    this.group = new THREE.Group();
    this.group.name = 'mother-sphere';

    this.material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: this.params.roughness,
      metalness: this.params.metalness,
      bumpScale: this.params.bumpScale,
      displacementScale: this.params.displacementScale,
      displacementBias: this.params.displacementBias,
      /* The hive lives inside this globe, so it is a tinted lens rather than a
         wall: lit shading still reads, the interior stays visible, and the
         render order keeps the near surface composited over the interior. */
      transparent: true,
      opacity: this.params.opacity,
      depthWrite: false,
    });
    this.material.onBeforeCompile = (shader) => this.#installHeightHook(shader);

    this.geometry = this.#buildGeometry();
    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'mother-surface';
    this.mesh.renderOrder = 10; // after the interior, so the shell covers it
    this.group.add(this.mesh);

    if (lights) this.#addLights();

    this.ready = autoLoad ? this.randomizeTexture({ avoid: null }) : Promise.resolve(null);
  }

  /* ---------------------------------------------------------------- *
   *  Textures
   * ---------------------------------------------------------------- */

  /** Load a specific image (URL or already-loaded THREE.Texture). */
  async setTexture(source) {
    const token = ++this.token;

    let texture;
    try {
      texture = source?.isTexture
        ? source
        : await loadMotherTexture(source, this.anisotropy);
    } catch (error) {
      console.warn(error.message);
      return null;
    }

    if (token !== this.token) return this.texture; // a newer roll won
    this.#applyTexture(texture, source?.isTexture ? null : source);
    return texture;
  }

  /** Roll one of the five textures, never repeating the one on screen. */
  randomizeTexture({ avoid = this.currentUrl } = {}) {
    const pool = this.textureUrls;
    if (!pool.length) return Promise.resolve(null);

    const choices = pool.filter((url) => url !== avoid);
    const pick = choices.length ? choices : pool;
    const url = pick[Math.floor(Math.random() * pick.length)];
    return this.setTexture(url);
  }

  #applyTexture(texture, url) {
    const repeat = this.params.textureRepeat;
    /* Configure the wrap on every apply: the cache shares textures between
       spheres, and a repeat change on one must not leave the aliases stale. */
    texture.wrapS = THREE.MirroredRepeatWrapping;
    texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.repeat.set(repeat, 1);
    texture.needsUpdate = true;

    this.texture = texture;
    this.currentUrl = url;
    this.material.map = texture;
    this.material.displacementMap = texture;
    this.material.bumpMap = texture;
    this.material.needsUpdate = true; // aliases may have just turned on
  }

  /* ---------------------------------------------------------------- *
   *  Parameters
   * ---------------------------------------------------------------- */

  #resolveParams(params) {
    const radius = params.radius ?? MOTHER_DEFAULTS.radius;
    const scale = params.displacementScale ?? radius * 0.05;
    return {
      radius,
      widthSegments: params.widthSegments ?? MOTHER_DEFAULTS.widthSegments,
      heightSegments: params.heightSegments ?? MOTHER_DEFAULTS.heightSegments,
      displacementScale: scale,
      displacementBias: params.displacementBias ?? -scale * 0.5,
      bumpScale: params.bumpScale ?? MOTHER_DEFAULTS.bumpScale,
      roughness: params.roughness ?? MOTHER_DEFAULTS.roughness,
      metalness: params.metalness ?? MOTHER_DEFAULTS.metalness,
      opacity: params.opacity ?? MOTHER_DEFAULTS.opacity,
      textureRepeat: params.textureRepeat ?? MOTHER_DEFAULTS.textureRepeat,
    };
  }

  /** Update surface parameters. Geometry is rebuilt only if shape changes. */
  setParams(partial = {}) {
    const shapeChanged =
      ('radius' in partial && partial.radius !== this.params.radius) ||
      ('widthSegments' in partial && partial.widthSegments !== this.params.widthSegments) ||
      ('heightSegments' in partial && partial.heightSegments !== this.params.heightSegments);

    const next = this.#resolveParams({ ...this.params, ...partial });
    /* A bare displacementScale change drags the bias with it unless given. */
    if ('displacementScale' in partial && !('displacementBias' in partial)) {
      next.displacementBias = -next.displacementScale * 0.5;
    }
    this.params = next;

    if (shapeChanged) {
      this.geometry.dispose();
      this.geometry = this.#buildGeometry();
      this.mesh.geometry = this.geometry;
    }
    if ('textureRepeat' in partial && this.texture) {
      this.texture.repeat.set(next.textureRepeat, 1);
      this.texture.needsUpdate = true;
    }

    this.material.roughness = next.roughness;
    this.material.metalness = next.metalness;
    this.material.bumpScale = next.bumpScale;
    this.material.displacementScale = next.displacementScale;
    this.material.displacementBias = next.displacementBias;
    this.material.opacity = next.opacity;
    this.material.needsUpdate = true;
    return this.params;
  }

  /* ---------------------------------------------------------------- *
   *  Optional colour-channel elevation
   * ---------------------------------------------------------------- */

  /**
   * Drive elevation from a custom RGB weighting of the texture instead of its
   * red channel. The default (`weights: [1, 0, 0]`) is exactly Three.js's own
   * displacement sampling, so this is a no-op until it is configured.
   *
   * @param {object|null} sampling
   * @param {number[]} [sampling.weights] RGB contribution, e.g. luma [0.21,0.72,0.07]
   * @param {number}   [sampling.gamma]   >1 flattens, <1 sharpens the relief
   * @param {boolean}  [sampling.invert]  treat bright pixels as troughs
   */
  setHeightSampling(sampling) {
    this.height = sampling
      ? {
          weights: sampling.weights ?? [1, 0, 0],
          gamma: sampling.gamma ?? 1,
          invert: sampling.invert ?? false,
        }
      : { weights: [1, 0, 0], gamma: 1, invert: false };
    this.#syncHeightUniforms();
  }

  #installHeightHook(shader) {
    shader.uniforms.uMotherHeightWeights = { value: new THREE.Vector3(1, 0, 0) };
    shader.uniforms.uMotherHeightGamma = { value: 1 };
    shader.uniforms.uMotherHeightInvert = { value: 0 };

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uMotherHeightWeights;
uniform float uMotherHeightGamma;
uniform float uMotherHeightInvert;

/* Height from the RGB weights, re-centred when inverted. */
float motherHeight( vec4 texel ) {
  float total = max( dot( uMotherHeightWeights, vec3( 1.0 ) ), 1e-4 );
  float h = clamp( dot( texel.rgb, max( uMotherHeightWeights, vec3( 0.0 ) ) ) / total, 0.0, 1.0 );
  h = pow( h, max( uMotherHeightGamma, 1e-4 ) );
  return mix( h, 1.0 - h, uMotherHeightInvert );
}`,
      )
      .replace(
        'texture2D( displacementMap, vDisplacementMapUv ).x',
        'motherHeight( texture2D( displacementMap, vDisplacementMapUv ) )',
      );

    this.shader = shader;
    this.#syncHeightUniforms();
  }

  #syncHeightUniforms() {
    if (!this.shader) return;
    const { weights, gamma, invert } = this.height;
    this.shader.uniforms.uMotherHeightWeights.value.set(weights[0], weights[1], weights[2]);
    this.shader.uniforms.uMotherHeightGamma.value = gamma;
    this.shader.uniforms.uMotherHeightInvert.value = invert ? 1 : 0;
  }

  /* ---------------------------------------------------------------- *
   *  Internals
   * ---------------------------------------------------------------- */

  #buildGeometry() {
    const { radius, widthSegments, heightSegments, displacementScale, displacementBias } =
      this.params;

    const geometry = new THREE.SphereGeometry(radius, widthSegments, heightSegments);
    geometry.computeBoundingSphere();

    /* Displacement happens in the shader, after the bounding sphere is known,
       so widen it to cover the peaks or the globe pops at the frame edge. */
    if (geometry.boundingSphere) {
      const reach = Math.max(Math.abs(displacementScale), Math.abs(displacementBias));
      geometry.boundingSphere.radius += reach;
    }
    return geometry;
  }

  #addLights() {
    const r = this.params.radius;
    const sun = new THREE.DirectionalLight(0xffffff, 2.4);
    sun.position.set(r * 1.6, r * 2.4, r * 1.4);
    this.group.add(sun);

    this.group.add(new THREE.HemisphereLight(0xa9c9ff, 0x080e18, 0.9));
  }

  /** Free GPU resources. Cached textures are shared, so they stay loaded. */
  dispose() {
    this.token += 1;
    this.geometry.dispose();
    this.material.dispose();
    this.group.removeFromParent();
  }
}
