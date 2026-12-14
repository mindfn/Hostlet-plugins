import type { Facts } from '../store.ts';

export type Scope = { entityIds: string[]; docAnchors: string[] };
export type Binding = { id: string; names: string[]; keys: string[] };
export type Mutation = { kind: 'rebuild'; facts: Facts } | { kind: 'entities'; bindings: Binding[]; written: string[] };
export type Projection = { sourceRevision: number; delta: number };
export type Checkpoint = { busy: number; log: number; checkpointed: number };
export type StageJob = { databasePath: string; stagingPath: string; mutation: Mutation };
