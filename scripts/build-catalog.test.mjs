import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { buildCatalog } from './build-catalog.mjs';

function tarArchive(entries) {
  const blocks = [];
  for (const [name, content] of entries) {
    const data = Buffer.from(content), header = Buffer.alloc(512);
    header.write(name);
    header.write('0000644\\0', 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\\0', 124);
    header.write('0', 156);
    header.write('ustar\\0', 257);
    header.fill(32, 148, 156);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\\0 ', 148);
    blocks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

test('buildCatalog reads all repository plugin.yaml files, ignores npm descriptions, and exports icons', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-catalog-test-'));
  try {
    const output = join(dir, 'plugins.json');
    const iconDir = join(dir, 'icons');
    const iconBaseUrl = 'https://github.com/mindfn/Hostlet-plugins/releases/download/v0.1.0-alpha.1';
    const fetchImpl = async (url) => {
      const pkg = decodeURIComponent(String(url).split('/').slice(-2, -1)[0]);
      return {
        status: 200,
        ok: true,
        async json() {
          return { name: pkg, version: '0.1.0-alpha.1', description: 'TRUNCATED README SENTENCE SHOULD NEVER APPEAR' };
        },
      };
    };

    const { plugins, copiedIcons } = await buildCatalog({
      rootDir: fileURLToPath(new URL('../', import.meta.url)),
      output,
      iconDir,
      iconBaseUrl,
      fetchImpl,
    });

    assert.equal(plugins.length, 12);
    for (const entry of plugins) {
      assert.ok(entry.id, `missing id for ${entry.package}`);
      assert.equal(entry.package, `@hostlet-plugins/${entry.id}`);
      assert.ok(entry.name, `missing name for ${entry.package}`);
      assert.ok(entry.description, `missing description for ${entry.package}`);
      assert.notEqual(entry.description, 'TRUNCATED README SENTENCE SHOULD NEVER APPEAR');
    }

    const remote = plugins.find((p) => p.id === 'remote-access');
    assert.equal(remote.name, '远程接入');
    assert.match(remote.description, /完整机主权限/);

    const feishu = plugins.find((p) => p.id === 'feishu');
    assert.equal(feishu.name, '飞书 / Lark');
    assert.equal(feishu.icon, `${iconBaseUrl}/icon-feishu.svg`);

    const weixin = plugins.find((p) => p.id === 'weixin');
    assert.equal(weixin.name, '微信个人号');
    assert.equal(weixin.icon, `${iconBaseUrl}/icon-weixin.svg`);

    const travel = plugins.find((p) => p.id === 'travel');
    assert.equal(travel.name, '旅行与地图规划');
    assert.equal(travel.icon, `${iconBaseUrl}/icon-travel.svg`);

    const devin = plugins.find((p) => p.id === 'adapter-devin');
    assert.equal(devin.name, 'Devin');
    assert.equal(devin.icon, `${iconBaseUrl}/icon-adapter-devin.svg`);

    for (const entry of plugins) {
      assert.equal(entry.icon, `${iconBaseUrl}/icon-${entry.id}.svg`, `missing icon for ${entry.id}`);
    }

    assert.equal(copiedIcons.length, plugins.length);
    const written = JSON.parse(await readFile(output, 'utf8'));
    assert.deepEqual(written.plugins, plugins);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildCatalog rejects icon paths escaping the plugin directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-catalog-escape-'));
  try {
    await writeFile(join(dir, 'secret.svg'), '<svg/>');
    await mkdir(join(dir, 'demo'));
    await writeFile(join(dir, 'demo/package.json'), JSON.stringify({ name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.9' } }));
    await writeFile(join(dir, 'demo/plugin.yaml'), 'pluginId: demo\nhostlet: ">=0.1.0-alpha.9"\nname: Demo\nicon: ../secret.svg\n');
    await assert.rejects(
      () => buildCatalog({
        rootDir: dir,
        output: join(dir, 'out.json'),
        iconDir: join(dir, 'icons'),
        iconBaseUrl: 'https://example.com/icons',
        fetchImpl: async () => ({ status: 200, ok: true, async json() { return { name: '@hostlet-plugins/demo', version: '0.1.0' }; } }),
      }),
      /escapes plugin directory/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildCatalog keeps legacy published packages without a Hostlet declaration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-catalog-legacy-'));
  try {
    await mkdir(join(dir, 'demo'));
    await writeFile(join(dir, 'demo/package.json'), JSON.stringify({
      name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.10' },
    }));
    await writeFile(join(dir, 'demo/plugin.yaml'), 'pluginId: demo\nname: Demo\nversion: 0.1.0\nhostlet: ">=0.1.0-alpha.10"\n');
    const { plugins } = await buildCatalog({
      rootDir: dir,
      output: join(dir, 'out.json'),
      fetchImpl: async () => ({
        status: 200, ok: true,
        async json() { return { name: '@hostlet-plugins/demo', version: '0.1.0' }; },
      }),
    });
    assert.deepEqual(plugins, [{ id: 'demo', package: '@hostlet-plugins/demo', name: 'Demo' }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildCatalog rejects a declared published Hostlet range mismatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-catalog-mismatch-'));
  try {
    await mkdir(join(dir, 'demo'));
    await writeFile(join(dir, 'demo/package.json'), JSON.stringify({
      name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.10' },
    }));
    await writeFile(join(dir, 'demo/plugin.yaml'), 'pluginId: demo\nname: Demo\nversion: 0.1.0\nhostlet: ">=0.1.0-alpha.10"\n');
    await assert.rejects(() => buildCatalog({
      rootDir: dir,
      output: join(dir, 'out.json'),
      fetchImpl: async () => ({
        status: 200, ok: true,
        async json() { return { name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.9' }, dist: { tarball: 'https://example.com/demo.tgz' } }; },
        async arrayBuffer() { return tarArchive([
          ['package/package.json', JSON.stringify({ name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.9' } })],
          ['package/plugin.yaml', 'pluginId: demo\nversion: 0.1.0\nhostlet: ">=0.1.0-alpha.9"\n'],
        ]); },
      }),
    }), /Published Hostlet range mismatch/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildCatalog includes a declared range only after published metadata and tarball agree', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-catalog-declared-'));
  try {
    await mkdir(join(dir, 'demo'));
    await writeFile(join(dir, 'demo/package.json'), JSON.stringify({
      name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.10' },
    }));
    await writeFile(join(dir, 'demo/plugin.yaml'), 'pluginId: demo\nname: Demo\nversion: 0.1.0\nhostlet: ">=0.1.0-alpha.10"\n');
    const archive = tarArchive([
      ['package/package.json', JSON.stringify({ name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.10' } })],
      ['package/plugin.yaml', 'pluginId: demo\nversion: 0.1.0\nhostlet: ">=0.1.0-alpha.10"\n'],
    ]);
    const { plugins } = await buildCatalog({
      rootDir: dir,
      output: join(dir, 'out.json'),
      fetchImpl: async (url) => String(url).endsWith('.tgz')
        ? { status: 200, ok: true, async arrayBuffer() { return archive; } }
        : { status: 200, ok: true, async json() { return { name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.10' }, dist: { tarball: 'https://example.com/demo.tgz' } }; } },
    });
    assert.equal(plugins[0].hostlet, '>=0.1.0-alpha.10');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildCatalog ignores repository declarations until that version is published', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hostlet-catalog-ahead-'));
  try {
    await mkdir(join(dir, 'demo'));
    await writeFile(join(dir, 'demo/package.json'), JSON.stringify({
      name: '@hostlet-plugins/demo', version: '0.2.0', engines: { hostlet: '>=0.1.0-alpha.11' },
    }));
    await writeFile(join(dir, 'demo/plugin.yaml'), 'pluginId: demo\nname: Demo\nversion: 0.2.0\nhostlet: ">=0.1.0-alpha.11"\n');
    const archive = tarArchive([
      ['package/package.json', JSON.stringify({ name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.10' } })],
      ['package/plugin.yaml', 'pluginId: demo\nversion: 0.1.0\nhostlet: ">=0.1.0-alpha.10"\n'],
    ]);
    const { plugins } = await buildCatalog({
      rootDir: dir,
      output: join(dir, 'out.json'),
      fetchImpl: async (url) => String(url).endsWith('.tgz')
        ? { status: 200, ok: true, async arrayBuffer() { return archive; } }
        : { status: 200, ok: true, async json() { return { name: '@hostlet-plugins/demo', version: '0.1.0', engines: { hostlet: '>=0.1.0-alpha.10' }, dist: { tarball: 'https://example.com/demo.tgz' } }; } },
    });
    assert.equal(plugins[0].hostlet, '>=0.1.0-alpha.10');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
