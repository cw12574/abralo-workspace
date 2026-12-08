import { z } from 'zod';
import type { Store } from './store.js';

const key = (userId: string) => 'employees.order.' + userId;
const Body = z.object({ ids: z.array(z.string().min(1).max(100)).max(1000) });

/** Each person's sidebar order, saved with the workspace so every device shows the same list. */
export function registerEmployeeOrderRoutes(app: any, store: Store) {
  app.get('/api/employee-order', async (req: any) => ({ ids: store.setting(key(req.user.id), null) }));
  app.put('/api/employee-order', async (req: any) => {
    const ids = [...new Set(Body.parse(req.body).ids)];
    store.set(key(req.user.id), ids);
    // Other open devices for this person reorder at once.
    store.emit('employees.order', null, { ids }, req.user.id);
    return { ids };
  });
}
