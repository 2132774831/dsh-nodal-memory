import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateTokens, createRecallHandler } from '../src/host/recall.js';
import { buildBrief } from '../src/host/prompt.js';
import { openStore } from '../src/core/index.js';

test('estimateTokens: 中文按字、英文按 3.5 字符', () => {
  assert.equal(estimateTokens([]), 0);
  assert.equal(estimateTokens([{ role: 'user', content: '字'.repeat(100) }]), 100);
  assert.equal(estimateTokens([{ role: 'user', content: 'a'.repeat(350) }]), 100);
  assert.equal(estimateTokens([{ role: 'user', content: [{ type: 'text', text: '字'.repeat(50) }] }]), 50);
});

test('常驻提示词里不再有「上下文快满」那行（改成按需注入）', () => {
  const brief = buildBrief({
    config: { enabled: true, injectBrief: true, organizeOnContextFull: true },
    count: 10,
    noKind: 0,
    review: { overdue: false },
  });
  assert.equal(brief.includes('上下文快满时先落盘'), false);
});

test('提示词里有 memory_emotion 的用法说明', () => {
  const brief = buildBrief({
    config: { enabled: true, injectBrief: true },
    count: 10,
    noKind: 0,
    review: { overdue: false },
  });
  assert.ok(brief.includes('memory_emotion'));
});

function makeCtx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmctx-test-'));
  const store = openStore({ file: path.join(dir, 't.db') });
  store.put({ content: '项目约定：所有回复用中文', kind: 'work', importance: 'key' });
  return { store, dir };
}

const baseCfg = (over = {}) => ({
  enabled: true,
  autoRecall: true,
  autoRecallMinChars: 1,
  autoRecallMaxItems: 5,
  features: { pinAlways: false, softForget: false },
  halfLifeDays: 365,
  kindWeight: {},
  forgetAfterDays: 3650,
  organizeOnContextFull: true,
  contextWindowTokens: 10000,
  contextFullRatio: 0.75,
  contextOverheadTokens: 0,
  ...over,
});

async function runForms(handler, msgs, sid) {
  const d = await handler({ agent: { id: sid } }, async () => ({ kind: 'enter', messages: msgs }));
  return (d.messages || [])
    .filter((m) => m.source && m.source.kind === 'dsh-local-memory')
    .map((m) => m.source.form);
}

async function runHint(handler, msgs, sid) {
  const d = await handler({ agent: { id: sid } }, async () => ({ kind: 'enter', messages: msgs }));
  const hit = (d.messages || []).find((m) => m.source && m.source.form === 'context-full');
  return hit || null;
}

const bigMsgs = [{ role: 'user', content: [{ type: 'text', text: '上下文'.repeat(5000) }] }];

test('上下文没满时不注入提醒', async () => {
  const { store, dir } = makeCtx();
  const h = createRecallHandler({ getStore: () => store, getConfig: () => baseCfg() });
  const forms = await runForms(h, [{ role: 'user', content: [{ type: 'text', text: '今天天气不错' }] }], 'short-1');
  assert.equal(forms.includes('context-full'), false);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('超过阈值注入一次，文案带百分比与「即将触发压缩」', async () => {
  const { store, dir } = makeCtx();
  const h = createRecallHandler({ getStore: () => store, getConfig: () => baseCfg() });
  const hit = await runHint(h, bigMsgs, 'big-1');
  assert.ok(hit, '应该注入上下文提醒');
  const text = hit.content.map((c) => c.text).join('\n');
  assert.ok(text.includes('上下文即将触发压缩'), '文案应为「上下文即将触发压缩」: ' + text);
  assert.match(text, /约 \d+%/, '应带百分比');
  assert.ok(text.includes('整理记忆'));
  assert.equal(hit.source.useRatio >= 0.75, true);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('同会话只提醒一次，新会话会再提醒', async () => {
  const { store, dir } = makeCtx();
  const h = createRecallHandler({ getStore: () => store, getConfig: () => baseCfg() });
  assert.ok(await runHint(h, bigMsgs, 'big-1'));
  assert.equal(await runHint(h, bigMsgs, 'big-1'), null);
  assert.ok(await runHint(h, bigMsgs, 'big-2'));
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关掉自动回忆时，上下文提醒仍然生效（已解耦）', async () => {
  const { store, dir } = makeCtx();
  const h = createRecallHandler({ getStore: () => store, getConfig: () => baseCfg({ autoRecall: false }) });
  const forms = await runForms(h, bigMsgs, 'no-recall-1');
  assert.deepEqual(forms, ['context-full'], '只应有上下文提醒，没有回忆注入');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('固定补偿 contextOverheadTokens 会计入估算', async () => {
  const { store, dir } = makeCtx();
  // 正文只有 3000 token，窗口 10000，阈值 0.75（7500）：本身不触发
  const msgs = [{ role: 'user', content: [{ type: 'text', text: '字'.repeat(3000) }] }];
  const noOverhead = createRecallHandler({ getStore: () => store, getConfig: () => baseCfg() });
  assert.equal(await runHint(noOverhead, msgs, 'ov-1'), null);
  // 补 5000 后 8000/10000 = 80% > 75%，应触发
  const withOverhead = createRecallHandler({
    getStore: () => store,
    getConfig: () => baseCfg({ contextOverheadTokens: 5000 }),
  });
  const hit = await runHint(withOverhead, msgs, 'ov-2');
  assert.ok(hit, '加上固定补偿后应触发');
  assert.ok(hit.source.estTokens >= 8000);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('关掉开关后不再提醒', async () => {
  const { store, dir } = makeCtx();
  const h = createRecallHandler({ getStore: () => store, getConfig: () => baseCfg({ organizeOnContextFull: false }) });
  const forms = await runForms(h, bigMsgs, 'off-1');
  assert.equal(forms.includes('context-full'), false);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('阈值可调：容量放大后同样的对话不再触发', async () => {
  const { store, dir } = makeCtx();
  const h = createRecallHandler({ getStore: () => store, getConfig: () => baseCfg({ contextWindowTokens: 1000000 }) });
  const forms = await runForms(h, bigMsgs, 'wide-1');
  assert.equal(forms.includes('context-full'), false);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
