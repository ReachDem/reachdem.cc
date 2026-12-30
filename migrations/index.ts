import * as migration_20261228_125545_initial from './20261228_125545_initial';

export const migrations = [
  {
    up: migration_20261228_125545_initial.up,
    down: migration_20261228_125545_initial.down,
    name: '20261228_125545_initial'
  },
];
