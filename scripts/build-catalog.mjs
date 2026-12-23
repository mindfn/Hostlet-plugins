import { copyFile, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
    name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim().slice(0, NAME_LIMIT) : undefined,
    description: description ? description.slice(0, DESCRIPTION_LIMIT) : undefined,
    icon: typeof doc.icon === 'string' && doc.icon.trim() ? doc.icon.trim() : undefined,
  };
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
