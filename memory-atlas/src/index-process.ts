import { Store } from './store.ts';

const store = new Store();
const writes = new Set<keyof Store>(['open', 'finish', 'upsert', 'remove', 'removeTopic', 'updateFacts']);
const reads = new Set<keyof Store>(['search', 'consumption', 'mentions', 'entityNotes', 'orphans', 'graph', 'fingerprints', 'vectorCount', 'pendingVectors']);
type Request = { id: number; method: keyof Store; args: unknown[] };

// Single writer queue serializes source mutations, entity publication, and vector commits.
// Public read methods bypass the writer queue on a dedicated read-only WAL connection whenever
// the index is ready, so reads never stall behind staging or background vector writes.
let writeQueue = Promise.resolve();

function dispatchRead({ id, method, args }: Request) {
  try {
    const value = Reflect.apply(store[method], store, args);
    if (process.connected) process.send!({ id, value });
  } catch (error) {
    if (process.connected) process.send!({ id, error });
  }
}

process.on('message', (req: Request) => {
  if (reads.has(req.method) && store.canRead()) {
    dispatchRead(req);
    return;
  }
  writeQueue = writeQueue.then(async () => {
    try {
      const value = await Reflect.apply(store[req.method], store, req.args);
      const snapshot = writes.has(req.method) ? store.snapshot() : undefined;
      if (process.connected) process.send!({ id: req.id, value, snapshot });
    } catch (error) {
      if (process.connected) process.send!({ id: req.id, error });
    }
  });
});
