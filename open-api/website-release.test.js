const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { releaseFixture } = require('./website-release-fixture');
const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const test = require('node:test');
const { createWebsiteExperience, sites } = require('./website-experience');
const site = sites.find(s => s.id === 'chaoxing');
function repository() {
  const code = 'var ZErrorSitePackage = {};';
  const runtime = { apiVersion: 2, bundle: { code, sha256: createHash('sha256').update(code).digest('hex') },
    tools: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }] };
  const snapshot = { revision: 'a'.repeat(40), runtime,
    website: { version: 1, id: site.id, host: site.host, name: 'Site', icon: 'assets/icon.png' },
    icon: { path: 'assets/icon.png', dataUrl: 'data:image/png;base64,aW1hZ2U=' },
    files: { 'SKILL.md': 'Experience', 'site-graph.json': JSON.stringify({ id: site.id, host: site.host, nodes: [], edges: [] }) } };
  return { site, snapshot, ...releaseFixture(snapshot) };
}

test('only a published release with one matching, digest-verified asset can replace a snapshot', async () => {
  for (const change of [
    f => { f.asset.digest = 'sha256:' + '0'.repeat(64); },
    f => { f.release.prerelease = true; }, f => { f.release.draft = true; },
    f => { f.release.assets.push(f.asset); }, f => { f.asset.size++; },
    f => { f.release.target_commitish = 'b'.repeat(40); },
  ]) {
    const f = repository();
    change(f);
    await assert.rejects(createWebsiteExperience(f.fetchSource)(site));
  }
});

test('release downloads follow only allowed HTTPS asset redirects and deduplicate concurrent requests', async () => {
  const f = repository();
  const cdn = 'https://release-assets.githubusercontent.com/file';
  for (const target of ['https://example.com/file', 'http://release-assets.githubusercontent.com/file', cdn]) {
    let downloads = 0;
    const get = createWebsiteExperience(async (url, init) => {
      if (url.endsWith('/latest')) return f.fetchSource(url, init);
      if (url.endsWith('/17')) return Response.redirect(target, 302);
      assert.equal(url, cdn);
      downloads++;
      return new Response(f.data);
    });
    if (target === cdn) {
      assert.deepEqual(await Promise.all([get(site), get(site)]), [f.snapshot, f.snapshot]);
      assert.equal(downloads, 1);
    } else {
      await assert.rejects(get(site), /redirect/);
      assert.equal(downloads, 0);
    }
  }
});

test('verified compiled snapshots survive a restart without contacting GitHub again', async t => {
  const fixture = repository();
  const cache = await mkdtemp(join(tmpdir(), 'zerror-snapshot-cache-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const { fetchSource } = fixture;
  const first = await createWebsiteExperience(fetchSource, cache)(fixture.site);
  const forbidden = () => assert.fail('a fresh persisted snapshot must not fetch upstream');
  const restarted = createWebsiteExperience(forbidden, cache);
  assert.deepEqual(await restarted(fixture.site), first);
  assert.deepEqual(await restarted(fixture.site), first);
});

test('persisted snapshots recheck compiled hashes and website identity before use', async t => {
  const fixture = repository();
  const cache = await mkdtemp(join(tmpdir(), 'zerror-snapshot-invalid-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const { fetchSource } = fixture;
  const expected = await createWebsiteExperience(fetchSource, cache)(fixture.site);
  const file = join(cache, 'website-chaoxing.json');
  for (const tamper of [value => { value.snapshot.runtime.bundle.code += 'corrupt'; },
    value => { value.snapshot.website.host = 'outside.example'; }]) {
    const record = JSON.parse(await readFile(file, 'utf8'));
    tamper(record.value);
    record.sha256 = createHash('sha256').update(JSON.stringify(record.value)).digest('hex');
    await writeFile(file, JSON.stringify(record));
    let refreshed = 0;
    const get = createWebsiteExperience(async (...args) => { if (args[0].endsWith('/latest')) refreshed++; return fetchSource(...args); }, cache);
    assert.deepEqual(await get(fixture.site), expected);
    assert.equal(refreshed, 1);
  }
});

test('temporary upstream failure keeps a verified persisted snapshot and backs off retries', async t => {
  const fixture = repository();
  const cache = await mkdtemp(join(tmpdir(), 'zerror-snapshot-outage-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const expected = await createWebsiteExperience(fixture.fetchSource, cache)(fixture.site);
  const file = join(cache, 'website-chaoxing.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  record.savedAt = Date.now() - 11 * 60_000;
  await writeFile(file, JSON.stringify(record));
  let calls = 0;
  const get = createWebsiteExperience(async () => { calls++; return new Response('', { status: 429 }); }, cache);
  assert.deepEqual(await get(fixture.site), expected);
  assert.deepEqual(await get(fixture.site), expected);
  assert.equal(calls, 2);
});

test('quota fallback pins the stable tag and still requires a full asset digest', async () => {
  const f = repository();
  for (const valid of [true, false]) {
    const get = createWebsiteExperience(async url => {
      if (url.endsWith('/releases/latest')) return new Response('', { status: 429 });
      if (url.endsWith('/latest/download/release.json'))
        return Response.json({ tag: 'v1.2.3', revision: f.snapshot.revision, assets: [f.asset] });
      assert.equal(url, site.url + '/releases/download/v1.2.3/experience.json');
      return new Response(valid ? f.data : f.data.replace('Experience', 'experience'));
    });
    if (valid) assert.deepEqual(await get(site), f.snapshot);
    else await assert.rejects(get(site), /digest/);
  }
});
