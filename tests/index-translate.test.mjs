import assert from 'node:assert/strict';
import test from 'node:test';
import '../src/translation-core.js';
import '../src/translation-cache.js';
import { parseIndexReply, parseTaggedReply, readIndexContent, requestIndexItems } from '../src/index-translate.js';

const core = globalThis.BiliSubtitleTranslationCore;
const cache = globalThis.BiliSubtitleTranslationCache;

test('only unambiguous delimiters are normalized; interior punctuation survives', () => {
  assert.deepEqual(parseIndexReply('［“好，继续”，＂对＂］', ['go','yes']).map(v => v.text), ['好，继续','对']);
  assert.throws(() => parseIndexReply('［“好”］', ['“yes”']));
  assert.throws(() => parseIndexReply('["a"]', ['first','second']));
  assert.throws(() => parseIndexReply('["a",null]', ['first','second']));
  assert.equal(parseTaggedReply('<s0>甲 &amp; 乙</s0>', 1)[0].text, '甲 & 乙');
  for (const input of ['<s0>a</s0><s0>b</s0>', '<s1>b</s1><s0>a</s0>', '<s0>a</s0>', '<s0>a</s0><s1> </s1>']) {
    assert.throws(() => parseTaggedReply(input, 2));
  }
});

test('stream chunks are joined only on complete responses', () => {
  const piece = 'data: {"choices":[{"delta":{"content":"行"}}]}\n\n';
  assert.equal(readIndexContent(piece + piece + 'data: [DONE]'), '行行');
  assert.throws(() => readIndexContent(piece));
});

test('same video and target restored only for exact service, endpoint and model', async () => {
  const entries = [];
  globalThis.chrome = { storage:{local:{
    get(key, callback) { callback({ [key]:{ entries } }); },
    set(data, callback) { callback(); },
  }}};
  const common = { bvid:'BV123', cid:7, page:1, sourceHash:'abc', sourceTrackId:'a', targetLanguage:'en' };
  const models = core.INDEX_MODELS.map(model => ({provider:'bilibili',model}));
  models.push(...['https://one.test','https://two.test'].map(baseUrl => ({baseUrl,model:models[0].model})));
  entries.push({ ...common, id:'legacy', cues:[{}] });
  for (const config of models) {
    const scope = await cache.translationScope(config);
    const id = await cache.createTranslationCacheKey({ ...common,scope });
    assert.equal(await cache.getCachedTranslation(id), null);
    entries.push({ ...common, scope, id, cues:[{ content:config.model }] });
    const restored = await cache.getCachedTranslationsForSource({ ...common, scope });
    assert.deepEqual(restored.map(e=>e.id),[id]);
  }
});

test('direct transport scopes rules to one background POST and respects the selected model', async () => {
  const rules = new Map();
  globalThis.chrome = { runtime:{id:'fixture'}, tabs:{TAB_ID_NONE:-1}, declarativeNetRequest:{
    async updateSessionRules({removeRuleIds,addRules=[]}) {
      for(const id of removeRuleIds) rules.delete(id);
      for(const rule of addRules) rules.set(rule.id,rule);
    },
  }};
  let reply = '译文';
  globalThis.fetch = async (url, init) => {
    const {condition} = [...rules.values()].find(r => r.condition.urlFilter === '|' + url + '|');
    assert.deepEqual(condition.initiatorDomains,['fixture']);
    assert.deepEqual(condition.tabIds,[-1]);
    assert.deepEqual(condition.requestMethods,['post']);
    assert.equal(init.credentials,'omit');
    assert.equal(init.redirect,'error');
    assert.ok(!init.headers.Authorization);
    assert.equal(JSON.parse(init.body).model, core.INDEX_MODELS[1]);
    return Response.json({choices:[{message:{content:'<s0>'+reply+'</s0>'}}]});
  };
  const run = () => requestIndexItems([{content:'the computer.'}], 'zh-CN',core.INDEX_MODELS[1],{attempt:1});
  assert.equal((await run())[0].text,'译文');
  for (reply of ['。','了。','the computer.']) await assert.rejects(run(),/subtitle/i);
  assert.equal(rules.size,0);
  let calls=0;
  globalThis.fetch=async()=>{ calls++; return new Response('',{status:429}); };
  await assert.rejects(core.translateCuesWithRetry(Array(16).fill({content:'test'}),{
    batchSize:8,batchWorkers:1,requestItems:run,
  }),/429/);
  assert.equal(calls,1);
  assert.equal(rules.size,0);
});
