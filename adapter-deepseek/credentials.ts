import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CREDENTIALS_FILE = '.credentials.yaml';
export const ACCOUNT_GRANT_KEY = 'deepseek-account-platform/default';

export interface AccountGrant {
  token: string;
  issuer: string;
}

const stripQuotes = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
};

const indentOf = (line: string): number => line.length - line.trimStart().length;

const parseKeyLine = (line: string): { key: string; value: string } | undefined => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let i = 1;
    while (i < trimmed.length) {
      if (quote === '"' && trimmed[i] === '\\') {
        i += 2;
        continue;
      }
      if (trimmed[i] === quote) {
        if (quote === "'" && trimmed[i + 1] === "'") {
          i += 2;
          continue;
        }
        break;
      }
      i += 1;
    }
    const colon = trimmed.indexOf(':', i + 1);
    if (colon === -1) return undefined;
    return { key: stripQuotes(trimmed.slice(0, colon)), value: trimmed.slice(colon + 1).trim() };
  }
  const colon = trimmed.indexOf(':');
  if (colon === -1) return undefined;
  return { key: trimmed.slice(0, colon).trim(), value: trimmed.slice(colon + 1).trim() };
};

interface SectionSpan {
  start: number;
  end: number;
  indent: number;
}

function findNestedEntry(lines: string[], parentKey: string, entryKey: string): SectionSpan | undefined {
  let parentIndent = -1;
  let inParent = false;
  let childIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = indentOf(line);
    if (!inParent) {
      if (indent === 0) {
        const parsed = parseKeyLine(line);
        if (parsed?.key === parentKey) {
          inParent = true;
          parentIndent = indent;
        }
      }
      continue;
    }
    if (indent <= parentIndent) {
      inParent = false;
      continue;
    }
    if (childIndent === -1) childIndent = indent;
    if (indent !== childIndent) continue;
    const parsed = parseKeyLine(line);
    if (parsed?.key !== entryKey) continue;
    let end = i + 1;
    while (end < lines.length) {
      const next = lines[end]!;
      const nextTrimmed = next.trim();
      if (nextTrimmed && !nextTrimmed.startsWith('#') && indentOf(next) <= indent) break;
      end += 1;
    }
    return { start: i, end, indent };
  }
  return undefined;
}

/**
 * Parse a `dsh` `.credentials.yaml` (v1 layout) and extract the DeepSeek account grant if valid.
 * Supports both standard YAML block mapping written by `dsh-credentials-local` and JSON-formatted YAML.
 */
export function parseAccountGrant(text: string): AccountGrant | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{')) {
    try {
      const doc = JSON.parse(trimmed) as {
        version?: unknown;
        records?: Record<string, { kind?: unknown; payload?: { token?: unknown; issuer?: unknown } }>;
      };
      if (doc.version !== 1) return undefined;
      const rec = doc.records?.[ACCOUNT_GRANT_KEY];
      if (rec?.kind !== 'grant') return undefined;
      const token = rec.payload?.token;
      const issuer = rec.payload?.issuer;
      if (typeof token === 'string' && token.length > 0 && typeof issuer === 'string' && issuer.length > 0) {
        return { token, issuer };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  const lines = text.split(/\r?\n/);
  const hasV1 = lines.some((line) => indentOf(line) === 0 && parseKeyLine(line)?.key === 'version' && stripQuotes(parseKeyLine(line)!.value) === '1');
  if (!hasV1) return undefined;

  const span = findNestedEntry(lines, 'records', ACCOUNT_GRANT_KEY);
  if (!span) return undefined;

  let kind = '';
  let inPayload = false;
  let payloadIndent = -1;
  let token = '';
  let issuer = '';

  for (let i = span.start + 1; i < span.end; i += 1) {
    const line = lines[i]!;
    const lineTrimmed = line.trim();
    if (!lineTrimmed || lineTrimmed.startsWith('#')) continue;
    const indent = indentOf(line);
    const parsed = parseKeyLine(line);
    if (!parsed) continue;
    if (inPayload && indent <= payloadIndent) inPayload = false;
    if (!inPayload) {
      if (parsed.key === 'kind') kind = stripQuotes(parsed.value);
      else if (parsed.key === 'payload') {
        inPayload = true;
        payloadIndent = indent;
      }
    } else {
      if (parsed.key === 'token') token = stripQuotes(parsed.value);
      else if (parsed.key === 'issuer') issuer = stripQuotes(parsed.value);
    }
  }

  if (kind !== 'grant' || !token || !issuer) return undefined;
  return { token, issuer };
}

/** Read the stored DeepSeek account grant from `$DSH_HOME/.credentials.yaml`. Returns `undefined` when absent. */
export function readAccountGrant(dshHome: string): AccountGrant | undefined {
  const file = join(dshHome, CREDENTIALS_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return parseAccountGrant(text);
}

export function hasAccountGrant(dshHome: string): boolean {
  return readAccountGrant(dshHome) !== undefined;
}

function hasRemainingEntries(lines: string[]): boolean {
  let section: 'refs' | 'records' | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = indentOf(line);
    if (indent === 0) {
      const parsed = parseKeyLine(line);
      section = parsed?.key === 'refs' || parsed?.key === 'records' ? parsed.key : undefined;
      if (section && parsed && parsed.value && parsed.value !== '{}' && parsed.value !== 'null') return true;
      continue;
    }
    if (section) return true;
  }
  return false;
}

/**
 * Remove only `records['deepseek-account-platform/default']` from `$DSH_HOME/.credentials.yaml`.
 * Deletes the file when no other refs or records remain; otherwise rewrites atomically with mode 0600.
 */
export function removeAccountGrant(dshHome: string): boolean {
  const file = join(dshHome, CREDENTIALS_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }

  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const doc = JSON.parse(trimmed) as { version?: unknown; refs?: Record<string, unknown>; records?: Record<string, unknown> };
      if (!doc.records || !(ACCOUNT_GRANT_KEY in doc.records)) return false;
      delete doc.records[ACCOUNT_GRANT_KEY];
      if (Object.keys(doc.records).length === 0) delete doc.records;
      const hasRefs = doc.refs && Object.keys(doc.refs).length > 0;
      const hasRecords = doc.records && Object.keys(doc.records).length > 0;
      if (!hasRefs && !hasRecords) {
        rmSync(file, { force: true });
      } else {
        writeAtomicOwnerOnly(file, `${JSON.stringify(doc, null, 2)}\n`);
      }
      return true;
    } catch {
      return false;
    }
  }

  const lines = text.split(/\r?\n/);
  const span = findNestedEntry(lines, 'records', ACCOUNT_GRANT_KEY);
  if (!span) return false;
  const remaining = [...lines.slice(0, span.start), ...lines.slice(span.end)];
  if (!hasRemainingEntries(remaining)) {
    rmSync(file, { force: true });
    return true;
  }
  // Remove an empty `records:` header left behind if no records remain under it.
  const cleaned = pruneEmptyRecordsHeader(remaining);
  writeAtomicOwnerOnly(file, `${cleaned.join('\n').replace(/\n*$/, '\n')}`);
  return true;
}

function pruneEmptyRecordsHeader(lines: string[]): string[] {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (indentOf(line) !== 0 || parseKeyLine(line)?.key !== 'records') continue;
    let hasChild = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j]!;
      const t = next.trim();
      if (!t || t.startsWith('#')) continue;
      if (indentOf(next) === 0) break;
      hasChild = true;
      break;
    }
    if (!hasChild) return [...lines.slice(0, i), ...lines.slice(i + 1)];
  }
  return lines;
}

function writeAtomicOwnerOnly(file: string, content: string): void {
  const temp = `${file}.hostlet-${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
