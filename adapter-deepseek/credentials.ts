import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CREDENTIALS_FILE = '.credentials.yaml';
const ACCOUNT_GRANT_KEY = 'deepseek-account-platform/default';

const indentOf = (line: string): number => line.length - line.trimStart().length;

const unquote = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

const splitEntry = (line: string): { key: string; value: string } | undefined => {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  const colon = trimmed.indexOf(':');
  if (colon === -1) return undefined;
  return { key: unquote(trimmed.slice(0, colon)), value: unquote(trimmed.slice(colon + 1)) };
};

/**
 * Read the DeepSeek account grant token from `dsh-credentials-local`'s v1 YAML store.
 * Returns `undefined` when absent or without a valid `deepseek-account-platform/default` grant.
 */
export function readAccountToken(dshHome: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(dshHome, CREDENTIALS_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  const lines = text.split(/\r?\n/);
  let hasV1 = false;
  let recordsIndent = -1;
  let grantIndent = -1;
  let payloadIndent = -1;
  let isGrant = false;
  let token = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = indentOf(line);
    const entry = splitEntry(line);
    if (!entry) continue;

    if (indent === 0) {
      if (entry.key === 'version' && entry.value === '1') hasV1 = true;
      recordsIndent = entry.key === 'records' ? 0 : -1;
      grantIndent = -1;
      payloadIndent = -1;
      continue;
    }
    if (recordsIndent === -1) continue;
    if (grantIndent !== -1 && indent <= grantIndent) {
      grantIndent = -1;
      payloadIndent = -1;
    }
    if (grantIndent === -1) {
      if (entry.key === ACCOUNT_GRANT_KEY) grantIndent = indent;
      continue;
    }
    if (payloadIndent !== -1 && indent <= payloadIndent) payloadIndent = -1;
    if (payloadIndent === -1) {
      if (entry.key === 'kind' && entry.value === 'grant') isGrant = true;
      else if (entry.key === 'payload') payloadIndent = indent;
    } else if (entry.key === 'token' && entry.value) {
      token = entry.value;
    }
  }

  return hasV1 && isGrant && token ? token : undefined;
}
