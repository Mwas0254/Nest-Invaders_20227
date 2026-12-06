import * as THREE from 'three';

/**
 * Merge geometry pieces into a single, non-indexed BufferGeometry with baked
 * vertex colours — one "joint mesh" out of many parts.
 *
 * A piece is { geometry, matrix?, color?, colorAt? }:
 *   · `matrix` moves the piece into world space,
 *   · `colorAt(x, y, z)` returns a THREE.Color for the vertex at that spot
 *     (used for the blue → red gradient along a path),
 *   · `color` paints the whole piece one flat colour,
 *   · a geometry that already carries a `color` attribute keeps it.
 */
export function mergePieces(pieces) {
  const positions = [];
  const normals = [];
  const colors = [];
  const fallback = new THREE.Color(0xffffff);

  for (const piece of pieces) {
    let geo = piece.geometry.clone();
    if (piece.matrix) geo.applyMatrix4(piece.matrix);

    if (geo.index) {
      const flat = geo.toNonIndexed();
      geo.dispose();
      geo = flat;
    }

    const pos = geo.getAttribute('position');
    const nrm = geo.getAttribute('normal');
    const baked = geo.getAttribute('color');
    const useBaked = baked && !piece.color && !piece.colorAt;

    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);

      positions.push(x, y, z);
      if (nrm) normals.push(nrm.getX(i), nrm.getY(i), nrm.getZ(i));
      else normals.push(0, 1, 0);

      if (useBaked) {
        colors.push(baked.getX(i), baked.getY(i), baked.getZ(i));
      } else {
        const col = piece.colorAt ? piece.colorAt(x, y, z) : (piece.color ?? fallback);
        colors.push(col.r, col.g, col.b);
      }
    }

    geo.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  merged.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  merged.computeBoundingSphere();
  return merged;
}
