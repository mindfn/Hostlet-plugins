import { messageGist, stripMentionMarks } from 'hostlet/sdk';
import type { Message } from 'hostlet/sdk';

/**
 * What is read aloud. For a message that is its conclusion — the same choice as the host's gist (the last
 * text part, or the content) but without the gist's length cap — and markdown is turned into speakable text.
 */
export function speechText(source: Pick<Message, 'content' | 'attachments' | 'parts'> | string): string {
  const text = typeof source === 'string' ? source : conclusion(source);
  return speakable(text);
}

function conclusion(message: Pick<Message, 'content' | 'attachments' | 'parts'>): string {
  const said = message.parts.flatMap((part) => (part.type === 'text' && part.text.trim() && part.text.trim() !== 'NO_REPLY' ? [part.text.trim()] : []));
  if (said.length > 1) return said[said.length - 1]!;
  // One text part or none: the host's own choice, which also drops leading attachment marks.
  return said.length === 1 ? said[0]! : messageGist(message);
}

export function speakable(markdown: string): string {
  return stripMentionMarks(markdown)
    .replace(/```[\s\S]*?```/g, '（代码略）')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '链接')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, '')
    .replace(/\|/g, '，')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/(?<![\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}
