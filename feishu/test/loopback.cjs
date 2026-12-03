// Preload only for the isolated acceptance run (also inherited by SDK workers).
const https = require('node:https');
const official = new Set(['open.feishu.cn', 'open.larksuite.com', 'accounts.feishu.cn', 'accounts.larksuite.com']);
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (official.has(url.hostname)) {
    const headers = new Headers(init?.headers);
    headers.set('x-fixture-host', url.hostname);
    return nativeFetch(new URL(url.pathname + url.search, process.env.FEISHU_FIXTURE_ORIGIN), { ...init, headers });
  }
  if (!loopback.has(url.hostname)) throw new Error('Unexpected test destination');
  return nativeFetch(input, init);
};
const original = https.request;
https.request = function (options, ...args) {
  const hostname = options.hostname ?? (typeof options === 'string' ? new URL(options).hostname : undefined);
  if (!loopback.has(hostname)) throw new Error('Unexpected SDK test destination');
  return original.call(this, options, ...args);
};
