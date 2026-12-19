/**
 * 五个模型工具。全部走 core/ 的存储与检索，不碰宿主 API——
 * 这样这些工具的逻辑可以在没有宿主的情况下单测（见 test/host.test.mjs）。
 *
 * 与 v1 的关键差别：
 *   - memory_save 支持 kind / importance：**模型写的时候顺手填**，不需要额外调 LLM 去"提取结构"。
 *     这是本架构省掉整层 LLM 写入成本的地方。
 *   - memory_forget 是**软删**（可恢复），回复里明确说清楚，避免模型以为删干净了。
 *   - memory_review 额外报 kind=unknown 的数量——迁移来的老数据需要补标。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { search as coreSearch } from '../core/search.js';
import { expandByGraph } from '../core/expand.js';
import { formatRelative, toMs } from '../core/time.js';
import { ENUMS } from '../core/schema.js';
import { inferKindFromContent } from '../core/classify.js';

const MAX_REVIEW_ROWS = 10;

/** 纯文本内容块，DSH 工具输出格式 */
function textBlock(text) {
  return [{ type: 'text', text: String(text == null ? '' : text) }];
}

/** 组装 DSH 工具定义。execute 内兜异常：失败也返回可读文本，不炸整轮。 */
function defineTool(spec) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => textBlock(typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
    },
    execute: async (args, exec) => {
      try {
        return await spec.run(args && typeof args === 'object' ? args : {}, exec || {});
      } catch (err) {
        return `[记忆库调用失败] ${String((err && err.message) || err)}`;
      }
    },
    isConcurrencySafe: spec.concurrencySafe || (() => true),
  };
}

/**
 * 一条记忆渲染成给模型看的一行。
 * maxChars 控制正文截断长度：列表页是"概览"，截短；搜索结果要能读细节，放宽。
 * 不截断的话，list 20 条长记忆能吃掉上万 token，纯属浪费。
 */
function renderRecord(rec, index, { now = Date.now(), maxChars = 200, updates = null } = {}) {
  const rel = formatRelative(rec.createdAt, now);
  const meta = [];
  if (rec.project) meta.push(rec.project);
  if (rec.kind && rec.kind !== 'unknown') meta.push(rec.kind);
  if (rec.importance && rec.importance !== 'important') meta.push(rec.importance);
  const tags = rec.tags && rec.tags.length ? ` [${rec.tags.join(', ')}]` : '';
  let body = rec.content.replace(/\s+/g, ' ').trim();
  if (body.length > maxChars) body = body.slice(0, maxChars) + '…';
  const head = `${index}. [${rel.label}]${meta.length ? ' (' + meta.join(' | ') + ')' : ''} ${body}${tags}  —— id=${rec.id}`;
  // 有后续进展就要显示出来——否则 memory_update 等于写了个没人看的归档。
  // 只带最新一条（够判断"现在怎么样了"），并标出总数。
  if (updates && updates.length) {
    const last = updates[updates.length - 1];
    const tail = updates.length > 1 ? `（共 ${updates.length} 条进展）` : '';
    return head + `\n   ↳ 后续进展 ${formatRelative(last.at, now).label}：${last.text}${tail}`;
  }
  return head;
}

function fmtDate(ms) {
  const n = toMs(ms);
  if (n == null) return '未知';
  const d = new Date(n);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* ── schema ──────────────────────────────────────────────────────────────── */

const SAVE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: {
    text: {
      type: 'string',
      description: '要记住的内容。写成能独立读懂的一句话，包含「为什么」，不要只写「做了什么」。',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: '可选标签，如 ["topic:auth"]、["pref"]、["pitfall"]。检索时可按标签过滤。',
    },
    kind: {
      type: 'string',
      enum: ENUMS.kind,
      description:
        '记忆类别：work=工程结论/踩坑，emotion=情绪闲聊，preference=用户偏好与约定，unknown=说不清。'
        + '你写的时候顺手填，比事后用模型去猜准得多。',
    },
    importance: {
      type: 'string',
      enum: ENUMS.importance,
      description: '重要度：key=丢了会出事，important=有用（默认），casual=随口一提，transient=很快就会过期。',
    },
  },
};

const SEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['query'],
  properties: {
    query: { type: 'string', description: '自然语言查询。中文按二字组合匹配，查得具体一些更容易命中。' },
    tags: { type: 'array', items: { type: 'string' }, description: '只在这些标签的记忆里找（任一命中即可）。' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: '最多返回几条，默认 10。' },
    project: { type: 'string', description: '只看某个项目的记忆，如 "default-workspace"。' },
  },
};

const LIST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多返回几条，默认 20。' },
    tag: { type: 'string', description: '只看带这个标签的记忆。' },
  },
};

const FORGET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: {
    id: { type: 'string', description: '要删除的记忆 id（从 memory_list / memory_search 结果里拿）。' },
  },
};

const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    staleDays: { type: 'integer', minimum: 1, maximum: 3650, description: '多久没更新算「陈旧」，默认 180 天。' },
    neverUsedDays: { type: 'integer', minimum: 1, maximum: 3650, description: '创建多久仍是 0 命中算「从没用上」，默认 30 天。' },
  },
};

const UPDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'text'],
  properties: {
    id: { type: 'string', description: '要补充进展的记忆 id（来自 memory_list / memory_search）。' },
    text: { type: 'string', description: '这次的新进展，一句话说清「现在怎么样了」。原记忆不会被改写。' },
    status: {
      type: 'string',
      enum: ['active', 'resolved', 'expired', 'superseded'],
      description: '可选：顺手更新这条记忆的整体状态。事情办完了用 resolved。',
    },
  },
};

/* ── 体检（只读） ─────────────────────────────────────────────────────────── */

/**
 * 干体检：只读，不改任何数据。
 * 判断都基于确定性规则，不猜——"从没用过"是事实，"该不该删"由人定。
 */
export function reviewStore(store, { staleDays = 180, neverUsedDays = 30, now = Date.now() } = {}) {
  const all = store.list({ limit: 100000 });
  const DAY = 86400000;

  const byContent = new Map();
  const duplicates = [];
  for (const rec of all) {
    const key = rec.content;
    if (byContent.has(key)) {
      duplicates.push({ id: rec.id, duplicateOf: byContent.get(key).id, content: rec.content });
    } else {
      byContent.set(key, rec);
    }
  }

  const neverUsed = all.filter((r) => r.accessCount === 0 && now - r.createdAt >= neverUsedDays * DAY);
  const stale = all.filter((r) => now - (r.updatedAt || r.createdAt) >= staleDays * DAY);
  const noTags = all.filter((r) => !r.tags.length);
  const noKind = all.filter((r) => r.kind === 'unknown');

  return {
    total: all.length,
    chars: all.reduce((sum, r) => sum + r.content.length, 0),
    oldestAt: all.reduce((min, r) => (min == null || r.createdAt < min ? r.createdAt : min), null),
    duplicates,
    neverUsed,
    stale,
    noTags,
    noKind,
    needCleanup: duplicates.length > 0 || neverUsed.length > 0 || noTags.length > 0,
  };
}

/* ── 工具工厂 ─────────────────────────────────────────────────────────────── */

/**
 * @param {object} deps
 * @param {() => object} deps.getStore   取当前 store（配置变更后可能换库）
 * @param {() => object} deps.getConfig  取当前配置
 * @param {(exec:object) => string} deps.getCwd 从工具执行上下文取会话 cwd
 * @param {() => void} deps.onReviewed   体检完成后刷新 lastReviewAt
 */
export function buildTools(deps) {
  const { getStore, getConfig, getCwd, onReviewed } = deps;

  /** 写入后通知（惰性维护用）。任何异常都吞掉——维护不该影响写记忆。 */
  const notifyWrite = () => {
    try {
      if (typeof deps.onWrite === 'function') deps.onWrite();
    } catch { /* 忽略 */ }
  };

  const disabled = () => '[记忆库已关闭] 请在设置页打开「启用本地记忆」。';

  return [
    defineTool({
      name: 'memory_save',
      description:
        '把一条值得长期保留的结论写进本地记忆库（只存你本机，不联网、不上传）。'
        + '适合记：用户偏好、项目约定、历史决策及其原因、踩过的坑、明确的待办。'
        + '不要记：代码里一眼能看出来的东西、临时中间状态、能从 diff 直接读到的东西。'
        + '正文完全相同的记忆不会重复新增，而是合并标签并刷新时间。',
      parameters: SAVE_SCHEMA,
      concurrencySafe: () => false,
      run: async (args, exec) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const store = getStore();

        const content = String(args.text || '').trim();
        if (!content) return '没有传入要记住的内容（text 为空）。';
        if (content.length > cfg.maxTextLength) {
          return `内容太长（上限 ${cfg.maxTextLength} 字），请精简后再存。`;
        }

        const tags = Array.isArray(args.tags) ? args.tags : [];
        let project = '';
        if (cfg.autoTagProject) {
          try {
            project = getCwd ? (await getCwd(exec)).project : '';
          } catch {
            project = '';
          }
        }

        // 精确查重：正文一字不差才算重复。**不做模糊查重**——
        // 模糊合并会把"北京"和"上海"这种真冲突的两条并成一条，那比重复糟得多。
        const existing = store
          .list({ limit: 100000 })
          .find((r) => r.content === content);

        if (existing) {
          const mergedTags = Array.from(new Set([...(existing.tags || []), ...tags]));
          store.put({ ...existing, tags: mergedTags, updatedAt: Date.now() });
          notifyWrite();
          return `这条已经记过了（id=${existing.id}），已合并标签并刷新时间。`;
        }

        // 模型没给类别时，按内容粗分一次。kind 决定半衰期（工作/偏好记得久、情感忘得快），
        // 全落在 unknown 就等于这套差异化没生效。误判可以在补标页改。
        let kind = args.kind;
        let kindGuess = null;
        if ((!kind || kind === 'unknown') && getConfig().features?.autoKind !== false) {
          const guess = inferKindFromContent(content, { tags });
          if (guess.kind !== 'unknown') { kind = guess.kind; kindGuess = guess.why; }
        }

        const { id, record, masked } = store.put({
          content,
          tags,
          project,
          kind,
          importance: args.importance,
          source: 'tool',
          // 记下"这条是哪场对话写的"。exec.agent.id 就是会话 id，
          // 以后检索命中时可以顺着它把同一场对话的其它记忆一起捞出来。
          sessionId: (exec && exec.agent && exec.agent.id) || null,
        });
        // 配了 embedding 就顺手算向量。失败静默——能不能存下记忆，
        // 不该取决于外部向量服务活着没有。
        if (typeof deps.ensureVector === 'function') {
          try { await deps.ensureVector(store, record); } catch { /* 忽略 */ }
        }
        notifyWrite();
        // 脱敏了要明说：否则模型会以为自己存的是原文，回头引用时对不上
        const maskNote = masked ? '，其中敏感信息已脱敏（形如 [已脱敏:手机号]）' : '';
        return `已记住（id=${id}）${record.project ? `，项目标签：${record.project}` : ''}${record.kind !== 'unknown' ? `，类别：${record.kind}` : ''}${maskNote}。`;
      },
    }),

    /**
     * 单独的情感记忆入口。
     *
     * 为什么要单独一个工具：情感类是"当时什么感受"这种一次性线索，
     * 走 memory_save 时模型每次都要先想 kind 填什么、importance 填什么，
     * 结果就是干脆不记。这里把默认值钉死（emotion / casual / 半衰期 60 天），
     * 模型只要把那时那刻写清楚就行。
     */
    defineTool({
      name: 'memory_emotion',
      description:
        '记一条【当时的情感/心情/生活琐事】。用户随口提到心情、吃了什么、去了哪、累不累、喜欢讨厌什么，'
        + '就该用这个记下来——这类东西衰减快（半衰期 60 天），现在不记以后就查不到了。'
        + '只需要一句话写清「什么时候、什么感受/什么事」，不用纠结分类，工具会自动按 emotion 存。'
        + '**这份记忆记两个人的感受**：用户的心情（默认 who=user），以及你自己（助手）当时的感受（who=me）——'
        + '比如你觉得开心、被打动、为难、担心，也要用 who=me 记下来，别只记用户那一边。'
        + '不要用它记工程结论、项目约定（那些用 memory_save）。',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: '当时的情况与感受，一句话写清即可，例如：今天调了一整天插件，收工时挺有成就感的',
          },
          feeling: {
            type: 'string',
            description: '可选：概括情绪的词，如 开心/烦躁/累/平静/焦虑',
          },
          who: {
            type: 'string',
            enum: ['user', 'me'],
            description: '这是谁的感受：user=用户的（默认）；me=你自己（助手）当时的感受。记你自己时一定要填 me。',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选标签，如 ["情绪","生活"]',
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
      concurrencySafe: () => false,
      run: async (args, exec) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const store = getStore();

        const content = String(args.text || '').trim();
        if (!content) return '没有传入要记的内容（text 为空）。';
        if (content.length > cfg.maxTextLength) {
          return `内容太长（上限 ${cfg.maxTextLength} 字），请精简后再记。`;
        }

        const who = args.who === 'me' ? 'me' : 'user';
        const feeling = String(args.feeling || '').trim();
        const tags = Array.isArray(args.tags) ? args.tags.map((x) => String(x)) : [];
        if (feeling && !tags.includes(feeling)) tags.push(feeling);

        // 同正文不重复：情感类重复记没有意义，合并标签即可
        const existing = store.list({ limit: 100000 }).find((r) => r.content === content);
        if (existing) {
          const merged = Array.from(new Set([...(existing.tags || []), ...tags]));
          store.put({ ...existing, tags: merged, updatedAt: Date.now() });
          notifyWrite();
          return `这条已经记过了（id=${existing.id}），已合并标签。`;
        }

        let project = '';
        if (cfg.autoTagProject) {
          try { project = getCwd ? (await getCwd(exec)).project : ''; } catch { project = ''; }
        }

        const { id, record, masked } = store.put({
          content,
          tags,
          project,
          kind: 'emotion',
          importance: 'casual',
          source: 'tool',
          topic: who,   // 谁的感受：user | me（列表页按它分栏显示）
          sessionId: (exec && exec.agent && exec.agent.id) || null,
        });
        if (typeof deps.ensureVector === 'function') {
          try { await deps.ensureVector(store, record); } catch { /* 忽略 */ }
        }
        notifyWrite();
        const maskNote = masked ? '，敏感信息已脱敏' : '';
        return `记下了（id=${id}，emotion，主体：${who === 'me' ? '我（助手）' : '用户'}）${feeling ? `，情绪：${feeling}` : ''}${maskNote}。这类记忆 60 天半衰期，会自然变淡。`;
      },
    }),
    defineTool({
      name: 'memory_search',
      description:
        '在本地记忆库里检索。默认搜全部记忆（不论哪个对话、哪个项目写的）。'
        + '在动手改代码前、或用户提到「之前/上次/当时」「我们说好」这类跨会话上下文时应该先调用它。'
        + '中文按二字组合匹配，查得具体一些更容易命中。',
      parameters: SEARCH_SCHEMA,
      run: async (args) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const store = getStore();

        const query = String(args.query || '').trim();
        if (!query) return '没有传入查询内容（query 为空）。';

        const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : 10;
        const filters = {};
        if (args.project) filters.project = String(args.project);
        if (Array.isArray(args.tags) && args.tags.length === 1) filters.tag = String(args.tags[0]);

        // 配了 embedding 就先算查询向量；拿不到（没配/超时/报错）就纯关键词检索
        let queryVector = null;
        if (typeof deps.embedQuery === 'function') {
          try { queryVector = await deps.embedQuery(query); } catch { queryVector = null; }
        }

        // 软遗忘（降权不删）也跟着配置走
        const forgetOpts = {
          softForget: cfg.features?.softForget !== false,
          forgetAfterDays: cfg.forgetAfterDays,
          halfLifeDays: cfg.halfLifeDays,
        kindWeight: cfg.kindWeight,
        };
        let results = coreSearch(store, query, { limit, filters, queryVector, ...forgetOpts });

        // 多标签时逐个再查一遍再合并（filters.tag 只支持单个，不为这个把存储层搞复杂）
        if (Array.isArray(args.tags) && args.tags.length > 1) {
          const seen = new Set(results.map((r) => r.record.id));
          for (const tag of args.tags) {
            for (const r of coreSearch(store, query, { limit, filters: { ...filters, tag: String(tag) }, queryVector, ...forgetOpts })) {
              if (!seen.has(r.record.id)) {
                seen.add(r.record.id);
                results.push(r);
              }
            }
          }
          results.sort((a, b) => b.score - a.score);
          results = results.slice(0, limit);
        }

        // 图扩展召回（默认关）：命中太少时沿共现边补邻居，和自动回忆同一套限制
        if (cfg.features?.graphExpand) {
          try { results = expandByGraph(store, results); } catch { /* 扩展失败不影响检索 */ }
        }

        const total = store.count();
        if (!results.length) {
          const hint = total === 0 ? '记忆库还是空的。' : `记忆库里共有 ${total} 条，但没有匹配「${query}」的。`;
          return `${hint} 如果这件事值得记，可以用 memory_save 写进去。`;
        }

        // 逐条记使用痕迹（store.recordAccess 是单条接口，不为这个加批量 API）
        for (const r of results) store.recordAccess(r.record.id, 'search');
        // 同一次检索命中多条 = 它们相关，记共现（供关系图用）
        if (typeof store.recordCooccur === 'function') {
          store.recordCooccur(results.map((r) => r.record.id));
        }
        const lines = [`找到 ${results.length} 条相关记忆（库里共 ${total} 条）：`, ''];
        results.forEach((r, i) => lines.push(renderRecord(r.record, i + 1, {
          maxChars: 400,
          updates: store.getUpdates ? store.getUpdates(r.record.id) : null,
        })));
        const staleCount = results.filter((r) => r.why.stale).length;
        if (staleCount) lines.push('', `注意：其中 ${staleCount} 条距今超过半年，如与当前情况冲突请以现状为准。`);
        return lines.join('\n');
      },
    }),

    defineTool({
      name: 'memory_list',
      description: '列出本地记忆库里最近的记忆（不检索，纯按时间倒序）。用来看看都记了些什么。',
      parameters: LIST_SCHEMA,
      run: async (args) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const store = getStore();
        const limit = Number.isFinite(Number(args.limit)) ? Number(args.limit) : 20;
        const records = store.list({ limit, tag: args.tag ? String(args.tag) : undefined });
        if (!records.length) return '记忆库还是空的。';
        const lines = [`最近的 ${records.length} 条记忆（库里共 ${store.count()} 条）：`, ''];
        records.forEach((rec, i) => lines.push(renderRecord(rec, i + 1, {
          maxChars: 160,
          updates: store.getUpdates ? store.getUpdates(rec.id) : null,
        })));
        return lines.join('\n');
      },
    }),

    defineTool({
      name: 'memory_forget',
      description:
        '从本地记忆库里删除一条记忆。**是软删，可恢复**，只有内容确实过时或写错时才用；不确定先问用户。',
      parameters: FORGET_SCHEMA,
      concurrencySafe: () => false,
      run: async (args) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const id = String(args.id || '').trim();
        if (!id) return '没有传入要删除的 id。';
        const ok = getStore().remove(id);
        return ok ? `已删除 ${id}（软删，可恢复）。` : `没找到 id=${id} 的记忆（可能已经被删过了）。`;
      },
    }),

    defineTool({
      name: 'memory_update',
      description:
        '给一条旧记忆补充「后续进展」，例如之前记了「电脑坏了」，现在用户说「买了新的」。'
        + '**原记忆不会被改写**（历史要留着），进展追加在后面，检索时会一起看到。'
        + '当用户交代了某件旧事的现状、或事情办完了，就用它。',
      parameters: UPDATE_SCHEMA,
      concurrencySafe: () => false,
      run: async (args) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const id = String(args.id || '').trim();
        const text = String(args.text || '').trim();
        if (!id) return '没有传入记忆 id。';
        if (!text) return '没有传入要补充的内容。';
        const store = getStore();
        const status = args.status ? String(args.status) : null;
        const updates = store.addUpdate(id, { text, status });
        if (!updates) return `没找到 id=${id} 的记忆（可能已经被删了）。`;
        const rec = store.get(id);
        const lines = [`已给 ${id} 追加第 ${updates.length} 条进展：${text}`];
        if (status) lines.push(`状态改成：${status}`);
        if (rec) lines.push(`原记忆仍是：${String(rec.content).slice(0, 80)}${String(rec.content).length > 80 ? '…' : ''}`);
        return lines.join('\n');
      },
    }),

    defineTool({
      name: 'memory_review',
      description:
        '给本地记忆库做一次体检（只读，不改数据）：找出重复条目、从未被回忆过的、长期没更新的、缺标签的、没分类的。'
        + '看完可以把该删的用 memory_forget 删掉、该补标签的用 memory_save 重存。'
        + '如果系统提示说「该体检了」，或者用户问「记忆里有没有垃圾」，就用它。',
      parameters: REVIEW_SCHEMA,
      run: async (args) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const store = getStore();
        const report = reviewStore(store, {
          staleDays: args.staleDays,
          neverUsedDays: args.neverUsedDays,
        });

        if (typeof onReviewed === 'function') onReviewed();

        if (!report.total) return '记忆库还是空的，没什么可体检的。';

        const lines = [
          `记忆库体检（共 ${report.total} 条，${report.chars} 字符${report.oldestAt ? `，最早一条 ${fmtDate(report.oldestAt)}` : ''}）`,
          '',
        ];

        const section = (title, items, render) => {
          if (!items.length) return;
          lines.push(`${title}：${items.length} 条`);
          items.slice(0, MAX_REVIEW_ROWS).forEach((item) => lines.push(`  - ${render(item)}`));
          if (items.length > MAX_REVIEW_ROWS) lines.push(`  …还有 ${items.length - MAX_REVIEW_ROWS} 条`);
          lines.push('');
        };

        section('🔁 正文重复', report.duplicates, (d) => `${d.id} 与 ${d.duplicateOf} 重复：${JSON.stringify(d.content.slice(0, 40))}`);
        section('💤 从没被回忆过', report.neverUsed, (r) => `${r.id}（0 命中，建于 ${fmtDate(r.createdAt)}）${JSON.stringify(r.content.slice(0, 40))}`);
        section('🕸 长期没更新', report.stale, (r) => `${r.id}（最后更新 ${fmtDate(r.updatedAt)}）${JSON.stringify(r.content.slice(0, 40))}`);
        section('🏷 没有标签', report.noTags, (r) => `${r.id} ${JSON.stringify(r.content.slice(0, 40))}`);
        section('❓ 没分类（kind=unknown）', report.noKind, (r) => `${r.id} ${JSON.stringify(r.content.slice(0, 40))}`);

        if (!report.needCleanup && report.noKind.length === 0) {
          lines.push('✅ 没发现明显问题：没有重复、没有从没用上的、标签和分类也齐。');
        } else {
          lines.push('建议：');
          if (report.duplicates.length) lines.push('- 先合并或删掉重复条目（保留较早的那条）');
          if (report.neverUsed.length) lines.push('- 「从没被回忆过」的，要么补更容易命中的关键词，要么删掉');
          if (report.noTags.length) lines.push('- 缺标签的补上标签，以后检索更容易命中');
          if (report.noKind.length) lines.push('- 没分类的大多是 v1 迁移来的老数据，可以按需补 kind');
          lines.push('（删除/改写属于破坏性操作，动手前先跟用户确认）');
        }
        return lines.join('\n');
      },
    }),
      defineTool({
        name: 'image_search',
        description:
          '在本地图片库里找图片（图片独立于记忆，不参与记忆检索）。'
          + '用户说「找一下上次那张图」「把前几天的截图找出来」时用它。'
          + '可以按说明关键词、时间范围、或关联的记忆 id 找。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '说明/文件名/标签里的关键词，可不填。' },
            from: { type: 'string', description: '起始时间（ISO 或 YYYY-MM-DD），可不填。' },
            to: { type: 'string', description: '结束时间，可不填。' },
            memoryId: { type: 'string', description: '只看关联到这条记忆的图片。' },
            limit: { type: 'number', description: '最多返回几张，默认 20。' },
          },
        },
        run: async (args) => {
          const cfg = getConfig();
          if (!cfg.enabled) return disabled();
          const store = getStore();
          const toMs = (v) => {
            if (!v) return null;
            const t = Date.parse(String(v));
            return Number.isNaN(t) ? null : t;
          };
          const rows = store.listMedia({
            q: String(args.query || '').trim(),
            from: toMs(args.from),
            to: toMs(args.to),
            memoryId: args.memoryId ? String(args.memoryId) : null,
            limit: Math.min(100, Math.max(1, Number(args.limit) || 20)),
          });
          if (!rows.length) return '图片库里没有符合条件的图片。';
          const dir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'media');
          return rows.map((m, i) => {
            const when = new Date(m.createdAt).toLocaleString();
            const abs = path.join(dir, m.file);
            return `${i + 1}. [${when}] ${m.note || m.name || '（没写说明）'}\n   id=${m.id}\n   文件=${abs}`
              + (m.memoryId ? `\n   关联记忆=${m.memoryId}` : '');
          }).join('\n\n');
        },
      }),

      defineTool({
        name: 'image_save',
        description:
          '把本机的一张图片存进图片库（独立于记忆，之后可用 image_search 找到）。'
          + '用户给你一个图片路径、或明确说"这张图存起来"时用它。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '本机图片的绝对路径。' },
            note: { type: 'string', description: '一句话说明这张图是什么（以后靠它找）。' },
            tags: { type: 'array', items: { type: 'string' }, description: '可选标签。' },
            memoryId: { type: 'string', description: '可选：关联到某条记忆。' },
          },
          required: ['path'],
        },
        run: async (args) => {
          const cfg = getConfig();
          if (!cfg.enabled) return disabled();
          const store = getStore();
          const srcPath = String(args.path || '').trim();
          if (!srcPath) return '没有给图片路径。';
          let buf;
          try { buf = fs.readFileSync(srcPath); } catch (e) { return '读不到这个文件：' + e.message; }
          if (!buf.length) return '文件是空的。';
          const ext = (path.extname(srcPath) || '.jpg').toLowerCase();
          const mime = ext === '.png' ? 'image/png'
            : ext === '.webp' ? 'image/webp'
              : ext === '.gif' ? 'image/gif' : 'image/jpeg';
          const rec0 = store.putMedia({
            name: path.basename(srcPath),
            mime,
            bytes: buf.length,
            note: args.note ? String(args.note).slice(0, 500) : null,
            tags: Array.isArray(args.tags) ? args.tags.slice(0, 20) : [],
            memoryId: args.memoryId || null,
          });
          const dir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'media');
          const fileName = rec0.id + ext;
          try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, fileName), buf);
          } catch (e) {
            try { store.purgeMedia(rec0.id); } catch { /* 忽略 */ }
            return '写文件失败：' + e.message;
          }
          store.updateMedia(rec0.id, { file: fileName });
          return '已存入图片库。id=' + rec0.id + '（以后用 image_search 按说明找）';
        },
      }),
    /**
     * 事件连线：让模型自己判断"哪几条记忆属于同一件事"。
     *
     * 为什么不用字词相似：两条记忆都可能提到"数据库迁移"，
     * 但一条讲 MySQL、一条讲备份策略——字面重合高，却不是同一件事。
     * 判断权交给能读懂内容的模型，结果存成显式连线（图上画得出来、能悬停看理由）。
     */
    defineTool({
      name: 'memory_link_events',
      description:
        '整理「哪些记忆属于同一件事」，把判断结果写成事件连线（关系图上会显示）。'
        + '先 action=propose 拿到候选清单，自己读完判断，再 action=apply 提交；'
        + 'action=clear 清掉此前 AI 整理的连线（重新整理时先清后写）。'
        + '只在系统提示说「该整理事件连线了」、或用户明确要求整理时使用。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['propose', 'apply', 'clear'],
            description: 'propose=拿候选清单；apply=提交判断；clear=清空 AI 连线',
          },
          limit: {
            type: 'number',
            description: 'propose 时最多返回多少条记忆（默认 40，最多 120）',
          },
          links: {
            type: 'array',
            description: 'apply 时提交的连线数组，每条指出两条记忆 id 和理由',
            items: {
              type: 'object',
              properties: {
                a: { type: 'string', description: '记忆 id' },
                b: { type: 'string', description: '另一条记忆 id' },
                reason: { type: 'string', description: '为什么它们是同一件事（一句话）' },
              },
              required: ['a', 'b'],
            },
          },
        },
        required: ['action'],
      },
      run: async (args) => {
        const cfg = getConfig();
        if (!cfg.enabled) return disabled();
        const store = getStore();
        const action = String(args.action || '').trim();

        if (action === 'clear') {
          store.clearEventLinks({ source: 'ai' });
          return '已清空 AI 整理的事件连线，可以重新整理了。';
        }

        if (action === 'apply') {
          const links = Array.isArray(args.links) ? args.links : [];
          if (!links.length) return '没有提交任何连线。';
          let ok = 0;
          const bad = [];
          for (const l of links.slice(0, 300)) {
            const ida = String(l && l.a ? l.a : '').trim();
            const idb = String(l && l.b ? l.b : '').trim();
            if (!ida || !idb || ida === idb) { bad.push(ida + '/' + idb); continue; }
            if (!store.get(ida) || !store.get(idb)) { bad.push(ida + '/' + idb); continue; }
            if (store.putEventLink(ida, idb, { reason: l.reason || '', source: 'ai' })) ok += 1;
            else bad.push(ida + '/' + idb);
          }
          let msg = '已写入 ' + ok + ' 条事件连线（当前共 ' + store.countEventLinks() + ' 条）。';
          if (bad.length) msg += '\n跳过了 ' + bad.length + ' 条（id 不存在或重复）：' + bad.slice(0, 5).join('、');
          return msg;
        }

        const limit = Math.max(5, Math.min(120, Number(args.limit) || 40));
        const rows = store.list({ limit });
        if (!rows.length) return '记忆库还是空的，没有可整理的记忆。';
        const existing = store.listEventLinks();
        const lines = [
          '候选记忆（共 ' + rows.length + ' 条，已有事件连线 ' + existing.length + ' 条）',
          '',
        ];
        for (const r of rows) {
          const date = fmtDate(r.createdAt);
          const tags = (r.tags || []).slice(0, 3).join(',');
          lines.push('- ' + r.id + ' | ' + date + ' | ' + (r.kind || 'unknown') + (tags ? ' | ' + tags : ''));
          lines.push('    ' + String(r.content || '').replace(/\s+/g, ' ').slice(0, 70));
        }
        lines.push('');
        lines.push('判断完请调用 memory_link_events 且 action=apply，提交 [[a,b,理由]...]；');
        lines.push('只连"确实是同一件事"的（同一次排障、同一个项目的同一阶段），不要因为主题相近就连。');
        return lines.join('\n');
      },
    }),
  ];
}
