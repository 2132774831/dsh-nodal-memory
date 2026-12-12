import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const { buildTools } = await import('file:///' + ROOT.replace(/\\/g, '/') + '/src/host/tools.js');
const { openStore } = await import('file:///' + ROOT.replace(/\\/g, '/') + '/src/core/index.js');

function makeEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmemotion-'));
  const store = openStore({ file: path.join(dir, 't.db') });
  const config = {
    enabled: true,
    autoTagProject: false,
    maxTextLength: 4000,
    features: { autoKind: true },
  };
  const tools = buildTools({
    getStore: () => store,
    getConfig: () => config,
    notifyWrite: () => {},
    ensureVector: null,
    getCwd: async () => ({ project: '' }),
  });
  const find = (name) => tools.find((t) => t.name === name);
  return { store, dir, tools, find, config };
}

test('memory_emotion 工具存在，且参数只要求 text', () => {
  const env = makeEnv();
  const tool = env.find('memory_emotion');
  assert.ok(tool, '应该有 memory_emotion 工具');
  assert.deepEqual(tool.parameters.required, ['text']);
  assert.ok(tool.description.includes('情感') || tool.description.includes('心情'));
  env.store.close();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test('memory_emotion 存进去就是 emotion / casual', async () => {
  const env = makeEnv();
  const tool = env.find('memory_emotion');
  const out = await tool.execute({ text: '今天调了一整天插件，收工时挺有成就感', feeling: '开心' }, { agent: { id: 's1' } });
  assert.match(String(out), /记下了|已记/);
  const rows = env.store.list({ limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'emotion');
  assert.equal(rows[0].importance, 'casual');
  assert.ok(rows[0].tags.includes('开心'), 'feeling 会进标签');
  env.store.close();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test('memory_emotion 重复正文不新增，只合并标签', async () => {
  const env = makeEnv();
  const tool = env.find('memory_emotion');
  await tool.execute({ text: '晚饭吃了番茄牛腩面', tags: ['生活'] }, { agent: { id: 's1' } });
  const out2 = await tool.execute({ text: '晚饭吃了番茄牛腩面', tags: ['好吃'] }, { agent: { id: 's1' } });
  assert.match(String(out2), /已经记过/);
  const rows = env.store.list({ limit: 10 });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].tags.sort(), ['生活', '好吃'].sort());
  env.store.close();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test('memory_emotion 空内容给出提示而不报错', async () => {
  const env = makeEnv();
  const tool = env.find('memory_emotion');
  const out = await tool.execute({ text: '   ' }, { agent: { id: 's1' } });
  assert.match(String(out), /没有传入|为空/);
  assert.equal(env.store.list({ limit: 10 }).length, 0);
  env.store.close();
  fs.rmSync(env.dir, { recursive: true, force: true });
});

test('memory_emotion 在记忆库关闭时拒绝写入', async () => {
  const env = makeEnv();
  env.config.enabled = false;
  const tool = env.find('memory_emotion');
  const out = await tool.execute({ text: '随便记一条' }, { agent: { id: 's1' } });
  assert.match(String(out), /已关闭/);
  assert.equal(env.store.list({ limit: 10 }).length, 0);
  env.store.close();
  fs.rmSync(env.dir, { recursive: true, force: true });
});
