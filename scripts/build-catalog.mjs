import { copyFile, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { parse as parseYaml } from 'yaml';

const PLUGIN_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ICON_EXTENSIONS = new Set(['.svg', '.png', '.webp', '.jpg', '.jpeg']);
const ICON_MAX_BYTES = 256 * 1024;
const NAME_LIMIT = 160;
const DESCRIPTION_LIMIT = 500;
const ICON_URL_LIMIT = 512;

function pickLocalizedText(value) {
  if (typeof value === 'string') return value.trim() || undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const translations = value.translations && typeof value.translations === 'object' && !Array.isArray(value.translations)
    ? value.translations
    : {};
  const candidates = [
    translations.zh,
    translations['zh-CN'],
    value.default,
    ...Object.values(translations),
  ];
  const picked = candidates.find((entry) => typeof entry === 'string' && entry.trim());
  return picked ? picked.trim() : undefined;
}

function readManifestMeta(yamlText) {
  const doc = parseYaml(yamlText);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return {};
  const description = pickLocalizedText(doc.description);
  return {
    pluginId: typeof doc.pluginId === 'string' && doc.pluginId.trim() ? doc.pluginId.trim() : undefined,
    hostlet: typeof doc.hostlet === 'string' && doc.hostlet.trim() ? doc.hostlet.trim() : undefined,
    name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim().slice(0, NAME_LIMIT) : undefined,
    description: description ? description.slice(0, DESCRIPTION_LIMIT) : undefined,
    icon: typeof doc.icon === 'string' && doc.icon.trim() ? doc.icon.trim() : undefined,
  };
}

function tarFile(buffer, wanted) {
  let tar;
  try { tar = gunzipSync(buffer); } catch { tar = buffer; }
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const sizeText = header.toString('utf8', 124, 136).replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeText || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('Invalid npm tarball entry size');
    const body = offset + 512;
    if (body + size > tar.length) throw new Error('Invalid npm tarball entry bounds');
    if (name === wanted || name === `package/${wanted}`) return tar.subarray(body, body + size);
    offset = body + Math.ceil(size / 512) * 512;
  }
  return undefined;
}

async function validatePublishedPackage({ published, local, manifest, fetchImpl }) {
  const localHostlet = typeof local.engines?.hostlet === 'string' && local.engines.hostlet.trim() ? local.engines.hostlet.trim() : undefined;
  const manifestHostlet = manifest.hostlet;
  const sameVersion = local.version === published.version;
  if (sameVersion && localHostlet && manifestHostlet && localHostlet !== manifestHostlet) {
    throw new Error(`Hostlet range mismatch for ${local.name}: package.json=${localHostlet}, plugin.yaml=${manifest.hostlet}`);
  }
  const publishedHostlet = typeof published.engines?.hostlet === 'string' && published.engines.hostlet.trim() ? published.engines.hostlet.trim() : undefined;
  if (!publishedHostlet) return undefined;
  const tarballUrl = published.dist?.tarball;
  if (!tarballUrl) throw new Error(`Published npm metadata for ${local.name} has no tarball URL`);
  const response = await fetchImpl(tarballUrl, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`npm tarball for ${local.name}: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  let publishedPackage;
  try { publishedPackage = JSON.parse(tarFile(archive, 'package.json').toString('utf8')); }
  catch { throw new Error(`Invalid npm tarball package.json for ${local.name}`); }
  if (publishedPackage.name !== local.name || publishedPackage.version !== published.version) {
    throw new Error(`Published package identity mismatch for ${local.name}`);
  }
  const tarHostlet = publishedPackage.engines?.hostlet;
  if (tarHostlet !== publishedHostlet) {
    throw new Error(`Published package Hostlet range mismatch for ${local.name}`);
  }
  const manifestText = tarFile(archive, 'plugin.yaml')?.toString('utf8');
  if (!manifestText) throw new Error(`Published npm tarball for ${local.name} has no plugin.yaml`);
  const publishedManifest = readManifestMeta(manifestText);
  if (publishedManifest.hostlet !== publishedHostlet) {
    throw new Error(`Published plugin.yaml Hostlet range mismatch for ${local.name}`);
  }
  if (sameVersion && (localHostlet !== publishedHostlet || manifestHostlet !== publishedHostlet)) {
    throw new Error(`Published Hostlet range mismatch for ${local.name}`);
  }
  return publishedHostlet;
}

function inside(rel) {
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function resolvePluginIcon(pluginDir, id, iconRel) {
  if (!iconRel) return undefined;
  if (isAbsolute(iconRel)) throw new Error(`Icon path for ${id} must be relative: ${iconRel}`);
  const ext = extname(iconRel).toLowerCase();
  if (!ICON_EXTENSIONS.has(ext)) throw new Error(`Unsupported icon extension for ${id}: ${iconRel}`);
  const dirReal = await realpath(pluginDir);
  const iconPath = resolve(pluginDir, iconRel);
  const iconReal = await realpath(iconPath);
  if (!inside(relative(dirReal, iconReal))) {
    throw new Error(`Icon path escapes plugin directory for ${id}: ${iconRel}`);
  }
  const info = await stat(iconReal);
  if (!info.isFile()) throw new Error(`Icon path for ${id} is not a file: ${iconRel}`);
  if (info.size > ICON_MAX_BYTES) throw new Error(`Icon file for ${id} exceeds ${ICON_MAX_BYTES} bytes`);
  return { sourcePath: iconReal, assetName: `icon-${id}${ext}` };
}

function normalizeIconBaseUrl(raw) {
  if (!raw) return undefined;
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error(`Icon base URL must be an HTTPS URL without credentials: ${raw}`);
  }
  return url.toString().replace(/\/?$/, '/');
}

export async function buildCatalog({
  rootDir = fileURLToPath(new URL('../', import.meta.url)),
  output,
  registry = 'https://registry.npmjs.org/',
  iconDir,
  iconBaseUrl,
  fetchImpl = fetch,
}) {
  if (!output) throw new Error('Missing catalog output path');
  const normalizedBase = registry.replace(/\/?$/, '/');
  const normalizedIconBase = normalizeIconBaseUrl(iconBaseUrl);
  const directories = (await readdir(rootDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && PLUGIN_ID.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  const plugins = [];
  const copiedIcons = [];
  if (iconDir) await mkdir(iconDir, { recursive: true });

  for (const id of directories) {
    const pluginDir = join(rootDir, id);
    const pkgRaw = await readFile(join(pluginDir, 'package.json'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!pkgRaw) continue;
    const local = JSON.parse(pkgRaw);
    if (local.name !== `@hostlet-plugins/${id}` || local.private) continue;

    const response = await fetchImpl(new URL(`${encodeURIComponent(local.name)}/latest`, normalizedBase), {
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`npm metadata for ${local.name}: HTTP ${response.status}`);
    const published = await response.json();
    if (published.name !== local.name || typeof published.version !== 'string') {
      throw new Error(`Invalid npm metadata for ${local.name}`);
    }

    const yamlRaw = await readFile(join(pluginDir, 'plugin.yaml'), 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    const manifest = yamlRaw ? readManifestMeta(yamlRaw) : {};
    const pluginId = manifest.pluginId ?? id;
    if (!PLUGIN_ID.test(pluginId) || pluginId !== id) {
      throw new Error(`plugin.yaml pluginId mismatch in ${id}: ${pluginId}`);
    }
    const publishedHostlet = await validatePublishedPackage({ published, local, manifest, fetchImpl });

    let iconUrl;
    if (manifest.icon) {
      const resolvedIcon = await resolvePluginIcon(pluginDir, pluginId, manifest.icon);
      if (resolvedIcon) {
        if (iconDir) {
          const target = join(iconDir, resolvedIcon.assetName);
          await copyFile(resolvedIcon.sourcePath, target);
          copiedIcons.push(target);
        }
        if (normalizedIconBase) {
          const candidate = new URL(resolvedIcon.assetName, normalizedIconBase).toString();
          if (candidate.length > ICON_URL_LIMIT) {
            throw new Error(`Icon URL exceeds ${ICON_URL_LIMIT} characters for ${pluginId}`);
          }
          iconUrl = candidate;
        }
      }
    }

    plugins.push({
      id: pluginId,
      package: local.name,
      ...(publishedHostlet ? { hostlet: publishedHostlet } : {}),
      ...(manifest.name ? { name: manifest.name } : {}),
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(iconUrl ? { icon: iconUrl } : {}),
    });
  }

  await writeFile(output, JSON.stringify({ plugins }, null, 2) + '\n');
  return { plugins, copiedIcons };
}

function parseArgs(argv) {
  const positional = [];
  let iconDir;
  let iconBaseUrl;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--icon-dir') {
      iconDir = argv[++i];
      if (!iconDir) throw new Error('--icon-dir requires a value');
    } else if (arg === '--icon-base-url') {
      iconBaseUrl = argv[++i];
      if (!iconBaseUrl) throw new Error('--icon-base-url requires a value');
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  const [output, registry = 'https://registry.npmjs.org/'] = positional;
  if (!output) {
    throw new Error('Usage: node scripts/build-catalog.mjs OUTPUT [NPM_REGISTRY] [--icon-dir DIR] [--icon-base-url URL]');
  }
  return { output, registry, iconDir, iconBaseUrl };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  const { plugins, copiedIcons } = await buildCatalog(options);
  console.log(`Wrote ${plugins.length} published plugins (${copiedIcons.length} icons) to ${options.output}`);
}
