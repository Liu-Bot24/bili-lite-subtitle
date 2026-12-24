import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
function background(config, options = {}) {
  let listener, opened = 0;
  const context = {
    URL, console,
    chrome: {
      runtime: {
        onMessage: { addListener(fn) { listener = fn; } },
        async openOptionsPage() { if (options.failOpen) throw new Error('Cannot open settings'); opened++; },
      },
      storage: { local: { get(key, callback) {
        if (options.failStorage) context.chrome.runtime.lastError = { message: 'Storage unavailable' };
        callback({ 'bdsp.llmConfig.v1': config, ...options.stored });
        delete context.chrome.runtime.lastError;
      } } },
    },
  };
  vm.createContext(context);
  for (const file of ['src/bilibili-api.js', 'src/translation-core.js', 'src/translation-cache.js', 'src/background.js']) {
    vm.runInContext(read(file).replace(/^import .*;\r?\n/gm, ''), context, { filename: file });
  }
  return {
    send: message => new Promise(resolve => listener(message, { tab: { id: 7 } }, resolve)),
    get opened() { return opened; },
  };
}

test('old configuration key works and status exposes only readiness and an opaque scope', async () => {
  const config = { baseUrl: 'https://example.com/v1', model: 'test-model', apiKey: 'synthetic-test-key' };
  const b = background(config);
  const reply = await b.send({ type: 'GET_SETTINGS_STATUS' });
  const { scope, ...status } = reply;
  assert.match(scope, /^[a-f0-9]+$/);
  assert.deepEqual(JSON.parse(JSON.stringify(status)), { ok: true, type: 'GET_SETTINGS_STATUS_RESULT', configured: true });
  assert.equal(b.opened, 0);
});

const status = (config, selection) => background(config, {
  stored: { 'bdsp.translationService.v1': selection },
}).send({ type: 'GET_SETTINGS_STATUS' });

test('first click on empty storage uses 2B even before the install event', async () => {
  const first = await status();
  assert.equal(first.configured, true);
  const chosen = await status(undefined, { provider: 'bilibili', indexModel: 'Index-Translate-2B' });
  assert.equal(first.scope, chosen.scope);
});

test('installation defaults never supersede an existing choice or invalid model', async () => {
  const custom = { baseUrl: 'https://example.com/v1', model: 'chosen', apiKey: 'synthetic' };
  const first = await status();
  assert.equal(first.configured, true);
  assert.equal(first.scope, (await status(custom, {provider:'bilibili', indexModel:'Index-Translate-2B'})).scope);
  assert.notEqual(first.scope, (await status(custom, {provider:'bilibili', indexModel:'Index-Translate-9B'})).scope);
  assert.equal((await status(custom)).scope, (await status(custom, {provider:'custom'})).scope);
  assert.notEqual(first.scope, (await status(custom)).scope);
  assert.equal((await status(custom, {provider:'bilibili', indexModel:'unknown'})).configured, false);
  assert.equal((await status(undefined, {provider:'custom'})).configured, false);
});

test('upgrading with only a language preference, empty fields or a draft uses 2B', async () => {
  const expected = await status(undefined, { provider: 'bilibili', indexModel: 'Index-Translate-2B' });
  for (const config of [{}, { baseUrl: '', model: '', apiKey: '' },
    { baseUrl: 'https://example.test/v1', model: 'draft', apiKey: '   ' },
    { baseUrl: 'file:///tmp', model: 'x', apiKey: 'synthetic-test-key' }]) {
    const reply = await background(config, { stored: { 'bdsp.uiLocale.v1': 'zh' } }).send({ type: 'GET_SETTINGS_STATUS' });
    assert.equal(reply.configured, true);
    assert.equal(reply.scope, expected.scope);
  }
});

test('do not silently send subtitles to Bilibili if the chosen custom service is incomplete', async () => {
  const reply = await status({ model: 'draft' }, { provider: 'custom' });
  assert.equal(reply.configured, false);
  assert.equal(reply.scope, undefined);
});

test('OPEN_SETTINGS has its own dispatch and preserves failure', async () => {
  const b = background({});
  const reply = await b.send({ type: 'OPEN_SETTINGS' });
  assert.equal(reply.ok, true);
  assert.equal(reply.type, 'OPEN_SETTINGS_RESULT');
  assert.equal(b.opened, 1);
  const failure = await background({}, { failOpen: true }).send({ type: 'OPEN_SETTINGS' });
  assert.equal(failure.ok, false);
});

test('storage failures are errors, not reported as missing configuration', async () => {
  const reply = await background({}, { failStorage: true }).send({ type: 'GET_SETTINGS_STATUS' });
  assert.equal(reply.ok, false);
});

test('video content no longer contains credential UI or reads model configuration', () => {
  const content = read('src/content.js');
  assert.doesNotMatch(content, /llmConfig|llm-api-key|type="password"|new-password|openSettingsModal/);
  assert.match(content, /type="search"[^>]*autocomplete="off"/);
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.options_ui.page, 'options.html');
  assert.equal(manifest.options_ui.open_in_tab, true);
  assert.match(read(manifest.options_ui.page), /type="password"/);
});
