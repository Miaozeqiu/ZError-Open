const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('./models.json');
const { testModel } = require('./model-test');

test('ZE 默认平台按完整模型 ID 声明图片输入能力', () => {
  const ze = catalog.platforms.find(platform => platform.id === 'ze-default');
  const verified = new Set([
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1017',
    'glm-5.4',
    'kimi-k2.7-code',
    'kimi-k3',
    'kimi-k3.1-pro',
    'kimi-k3.1-pro-prime',
    'qwen3.8-max',
  ]);
  const ids = new Set(ze.models.map(model => model.modelId));
  assert.equal(ids.size, ze.models.length);
  for (const id of ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'kimi-k3.1-pro', 'qwen3.8-max']) {
    assert.ok(ids.has(id), id);
  }
  for (const model of ze.models) {
    assert.equal(model.id, 'ze-default_' + model.modelId);
    assert.equal(model.hasVision, verified.has(model.modelId), model.modelId);
  }
});

test('DeepSeek 官方 Flash 支持图片，Pro 仅支持文本', () => {
  const platform = catalog.platforms.find(item => item.id === 'deepseek');
  assert.deepEqual(platform.models.map(m => [m.modelId, m.category, m.hasVision]), [
    ['deepseek-flash', 'vision', true],
    ['deepseek-v4-pro', 'text', false],
  ]);
});

test('ZE 默认平台目录使用软件登录和固定地址，不含用户或上游密钥', async () => {
  const ze = catalog.platforms.find(platform => platform.id === 'ze-default');
  assert.equal(ze.baseUrl, 'https://webapi.zerrorai.com/ai/v1');
  assert.equal(ze.authMode, 'software-login');
  assert.equal(ze.icon, 'cheaptokens.svg');
  assert.ok(!ze.apiKey);
  for (const model of ze.models) {
    assert.ok(model.modelId);
    assert.equal(model.apiProtocol, 'openai-chat');
    assert.ok(!model.jsCode);
  }
  let calls = 0;
  const result = await testModel(catalog, { platformId: ze.id, modelId: ze.models[0].id, apiKey: 'must-not-forward' }, async () => { calls++; });
  assert.equal(result.status, 403);
  assert.equal(result.body.error, 'software_login_required');
  assert.equal(calls, 0);
});
