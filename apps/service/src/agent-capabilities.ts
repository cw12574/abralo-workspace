import type { Store } from './store.js';

// Agents created before the delegation setting existed have no saved choice, so they get the
// default (see delegatesToAnyone in projects.ts). Names and prompt text never grant capabilities.
// Installs that already ran this kept the value it saved then.
export function migrateAgentCapabilities(store: Store) {
  if (store.setting('migration.agent-capabilities')) return;
  store.set('migration.agent-capabilities', true);
}
