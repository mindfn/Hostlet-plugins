import { cpSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { testDirectory, testHost } from '../../../hostlet/tests/helpers.ts';

const pkg = realpathSync(new URL('..', import.meta.url));

/** Install this package into a running test host as Hostlet does in production; returns the installed copy's directory. */
export async function installDev(t: Awaited<ReturnType<typeof testHost>>) {
  const entry = t.host.runtime.get('entry');
  const path = testDirectory('software-dev-package-');
  for (const file of [...JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).files, 'package.json']) {
    cpSync(join(pkg, file), join(path, file), { recursive: true });
  }
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path } });
  return join(t.home, 'plugins', 'software-dev');
}

/** A test host running software-dev as an installed external plugin. */
export async function devHost({ install = true } = {}) {
  const t = await testHost();
  const installed = install ? await installDev(t) : join(t.home, 'plugins', 'software-dev');
  return { ...t, installed };
}
