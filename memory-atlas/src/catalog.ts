import type { Entity, EntityType, EntityView } from './model.ts';
import { normalized, uniqueNames, words } from './model.ts';

type Match = { tokens: string[]; id: string };

type Changes<T> = [string, T | undefined][];
export type DirectoryPatch = {
  entities: Changes<EntityView>; redirects: Changes<string>; names: Changes<string[]>;
};

function diff<T>(current: Map<string, T>, old?: Map<string, T>): Changes<T> {
  const changes: Changes<T> = [];
  for (const [id, value] of current) {
    if (!old || (old.get(id) !== value && JSON.stringify(old.get(id)) !== JSON.stringify(value))) changes.push([id, value]);
  }
  if (old) for (const id of old.keys()) if (!current.has(id)) changes.push([id, undefined]);
  return changes;
}

function apply<T>(map: Map<string, T>, changes: Changes<T>) {
  for (const [id, value] of changes) {
    if (value === undefined) map.delete(id);
    else map.set(id, value);
  }
}

// The host only needs name resolution for editing facts. Keep the tokenizer and postings in the worker.
export class Directory {
  readonly entities = new Map<string, EntityView>();
  protected readonly redirects = new Map<string, string>();
  protected readonly names = new Map<string, string[]>();

  patch(old?: Directory): DirectoryPatch {
    return { entities: diff(this.entities, old?.entities), redirects: diff(this.redirects, old?.redirects),
      names: diff(this.names, old?.names) };
  }

  apply(patch: DirectoryPatch) {
    apply(this.entities, patch.entities);
    apply(this.redirects, patch.redirects);
    apply(this.names, patch.names);
  }

  get(key: string): EntityView | undefined {
    return this.entities.get(key);
  }

  resolve(name: string, type?: EntityType): EntityView | undefined {
    let key = name;
    // A merge may target a record that is merged again later.
    while (this.redirects.has(key)) key = this.redirects.get(key)!;
    const direct = this.entities.get(key);
    const choices = direct ? [direct] : (this.names.get(normalized(name)) ?? []).map((id) => this.entities.get(id)!);
    return choices.find((item) => item.state === 'active' && (!type || item.type === type));
  }
}

export class Catalog extends Directory {
  private readonly starts = new Map<string, Match[]>();

  private readonly tokenized = new Map<string, string[]>();

  constructor(seeds: EntityView[], curated: Iterable<Entity>, previous?: Catalog) {
    super();
    for (const item of curated) this.entities.set(item.id, { ...item, automatic: false });
    const curatedNames = new Map<string, string>();
    for (const item of this.entities.values()) {
      if (item.state === 'active') {
        for (const name of [item.name, ...item.aliases]) curatedNames.set(item.type + ':' + normalized(name), item.id);
      }
      if (item.mergedInto) this.redirects.set(item.id, item.mergedInto);
    }
    for (const item of seeds) {
      if (this.entities.has(item.id)) continue;
      const known = item.state === 'active'
        ? [item.name, ...item.aliases].map((name) => curatedNames.get(item.type + ':' + normalized(name))).find(Boolean)
        : undefined;
      if (known) {
        this.redirects.set(item.id, known);
        const target = this.entities.get(known)!;
        target.aliases = uniqueNames([...target.aliases, item.name, ...item.aliases]).filter((name) => normalized(name) !== normalized(target.name));
      } else {
        this.entities.set(item.id, item);
      }
    }
    for (const item of this.entities.values()) {
      if (item.state !== 'active') continue;
      for (const name of [item.name, ...item.aliases]) {
        const key = normalized(name);
        const matches = this.names.get(key) ?? [];
        if (!matches.includes(item.id)) matches.push(item.id);
        this.names.set(key, matches);
        const tokens = previous?.tokenized.get(name) ?? words(name, false);
        this.tokenized.set(name, tokens);
        if (!tokens.length) continue;
        const first = tokens[0]!;
        const entries = this.starts.get(first) ?? [];
        entries.push({ tokens, id: item.id });
        this.starts.set(first, entries);
      }
    }
  }

  matches(tokens: string[]): Set<string> {
    const found = new Set<string>();
    for (const [i, token] of tokens.entries()) {
      for (const entry of this.starts.get(token) ?? []) {
        if (entry.tokens.every((word, offset) => tokens[i + offset] === word)) found.add(entry.id);
      }
    }
    return found;
  }
}
