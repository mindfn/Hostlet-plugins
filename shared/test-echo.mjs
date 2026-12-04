import { fileURLToPath } from 'node:url';

/** The adapter-echo package beside these connectors in the plugins repository. */
export const echoAdapterDir = fileURLToPath(new URL('../adapter-echo', import.meta.url));

/**
 * Install this repository's adapter-echo into a freshly started test host through the normal
 * install operation. Hostlet no longer ships Echo; an installed copy persists in the host home,
 * so restarts on the same home reuse it and need not call this again.
 */
export async function installEchoAdapter(host) {
  const entry = host.runtime.get('entry');
  const before = await entry.invoke('host.plugins', {});
  const present = before.find((plugin) => plugin.name === 'adapter-echo');
  if (present?.external && present.state === 'started') return;
  await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: echoAdapterDir }, ...(present ? { replace: true } : {}) });
  const installed = (await entry.invoke('host.plugins', {})).find((plugin) => plugin.name === 'adapter-echo');
  if (installed?.state !== 'started') throw new Error('adapter-echo did not start: ' + JSON.stringify(installed));
}
