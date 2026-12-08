import type { Store } from './store.js';

// Persist the delegation setting once for agents created before it existed. It is off unless the
// owner turns it on; names and prompt text never grant capabilities.
export function migrateAgentCapabilities(store: Store) {
  if (store.setting('migration.agent-capabilities')) return;
  store.db.transaction(() => {
    for (const row of store.all('SELECT id,data FROM employees')) {
      const employee = JSON.parse(row.data);
      if (typeof employee.canDelegate === 'boolean') continue;
      employee.canDelegate = false;
      store.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify(employee), row.id);
    }
    store.set('migration.agent-capabilities', true);
  })();
}
