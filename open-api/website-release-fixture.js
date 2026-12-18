const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');

function releaseFixture(snapshot) {
  const data = JSON.stringify(snapshot);
  const asset = { name: 'experience.json', id: 17, state: 'uploaded', size: Buffer.byteLength(data),
    digest: 'sha256:' + createHash('sha256').update(data).digest('hex') };
  const release = { tag_name: 'v1.2.3', draft: false, prerelease: false, target_commitish: snapshot.revision, assets: [asset] };
  const calls = [];
  const fetchSource = async (url, init) => {
    calls.push(url);
    if (url.endsWith('/releases/latest')) return Response.json(release, { headers: { etag: '"meta"' } });
    assert.ok(url.endsWith('/releases/assets/17'));
    assert.equal(init.redirect, 'manual');
    return new Response(data);
  };
  return { asset, release, fetchSource, calls, data };
}
module.exports = { releaseFixture };
