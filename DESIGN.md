# GAME DESIGN AND LOGIC — Hive Invaders

Last updated: 2026-12-18

This document explains how the game works today, module by module.
Section 4 covers the ship builder (the "Ship yard" and `ship.js`) in the most
detail, because the ship is the object every later stage depends on.

---

## 1. The big picture

`index.html` is the home page, `leaderboard.html` is the placeholder leaderboard,
and the game is one browser page (`game.html`) driven by one frame loop in
`app.js`. There are four stages in a straight line:

```
  Hive finder        Ship yard           Flight              Level
  (pick a hive,      (roll a hull,       (lock on, fly,      (fly the hull
   pick an entry,     lock it in)         press Enter)        inside the cave)
   lock a route)
       |                  |                   |                    |
       +--- "Lock in" --->+--- "Lock ship in" ->+--- "Enter" ------->+
                                                                     |
                                        "Abort mission" <------------+
                                                |
                                                v
                                         back to Hive finder
```

Every hand-over passes one plain object, the **selection record** (Section 3).
No stage reaches into another stage's internals. The record is the only
contract between stages.

- `app.js` owns the WebGL renderer, the frame loop, the renderer's timer and
  the three stages' scenes (`scene` for selection, `flightScene`, and the level
  builder's own `scene`).
- Only one stage is active at a time. `stage` is `'selection'`, `'flight'` or
  `'level'`.
- Everything runs on the client. There is no backend; `server.js` is a tiny
  static file server.

### Frame loop

```
requestAnimationFrame(frame)
  dt = time since last frame (seconds)
  stage === 'level'     -> if not paused, levelBuilder.update(dt); render
  stage === 'flight'    -> shipController.update(dt); debris/slab motion;
                           minimap.update(); render flight scene
  stage === 'selection' -> screen.update(now, dt)
```

There is also a small `visibilitychange` handler that redraws once when the
tab comes back.

---

## 2. Files

| File | Role |
|---|---|
| `index.html` | Home page: asteroid field background (`textures/home-bg.webp`) fitted to the screen, neon Play game (`game.html`) and Leaderboard (`leaderboard.html`) buttons on the left, and the helmet crest (`textures/home-crest.webp`) on the right. |
| `leaderboard.html` | Static leaderboard placeholder: sample rows with name, dive time and best loot. Styled by `home.css`. |
| `home.css` | Styles for the home and leaderboard pages. |
| `game.html` | Game markup only: canvas, menus, dev console, HUD, pause menu, load bar, banner, minimap card. Uses an import map for `three` and `three/addons/`. |
| `styles.css` | All styling. |
| `app.js` | App shell, renderer, stage machine, flight scene, level pause/abort, resize, frame loop. |
| `dungeonShipSelectionScreen.js` | Hive finder + ship yard (the biggest module). |
| `ship.js` | Ship specs, hull construction, hitbox construction. |
| `shipController.js` | Shared flight controller (WASD thrust, drift, turn, bank). |
| `geometry.js` | Pure hive maths: seeds, growth, buds, links, routes, connectors. |
| `tubes.js` | Pure link-tube geometry: profiles, fillets, clipping, blockers. |
| `jointMesh.js` | Merges many geometry pieces into one vertex-coloured mesh. |
| `motherSphere.js` | The 50 km displaced, textured mother globe. |
| `names.js` | Random hive and ship names. |
| `flightMinimap.js` | Corner minimap in the flight stage (own small renderer). |
| `levelBuilder.js` | Scales the hive, builds caves, spawns the ship, walls, core, camera, pilot, enemies, radar. |
| `enemies.js` | `Enemy` base class, `Drone` / `Mine` / `Soldier` types, random primitives, detection zone, flash. |
| `radarDisplay.js` | Bottom-left 3D radar scene (own small renderer): wire sphere, pulse, fading red dots. |
| `caveInteriorBuilder.js` | Procedural cave interior inside a sphere of radius R. |
| `server.js` | Static server on `127.0.0.1:5173`. |
| `vendor/` | Local copy of Three.js and the addons used (OrbitControls, CSS2DRenderer, GLTFLoader, BufferGeometryUtils, SkeletonUtils). |
| `3dmodels/` | `core_1.glb` … `core_4.glb`; the level uses `core_1.glb`. |
| `textures/` | Five mother-sphere images. |

---

## 3. The selection record (the hand-over contract)

`screen.getSelection()` and `onShipLocked(selection)` return the same shape:

```js
{
  hiveName,          // "Ash Vault 4471"
  entryPoint,        // { x, y, z } in baked hive space (km), or null

  savedMesh,         // merged route mesh, baked in hive space
  savedMeshCopy,     // independent clone (own geometry + material) for the minimap
  childCenters,      // [{ x, y, z, r }] route children (spheres)
  grandchildCenters, // [{ x, y, z, r }] route grandchildren (buds)

  shipName, shipClass, shipSpeed, shipShield,
  shipMesh,          // hull group, centred inside the hitbox
  shipHitbox,        // invisible box mesh: the body that gets flown
  shipForward,       // { x, y, z } nose axis in hull space (+X)
  shipSize,          // { x, y, z } full bounds including turrets/engines
  shipControl,       // { forwardAxis, rollAxis, acceleration, damping,
                     //   turnSpeed, bankAngle }
}
```

Values are `null` (or empty) until the matching step is done. Consumers only
read this object and never touch the selection module.

---

## 4. Ship builder — how it works inside

The "ship builder" is two places working together:

- `ship.js` — data and models: class table, `rollShipSpec`, model loading,
  `buildShip` (async), `buildShipHitbox`.
- `dungeonShipSelectionScreen.js` — the Ship yard UI and lifecycle:
  `rollShip`, `disposeShip`, `lockShip`, `getSelection`, plus the spinning
  corner preview of the saved hive.

### 4.1 Classes and the roll table

There are three classes, `A → B → C`, each one bigger and tougher. `ship.js`
keeps every number in one table:

| Class | Length (m) | Height (m) | Width (m) | Turrets | Engines | Speed (km/s) | Shield (MJ) |
|---|---|---|---|---|---|---|---|
| A | 50–64 | 20–26 | 10–16 | 2–3 | 2–3 | 80–130 | 150–320 |
| B | 66–82 | 30–38 | 20–28 | 3–4 | 3–4 | 120–180 | 360–640 |
| C | 88–100 | 44–50 | 34–40 | 4 | 4 | 170–240 | 700–1150 |

All dimensions stay inside 50×20×10 m … 100×50×40 m (length × height × width).

`rollShipSpec(cls)` picks random values inside the class row:

- `name` from `shipName()` — two words plus two digits, e.g. "Gilded Talon 99".
- `design`: 0–9, the index into `SHIP_DESIGNS` (`3dmodels/ship1.glb` …
  `ship10.glb`), so every roll picks any of the ten ship designs at random,
- integers for length, height and width,
- integer turret and engine counts,
- integer speed,
- shield rounded to the nearest 10.

The spec is a plain object, not a Three.js object. It is kept in the module as
`shipSpec`.

### 4.2 Building the hull — `buildShip(spec)` (async)

`buildShip` returns a `THREE.Group` with local axes **+X = nose (front)**,
+Y = up, Z = width.

Model files (loaded with the vendored `GLTFLoader`, cached per file):

- `SHIP_DESIGNS`: `ship1.glb` … `ship10.glb`. Each file has one mesh with
  two parts: the hull (`ship.001` … material) and the engine mount circle
  (`enginemount` material). In the file the nose is +Z and the mount sits at
  the rear (−Z). The loader template turns the model +90° about Y so the nose
  points +X, and measures the hull box and the mount box.
- `engine.glb`: one engine with a glowing `flame` part. The template puts its
  attach face at z = 0, body and flame toward −Z, centred on x = y = 0.
- `shield.glb`: the shield model, normalised by `loadShieldTemplate()` to a
  centred sphere of radius 1 (the caller scales it to the shield radius).

Assembly per roll:

1. Clone the template of `spec.design` (shared geometry and materials; a roll
   only detaches its clone, it never disposes the shared parts). Uniform
   scale `spec.length / hull length`, hull centred on the group origin.
2. **Engines**: `engineCount` clones of the engine template on the mount
   circle's rear face (`min.x` of the mount box, centre y/z, radius from the
   circle). They sit in a row across the circle (Z), pitch `2r / count`, each
   scaled to `pitch / engine width × 0.94`, rotated +90° about Y so the flame
   points −X. `engineCount` still comes from the class table.
3. **Turrets**: `turretCount` 2 × 1 × 1 m boxes (shared `TURRET_GEO` /
   `TURRET_MAT`) on the nose (+X), the side opposite the engines. For each
   turret a ray is cast from in front of the hull toward −X at the turret's z
   and a few y heights, against the hull meshes only; the turret back sits
   flush on the first hit (`x = hit.x + 1`), with a small random yaw. If no
   ray hits, the hull front bound is used.

### 4.3 The hitbox — `buildShipHitbox(model, bounds)`

The visible hull is not the physics body. The hitbox is a **low-poly copy of
hull mesh**:

1. When a caller does not pass `bounds`, measure the finished model with a
   `Box3().setFromObject(model)`.
2. Collect every vertex of the hull meshes (meshes flagged `userData.hull`,
   so engines and turrets are left out), in the group's local space, shifted
   by the bounds centre.
3. Build `ConvexGeometry` from those points (vendored `ConvexGeometry` and
   `ConvexHull` under `vendor/jsm/`), wrapped in an invisible mesh
   (`MeshBasicMaterial({ visible: false })`), named `ship-hitbox`. If the
   convex hull fails, a box of the bounds size is used instead.
4. **Recentre the hull inside the hitbox**: `model.position.sub(center)`, then
   `hitbox.add(model)`.

Why: the model is not centred on the origin once turrets and engines
protrude. Centring it inside the hitbox gives the flight controller one point
(the hitbox origin) that is the middle of the whole ship; the visible hull
follows as a child. The convex hull follows the real hull outline instead of a
box.

`buildShipHitbox` also returns the body the player flies. The hull keeps its
own local transform for banking (`shipMesh.rotation[rollAxis]`).

### 4.4 The Ship yard UI and roll cycle

State in the selection module: `shipClassIndex = -1`, `shipSpec`,
`shipModel`, `shipHitbox`, `shipSize`.

Flow:

1. Player picks an entry point and clicks **Lock in**. `enterYard()` switches
   `mode` to `'yard'`, saves the joint mesh, shows the yard panel and the
   joint preview, and slides the hive out and the ship in (`SLIDE = 300`,
   `TRANSITION_MS = 950`).
2. `enterYard()` calls `rollShip()` if `shipSpec` is null. This is the first
   ship roll. `shipClassIndex` starts at -1, so the first roll is class A.
3. **New ship (reroll)** calls `rollShip()` again:
   - `shipClassIndex = (shipClassIndex + 1) % 3` — cycles A → B → C → A.
   - `disposeShip()` frees the old hitbox geometry/material and detaches the
     old hull (shared model geometry and materials are kept for reuse); it
     also bumps `rollToken`.
   - `rollShipSpec(SHIP_CLASSES[shipClassIndex])` makes a new spec with a
     random `design`.
   - `await buildShip(spec)` loads (if needed) and builds the new hull. The
     roll awaits the model load; if another roll started meanwhile
     (`rollToken` changed), the late result is dropped.
   - `buildShipHitbox(shipModel, bounds)` wraps and centres it, and the
     hitbox is added to `shipRoot`.
   - The panel shows class, name, speed and shield; the badge shows
     "CLASS A/B/C".
4. **Lock ship in** calls `lockShip()`:
   - allowed only in `'yard'` mode, not mid-transition, and only with a spec
     and hitbox ready;
   - hides the joint preview, turns off the orbit controls, and calls
     `onShipLocked(getSelection())`;
   - the app shell then starts the Flight stage with that record.

The yard shows the hull on the right of the screen while the hive slides off
to the left. The ship root is hidden outside yard mode. The camera in the yard
uses `YARD_POS = (100, 78, 130)` looking at the origin.

`getSelection()` adds `shipControl` to the record (Section 4.5). `shipSize` is
the measured bounds **before** centring, so it gives the full extent even
though the hull is now shifted inside the box.

### 4.5 The control envelope (`SHIP_CONTROL`)

The selection module defines the handling numbers once, frozen, and sends
them with every ship:

```js
{
  forwardAxis: { x: 1, y: 0, z: 0 }, // nose is +X in hull space
  rollAxis: 'x',                     // strafe bank rotates the hull about X
  acceleration: 80,                  // units/s², added along thrust
  damping: 0.96,                     // per 1/60 s, frame-rate independent
  turnSpeed: 3.5,                    // how fast it turns/banks toward target
  bankAngle: 0.4,                    // max roll while strafing (radians)
}
```

Both the Flight screen and the level builder construct their
`ShipController` from these numbers. Neither hard-codes its own handling, so
the ship feels the same in flight and in the cave.

### 4.6 What happens to the hull after the yard

- **Flight stage**: `enterFlight(selection)` moves `selection.shipHitbox` into
  `flightScene` at the origin and measures it. `flightRadius` is at least 40.
  The orbit camera frames the whole hull; debris cubes and free-floating slabs
  are scattered around it. A `ShipController` is built from `shipControl`.
  `shipSpeed` and `shipShield` currently only display in the yard; they are
  not yet used in flight or combat.
- **Level stage**: `levelBuilder.load(selection)` measures the hull from
  `shipSize` (or the hitbox if missing) to get `hullRadius` (half the bounding
  diagonal) and the box volume. It scales the level off that, then adds the
  same hitbox to its own scene at the spawn point with scale 1, and gives it a
  new `ShipController` built from the same `shipControl`, with wall callbacks.
- **Abort mission**: `levelBuilder.unload()` removes the hitbox from the
  scene and detaches its pilot; the record is dropped and the screen returns
  to the hive finder. The yard's `shipSpec`/`shipModel` still exist, so
  re-entering the yard reuses the same hull until the player rerolls.

### 4.7 Limits and notes for future work

- Ship rolls use `Math.random()`, so they are not seeded or reproducible.
- Hulls have no textures or detail parts beyond the four part types.
- The yard only cycles classes in order; there is no direct class picker.
- `shipSpeed` and `shipShield` are stats only for now.
- `ShipController`'s `resolveMove`/`resolveCamera`/`framingLateral` hooks are
  used only by the level builder.
- `disposeShip()` disposes the hull's own resources. The hitbox material and
  geometry are disposed separately in the same function.

---

## 5. Stage 1 — Hive finder (`dungeonShipSelectionScreen.js`)

### 5.1 The mother sphere

`MotherSphere` (in `motherSphere.js`) is a 50 km sphere, 192×192 segments,
with one of five photos as colour, displacement and bump map. Because the
photos are close-ups and not panoramas, the texture wraps mirrored around
the equator (`MirroredRepeatWrapping` on U, `ClampToEdge` on V, repeat 3).
Each new hive rolls a different texture. A displacement of 5% of the radius
(2.5 km) is centred on the nominal radius. A custom shader hook lets the dev
console change how the texture's RGB turns into height; the default is the
plain red channel.

A faint blue grid sits just above the peaks. The sphere is tinted and
semi-transparent (`opacity 0.62`) so the hive inside stays visible, and it
draws after the interior (`renderOrder 10`).

### 5.2 Hive generation (`geometry.js` + `buildGeneration`)

1. **Name**: `hiveName()`, e.g. "Gale Moor 5471".
2. **Seeds**: 11–33 child nuclei placed inside the mother sphere with
   rejection sampling, loosely separated. Seed 0 is always the **heart**,
   within 100 m of the centre.
3. **Growth**: every child inflates until it touches a sibling (half the
   distance between seeds) or the mother shell (radius minus distance from
   centre). `growChildren` computes the final radii directly.
4. **Child web**: `connectChildren` links each child to its closest
   neighbour, then adds the shortest bridges until the graph is connected.
   Each link becomes a clipped tube from `tubes.js`.
5. **Buds (grandchildren)**: for each child with radius ≥ 0.8 km, 4–11 buds
   are placed on its skin, pushed toward the freest direction (away from the
   shell, siblings and link tubes) and grown from 0.35 km up to 72% of the
   parent radius, never entering another solid. The count is half the earlier
   8–22 buds, so the buds use the free space and grow slightly larger. Each
   bud also gets its own small link tube.
6. **Entries**: the child spheres whose gap to the mother shell is the
   smallest are the entry points. Each has a direction, a start point on the
   child surface and an end point on the shell, shown as a ring/marker and a
   clickable label.
7. **Visuals**: translucent spheres with wireframe shells, coloured by
   hue; red gradient material for the heart; green child link tubes; purple
   loot link tubes. They inflate with a short animation (`GROW_MS 1200 ms`,
   `GRAND_MS 900 ms`), unless reduced motion is on.

### 5.3 Picking an entry and the route

- Pointer events on the canvas are forwarded by `app.js` into
  `screen.pointerDown/Up/Move`. A click (under 6 px of movement) raycasts
  against visible entry hits and selects one.
- Selecting an entry calls `planChildPath(entryIndex)`: the shortest hop
  route through the child web from that child to the heart. If the route has
  fewer than 3 children, connectors (small tangent spheres) are inserted on
  the widest hops. If it has more than 5, it is shortcut with fresh
  connectors off the entry sphere, keeping 3–5 nodes.
- `buildPath` draws the route's spheres and link tubes in a blue → red
  gradient from entry to heart. The selection panel then shows **Lock in**
  and **Continue to explore** (which clears the route and resets the camera).
- Entry point for the record is the centre of the route's first child sphere.

### 5.4 Lock in — saving the joint mesh

`saveJointMesh()` merges into one mesh:

1. every route child sphere (connectors included), coloured by their route
   position or their base colour,
2. the route's link tube mesh (already gradient-coloured),
3. every grandchild of the route children, with its tube.

`mergePieces` (`jointMesh.js`) flattens each piece to non-indexed geometry,
applies its transform, and bakes one vertex colour per vertex. The result is
a single `BufferGeometry` with `position`, `normal` and `color`.

The module keeps the saved mesh (not added to the scene) and makes an
independent copy — own geometry and own material — for the minimap. It also
stores the route's child and grandchild centres for the level builder.

### 5.5 Dev console and toggles

- `dev_console`: power toggle, displacement slider (0–10), texture opacity
  slider (0–1), ship speed multiplier slider (0.25–3.0×, step 0.05), and
  "Lock in values" which pins all three current values across power-off, new
  hives and new ships. Moving a slider while locked updates the held value
  too. Readouts show `held · displacement / opacity / speed×`, the current
  path, number of saved joints (limit 12) and cave seeds.
- The console is stage-aware through `screen.setStage('selection' | 'flight'
  | 'level')` (called by `app.js` on flight entry, level reveal and abort).
  The displacement and opacity rows show only in the selection stage; the ship
  speed row shows only in flight and in the level. The console stays visible
  over the in-level HUD (`z-index: 20`). While in flight or in the level,
  `applyDev()` does not redraw the selection scene.
- The ship speed slider is live: `onSpeedChange(multiplier)` calls
  `applyShipSpeedMultiplier()` in `app.js`, which sets `speedMultiplier` on
  the active `ShipController` (flight or level pilot). The yard's ship speed
  stat shows `round(speed × multiplier) km/s`. `getSelection()` carries the
  effective value as `shipSpeedMultiplier` and in `shipControl.speedMultiplier`;
  `enterLevel()` refreshes it from `screen.getSpeedMultiplier()` so a change
  made in flight also reaches the level pilot.
- Hive panel switches: X-ray mode (dims the mother sphere and makes spheres
  wireframe-ish for reading the interior), child links, loot links.
- `Search` builds a new hive.

---

## 6. Stage 2 — Flight (`app.js`, `flightMinimap.js`)

- Triggered by `onShipLocked(selection)` from the yard.
- Its own black scene (`flightScene`), starfield pinned to the camera, the
  hull at the origin, 11 coloured debris cubes parented to the hull and 5
  larger violet slabs left free in world space to drift away.
- Orbit camera matches the level's orbit controls: left-drag orbits, wheel
  zooms, panning is off, with the same damping (0.08), rotate speed (0.7)
  and zoom speed (0.8). `minDistance` and `maxDistance` are pinned to the
  framing distance and 4× it. The camera starts behind and above the stern.
- `ShipController` flies the hitbox with WASD thrust in the camera's frame.
  Debris cancels the hull's rotation so cubes keep their own spin.
- The minimap card (bottom right) draws `savedMeshCopy` (or `savedMesh`) in
  its own renderer, turning slowly and bobbing, with an entry bead and a
  heart bead.
- Teleport banner appears: "locking on to {hive}, awaiting teleport…".
- Load panel appears under the menu at 0%.
- **Enter** starts `enterLevel()`: the ship controller and flight orbit
  controls are disabled, the level builder `load()` runs with a progress
  callback, the banner turns green ("locked in"), the banner fades, a black
  sheet covers the screen, and the level is revealed (`stage = 'level'`,
  HUD shown, `body.in-level` added). `levelEntry` is a token that cancels
  stale async work.

### ShipController internals (`shipController.js`)

**Speed multiplier.** `state.speedMultiplier` defaults to 1 and is clamped to
0.1–5 by `setSpeedMultiplier(value)`. It scales thrust acceleration and the
boost push (`BOOST_SPEED × multiplier`), so top speed and boost both scale by
the same factor; damping and turn rate do not change.

**Space boost.** Space (not auto-repeat) adds `BOOST_SPEED` (55) × `speedMultiplier` along the
direction of travel (velocity, or the nose when parked) to `state.boostVelocity`.
That extra speed decays fast (`BOOST_DECAY` 0.92 per 1/60 s). With a
`resolveMove` callback (the level), a 3 m probe runs through the wall rules
first; if the path is blocked, the boost is refused. The boost bar
(`state.boostCharge`, 0–1) drains for `BOOST_DURATION` after a press at
`BOOST_DRAIN_SECONDS` per full bar; when it hits 0 it sets `boostDepleted`,
cancels boost speed, and refills over `BOOST_REFILL_SECONDS`. The HUD shows it
as a blue `boost` bar with a `space` key hint under the shield bar
(`#hudBoostBar`, `#hudBoostValue`), updated each level frame by
`updateBoostHud()` in `app.js`.

```
update(dt):
  delta = min(dt, 0.05)
  forward = camera world direction; right = forward × camera.up
  thrust = W(+forward) S(−forward) D(+right) A(−right), normalised
  if thrust: velocity += thrust * acceleration * speedMultiplier * delta
  step = velocity * delta
  resolveMove(step)        // level wall rules may shorten/cancel it
  shipGroup.position += step
  velocity *= damping ^ (delta * 60)
  if thrust: slerp shipGroup.quaternion toward (forwardAxis -> forward)
             by 1 - exp(-turnSpeed * delta)
  bank: target = strafe * bankAngle while thrusting, else 0
        currentBank eases toward target at turnSpeed
        shipMesh.rotation[rollAxis] = currentBank
  move camera by the ship's displacement (preserves orbit distance)
  controls.target = ship position + right * framingLateral
  controls.update()
  resolveCamera()          // level wall clamp
  previousPos = position
```

Key points: a parked ship does not rotate, so you can orbit and inspect it;
WASD is camera-relative; drift is damped frame-rate independently.

---

## 7. Stage 3 — Level (`levelBuilder.js`, `caveInteriorBuilder.js`)

`levelBuilder` owns its own black scene, 24 mm full-frame camera (36 mm film
gauge, 45° initial FOV re-derived on resize), orbit controls and lights.

### 7.1 Load pipeline (with progress)

`load(selection, { onProgress })` splits work into steps with a painted
frame between them:

| Progress | Step |
|---|---|
| 0% | clear stage |
| 8% | read the record |
| 16% | reparent saved mesh into `levelRoot` |
| 16–84% | one cave per child + grandchild |
| 88% | pick spawn seed |
| 96% | scale, spawn ship, wall colliders, camera clamp, pilot |
| 100% | 9 debris orbits, 3 enemy flocks and radar ready |

Every cave gets a deterministic seed: `baseSeed = hash(hiveName)` plus a
golden-ratio step per index, with `hashSeed` and mulberry32 `seededRandom`.
Seeds are logged and listed in `#devSeeds`.

### 7.2 Caves (`caveInteriorBuilder.js`)

One call = one enclosed cavern of radius R at a centre:

- **Crust**: a 1-radius sphere with 72×48 segments, displaced per vertex by a
  seed-driven sum of two sine octaves to 0.88 R … 0.995 R, drawn with
  `BackSide` so you see it from inside. Flat shading, dark rock material.
- **Stalactites**: 70–120 instanced cones, length 0.08–0.30 R, radius
  0.018–0.055 R, pointing inward from the crust.
- **Boulders**: 26–44 instanced low-poly shapes, 0.03–0.08 R across, on the
  crust.
- **Glowing specks**: 90–170 small emissive points on the crust.
- `group.userData.cave` reports `R`, `shellRadius`, `structureRadius`,
  `shellGap` and `clearRadius` (free space in the middle after the innermost
  formation, minus 6% margin).

### 7.3 Scale and volume rule

The hive is baked in kilometres; the yard hull is model-sized. The level is
scaled instead of the ship:

- `shipVolume` = hull bounding box volume (from `shipSize`).
- The room the ship spawns in (a child or grandchild sphere) is the reference
  room. `levelScale = cbrt((26,509 × shipVolume) / roomBakedVolume)`.
- `levelRoot.scale = levelScale`, with the root shifted so the saved hive's
  bounding-sphere centre lands at the world origin.
- The hull is never scaled: hitbox scale stays 1.
- `level.volumes` records ship, baked dungeon room, world dungeon room and the
  actual ratio.

This gives about 29.82× the hull in each linear direction for the spawn room
and makes every cave large enough to fly inside.

### 7.3.1 Chamber links

Every link that touches the cavern the ship is in is marked with a glowing
column (`chamber-links` group in world space, not scaled with the level). Each
column starts on the cavern wall where the link meets it, at a raycast hit on
the crust just off the rock, and points inward at the dungeon centre (the
current cavern's centre). It is capped at `LINK_BEAM_MAX_HEIGHT` (200 m) and
shortened if rock is in the way. Radius is `LINK_BEAM_RADIUS` (30 m). A small
sphere (`chamber-link-tip`, radius `LINK_TIP_RADIUS` = 9 m) glows at the inner
tip of each column in the same colour, pulsing with the column. The material is an additive `ShaderMaterial`: the
bottom (wall base) is brightest and the top fades to transparent, with a slow
pulse. Colours follow the hive selector: route child → child links use the
blue → red route gradient, and grandchild → parent links are purple
(`0xb070ff`). `buildChamberLinks()` derives the links from `childCenters`
(route order) and the grandchild `parent` index saved by `saveJointMesh()`.
`updateLinkMarkers(dt)` checks the chamber the ship is in each frame and
rebuilds the columns if it changes.

### 7.3.2 Room gate and room counter

The glowing wall columns are the entrances to other rooms. Each rebuild of the
markers records an `entrances` list: the other room's cave index, the column
base, inward axis and height. The entrance detection height follows the
column height (`LINK_BEAM_MAX_HEIGHT`, 200 m; it was 100 m).

- **Counter**: `#roomCounter` sits at the top centre of the HUD. Room 1 is the
  room the ship first spawned in; the other rooms are numbered in cycle from
  it (`roomNumberFor`). `syncRoomCounter` writes the number when the chamber
  changes.
- **Prompt**: `updateRoomGate` measures the distance from the hull to each
  entrance column (segment base → tip). Inside `LINK_BEAM_RADIUS + 1.6 ×`
  hull radius, the floating window `#roomGate` opens and asks
  `Teleport to room N?`. Leaving `LINK_BEAM_RADIUS + 3.4 ×` hull radius closes
  it and keeps the ship in the current room. **No, stay** dismisses that
  entrance until the ship leaves its range.
- **Yes, teleport**: `teleportShipToCave` hides the hull (`visible = false`),
  moves it to the picked room beside the entrance that links the two rooms
  (`wallSpawnRadial`), zeroes velocity, points the nose at the room centre,
  rebuilds the camera behind the hull and refreshes the markers and counter.
  The hull becomes visible again after `ROOM_TELEPORT_HIDE_SECONDS` (0.45 s).
  Entrances stay quiet until the ship leaves every entrance in the new room.

### 7.4 Spawn (`spawnShip`)

1. **Cave choice**: if `level.entryPoint` is present, pick the cave whose
   centre is nearest to it (entry point = centre of the route's first child
   sphere); otherwise pick a random cave. Caves need `clearRadius > 0.15 R`.
2. **Clearance**: `shipClearance` is set to `hullRadius * 6 * 0.8`, the same
   as `controls.minDistance` later — the hull keeps the max zoom-in distance
   away from rock.
3. **Wall colliders**: for each cave, collect the crust, stalactite and
   boulder meshes plus its world centre and shell radius. Rays whose path
   misses a cave's bounding sphere skip that cave.
4. **Position**: choose a uniformly random direction from the cave centre.
   `wallSpawnRadial` starts at the free-space edge (`clearRadius × scale`) and
   steps inward in 24 steps, testing 14 directions (`WALL_TEST_DIRS`: 6 axes
   + 8 diagonals) with raycasts. It takes the farthest point with no wall
   within `shipClearance` (times 1.001). The hull therefore starts as close
   to the rock as the wall rules allow, in the entry-point cave. Fallback is
   the cave centre.
5. **Orientation**: nose (+X) points at the cave centre.
6. **Camera start**: at 6 hull radii behind, 0.5 up and 0.18 sideways of the
   stern, then the camera and target are shifted 0.56 hull radii to the right
   so the hull draws left of centre. Zoom limits are 80% and 120% of that
   starting distance.
7. **Clamp**: `clampCameraToWalls()` runs before the first frame, because the
   camera may start inside rock near the wall.
8. **Fog**: exponential dark fog tuned to the spawn cave's world radius.
9. **Pilot**: a `ShipController` from `shipControl` with:
   - `resolveMove = constrainPilotMove`
   - `resolveCamera = clampCameraToWalls`
   - `framingLateral = hull side shift`.

`level.spawn` records cave index, centre, direction, radial, baked and world
positions, hull radius, level scale and volumes.

### 7.5 Core model

`placeCore(spawn)` loads `3dmodels/core_1.glb` with the vendored
`GLTFLoader` and places it at the centre of the spawn cave, in the scene (not
`levelRoot`). It is fitted so its largest side is 2.4 hull radii, then
multiplied by `CORE_MODEL_SCALE = 5`, giving 12 hull radii. It is recentred
on its own bounding box and kept in `level.core`; `resetLevel` disposes its
geometries, materials and textures.

`placeCore` also collects every material with a non-black `emissive` (or an
`emissiveMap`) into `level.coreGlow` with its base `emissiveIntensity` and a
phase offset. `updateCorePulse(dt)` runs each level frame and sets
`emissiveIntensity = peak * (0.62 + 0.38 * sin(t * 2.6 + phase))`, where
`peak = max(base, 1)`, so the glow peaks at 1 or the base value if that is
higher.

### 7.5.1 Debris orbits

`buildDebrisPiecePool()` in `ship.js` loads all ten ship designs and the
engine (cached templates) and returns 40 separable pieces: 10 intact hulls
(the largest hull mesh of each design, by bounding-box volume), 10 engine
mounts (material `enginemount`), 10 lone engines (`engine.glb`) and 10 fully
intact assembled ships (one per design, built with `buildShip()`: hull,
engines and turrets, each with its own `shipName()`). Each pool entry knows
its type, label, ship name (assembled ships only), whether it is an intact
hull or intact ship, and a `make()` clone. The current GLBs have one hull mesh
and one mount mesh each, so the `hull-section` fallback type (any other hull
mesh) is defined but not used until a design has more than one hull mesh.

`placeDebrisOrbits(spawn)` runs after the core is placed and before
`spawnEnemies`. It creates exactly 9 tilted circular orbits around the core
in the spawn cavern:

- Each orbit holds 1–3 debris pieces (max 3) picked independently from the
  pool, so the mix of intact ships, hulls, mounts and engines is random.
  Composition, piece phases, sizes, health and orbit layout use a seed mixed
  with a fresh `Math.random()` salt on every load, so each dungeon and each
  new game gets a different mix.
- Orbit planes have random normals; starting angles are spread by `2π / 9`
  with random offset. Angular speed is 0.018–0.04 rad/s, with a random
  direction. Each piece adds a phase offset on its orbit and tumbles about a
  fixed random local axis at 0.08–0.22 rad/s.
- Debris orbits sit near the middle of the annulus between core and wall
  (within ±4% of the midpoint, clamped inside `coreRadius + reach + gap` to
  `0.97 × caveFree − reach − gap`, `gap = 0.4 × hullRadius`), leaving room for
  the enemy flocks. If the cavern is too tight, the pieces on that orbit are
  shrunk just enough to fit.
- Piece sizes scale with the player's hull radius: intact ship 0.70–1.05×,
  hull 0.50–0.75×, hull section 0.25–0.42×, engine mount 0.22–0.36×, lone
  engine 0.18–0.30× (by the piece's largest dimension). Models are centred on
  the group origin. Their materials are cloned per piece; shared geometry is
  never disposed.
- **Green glow only on intact hulls.** An intact hull piece gets green
  emissive on its cloned materials (`emissiveIntensity` pulses 0.35–1.50) and
  a green additive halo sprite (`debris-glow`, width `2.8 × reach`, opacity
  pulses 0.18–0.68). Other debris types get no glow materials and no sprite.
- Each piece has a random integer `health` from 1 to 100, rolled once when
  built. A hidden `.debris-card` DOM node is created in `#debrisCards` with
  the piece's name and `health N%`. An intact assembled ship shows its ship
  name; other pieces show their object name (Intact hull, Engine mount, Lone
  engine).

`updateDebrisOrbits(dt)` advances each orbit angle, tumbles every piece, and
pulses the intact hull glow. Pieces live in the world-space `debris-orbits`
group and in `level.debris`; `level.debrisOrbits` lists the 9 orbit records.

**Radar info cards.** In `updateRadar`, every debris piece is tested against
the ship's radar range: it is in range when
`distance(ship, piece) − piece.reach ≤ radar.maxRadius`. While in range, its
card is shown at the piece's projected screen position (above it, with a
leader line) and follows the piece every frame. The card is hidden as soon as
the piece leaves the radar range (or goes behind the camera / off screen), and
`hideDebrisCards()` clears all cards when the radar is inactive. `resetLevel`
removes all cards and disposes each piece's cloned materials.

### 7.6 Walls

Two rules use `castWall(origin, direction, maxDistance)`, which raycasts the
real rock meshes and returns the first hit:

- **Ship clearance** (`constrainPilotMove`): before a pilot step is applied,
  cast from the hull along the step direction up to `shipClearance + length`.
  If it hits, shorten the step (and scale velocity by the same fraction) so
  the hull stops `shipClearance` short of the rock.
- **Camera clamp** (`clampCameraToWalls`): after orbit controls move the
  camera, cast from the target toward the camera. If rock is hit closer than
  the camera, pull the camera in to `hit.distance − wallSkin`, never closer
  than `controls.minDistance`.
- **Stop toward wall at full zoom-in**: when the camera is at `minDistance`,
  the pilot step is also shortened by a cast from the camera's min-distance
  position along the step, keeping `wallSkin` off the rock. This cancels
  steps pushing the camera into a wall.

`wallSkin = hullRadius * 0.05`. `castWall` uses one reused `Raycaster` and
tests only the meshes of nearby caves.

### 7.7 Camera and lens

- `CAMERA_FOCAL_LENGTH_MM = 24`, `CAMERA_FILM_GAUGE_MM = 36`. Three.js derives
  the FOV; `resize()` calls `camera.setFocalLength(24)` so the horizontal view
  is kept at any window aspect.
- Orbit controls stay enabled in the level (drag to orbit, scroll to zoom),
  with zoom between 80% and 120% of the starting distance, no panning.
- Ship and camera motion lock together through the `ShipController`.

### 7.8 HUD and pause menu

- `#levelHud`: vitals panel (hull health and shield, each with an SVG icon,
  value and bar), ammo panel (pulse, missile and heavy rows with SVG icons
  and counts), radar tile, centre crosshair, Esc button. Shown only
  in the level; `body.in-level` hides the old console and hint. The health,
  shield and ammo values are still static placeholders.
- Pressing **Esc** in the level, or clicking the HUD **Esc** button, opens the
  floating `#pauseMenu`:
  - `paused = true`, the pilot is disabled and its held keys are cleared;
  - the frame loop stops calling `levelBuilder.update` but keeps rendering,
    so the cave freezes while the menu is open.
  - **Return to mission** (`setPaused(false)`) closes the menu, re-enables the
    pilot and resumes updates.
  - **Abort mission** (`abortMission`): closes the menu, calls
    `levelBuilder.unload()` (detaches the pilot, disposes caves and core,
    removes the hitbox, clears `levelRoot`), hides the HUD, removes
    `body.in-level`, shows the dock again, and calls
    `screen.returnToHive()`, which runs `leaveYard()` to slide the screen back
    to the hive select menu with the controls re-enabled and auto-rotate on.
- Esc again while paused resumes the mission.
- `unload()` keeps the module and its orbit controls alive, so the level can
  be loaded again after another pick.

### 7.9 Enemies and radar

**Enemies (`enemies.js`).** `Enemy` is the base class. The three types are
child classes that pick a size band and a 3D model:

| Type | Class | Body sphere radius (doubled) | Model |
|---|---|---|---|
| `drone` | `Drone` | 8.0 – 9.0 m (smallest) | `3dmodels/drone.glb` |
| `mine` | `Mine` | 9.6 – 10.8 m | `3dmodels/mine.glb` |
| `soldier` | `Soldier` | 11.4 – 12.0 m (largest) | `3dmodels/soldier.glb` |

- `ENEMY_SIZE_MULTIPLIER = 2` doubles every body radius from the original
  4.0–6.0 m bands; the detection sphere doubles with it.
- `loadEnemyTemplates()` loads the three models once (cached) with
  `GLTFLoader` and wraps each in a group centred on its bounds and scaled so
  its bounding sphere has radius 1. `levelBuilder.load()` awaits it before
  `spawnEnemies()` and passes each template to `Drone`, `Mine` or `Soldier`.
- Each enemy clones its type's template and scales it by
  `bodyRadius × ENEMY_MODEL_SCALES[type]` (`drone` 0.25, `mine` 0.5,
  `soldier` 0.25), so the model sits well inside the body sphere. The body
  sphere, detection zone and flock distances are unchanged. Every mesh gets
  its own material copies
  so the alert flash tints only that enemy. If a template is missing, the
  constructor falls back to the old primitive shapes and colour bands.
- `createEnemy(random)` remains available for standalone use (40% drone,
  35% mine, 25% soldier, all primitives); the level creates `Drone`, `Mine`
  and `Soldier` directly so each flock has the exact required mix.
- Each body carries a child named `enemy-glow-{type}`: a second copy of the
  model at scale 1.14, drawn with a red additive `MeshBasicMaterial` on its
  back faces (`toneMapped: false`, `depthWrite: false`). It shows as a red
  glowing silhouette around every spawned enemy and pulses slowly; it gets
  brighter while the enemy sees the player.
- Each enemy also has a hidden child mesh named `player-detection-zone`: a
  sphere of `DETECTION_FACTOR` (1.5) × `bodyRadius`. `detectionRadius` stores
  the same value (12.0 – 18.0 m).
- Every frame `update(dt, ctx)` spins the group (spin ±0.55 rad/s). In flock
  mode it advances its own circle around `flock.anchor` and places the group
  at `anchor.position + (radius cos θ) u + (radius sin θ) v`; the anchor is a
  debris record, so the whole flock travels with its debris mesh. With no
  flock it keeps the old drift (0.25 – 0.95 m/s), turning to a new heading
  when the next spot is blocked by rock or the core.
- The rock check is cheap by design. The level builder gives each enemy its
  home cave (centre and `clearRadius × scale`). A next spot that stays inside
  that free sphere by `bodyRadius + ENEMY_CAVE_MARGIN` (0.5 m) is accepted
  with a distance test and no raycasts. Only near the sphere edge does the
  enemy test the real rock, and then at most once per
  `ENEMY_PROBE_INTERVAL` (0.25 s) per enemy; until the interval passes, the
  move is refused and the enemy picks a new heading. First probes are
  staggered across 8 groups.
- `updateAlert(dt, ctx)` moves the enemy's position into the hitbox's local
  space and measures the distance to the hitbox box. If that distance is
  inside `detectionRadius` and was outside last frame, the enemy has seen the
  player: `flash = 1`. For `FLASH_SECONDS` (1.1 s) the body colour and
  emissive blend to red, then return to the base colour. `seesPlayer` holds
  the current state.

**Flocking and spawning.** `spawnEnemies()` in `levelBuilder.js` runs after
`placeDebrisOrbits`. It builds `ENEMY_FLOCK_COUNT = 3` flocks, each anchored
to a different debris mesh from `level.debris`. Anchor preference is: fully
intact assembled ships first, complete ship hulls next, then single debris
pieces with `health ≥ FLOCK_GOOD_HEALTH` (70); lower-health pieces are only a
last fallback so 3 flocks are kept. Each flock is a
`level.enemyFlocks` record `{ index, anchor, debrisId, enemies, counts }` and
holds exactly `FLOCK_MINES = 20`, `FLOCK_DRONES = 15` and 5 soldiers:

- **20 mines** orbit on fixed circles at exactly `FLOCK_MINE_RADIUS = 100 m`
  from the anchor debris centre (0.03–0.07 rad/s).
- **15 drones** orbit in the volume between the debris mesh and the mine ring:
  each gets a random circle radius from `anchor.reach + bodyRadius + 3` to
  `100 − bodyRadius − 4` (0.08–0.18 rad/s).
- **3 inner soldiers** orbit in that same between-debris-and-mines volume
  (0.06–0.12 rad/s), role `innerSoldier`.
- **2 outer soldiers** orbit on fixed circles at exactly
  `FLOCK_OUTER_SOLDIER_RADIUS = 120 m` from the anchor debris centre
  (0.04–0.08 rad/s), role `outerSoldier`.

Every enemy has its own random tilted plane (`u`, `v`), starting angle and
direction. `ENEMY_COUNT` is therefore 120 (3 × 40). Flocks use a seeded RNG
from the spawn seed. Enemies live in world space in `enemiesGroup`, outside
the scaled `levelRoot`. `levelBuilder.getEnemies()` returns the list; the
`level.enemyFlocks` records carry the anchors and counts.

**Drone stream.** Each flock sends `FLOCK_WANDER_DRONES = 2` drones to the core
on staggered timers at spawn. An `Enemy` has a `mode`:

- `flock` / `waiting`: on its flock circle; `waiting` counts down
  `pendingLeave` before leaving.
- `toCore`: flies at 18–28 m/s to a hover spot `coreRadius + bodyRadius +
  4–7 m` from the core centre.
- `hoverCore`: circles a 1.5–3.5 m hover ring near that spot for
  `DRONE_HOVER_SECONDS = 30 s`.
- `toFlock`: flies back to the slot of the chosen flock member.

When the hover ends, `ctx.requestReturn` (`requestDroneReturn` in
`levelBuilder.js`) picks the nearest flock with a drone still in `flock` mode,
gives that member's orbit slot to the returning drone, and sends the old
member to the core at once. So one joining drone makes one member leave, and
two joining drones make two members leave; total flock numbers stay the same.

**Radar (`levelBuilder.js`).** `RADAR_PERIOD` is 5 s. A unit sphere
(`radarSphere`, additive green, `fog: false`, `side: BackSide` so each pixel
blends once, default frustum culling) starts at the ship centre with
radius 0 when each sweep begins, grows linearly to
`maxRadius = 1.5 × shipLength` over the 5 s, and its opacity falls from
`RADAR_OPACITY` (0.42) to 0 at full size. Then the sweep restarts.
`radar = { active, elapsed, progress, radius, maxRadius, sweepId }` is
returned by `getRadar()` and read by the HUD display.

When `radar.radius + enemy.bodyRadius` reaches the distance from the ship to
an enemy for the first time in that sweep, the enemy is marked revealed and
`onRadarDetect(contact)` is called with the enemy id, type, offset from the
ship, distance, `maxRadius` and sweep id. The app passes that contact to the
radar display. Radar and enemies update inside `levelBuilder.update`, so both
freeze while the pause menu is open. `resetLevel()` disposes enemies and
hides the radar sphere; `startRadar()` re-arms the sweep after a build and
hides every debris card.

In the same `updateRadar`, every debris piece inside the radar's maximum
range shows a floating info card (`updateDebrisCards`). In range means
`distance(ship, piece) − piece.reach ≤ radar.maxRadius`. The card is anchored
to the piece's projected screen position (fixed-position DOM element with
`.debris-card` in `#debrisCards`), shows the object name or, for a fully
intact assembled ship, its ship name, plus its rolled health percentage, and
is hidden as soon as the piece leaves the radar range (or projects off screen
/ behind the camera). The radar display itself still shows enemy dots only;
debris has no dot in the corner tile.

**Radar display (`radarDisplay.js`).** It replaces the old bottom-left globe
tile (`#radarPanel`). It is its own small WebGL renderer and scene: a
wireframe sphere for the max range (low density: 10 × 6 segments), a point at the centre for the ship, a
transparent green pulse sphere that copies the world radar's `progress` and
opacity, and red dots at each contact's offset relative to the ship (scaled
by `maxRadius`, clamped to the wire sphere). Dots fade over 9 s and refresh
when the same enemy is detected again. The scene turns slowly. The display is
its own small renderer without antialiasing, pixel ratio capped at 1.5, and
it draws at most 20 frames per second (`FRAME_INTERVAL`); contact updates and
the fade still run every frame. `dt = 0` forces a draw (resize, reveal).
While the pause menu is open the app loop returns early, so neither the level
nor the radar tile is redrawn; the pause toggle draws one frame.

**Performance notes.** The first version ran up to 1,400 rock raycasts per
frame from enemy drift (100 enemies × 14 directions against the cave meshes)
and drew the radar tile every frame. The fixes are above: the free-sphere
fast path, the probe interval, the one-sided radar sphere, and the 20 fps
tile. Enemy radar detection is only a distance check per enemy per frame, and
the radar sphere geometry is built once and only scaled.

---

## 7.10 Cargo, shield, turrets and combat

**Cargo.** Each ship rolls a cargo capacity by class (`ship.js`,
`rollShipSpec`): A 100–2000 t, B 2000–6000 t, C 6000–10000 t, rounded to
the nearest 10. The level stores `level.cargo = { capacity, ammo, loot }`.
On spawn, ammo is set to 100 tonnes and loot to 0. Cargo is read by
`levelBuilder.getCargo()`.

**Shield.** The level adds the `shield.glb` model (`level.shield`, a group)
as a child of the hitbox, scaled to radius `1.25 × hullRadius`, with a blue
emissive additive material. On spawn it flashes for 1.6 s via
`level.shieldFlash`, then stays invisible. `level.shieldHealth` starts at
100. When a mine or drone hits the shield, `damageShield(10)` reduces health,
flashes the shield and updates the HUD shield bar and value
(`#hudShieldBar`, `#hudShieldValue`). Shield health is read by
`levelBuilder.getShieldHealth()`. The flight screen uses the same shield
model for its entry flash, capped to fit the closer flight camera frame so
it does not appear bigger than the level shield.

**Turrets.** During `spawnShip`, the level collects every mesh named
`ship-turret` from `level.shipMesh` into `level.turrets`. Right mouse button
down/up calls `startFiring()` / `stopFiring()` while in the level. Firing is
driven by `level.firing` and `level.fireCooldown`. Each weapon has a fire
interval (seconds per round): pulse 2.4 s, missile 3 s, heavy 30 s, miner
0.5 s. Each shot picks one random turret and draws a glowing beam from it
to the target: the enemy or debris under the crosshair, or a point along
the view ray at radar range. Beam colours follow the weapon: pulse blue,
missile orange, heavy red and miner green.

**Beams and damage.** `updateBullets(dt)` fades each beam over
`BULLET_LIFE` (0.6 s), tests the segment against every enemy
(`pointToSegmentDistance ≤ bodyRadius + 2`), and on a hit deals 10 health
and marks the shot hit. An enemy with health ≤ 0 is marked dead with an
`explosionPosition`. Beams are disposed when they fade out.

**Explosions.** `spawnExplosion(position)` creates 18 cubes that fly outward
and shrink/fade over 1.1 s, then are disposed. Enemies that die (chase or
bullet) set `explosionPosition` and trigger this.

## 7.11 Enemy chase behaviors and attributes

Each `Enemy` carries: `aggression`, `persist`, `health` (100), `chaseState`
(`'none'` | `'chasing'` | `'returning'`), `lostTimer`, `chaseSpeed`,
`giveUpSeconds`, `returnTarget`, `dead`.

Constants per type:

| Type | chaseSpeed (m/s) | giveUpSeconds | aggression | persist |
|---|---|---|---|---|
| drone | 24 | 8 | 0.8 | 0.5 |
| mine | 12 | 5 | 0.4 | 0.2 |
| soldier | 40 | 10 | 1.0 | 0.8 |

When an enemy sees the player (detection zone) and is not already chasing,
it starts chasing: leaves its flock, sets `mode = 'chase'`. While chasing:

- **Mine**: moves toward the player at 12 m/s. If it gets within 10 m, it
detonates (dies, explosion). Gives up after 5 s without seeing the player
and goes free.
- **Drone**: moves toward the player at 24 m/s. If it gets within
`shipRadius + bodyRadius + 4`, it dies (explosion) and calls `onHitPlayer`
(damageShield 10). Gives up after 8 s and returns to the nearest flock
anchor.
- **Soldier**: moves toward the player at 40 m/s until within 20 m, then
stops. Gives up after 10 s and returns to the nearest flock anchor.

Returning enemies fly to the nearest flock anchor position at their chase
speed and stop within 6 m.

## 7.12 Controls, weapons, shield, cargo and exhaust (2026-12-19)

**Controls.** Right mouse button fires (hold to repeat at the weapon's fire
interval: pulse 2.4 s, missile 3 s, heavy 30 s, miner 0.5 s per round). The mouse
wheel in the level cycles the weapon (`pulse → missile → heavy → miner`); the
wheel is captured on `window` before `OrbitControls`, so it changes weapon
instead of zooming. In flight the wheel still zooms. All `OrbitControls` keep
20° off each pole (`minPolarAngle` 20°, `maxPolarAngle` 160°) so the camera no
longer spins at the poles.

**Speed.** `ShipController` doubles thrust (`acceleration × 2`) and boost
(`BOOST_SPEED` 110) for every ship.

**Boost.** Holding space starts a continuous boost; it drains the bar
(`BOOST_DRAIN_SECONDS` 1.6 s) and stops when the key is released or the bar
is empty (`boostDepleted`). The bar then refills over `BOOST_REFILL_SECONDS`
(6 s).

**Engine exhaust.** `ShipController.buildExhaust()` adds one flame mesh to
each `ship-engine` node. Each flame is an open-ended tapered cylinder
(`CylinderGeometry(0.05, 1, 1, 16, 1, true)`) with a shader material: emissive
blue, opaque at the wide end and fading to clear at the tapered tip. It is
hidden when parked, grows with forward speed, and grows longer (up to ~1.9×)
while boosting forward.

**Crosshair.** The centre crosshair uses `textures/crosshair1.png` as a CSS
mask. It stays white and keeps one size for now. `levelBuilder.getAimTarget()`
still tests the view ray against enemy and debris spheres within radar range
for the miner.

**Weapons and ammo.** `level.cargo.ammo` is `{ pulse, missile, heavy, miner }`
(initial 500 / 100 / 10 / 25). Firing spends the selected weapon's ammo and
`updateAmmoHud()` mirrors the counts into `#hudAmmoPulse`, `#hudAmmoMissile`,
`#hudAmmoHeavy`, `#hudAmmoMiner`. The rounded `.hud-ammo-indicator` scrolls
to the selected row with a CSS transform. Bullets reach `radar.maxRadius`
(1.5 × ship length).

**Miner.** Only works on debris under the crosshair. Firing draws a narrow
green glowing beam from the ship to the targeted debris and removes
`MINER_DAMAGE` (10) health per shot. At 0 health the debris piece is removed
and explodes into tiny green cubes (`spawnDebrisExplosion`); its card is
removed.

**Cargo menu.** The `Cargo` HUD button toggles `#cargoMenu`, a floating panel
showing capacity, loot and the ammo count of every weapon, live from
`level.cargo`.

**Shield.** `level.shieldHealth` is 0–100 and `level.shieldRadius` is
`hullRadius × 1.25`. While health > 0, chasing enemies stop at the shield
surface; mines detonate there and call `damageShield(10)`. Each hit flashes
the shield model (`SHIELD_FLASH_SECONDS` 0.6 s) and resets the calm timer.
After 10 s without damage, shield health refills to 100% at
`SHIELD_REFILL_RATE` 25%/s. While health is 0 the shield does not block.

## 8. Key constants at a glance

| Constant | Value | Where | Meaning |
|---|---|---|---|
| `MOTHER_RADIUS` | 50 km | `geometry.js` | Mother sphere radius |
| `SEED_MIN / SEED_MAX` | 11 / 33 | `geometry.js` | Children per hive |
| `HEART_RADIUS` | 0.1 km | `geometry.js` | Heart placed within 100 m of centre |
| `GRANDCHILD_MAX` | 11 | `geometry.js` | Buds per child (min 4) |
| `PATH_MIN/MAX_CHILDREN` | 3 / 5 | selection screen | Route length range |
| `SLIDE`, `TRANSITION_MS` | 300, 950 ms | selection screen | Hive↔yard transition |
| `SHIP_CONTROL` | 40 / 0.96 / 3.5 / 0.4 | selection screen | Thrust, damping, turn, bank |
| `DUNGEON_TO_SHIP_VOLUME` | 26,509 | `levelBuilder.js` | Spawn room volume ÷ hull box volume |
| `CAMERA_FOCAL_LENGTH_MM` | 24 mm | `levelBuilder.js` | Level camera lens |
| `CAMERA_DISTANCE_HULL_RADII` | 6 | `levelBuilder.js` | Camera distance from hull |
| `CAMERA_SIDE_SHIFT` | 0.85 | `levelBuilder.js` | Shift so hull sits left of crosshair |
| `CAMERA_ZOOM_FRACTION` | 0.2 | `levelBuilder.js` | Zoom range ±20% |
| `CAMERA_WALL_SKIN_FRACTION` | 0.05 | `levelBuilder.js` | Gap kept off rock |
| `CORE_DIAMETER_HULL_RADII` | 2.4 | `levelBuilder.js` | Core base size |
| `CORE_MODEL_SCALE` | 5 | `levelBuilder.js` | Core multiplier → 12 hull radii |
| `LOCK_HOLD_MS`, `BANNER_FADE_MS`, `FADE_BLACK_MS` | 1000, 540, 460 ms | `app.js` | Landing sequence timings |
| `ENEMY_COUNT` | 100 | `levelBuilder.js` | Enemies spawned in the play volume |
| `DETECTION_FACTOR` | 1.5 | `enemies.js` | Detection zone radius ÷ body radius |
| `FLASH_SECONDS` | 1.1 s | `enemies.js` | Red flash after seeing the player |
| `RADAR_PERIOD` | 5 s | `levelBuilder.js` | One radar sweep |
| `RADAR_RANGE_SHIP_LENGTHS` | 1.5 | `levelBuilder.js` | Radar range ÷ ship length |
| `DOT_FADE_SECONDS` | 9 s | `radarDisplay.js` | Radar dot fade time |
| `ENEMY_CAVE_MARGIN` | 0.5 m | `levelBuilder.js` | Extra gap for the enemy free-sphere fast path |
| `ENEMY_PROBE_INTERVAL` | 0.25 s | `levelBuilder.js` | Minimum time between rock probes per enemy |
| `FRAME_INTERVAL` | 1/20 s | `radarDisplay.js` | Radar tile draw interval |

---

## 9. Current limitations and open ends

- HUD numbers: hull health and shield are wired to damage; all four ammo
rows (pulse, missile, heavy, miner) mirror the cargo hold; the cargo panel
shows capacity, loot and ammo.
- Enemies now attack (drone hits damage shield; mines detonate) and die from
bullets. There is still no hull damage model, no win/lose condition and no
way to finish a mission except aborting.
- `shipSpeed` and `shipShield` are display-only (shield health is separate).
- The level is one-sided: only flying and aborting exist.
- Only one core model (`core_1.glb`) is used and it sits at the spawn cave's
  centre with no interaction.
- No tests exist. Verification is by `node --check` for syntax and manual
  play in the browser.

---

## 10. Notes and suggested improvements (2026-12-18)

Notes recorded after reviewing the codebase on 2026-12-18.

- **Shield feedback is one-way.** `damageShield()` updates the HUD but does not
  flash the shield mesh or reset any recharge timer; consider a short opacity
  flash on damage and a 10 s out-of-combat refill to 100%.
- **Shield does not block enemies.** Drones still reach the player hitbox and
  call `onHitPlayer`. Consider destroying enemies at the shield radius and
  only damaging the shield (not the hull) while shield health > 0.
- **Mine detonation does not damage the shield.** `onMineExplode` is not wired;
  add it so each mine explosion costs 10 shield health.
- **Ammo UI is not connected to cargo.** `#hudAmmoPulse` is a static 500;
  bind it to `level.cargo.ammo` and update on fire.
- **No cargo inventory UI.** Capacity, ammo and loot are stored but not shown;
  add a small cargo readout in the HUD.
- **No auto-fire.** Firing is right-click only; a toggle for automatic fire
  when an enemy sits in the crosshair would help.
- **Bullet reach is short.** `fireTurrets` targets 150 m; consider extending
  to the radar max range (`1.5 × shipLength`).
- **Soldier chase speed vs. ship speed.** Soldier speed is 40 m/s, described
  as half of player ship speed, but ship speed ranges 80–240 km/s in the yard
  (km/s, not m/s) — units and scaling should be reconciled.
- **Enemy model scale.** Drone and soldier are at 0.25 and mine at 0.5 of the
  body sphere; verify on screen that models read clearly and do not clip.
- **No win/lose or mission end.** Only abort exists; add objectives or a
  failure state when shield/hull reaches 0.
- **No tests.** Add at least a syntax/import smoke test and a small unit test
  for cargo capacity ranges and enemy give-up timers.
- **Performance.** Keep the free-sphere fast path and probe interval for
  enemy rock checks; the radar tile is already capped at 20 fps.
