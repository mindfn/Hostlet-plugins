import { isIPv6 } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';

export function consoleResolverArgs(entryUrl: string): string[] {
  // entry.url currently emits an unbracketed address for an IPv6 listener.
  const ipv6 = /^http:\/\/(.*):(\d+)$/.exec(entryUrl);
  const target = new URL(ipv6 && isIPv6(ipv6[1]!) ? `http://[${ipv6[1]}]:${ipv6[2]}` : entryUrl);
  if (target.protocol !== 'http:') return []; // The desktop socket has no browser-accessible TCP address.
  const hosts = new Set(['127.0.0.1', 'localhost', '[::1]', target.hostname]);
  if (target.hostname === '0.0.0.0' || target.hostname === '[::]') {
    hosts.add(hostname().toLowerCase());
    for (const interfaces of Object.values(networkInterfaces())) {
      for (const address of interfaces ?? []) if (address.family === 'IPv4') hosts.add(address.address);
    }
  }
  const port = target.port || '80';
  return [`--host-resolver-rules=${[...hosts].map((host) => `MAP ${host}:${port} ^NOTFOUND`).join(',')}`];
}
