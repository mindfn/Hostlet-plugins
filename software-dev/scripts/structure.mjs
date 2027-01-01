import { posix as path } from 'node:path';
import { createHash } from 'node:crypto';
import parser from '../vendor/parser.cjs';

const script = /\.[cm]?[jt]sx?$/i;
const functionNode = /^(?:(?:Arrow)?FunctionExpression|FunctionDeclaration|(?:Class(?:Private)?|Object)Method)$/;
const under = (name, prefix) => name === prefix || name.startsWith(prefix + '/');

function examine(name, text, info) {
  const plugins = ['decorators-legacy'];
  if (/\.(?:[cm]?ts|tsx)$/i.test(name)) plugins.push(['typescript', { dts: /\.d\.[cm]?ts$/i.test(name) }]);
  if (/\.(?:[cm]?jsx?|tsx)$/i.test(name)) plugins.push('jsx');
  const ast = parser.parse(text, {
    sourceType: 'unambiguous',
    plugins,
  });
  const imports = new Set(), nodes = [ast.program];
  while (nodes.length) {
    const node = nodes.pop();
    if (!node?.type) continue;
    if (functionNode.test(node.type) && node.body?.loc) {
      const lines = node.loc.end.line - node.loc.start.line + 1;
      if (lines > info.longest) { info.longest = lines; info.start = node.loc.start.line; }
    }
    const spec = node.source ?? (node.type === 'CallExpression' && (node.callee?.name === 'require' || node.callee?.type === 'Import')
      ? node.arguments[0] : undefined);
    if (spec?.type === 'StringLiteral') imports.add(spec.value);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) for (const one of child) nodes.push(one);
      else if (child?.type) nodes.push(child);
    }
  }
  return imports;
}

function policy(text) {
  if (text === undefined) return [];
  const rules = JSON.parse(text).deny;
  if (!Array.isArray(rules) || rules.length > 64 || rules.some((pair) => !Array.isArray(pair) || pair.length !== 2 ||
    pair.some((p) => typeof p !== 'string' || !p || p.length > 256 || p.startsWith('/') || p.split('/').includes('..')))) {
    throw Error('禁止依赖规则无效');
  }
  return rules;
}

export function metrics({ files, skipped }, policyOverride) {
  const modules = new Set(), packages = new Map(), sources = new Map(), aliases = new Map(), copies = new Map();
  const broken = [], violations = new Set(), inbound = new Map();
  let rules = [];
  try { rules = policyOverride ?? policy(files.get('.software-dev.json')); }
  catch { broken.push('.software-dev.json'); }
  for (const [name, text] of files) {
    const dir = path.dirname(name);
    if (name.endsWith('/plugin.yaml')) modules.add(dir);
    if (path.basename(name) === 'package.json') {
      try {
        const id = JSON.parse(text).name;
        if (typeof id === 'string') { packages.set(id, dir); modules.add(dir); }
      } catch { broken.push(name); }
    }
    if (script.test(name)) {
      aliases.set(name.replace(script, ''), name);
      sources.set(name, text);
    }
  }
  function owner(name) {
    for (let dir = path.dirname(name); dir !== '.' && dir !== '/'; dir = path.dirname(dir)) if (modules.has(dir)) return dir;
    return path.dirname(name);
  }
  const sizes = new Map(), stats = [];
  for (const [name, text] of sources) {
    const module = owner(name);
    const lines = text.split('\n').length - Number(text.endsWith('\n'));
    const stat = { name, lines, longest: 0, start: 0 };
    stats.push(stat);
    const size = sizes.get(module) ?? { name: module, lines: 0, count: 0 };
    size.lines += lines;
    size.count++;
    sizes.set(module, size);
    if (lines >= 12) {
      const key = createHash('sha256').update(text).digest('hex');
      copies.set(key, (copies.get(key) ?? 0) + 1);
    }
    let imports;
    try { imports = examine(name, text, stat); } catch { broken.push(name); continue; }
    for (const spec of imports) {
      let target, destination;
      if (spec.startsWith('.')) {
        const joined = path.join(path.dirname(name), spec);
        target = sources.has(joined) ? joined : aliases.get(joined.replace(script, '')) ?? aliases.get(joined + '/index');
        if (!target) continue;
        destination = owner(target);
      } else {
        const parts = spec.split('/');
        const id = parts.slice(0, spec.startsWith('@') ? 2 : 1).join('/');
        destination = packages.get(id);
        if (!destination) continue;
        target = destination;
      }
      if (destination !== module) {
        if (!inbound.has(destination)) inbound.set(destination, new Set());
        inbound.get(destination).add(module);
      }
      if (rules.some(([from, to]) => under(name, from) && under(target, to))) violations.add(name + ' → ' + target);
    }
  }
  const groups = Array.from(sizes.values(), (group) => ({ ...group, fan: inbound.get(group.name)?.size ?? 0 }));
  return { stats, groups, rules, violations: [...violations].sort(), skipped, broken,
    identical: [...copies.values()].filter((n) => n > 1).reduce((a, n) => a + n, 0) };
}
