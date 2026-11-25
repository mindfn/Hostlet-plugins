import type { Entity, EntityType, EntityView } from './model.ts';
import { normalized, uniqueNames, words } from './model.ts';

type Match = { tokens: string[]; id: string };

export class Catalog {
  readonly entities = new Map<string, EntityView>();
  private readonly redirects = new Map<string, string>();
  private readonly names = new Map<string, string[]>();
  private readonly starts = new Map<string, Match[]>();

  constructor(seeds: EntityView[], curated: Iterable<Entity>) {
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
      const known = [item.name, ...item.aliases].map((name) => curatedNames.get(item.type + ':' + normalized(name))).find(Boolean);
      if (known) {
        this.redirects.set(item.id, known);
        const target = this.entities.get(known)!;
        target.aliases = uniqueNames([...target.aliases, item.name, ...item.aliases]).filter((name) => normalized(name) !== normalized(target.name));
      } else {
        this.entities.set(item.id, { ...item });
      }
    }
    for (const item of this.entities.values()) {
      if (item.state !== 'active') continue;
      for (const name of [item.name, ...item.aliases]) {
        const key = normalized(name);
        const matches = this.names.get(key) ?? [];
        if (!matches.includes(item.id)) matches.push(item.id);
        this.names.set(key, matches);
        const tokens = words(name, false);
        if (!tokens.length) continue;
        const first = tokens[0]!;
        const entries = this.starts.get(first) ?? [];
        entries.push({ tokens, id: item.id });
        this.starts.set(first, entries);
      }
    }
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
