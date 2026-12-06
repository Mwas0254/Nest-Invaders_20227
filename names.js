/**
 * Random names: a pair of words followed by digits, so every hive and every
 * hull reads as a designation rather than a dictionary word.
 */

const HIVE_FIRST = [
  'Ash', 'Ember', 'Void', 'Gloam', 'Rust', 'Cinder', 'Hollow', 'Nadir',
  'Umbral', 'Sable', 'Frost', 'Marrow', 'Thorn', 'Quill', 'Vesper', 'Dross',
  'Pyre', 'Wraith', 'Onyx', 'Lumen', 'Salt', 'Gale', 'Copper', 'Dusk',
];

const HIVE_SECOND = [
  'Vault', 'Spire', 'Bloom', 'Reach', 'Coil', 'Drift', 'Ward', 'Husk',
  'Cradle', 'March', 'Veil', 'Keep', 'Tide', 'Fault', 'Nest', 'Shell',
  'Choir', 'Relay', 'Crown', 'Hollow', 'Moor', 'Lantern', 'Garden', 'Rift',
];

const SHIP_FIRST = [
  'Iron', 'Ashen', 'Lunar', 'Cobalt', 'Rusted', 'Pale', 'Gilded', 'Hollow',
  'Swift', 'Grim', 'Solar', 'Silent', 'Bitter', 'Glass', 'Ember', 'Storm',
];

const SHIP_SECOND = [
  'Kestrel', 'Hammer', 'Warden', 'Comet', 'Falcon', 'Lance', 'Nomad',
  'Tempest', 'Vigil', 'Corsair', 'Harrier', 'Bastion', 'Rook', 'Sparrow',
  'Talon', 'Wanderer',
];

const pick = (list) => list[Math.floor(Math.random() * list.length)];

const digits = (count) => String(Math.floor(Math.random() * 10 ** count)).padStart(count, '0');

/** e.g. "Ash Vault 4471" */
export function hiveName() {
  return `${pick(HIVE_FIRST)} ${pick(HIVE_SECOND)} ${digits(4)}`;
}

/** e.g. "Iron Kestrel 07" */
export function shipName() {
  return `${pick(SHIP_FIRST)} ${pick(SHIP_SECOND)} ${digits(2)}`;
}
