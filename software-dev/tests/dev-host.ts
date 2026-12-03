import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { testHost } from '../../../hostlet/tests/helpers.ts';

const pkg = realpathSync(new URL('..', import.meta.url));

/** Install this package into a running test host as Hostlet does in production; returns the installed copy's directory. */
export async function installDev(t: Awaited<ReturnType<typeof testHost>>) {
  const entry = t.host.runtime.get('entry');
  // Hosts from before the split still ship a built-in review plugin with the same operations and service.
  const plugins = await entry.invoke('host.plugins', {}) as { name: string; external?: boolean }[];
  if (plugins.some((one) => one.name === 'review' && !one.external)) {
    await entry.invoke('host.plugin_switch', { name: 'review', action: 'disable' });
  }
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: pkg } });
  return join(t.home, 'plugins', 'software-dev');
}

/** A test host running software-dev as an installed external plugin. */
export async function devHost({ install = true } = {}) {
  const t = await testHost();
  const installed = install ? await installDev(t) : join(t.home, 'plugins', 'software-dev');
  return { ...t, installed };
}
