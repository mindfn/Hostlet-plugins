import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { realpathSync } from 'node:fs';
import { testHost } from '../../../hostlet/tests/helpers.ts';

const pkg = realpathSync(new URL('..', import.meta.url));
const LATEST_URL = 'https://registry.npmjs.org/%40deepseek-ai%2Fdsh/latest';

type OpResult = { state?: string; step?: string; label?: string };

/** A `dsh` on PATH that only answers `--version`, plus an npm registry stub for the `latest` tag. */
function fakeClient(t: TestContext, version: () => string, latest: () => string) {
  const bin = mkdtempSync(join(tmpdir(), 'fake-dsh-bin-'));
  const script = join(bin, 'dsh');
  writeFileSync(script, '#!/bin/sh\nprintf "%s\\n" "$(cat "$0.version")"\n');
  chmodSync(script, 0o755);
  const writeVersion = () => writeFileSync(`${script}.version`, version());
  writeVersion();
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
  const seen: string[] = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('https://registry.npmjs.org/')) return realFetch(input, init);
    seen.push(url);
    return new Response(JSON.stringify({ version: latest() }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(bin, { recursive: true, force: true });
  });
  return { seen, writeVersion };
}

async function installedHost(t: TestContext) {
  const h = await testHost();
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: pkg } });
  const invoke = (name: string) => entry.invoke(name, {}) as Promise<OpResult>;
  return { invoke };
}

test('offers an npm upgrade and reports updates from the latest tag only', async (t) => {
  let version = 'dsh 0.2.2-rc.5';
  let latest = '0.3.0-rc.4';
  const client = fakeClient(t, () => version, () => latest);
  const { invoke } = await installedHost(t);

  const checked = await invoke('adapter_deepseek.client_check');
  assert.match(checked.label ?? '', /0\.2\.2-rc\.5 → 0\.3\.0-rc\.4/);
  assert.ok(client.seen.length > 0 && client.seen.every((url) => url === LATEST_URL), client.seen.join(', '));

  const status = await invoke('adapter_deepseek.client_status');
  assert.equal(status.step, 'upgrade');
  assert.match(status.label ?? '', /npm install -g @deepseek-ai\/dsh@latest/);

  // A stable install is not nudged onto a release candidate, and a stable release is offered.
  version = 'dsh 0.2.0';
  client.writeVersion();
  assert.match((await invoke('adapter_deepseek.client_check')).label ?? '', /已是最新/);
  latest = '0.4.0';
  assert.match((await invoke('adapter_deepseek.client_check')).label ?? '', /0\.2\.0 → 0\.4\.0/);
});
