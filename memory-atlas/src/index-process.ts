import { Store } from './store.ts';

const store = new Store();
const writes = new Set<keyof Store>(['open', 'finish', 'upsert', 'remove', 'removeTopic', 'updateFacts']);
type Request = { id: number; method: keyof Store; args: unknown[] };

// Like Clowder's evidence writer queue, one owner serializes source mutations and publication.
let queue = Promise.resolve();
process.on('message', ({ id, method, args }: Request) => {
  queue = queue.then(async () => {
    try {
      const value = await Reflect.apply(store[method], store, args);
      const snapshot = writes.has(method) ? store.snapshot() : undefined;
      if (process.connected) process.send!({ id, value, snapshot });
    } catch (error) {
      if (process.connected) process.send!({ id, error });
    }
  });
});
