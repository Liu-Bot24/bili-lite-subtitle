// node tests/translation-startup.mjs [previous unpacked extension directory]
// Uses separate profiles and synthetic subtitles. Set BDSP_LIVE_FIRST_CLICK=1
// to send just the new installation's first translation to Index-Translate.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cpSync, mkdirSync, mkdtempSync } from 'node:fs';
import path from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
mkdirSync('work', { recursive: true });
const root = mkdtempSync(path.resolve('work/translation-startup-'));
const live = process.env.BDSP_LIVE_FIRST_CLICK === '1';
const preset = 'Index-Translate-2B';
const custom = 'my-own-model';
const customUrl = 'https://example.test/v1';
const subtitle = '今天我们一起学习如何编写计算机程序。';

async function withBrowser(profile, extension, check, upgrading = false) {
  const browser = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.BDSP_CHROMIUM, channel: 'chromium', headless: true, locale: 'zh-CN',
    viewport: { width: 1400, height: 900 },
    args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
  });
  try {
    browser.setDefaultTimeout(10000);
    if (upgrading) {
      const wake = await browser.newPage();
      await wake.route('https://www.bilibili.com/**', route => route.fulfill({contentType:'text/html',body:'<!doctype html><title>Video page</title><body></body>'}));
      await wake.goto('https://www.bilibili.com/video/BV1234567890/');
    }
    const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
    const optionsUrl = new URL('/options.html', worker.url()).href;
    await check(browser, worker, optionsUrl);
    return optionsUrl;
  } finally {
    await browser.close();
  }
}

async function save(page) {
  await page.click('button[type="submit"]');
  await page.locator('#status').filter({ hasText: '已保存' }).waitFor();
}

async function fillCustom(page) {
  await page.fill('#base-url', customUrl);
  await page.fill('#model', custom);
  await page.fill('#api-key', 'synthetic');
}

async function firstClick(browser, worker, optionsUrl, expected, real = false) {
  await worker.evaluate(async ({subtitle, real, customUrl}) => {
    for (let i = 0; !globalThis.BilibiliSubtitleApi && i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const video = { bvid: 'BV1234567890', cid: 42, page: 1, title: '程序设计入门' };
    globalThis.BilibiliSubtitleApi.getVideoSubtitles = async () => ({
      video, body: [{ from: 0, to: 5, content: subtitle }],
      subtitles: [{ id: 'cn', lan: 'zh-CN', lan_doc: '简体中文', subtitleUrl: 'https://example.test/track.json' }],
    });
    const original = globalThis.fetch;
    globalThis.requests = [];
    globalThis.fetch = async (url, init) => {
      const { model } = JSON.parse(init.body);
      const index = url.startsWith('https://index-translate.bilibili.com/v1/chat/completions?bdsp=');
      const key = init.headers.Authorization;
      const valid = index ? !key && init.credentials === 'omit'
        : url === customUrl + '/chat/completions' && key === 'Bearer synthetic';
      if (!valid) throw new Error('Unexpected credentials or endpoint');
      const request = { model, index };
      requests.push(request);
      if (real && index) {
        const response = await original(url, init);
        request.status = response.status;
        return response;
      }
      const content = index ? '<s0>Preset translation</s0>' : '{"items":[{"i":0,"text":"Custom translation"}]}';
      return Response.json({ choices: [{ message: { content } }] });
    };
  }, {subtitle, real, customUrl});
  const page = await browser.newPage();
  await page.route('https://www.bilibili.com/**', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><style>aside{margin:90px 20px 0 auto;width:385px}</style><div id="biliMainHeader"><nav>首页 投稿</nav></div><div id="mirror-vdcon"><aside><div id="danmukuBox">弹幕列表</div></aside></div>',
  }));
  await page.goto('https://www.bilibili.com/video/BV1234567890/');
  const panel = page.locator('#bili-subtitle-lite-panel');
  const cue = panel.locator('.bdsp-cue-text').first();
  await cue.filter({ hasText: subtitle }).waitFor({state: 'attached'});
  // The extension remembers that it auto-expanded once on a previous visit.
  if (!(await cue.isVisible())) await panel.locator('[data-action="collapse"]').click();
  const button = panel.locator('[data-action="translate-current"]');
  await button.waitFor();
  assert.equal(await panel.locator('[data-role="target-language"]').inputValue(), 'en');
  assert.equal(await worker.evaluate(() => requests.length), 0);
  const opened = [];
  browser.on('page', p => opened.push(p));
  const screenshot = async name => {
    const box = await panel.boundingBox();
    const line = await cue.boundingBox();
    await page.screenshot({ path: path.join(root, name + '.png'),
      clip: { x: box.x, y: box.y, width: box.width, height: line.y + line.height - box.y + 14 } });
  };
  if (real) await screenshot('before');
  await button.click();
  await panel.locator('[data-role="status"]').filter({ hasText: /已翻译|请先配置/ }).waitFor({timeout: real ? 100000 : 6000});
  assert.equal(opened.length, 0, 'The first click must not open options');
  assert.equal(browser.pages().some(p => p.url() === optionsUrl), false);
  const calls = await worker.evaluate(() => requests);
  assert.ok(calls.length && calls.every(c => c.model === expected && c.index === (expected === preset)));
  const result = await cue.innerText();
  if (real) {
    assert.ok(calls.every(c => c.status === 200));
    assert.match(result, /program|cod(e|ing)/i);
    await screenshot('after');
  } else {
    assert.equal(result, expected === custom ? 'Custom translation' : 'Preset translation');
  }
  console.log({ expected, result, calls, settingsOpened: opened.length });
  return page;
}

const fresh = path.join(root, 'fresh');
await withBrowser(fresh, process.cwd(), async (browser, worker, optionsUrl) => {
  const page = await firstClick(browser, worker, optionsUrl, preset, live);
  const opened = browser.waitForEvent('page');
  await page.click('[data-action="settings"]');
  const settings = await opened;
  await settings.waitForSelector('#settings-fields:enabled');
  assert.equal(await settings.inputValue('#provider'), 'bilibili');
  assert.equal(await settings.inputValue('#index-model'), preset);
  await settings.selectOption('#provider', 'custom');
  await fillCustom(settings);
  await save(settings);
});
console.log('Restart after choosing custom API');
await withBrowser(fresh, process.cwd(), (browser, worker, url) => firstClick(browser, worker, url, custom));

if (process.argv[2]) {
  for (const mode of ['empty', 'language-only', 'custom']) {
    const profile = path.join(root, mode);
    const extension = path.join(root, mode + '-extension');
    const install = source => {
      for (const file of ['manifest.json', 'options.html', 'src', 'icons', '_locales']) {
        cpSync(path.join(source, file), path.join(extension, file), {recursive:true});
      }
    };
    console.log('Upgrade from previous extension:', mode);
    install(process.argv[2]);
    const oldUrl = await withBrowser(profile, extension, async (browser, worker, optionsUrl) => {
      if (mode === 'empty') return;
      const settings = await browser.newPage();
      await settings.goto(optionsUrl);
      await settings.waitForSelector('#settings-fields:enabled');
      assert.equal(await settings.locator('#provider').count(), 0);
      if (mode === 'custom') await fillCustom(settings);
      await settings.selectOption('#ui-locale', 'zh');
      await save(settings);
    });
    install(process.cwd());
    await withBrowser(profile, extension, async (browser, worker, optionsUrl) => {
      assert.equal(optionsUrl, oldUrl);
      assert.equal(await worker.evaluate(() => location.pathname === '/' + chrome.runtime.getManifest().background.service_worker), true);
      const expected = mode === 'custom' ? custom : preset;
      await firstClick(browser, worker, optionsUrl, expected);
      const settings = await browser.newPage();
      await settings.goto(optionsUrl);
      await settings.waitForSelector('#settings-fields:enabled');
      assert.equal(await settings.inputValue('#provider'), mode === 'custom' ? 'custom' : 'bilibili');
      if (mode !== 'empty') assert.equal(await settings.inputValue('#ui-locale'), 'zh');
    }, true);
  }
}
console.log('Startup verification passed',root);
