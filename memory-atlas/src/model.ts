import { createHash } from 'node:crypto';
import type { MemoryDoc, NoteSource } from 'hostlet/sdk';
import type { Revision } from './ledger.ts';

export const entityTypes = ['person', 'project', 'concept', 'tool', 'artifact'] as const;
export const dimensions = ['taste', 'principle', 'fact', 'habit'] as const;
export const eventKinds = ['decision', 'correction', 'milestone', 'preference'] as const;
export const edgeKinds = ['parent', 'topic_ref', 'thread', 'chat_link', 'mentions', 'about'] as const;
export type EntityType = typeof entityTypes[number];
export type Dimension = typeof dimensions[number];
export type EventKind = typeof eventKinds[number];
export type EdgeKind = typeof edgeKinds[number];
export type Source = NoteSource & { topicId: string };
export type Entity = Revision & { name: string; type: EntityType; aliases: string[]; summary: string; mergedInto?: string };
export type EntityView = Entity & { automatic: boolean };
export type Profile = Revision & { subject: string; dimension: Dimension; text: string; source: Source; reason?: string };
export type TimelineEvent = Revision & { kind: EventKind; title: string; summary: string; who: string; entities: string[]; at: number; source: Source; reason?: string };
export type Family = 'corpus' | 'profile' | 'event';
export type Passage = { heading: string; line: number; endLine: number; body: string; tokens: string[] };
export type Edge = { source: string; target: string; kind: EdgeKind };
export type Mention = { docId: string; entityId: string; line: number; endLine: number; heading?: string; excerpt: string; source: Source };

const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const identifiers = /artifacts\/[^\s/\x60<>"#?\[\]()]+\.(?:md|txt)(?![\p{L}\p{N}_.-])|[a-z0-9]+(?:[._-][a-z0-9]+)+/giu;
const stopwords = new Set('a an and are as at be by for from how i in is it of on or the to was were with you 的 了 与 和 把 是 在 我 你 请 什么 怎么 如何'.split(' '));
export const normalized = (text: string) => text.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ');
export const uniqueNames = (names: string[]) => [...new Map(names.filter((name) => name.trim()).map((name) => [normalized(name), name.trim()])).values()];
export const entityId = (type: EntityType, key: string) => 'ae_' + createHash('sha256').update(type + '\0' + normalized(key)).digest('hex').slice(0, 20);

export function words(text: string, searchable = true): string[] {
  const input = text.normalize('NFC').toLowerCase();
  const tokens: string[] = [];
  const segment = (part: string) => {
    for (const item of segmenter.segment(part)) {
      if (item.isWordLike && (!searchable || !stopwords.has(item.segment))) tokens.push(item.segment);
    }
  };
  let cursor = 0;
  for (const match of input.matchAll(identifiers)) {
    segment(input.slice(cursor, match.index));
    tokens.push(match[0]);
    cursor = match.index + match[0].length;
  }
  segment(input.slice(cursor));
  return tokens;
}

export function passages(doc: MemoryDoc): Passage[] {
  const lines = doc.text.split(/\r?\n/);
  const result: Passage[] = [];
  let start = 0, heading = '', fence = '';
  const add = (end: number) => {
    while (end > start && !lines[end - 1]!.trim()) end--;
    if (end <= start) return;
    const body = lines.slice(start, end).join('\n');
    result.push({ heading, line: start + 1, endLine: end, body, tokens: words(body, false) });
  };
  if (doc.kind === 'file' && /\.md$/i.test(doc.meta?.relPath ?? '')) {
    for (const [i, text] of lines.entries()) {
      const marker = text.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
      if (fence) {
        if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
        continue;
      }
      if (marker) { fence = marker[1]!; continue; }
      const title = text.match(/^ {0,3}#{1,3}[ \t]+(.+?)[ \t]*$/)?.[1];
      if (!title) continue;
      add(i);
      start = i;
      heading = title.replace(/[ \t]+#+$/, '');
    }
  }
  add(lines.length);
  if (!result.length) result.push({ heading, line: 1, endLine: 1, body: '', tokens: [] });
  return result;
}

export function structural(doc: MemoryDoc): Edge[] {
  const result: Edge[] = [];
  const link = (target: string, kind: EdgeKind) => { if (target !== doc.id) result.push({ source: doc.id, target, kind }); };
  if (doc.kind === 'topic') {
    if (doc.meta?.parentId) link('topic:' + doc.meta.parentId, 'parent');
    for (const ref of doc.meta?.topicRefs ?? []) link('topic:' + ref, 'topic_ref');
  }
  if (doc.kind === 'message') {
    for (const target of [doc.meta?.thread, doc.meta?.replyTo]) if (target) link(target, 'thread');
  }
  for (const match of doc.text.matchAll(/#chat-(top_[\w-]+)(?:\/(msg_[\w-]+))?/g)) link(match[2] ?? 'topic:' + match[1], 'chat_link');
  return result;
}

export function seed(type: EntityType, key: string, name: string, aliases: string[] = []): EntityView {
  return { id: entityId(type, key), type, name, aliases: uniqueNames(aliases), summary: '', version: 0, state: 'active', createdAt: 0, updatedAt: 0, automatic: true };
}

export const unregisteredPerson = (name: string) => seed('person', 'name:' + name, name);

export const artifactPath = (doc?: string) => doc?.match(/^artifacts\/[^/]+?\.(?:md|txt)(?=$|\s)/i)?.[0];
export function sourceOf(doc: MemoryDoc): Source | undefined {
  if (doc.meta?.source?.topicId) return { ...doc.meta.source, topicId: doc.meta.source.topicId };
  if (!doc.topicId) return undefined;
  return { topicId: doc.topicId, ...(doc.kind === 'message' ? { messageId: doc.id } : {}),
    ...(doc.meta?.relPath ? { doc: doc.meta.relPath } : {}) };
}
