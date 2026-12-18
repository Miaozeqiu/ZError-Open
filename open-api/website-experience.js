const { createHash } = require('node:crypto');
const { createSnapshotCache } = require('./website-snapshot-cache');

const sites = Object.freeze([
  { id: 'chaoxing', name: '学习通', host: 'chaoxing.com', repository: 'Miaozeqiu/ZError-chaoxing' },
  { id: 'zjooc', name: '在浙学', host: 'zjooc.cn', repository: 'Miaozeqiu/ZError-zjooc' },
  { id: 'zhihuishu', name: '智慧树', host: 'zhihuishu.com', repository: 'Miaozeqiu/ZError-zhihuishu' },
].map(site => ({ ...site, branch: 'main', distribution: 'github-releases', root: 'skills/' + site.id, url: 'https://github.com/' + site.repository })));

const shaPattern = /^[a-f0-9]{40}$/;
const documentPath = /^(?:SKILL\.md|site-graph\.json|references\/[a-z0-9][a-z0-9-]*\.md)$/;
const iconPath = /^assets\/[a-zA-Z0-9_-]+\.(png|ico|jpe?g|webp|gif)$/;
const mime = { png: 'image/png', ico: 'image/x-icon', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const maxDocument = 512 * 1024;
const maxPackage = 2 * 1024 * 1024;
const refreshInterval = 10 * 60_000;

// The client remains the authority for command/schema validation. Open verifies
// the compiled bytes before promoting an atomic package into its source cache.
function runtimePackage(value) {
  if (value?.apiVersion !== 2 || typeof value.bundle?.code !== 'string'
    || !value.bundle.code.trim() || Buffer.byteLength(value.bundle.code) > 256 * 1024
    || !/^[a-f0-9]{64}$/.test(value.bundle.sha256 || '')
    || createHash('sha256').update(value.bundle.code).digest('hex') !== value.bundle.sha256
    || !Array.isArray(value.tools) || !value.tools.length || value.tools.length > 32
    || Buffer.byteLength(JSON.stringify(value.tools)) > 64 * 1024) throw new Error('Invalid compiled website runtime');
  const names = value.tools.map(tool => tool?.name);
  if (names.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,23}$/.test(name))
    || new Set(names).size !== names.length) throw new Error('Invalid website tool names');
  let total = 0;
  const ids = new Set();
  if (value.resources !== undefined) {
    if (!Array.isArray(value.resources) || value.resources.length > 4) throw new Error('Invalid runtime resources');
    for (const asset of value.resources) {
      if (!asset || !/^[a-z][a-z0-9_-]{0,63}$/.test(asset.id || '') || ids.has(asset.id)
        || !Number.isSafeInteger(asset.size) || asset.size < 1 || (total += asset.size) > 1024 * 1024
        || typeof asset.data !== 'string' || asset.data.length !== Math.ceil(asset.size / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(asset.data)) throw new Error('Invalid runtime resource');
      ids.add(asset.id);
      const bytes = Buffer.from(asset.data, 'base64');
      if (bytes.length !== asset.size || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) throw new Error('Invalid runtime resource digest');
    }
  }
  return value;
}

async function readBytes(response, limit) {
  if (!response.ok || !response.body) throw new Error('Invalid GitHub response');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw new Error('GitHub response exceeds its size limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseJson(bytes) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

const assetOrigins = new Set([
  'https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com',
  'https://github-releases.githubusercontent.com',
]);

const limited = r => r.status === 429 || (r.status === 403 && r.headers.get('x-ratelimit-remaining') === '0');
const tagPattern = /^v\d+\.\d+\.\d+$/;

async function downloadAsset(url, site, signal, fetchSource, limit, backup) {
  for (let redirects = 0; redirects <= 4; redirects++) {
    const response = await fetchSource(url, { signal, redirect: 'manual',
      headers: { Accept: 'application/octet-stream', 'User-Agent': 'ZError-Open' } });
    if (backup && limited(response)) {
      await response.body?.cancel();
      url = backup;
      backup = undefined;
      continue;
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) return readBytes(response, limit);
    await response.body?.cancel();
    const next = new URL(response.headers.get('location'), url);
    const prefix = site.url + '/releases/download/';
    if (next.username || next.password || !(assetOrigins.has(next.origin) || (next.href.startsWith(prefix)
      && /^v\d+\.\d+\.\d+\/(release|experience)\.json$/.test(next.href.slice(prefix.length))))) {
      throw new Error('Invalid release redirect');
    }
    url = next.href;
  }
  throw new Error('Too many release redirects');
}

async function refreshSite(site, previous, fetchSource) {
  const api = 'https://api.github.com/repos/' + site.repository;
  const signal = AbortSignal.timeout(18000);
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'ZError-Open' };
  if (previous?.upstreamEtag) headers['If-None-Match'] = previous.upstreamEtag;
  const head = await fetchSource(api + '/releases/latest', { headers, signal, redirect: 'error' });
  if (head.status === 304 && previous) return previous;
  const direct = limited(head);
  if (direct) await head.body?.cancel();
  const release = direct
    ? parseJson(await downloadAsset(site.url + '/releases/latest/download/release.json', site, signal, fetchSource, 64 * 1024))
    : parseJson(await readBytes(head, 512 * 1024));
  const revision = direct ? release.revision : release.target_commitish;
  const tag = direct ? release.tag : release.tag_name;
  const assets = release.assets?.filter(asset => asset.name === 'experience.json');
  const asset = assets?.[0];
  if (!shaPattern.test(revision) || !tagPattern.test(tag) || assets?.length !== 1
    || (!direct && (release.draft !== false || release.prerelease !== false || asset.state !== 'uploaded'
      || !Number.isSafeInteger(asset.id) || asset.id <= 0))
    || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 6 * 1024 * 1024
    || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) throw new Error('Invalid website release');
  const upstreamEtag = direct ? undefined : head.headers.get('etag');
  if (previous?.snapshot.revision === revision) return { ...previous, upstreamEtag };
  const pinned = site.url + '/releases/download/' + tag + '/experience.json';
  const url = direct ? pinned : api + '/releases/assets/' + asset.id;
  const bytes = await downloadAsset(url, site, signal, fetchSource, asset.size, direct ? undefined : pinned);
  if (bytes.length !== asset.size || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== asset.digest)
    throw new Error('Website release digest mismatch');
  const snapshot = parseJson(bytes);
  if (snapshot.revision !== revision) throw new Error('Website release revision mismatch');
  return validateSnapshot(site, { snapshot, upstreamEtag });
}

async function packageSnapshot(site, revision, upstreamEtag, entries, download) {
  const website = parseJson(await download('website.json', 16 * 1024));
  const iconMatch = iconPath.exec(website?.icon);
  if (website?.version !== 1 || website.id !== site.id || website.host !== site.host
    || typeof website.name !== 'string' || !website.name.trim() || website.name.length > 80 || !iconMatch) {
    throw new Error('Invalid experience manifest');
  }
  if (site.id !== 'zhihuishu' && !entries.has('runtime.json')) throw new Error('Missing compiled website runtime');
  const runtime = entries.has('runtime.json') ? runtimePackage(parseJson(await download('runtime.json', 2 * 1024 * 1024))) : undefined;
  const paths = [...entries.keys()].filter(path => path !== 'website.json' && path !== 'runtime.json' && path !== website.icon);
  if (!paths.includes('SKILL.md') || !paths.includes('site-graph.json') || paths.length > 32
    || paths.some(path => !documentPath.test(path))
    || paths.reduce((total, path) => total + entries.get(path).size, 0) > maxPackage) {
    throw new Error('Invalid experience package');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const [iconBytes, documents] = await Promise.all([
    download(website.icon, 256 * 1024),
    Promise.all(paths.map(async path => [path, decoder.decode(await download(path, maxDocument))])),
  ]);
  const files = Object.fromEntries(documents);
  const graph = JSON.parse(files['site-graph.json']);
  if (graph?.id !== site.id || graph.host !== site.host || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
    throw new Error('Invalid experience graph');
  }
  const icon = { path: website.icon, dataUrl: 'data:' + mime[iconMatch[1]] + ';base64,' + iconBytes.toString('base64') };
  return { upstreamEtag, snapshot: { revision, files, website, icon, ...(runtime ? { runtime } : {}) } };
}

async function validateSnapshot(site, value) {
  const snapshot = value?.snapshot;
  if (!shaPattern.test(snapshot?.revision || '') || !snapshot.files || Array.isArray(snapshot.files)
    || !snapshot.icon || !iconPath.test(snapshot.icon.path || '') || snapshot.icon.path !== snapshot.website?.icon
    || typeof snapshot.icon.dataUrl !== 'string' || snapshot.icon.dataUrl.length > 360 * 1024
    || !/^data:image\/[a-z-]+;base64,[A-Za-z0-9+/]+={0,2}$/.test(snapshot.icon.dataUrl)) throw new Error('Invalid cached website');
  const files = new Map();
  for (const [path, text] of Object.entries(snapshot.files)) {
    if (!documentPath.test(path) || typeof text !== 'string') throw new Error('Invalid cached document');
    files.set(path, Buffer.from(text));
  }
  files.set('website.json', Buffer.from(JSON.stringify(snapshot.website)));
  files.set(snapshot.icon.path, Buffer.from(snapshot.icon.dataUrl.split(',')[1], 'base64'));
  if (snapshot.runtime !== undefined) files.set('runtime.json', Buffer.from(JSON.stringify(snapshot.runtime)));
  const entries = new Map([...files].map(([path, bytes]) => [path, { size: bytes.length }]));
  return packageSnapshot(site, snapshot.revision, value.upstreamEtag, entries, async (path, limit) => {
    const bytes = files.get(path);
    if (!bytes || bytes.length > limit) throw new Error('Invalid cached file size');
    return bytes;
  });
}

function createWebsiteExperience(fetchSource = fetch, directory) {
  const cache = new Map();
  const persisted = createSnapshotCache(directory);

  return async function getExperience(site) {
    if (!cache.has(site.id)) cache.set(site.id, {});
    const state = cache.get(site.id);
    state.restored ||= persisted.read(site, value => validateSnapshot(site, value)).then(saved => {
      if (saved) { state.value = saved.value; state.freshUntil = saved.savedAt + refreshInterval; }
    });
    await state.restored;
    const now = Date.now();
    if (state.value && now < state.freshUntil) return state.value.snapshot;
    if (now < state.retryAt) {
      if (state.value) return state.value.snapshot;
      throw new Error('Experience source temporarily unavailable');
    }
    state.pending ||= refreshSite(site, state.value, fetchSource)
      .then(async value => {
        state.value = value;
        const checkedAt = Date.now();
        state.freshUntil = checkedAt + refreshInterval;
        state.retryAt = 0;
        await persisted.write(site, value, checkedAt).catch(() => console.warn('Verified website snapshot could not be persisted'));
        return value.snapshot;
      })
      .catch(error => {
        state.retryAt = Date.now() + 60_000;
        if (state.value) return state.value.snapshot;
        throw error;
      })
      .finally(() => { state.pending = undefined; });
    return state.pending;
  };
}

module.exports = { sites, createWebsiteExperience };
