/**
 * 独立版记忆软件 · 界面（原生 DOM，零依赖，无构建）
 *
 * 关系图布局从 ./core/graph-layout.js 以 ESM 引入（相对路径：插件和独立软件两种挂载都能用）——和单元测试用的是同一份代码。
 * 数据全部走本机 HTTP 接口（/dsh-local-memory/*），没有别的通道。
 */

import {
  createLayout, stepLayout, isSettled, bounds,
  kindColor, edgeStyle, KIND_COLORS, EDGE_STYLES,
  THEME_KIND, THEME_EDGE, THEME_UI,
} from './core/graph-layout.js';

const API = '/dsh-local-memory';

const KIND_LABELS = { work: '工作', preference: '偏好', emotion: '情感', unknown: '未分类' };

/** 当前主题：dark / light / warm（模块级，顶栏和关系图都要用） */
let theme = 'dark';

function setDocumentTheme(next) {
  theme = ['dark', 'light', 'warm'].includes(next) ? next : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  window.dispatchEvent(new CustomEvent('lm-theme', { detail: theme }));
}
const IMPORTANCE_LABELS = { key: '关键', important: '重要', casual: '随口', transient: '易过期' };
const KIND_CHOICES = ['work', 'preference', 'emotion'];
const IMPORTANCE_CHOICES = ['key', 'important', 'casual', 'transient'];

const view = document.getElementById('view');
const toastEl = document.getElementById('toast');
let cleanup = null;
/** 关系图渲染模式，写进 URL（#graph/cards），刷新后保持不变 */
let graphMode = (() => {
  try { return localStorage.getItem('lm-view-mode') || 'dots'; } catch { return 'dots'; }
})();

/* ── 小工具 ── */

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 去掉 markdown 语法符号，只留文字（记忆是要读的事实，不是要排版的文章） */
function inlineText(input) {
  return String(input == null ? '' : input)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .trim();
}

function compact(input, max) {
  const text = inlineText(input);
  return text.length > max ? text.slice(0, max) + '…' : text;
}

function ageLabel(ms) {
  const days = (Date.now() - ms) / 86400000;
  if (days < 1) return '今天';
  if (days < 2) return '昨天';
  if (days < 7) return Math.floor(days) + ' 天前';
  if (days < 30) return Math.floor(days / 7) + ' 周前';
  if (days < 180) return Math.floor(days / 30) + ' 个月前';
  const d = new Date(ms);
  return d.getFullYear() + ' 年 ' + String(d.getMonth() + 1).padStart(2, '0') + ' 月';
}

/**
 * 每条记忆一个**稳定的身份色相**（由 id 哈希得出，不随运行变化）。
 *
 * 为什么要这个：卡片一多，所有连线都是同一种蓝，肉眼根本分不清"这根线从哪张卡出来"。
 * 用身份色给线上色（两端渐变）之后，看线色就知道它连的是哪张卡。
 */
function idHue(id) {
  let h = 0;
  const s = String(id || '');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

/** 服务连不上时顶部挂一条醒目提示；一旦有请求成功就收起来 */
function setOffline(offline) {
  const bar = document.getElementById('offlineBar');
  if (bar) bar.hidden = !offline;
}

async function api(path, init) {
  let res;
  try {
    res = await fetch(API + path, {
      headers: init && init.body ? { 'Content-Type': 'application/json' } : {},
      ...init,
    });
  } catch {
    // fetch 抛错只有一种原因：连不上。这条信息对使用者最有用——去那个命令行窗口看看服务还在不在。
    setOffline(true);
    throw new Error('连不上本地服务（服务似乎已停止，请检查命令行窗口）');
  }
  setOffline(false);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) throw new Error((data && data.error) || 'HTTP ' + res.status);
  return data;
}

let toastTimer = 0;
function toast(message, isError) {
  toastEl.textContent = message;
  toastEl.className = 'toast' + (isError ? ' err' : '');
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, isError ? 5000 : 2200);
}

/* ── 顶栏信息 ── */

async function refreshMeta() {
  try {
    const s = await api('/state');
    if (s.config && s.config.theme) setDocumentTheme(s.config.theme);
    const kinds = (s.stats.byKind || []).map((k) => (KIND_LABELS[k.kind] || k.kind) + ' ' + k.c).join(' · ');
    document.getElementById('appMeta').textContent =
      `${s.stats.total} 条 · ${s.backend} · ${kinds || '空库'}`
      + (s.maintenance && s.maintenance.lastAgoDays != null ? ` · 维护 ${s.maintenance.lastAgoDays} 天前` : '');
  } catch (err) {
    document.getElementById('appMeta').textContent = '读取失败：' + err.message;
  }
}

/* ══════════════════════════════════════════════════════════════════════
 * 关系图
 * ══════════════════════════════════════════════════════════════════════ */

function renderGraph() {
  view.innerHTML = `
    <div class="bar">
      <input type="search" id="gFilter" placeholder="高亮包含…（正文或标签）" style="width:200px" maxlength="100" />
      <select id="gMode" style="width:auto" title="切换显示模式">
        <option value="dots">圆点图</option>
        <option value="cards">工作流</option>
        <option value="outline">线条框</option>
      </select>
      <button class="btn btn--on" id="gSem" title="语义连线需要 embedding；关掉就不再为图查询花向量调用">语义：开</button>
      <button class="btn" id="gIsolated">孤岛视图：关</button>
      <button class="btn" id="gReload">刷新</button>
      <button class="btn" id="gReheat">重新布局</button>
      <button class="btn" id="gFit">适应窗口</button>
      <span class="stat" id="gStats">读取中…</span>
    </div>
    <div class="graphWrap" id="gWrap">
      <button class="sideHandle" id="gHelp" title="展开 / 收起说明">‹</button>
      <div class="canvasBox" id="gBox">
        <canvas id="canvas"></canvas>
        <div class="legend" id="gLegend"></div>
      </div>
      <div class="side" id="gSide"></div>
    </div>`;

  const canvas = document.getElementById('canvas');
  const box = document.getElementById('gBox');
  const side = document.getElementById('gSide');
  const statsEl = document.getElementById('gStats');
  const filterEl = document.getElementById('gFilter');
  const isolatedBtn = document.getElementById('gIsolated');

  const ctx = canvas.getContext('2d');

  let nodes = [];
  let edges = [];
  let layout = null;
  let viewport = { scale: 1, x: 0, y: 0 };
  let selected = null;
  /** 卡片分离还在进行（用来在「推完」那一刻再适应一次窗口） */
  let cardsSettling = false;

  let hover = -1;
  let drag = null;
  let raf = 0;
  let stopped = false;
  let settledTold = false;
  /** 只有"画面确实变了"才重绘。布局收敛后还每帧重画，就是在空转烧 CPU */
  let needsDraw = true;
  /** 每个节点的邻居顺序表：用来给"同一个边上的多条线"分配不同的出线位置，避免全挤在中心一点 */
  let neighborIndex = new Map();
  let isolatedOnly = false;
  let filter = '';
  let mode = graphMode;       // 'dots' 圆点图 | 'cards' 工作流卡片图 | 'outline' 线条框
  let semanticOn = true;      // 语义连线开关（关掉就不带向量，省查询）
  /** 疑似冲突的记忆 id：关系图上要给它们加黄圈 */
  let conflictIds = new Set();
  /** 联想表：id → [{id, sim}]，点/悬停某条时浮出"最像的几条" */
  let assocMap = new Map();
  /** 已有边的键集合（"a|b"），避免联想线和正式边在同一对上重复画 */
  let edgeKeys = new Set();

  /* 图例：两种视图的读法不一样，图例也跟着换 */
  const legendEl = document.getElementById('gLegend');
  function renderLegend() {
    if (!legendEl) return;
    const kindDots = Object.keys(THEME_KIND[theme]).map((k) => (
      `<span><i class="dot" style="background:${THEME_KIND[theme][k]}"></i>${KIND_LABELS[k] || k}</span>`
    )).join('');
    if (mode !== 'dots') {
      const lineKinds = Object.keys(THEME_EDGE[theme]).map((k) => {
        const st = THEME_EDGE[theme][k];
        const bg = st.dash
          ? 'repeating-linear-gradient(90deg,#8a8f98 0 3px,transparent 3px 6px)'
          : st.color;
        return `<span><i class="line" style="background:${bg};height:${Math.max(1, st.width)}px"></i>${st.label}</span>`;
      }).join('');
      legendEl.innerHTML = `<span style="opacity:.8">标题栏＝类别</span>` + kindDots
        + `<span style="opacity:.45">｜</span>`
        + `<span style="opacity:.8">线＝关系类型</span>` + lineKinds
        + `<span style="opacity:.45">｜</span><span style="opacity:.8">指着卡片才亮它的线（线色＝对端身份色）</span>`
        + `<span style="opacity:.45">｜</span><span><i class="dot" style="background:#f0c43c"></i>疑似冲突</span>`;
      return;
    }
    legendEl.innerHTML = Object.keys(THEME_EDGE[theme]).map((k) => {
      const st = THEME_EDGE[theme][k];
      return `<span><i class="line" style="background:${st.color};height:${Math.max(1, st.width)}px"></i>${st.label}</span>`;
    }).join('') + kindDots
      + `<span style="opacity:.45">｜</span><span><i class="dot" style="background:#f0c43c"></i>疑似冲突</span>`;
  }
  /** 切主题：改根节点 data-theme，图例和画布跟着重画 */
  window.addEventListener('lm-theme', () => { renderLegend(); if (layout) draw(); });

  function applyTheme(next) {
    setDocumentTheme(next);
    renderLegend();
    if (layout) draw();
    // 设置页的主题按钮高亮
    for (const b of document.querySelectorAll('[data-theme-pick]')) {
      b.classList.toggle('btn--on', b.dataset.themePick === theme);
    }
  }

  renderLegend();
  applyTheme(theme);

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = box.clientWidth || 640;
    const h = box.clientHeight || 480;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    needsDraw = true;
  }

  async function load(retry = true) {
    statsEl.textContent = '读取中…';
    try {
      const data = await api('/graph' + (semanticOn ? '' : '?semantic=0'));
      const feat = data.features || {};
      // 开关状态以配置为准（重启后保持），别让界面和实际配置说两套话
      if (typeof feat.semanticEdges === 'boolean' && feat.semanticEdges !== semanticOn) {
        semanticOn = feat.semanticEdges;
        const b = document.getElementById('gSem');
        if (b) {
          b.textContent = semanticOn ? '语义：开' : '语义：关';
          b.classList.toggle('btn--on', semanticOn);
        }
      }
      // 顺手拿一份直觉结果，把"疑似冲突"的记忆在图上标黄（关掉了就不去取）
      try {
        if (feat.conflictMarks === false) {
          conflictIds = new Set();
        } else {
          const ins = await api('/insight');
          conflictIds = new Set();
          for (const p of ins.conflicts || []) {
            conflictIds.add(p.a.id);
            conflictIds.add(p.b.id);
          }
        }
      } catch { conflictIds = new Set(); }
      nodes = data.nodes || [];
      edges = data.edges || [];
      assocMap = new Map(Object.entries(data.neighbors || {}));
      edgeKeys = new Set();
      for (const e of edges) {
        edgeKeys.add(e.source + '|' + e.target);
        edgeKeys.add(e.target + '|' + e.source);
      }
      if (isolatedOnly) {
        const keep = new Set(nodes.filter((n) => n.isolated).map((n) => n.id));
        nodes = nodes.filter((n) => keep.has(n.id));
        edges = edges.filter((e) => keep.has(e.source) && keep.has(e.target));
      }
      // 预计算：身份色相 + 邻居顺序表（每帧都算太浪费，而且颜色必须稳定）
      for (const n of nodes) n.hue = idHue(n.id);
      neighborIndex = new Map();
      for (const e of edges) {
        if (!neighborIndex.has(e.source)) neighborIndex.set(e.source, new Map());
        if (!neighborIndex.has(e.target)) neighborIndex.set(e.target, new Map());
        const ms = neighborIndex.get(e.source);
        if (!ms.has(e.target)) ms.set(e.target, ms.size);
        const mt = neighborIndex.get(e.target);
        if (!mt.has(e.source)) mt.set(e.source, mt.size);
      }

      layout = createLayout(nodes, edges);
      layout.nodes = nodes;
      layout.edges = edges;
      viewport = { scale: 1, x: 0, y: 0 };
      settledTold = false;
      selected = null;
      renderSide();
      statsEl.textContent = `点 ${nodes.length} · 边 ${edges.length} · 孤岛 ${data.stats ? data.stats.isolated : 0}`;
      resize();
      // 载入后先「适应窗口」：否则整张图偏在左下角，右上大片空白，第一眼像是坏的
      fitView();
    } catch (err) {
      // 自动重试一次：偶发的瞬时失败（比如服务刚被切换页签打断）不该让用户看到红字
      if (retry) {
        await new Promise((r) => setTimeout(r, 800));
        return load(false);
      }
      statsEl.textContent = '';
      toast('读取关系图失败：' + err.message, true);
    }
  }

  function toScreen(wx, wy) {
    const w = canvas.width / (window.devicePixelRatio || 1);
    const h = canvas.height / (window.devicePixelRatio || 1);
    return [(wx + viewport.x) * viewport.scale + w / 2, (wy + viewport.y) * viewport.scale + h / 2];
  }

  /* ── 两种渲染模式 ── */

  const CARD_W = 196;
  const CARD_H = 96;
  const CARD_HEAD = 24;

  function cardRect(i) {
    return { x: layout.px[i] - CARD_W / 2, y: layout.py[i] - CARD_H / 2, w: CARD_W, h: CARD_H };
  }

  /**
   * 卡片是"盒子"不是"点"：力导向只保证圆点之间不撞，卡片会大片重叠。
   * 这里做一层矩形分离（AABB），沿重叠较小的那根轴把两个盒子推开。
   * @returns {boolean} 是否发生了推动（据此决定要不要重绘）
   */
  function separateCards(L) {
    // 间距给得比卡片本身大不少：挨太近时连线的起止点会糊在一起，完全分不清
    const gapX = CARD_W + 26;
    const gapY = CARD_H + 20;
    let moved = false;
    for (let iter = 0; iter < 4; iter++) {
      let movedThisPass = false;
      for (let i = 0; i < L.count; i++) {
        for (let j = i + 1; j < L.count; j++) {
          const dx = L.px[j] - L.px[i];
          const dy = L.py[j] - L.py[i];
          const ox = gapX - Math.abs(dx);
          const oy = gapY - Math.abs(dy);
          if (ox <= 0 || oy <= 0) continue;
          if (ox < oy) {
            const push = (ox / 2 + 0.6) * (dx >= 0 ? 1 : -1);
            L.px[i] -= push;
            L.px[j] += push;
          } else {
            const push = (oy / 2 + 0.6) * (dy >= 0 ? 1 : -1);
            L.py[i] -= push;
            L.py[j] += push;
          }
          moved = true;
          movedThisPass = true;
        }
      }
      if (!movedThisPass) break;
    }
    return moved;
  }

  /** 从矩形的哪个边连出去：看目标在哪个方向，取更接近的那个边 */
  function anchorOn(rect, tx, ty) {
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    const dx = tx - cx;
    const dy = ty - cy;
    if (Math.abs(dx) >= Math.abs(dy)) {
      return dx >= 0 ? { x: rect.x + rect.w, y: cy } : { x: rect.x, y: cy };
    }
    return dy >= 0 ? { x: cx, y: rect.y + rect.h } : { x: cx, y: rect.y };
  }

  function roundRect(x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function clipText(text, maxWidth) {
    if (ctx.measureText(text).width <= maxWidth) return text;
    let out = text;
    while (out.length > 1 && ctx.measureText(out + '…').width > maxWidth) out = out.slice(0, -1);
    return out + '…';
  }

  function draw() {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.width / dpr;
    const h = canvas.height / dpr;
    ctx.clearRect(0, 0, w, h);
    if (!layout || layout.count === 0) return;
    if (mode !== 'dots') drawCards();
    else drawDots();
  }

  /**
   * 当前焦点的节点序号：悬停优先，其次选中
   */
  function focusIndex() {
    if (!layout) return -1;
    if (hover >= 0) return hover;
    if (selected) {
      const i = layout.ids.get(selected.id);
      return i === undefined ? -1 : i;
    }
    return -1;
  }

  /**
   * 联想只在**选中**（点一下）时出现，悬停时不画。
   * 理由：悬停是"扫一眼有哪些关系"，再叠一堆联想线就糊了；
   * 点一下才表示"我想看看这条和什么有关"，这时联想才有价值。
   */
  function assocFocusIndex() {
    if (!layout || !selected) return -1;
    const i = layout.ids.get(selected.id);
    return i === undefined ? -1 : i;
  }

  /**
   * 联想目标：焦点那条记忆"最像的几条"里，**还没有正式连线的**那些。
   * 已有边的不重复画——它们已经被画出来了，再画一条只是噪声。
   */
  function assocTargets(fi) {
    if (fi < 0 || !assocMap.size) return [];
    const node = layout.nodes[fi];
    const list = assocMap.get(node.id) || [];
    const out = [];
    for (const a of list) {
      const ti = layout.ids.get(a.id);
      if (ti === undefined || ti === fi) continue;
      if (edgeKeys.has(node.id + '|' + a.id)) continue;
      out.push({ i: ti, sim: a.sim });
    }
    return out;
  }

  /**
   * 画"联想"虚线：紫色点线，粗细随相似度。
   * posOf(i, toward) 返回"从 i 朝 toward 方向"的出线点——圆点用圆心，卡片用边框锚点。
   */
  function drawAssocLines(fi, posOf) {
    const targets = assocTargets(fi);
    if (!targets.length) return;
    for (const t of targets) {
      const from = posOf(fi, t.i);
      const to = posOf(t.i, fi);
      ctx.save();
      ctx.strokeStyle = `rgba(206,160,255,${0.35 + 0.5 * Math.min(1, Math.max(0, t.sim))})`;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([1, 5]);
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
      ctx.restore();
    }
  }

  /** 圆点视图：看整体结构（谁扎堆、谁孤立）最快 */
  function drawDots() {
    for (const e of layout.edges) {
      const a = layout.ids.get(e.source);
      const b = layout.ids.get(e.target);
      if (a === undefined || b === undefined) continue;
      const st = edgeStyle(e.kind, theme);
      const [x1, y1] = toScreen(layout.px[a], layout.py[a]);
      const [x2, y2] = toScreen(layout.px[b], layout.py[b]);
      ctx.save();
      ctx.strokeStyle = st.color;
      ctx.lineWidth = Math.max(0.6, st.width * Math.min(1.6, viewport.scale));
      if (st.dash) ctx.setLineDash(st.dash);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
    }

    // 联想：点中某条时，把它"最像、但还没有正式连线"的浮出来（悬停不画，否则糊）
    drawAssocLines(assocFocusIndex(), (i) => {
      const [x, y] = toScreen(layout.px[i], layout.py[i]);
      return { x, y };
    });

    const needle = filter.trim().toLowerCase();
    for (let i = 0; i < layout.count; i++) {
      const node = layout.nodes[i];
      const [x, y] = toScreen(layout.px[i], layout.py[i]);
      const matched = !!needle && (
        String(node.label).toLowerCase().includes(needle)
        || (node.tags || []).some((t) => String(t).toLowerCase().includes(needle))
      );
      // 命中：半径放大 + 呼吸（同一套 needle 规则，和变暗判断一致）
      const pulse = matched ? 1.18 + 0.10 * Math.sin(performance.now() / 260) : 1;
      const r = Math.max(3.5, Math.min(11, 4 + Math.log1p(node.degree || 0) * 1.8)) * viewport.scale * pulse;
      const dim = needle && !matched;
      ctx.save();
      ctx.globalAlpha = dim ? 0.15 : 1;
      if (matched) {
        // 光晕：让命中项在一片点里一眼看出来
        ctx.shadowColor = kindColor(node.kind, theme);
        ctx.shadowBlur = 14 * Math.max(0.6, viewport.scale);
      }
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = kindColor(node.kind, theme);
      ctx.fill();
      ctx.shadowBlur = 0;
      if (matched) {
        ctx.strokeStyle = THEME_UI[theme].ring;
        ctx.lineWidth = 1.6;
        ctx.stroke();
      }
      if (node.isolated) {
        ctx.strokeStyle = 'rgba(217,83,79,.85)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([2, 2]);
        ctx.stroke();
      } else if (conflictIds.has(node.id)) {
        // 疑似冲突：黄圈实线（和孤岛的红虚线区分开）
        ctx.strokeStyle = 'rgba(240,196,60,.95)';
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (hover === i) {
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      ctx.restore();

      // 标签只在"确实连得多"且放得够大时才画：否则一堆文字互相压住，比不画还糟
      if (viewport.scale >= 1.25 && !dim && (node.linkDegree || 0) >= 6) {
        ctx.save();
        ctx.font = '10px ui-monospace, Consolas, monospace';
        const label = node.label.length > 14 ? node.label.slice(0, 14) + '…' : node.label;
        ctx.lineWidth = 3;
        ctx.strokeStyle = THEME_UI[theme].labelStroke;
        ctx.strokeText(label, x + r + 3, y + 3);
        ctx.fillStyle = THEME_UI[theme].labelFill;
        ctx.fillText(label, x + r + 3, y + 3);
        ctx.restore();
      }
    }

    // 联想目标加一圈紫点，表明"最像它、但没有正式连线"
    const af = assocFocusIndex();
    if (af >= 0) {
      for (const t of assocTargets(af)) {
        const [tx, ty] = toScreen(layout.px[t.i], layout.py[t.i]);
        ctx.save();
        ctx.strokeStyle = 'rgba(206,160,255,0.95)';
        ctx.lineWidth = 1.6;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.arc(tx, ty, Math.max(6, 7 * viewport.scale), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  /** 工作流视图：卡片式节点 + 贝塞尔连线（像 ComfyUI 那种） */
  function drawCards() {
    const needle = filter.trim().toLowerCase();
    // 收敛动画期间不画连线：514 条贝塞尔每帧要 20 多毫秒，占了一多半开销，
    // 这段时间用户看到的是"卡片在动"，连线等停稳再出现完全够用。
    const settlingFast = layout && !isSettled(layout);
    const scale = viewport.scale;

    // 焦点：悬停/选中时只亮它和它的邻居，其余压暗。密集区靠这个才看得清连线归属
    const focusId = hover >= 0 ? layout.nodes[hover].id : (selected ? selected.id : null);
    const focusSet = new Set();
    if (focusId) {
      focusSet.add(focusId);
      const m = neighborIndex.get(focusId);
      if (m) for (const k of m.keys()) focusSet.add(k);
      // 联想到的也算"相关"：不然它们会被一起压暗，等于看不见
      for (const a of assocMap.get(focusId) || []) focusSet.add(a.id);
    }

    // 联想目标（只在"点选"时算，悬停不算）：给它们加紫边
    const assocIdx = assocFocusIndex();
    const assocSet = new Set();
    if (assocIdx >= 0) {
      for (const t of assocTargets(assocIdx)) assocSet.add(layout.nodes[t.i].id);
    }

    // 先画连线（压在卡片下面）；收敛动画期间跳过
    for (const e of settlingFast ? [] : layout.edges) {
      const a = layout.ids.get(e.source);
      const b = layout.ids.get(e.target);
      if (a === undefined || b === undefined) continue;

      const na = layout.nodes[a];
      const nb = layout.nodes[b];
      const ra = cardRect(a);
      const rb = cardRect(b);
      const ca = { x: ra.x + ra.w / 2, y: ra.y + ra.h / 2 };
      const cb = { x: rb.x + rb.w / 2, y: rb.y + rb.h / 2 };
      const p1 = anchorOn(ra, cb.x, cb.y);
      const p2 = anchorOn(rb, ca.x, ca.y);

      // 同一个边上的多条线错开位置，否则全挤在边中点，看着就是一团
      const si = (neighborIndex.get(e.source) || new Map()).get(e.target) || 0;
      const ti = (neighborIndex.get(e.target) || new Map()).get(e.source) || 0;
      if (p1.y === ca.y) p1.y += ((si % 7) - 3) * 9;
      else p1.x += ((si % 7) - 3) * 11;
      if (p2.y === cb.y) p2.y += ((ti % 7) - 3) * 9;
      else p2.x += ((ti % 7) - 3) * 11;

      const [sx1, sy1] = toScreen(p1.x, p1.y);
      const [sx2, sy2] = toScreen(p2.x, p2.y);

      const dx = sx2 - sx1;
      const dy = sy2 - sy1;
      const horizontal = Math.abs(dx) >= Math.abs(dy);
      const k = Math.max(30, Math.min(180, Math.hypot(dx, dy) * 0.45 * scale));
      const sxDir = dx >= 0 ? 1 : -1;
      const syDir = dy >= 0 ? 1 : -1;

      // 线色策略：
      //   常态 —— 用关系类型的颜色（统一、压暗），让整体读起来是一张柔和的网，不是彩虹面条
      //   焦点 —— 只有悬停/选中的那条卡片的连线亮起来，并用**对端的身份色**着色，
      //          这样"这根线通向谁"一眼可辨；其余线几乎隐去
      const inFocus = !focusId || (focusSet.has(e.source) && focusSet.has(e.target));
      let stroke;
      if (focusId && inFocus) {
        const grad = ctx.createLinearGradient(sx1, sy1, sx2, sy2);
        grad.addColorStop(0, `hsla(${na.hue}, 72%, 66%, 1)`);
        grad.addColorStop(1, `hsla(${nb.hue}, 72%, 66%, 1)`);
        stroke = grad;
      } else {
        stroke = edgeStyle(e.kind, theme).color;
      }

      const st = edgeStyle(e.kind, theme);
      ctx.save();
      ctx.globalAlpha = focusId ? (inFocus ? 1 : 0.04) : 0.32;
      ctx.strokeStyle = stroke;
      ctx.lineWidth = Math.max(0.7, st.width * Math.min(1.5, scale)) * (focusId && inFocus ? 1.6 : 1);
      if (st.dash) ctx.setLineDash(st.dash);
      ctx.beginPath();
      ctx.moveTo(sx1, sy1);
      if (horizontal) {
        ctx.bezierCurveTo(sx1 + sxDir * k, sy1, sx2 - sxDir * k, sy2, sx2, sy2);
      } else {
        ctx.bezierCurveTo(sx1, sy1 + syDir * k, sx2, sy2 - syDir * k, sx2, sy2);
      }
      ctx.stroke();
      ctx.restore();
    }

    // 联想线：从卡片边框出去，指到"最像但没连"的那几条
    drawAssocLines(assocFocusIndex(), (i, toward) => {
      const ri = cardRect(i);
      const rj = cardRect(toward);
      const p = anchorOn(ri, rj.x + rj.w / 2, rj.y + rj.h / 2);
      const [x, y] = toScreen(p.x, p.y);
      return { x, y };
    });

    // 再画卡片
    for (let i = 0; i < layout.count; i++) {
      const node = layout.nodes[i];
      const rect = cardRect(i);
      const [x, y] = toScreen(rect.x, rect.y);
      const w = CARD_W * scale;
      const h = CARD_H * scale;
      if (w < 24) continue; // 缩得太小就别画了，画出来也是黑块

      const matched = !!needle && (
        String(node.label).toLowerCase().includes(needle)
        || (node.tags || []).some((t) => String(t).toLowerCase().includes(needle))
      );
      const dim = needle && !matched;
      const accent = kindColor(node.kind, theme);
      const headH = Math.min(CARD_HEAD * scale, h * 0.4);
      const inFocus = !focusId || focusSet.has(node.id);
      const isActive = hover === i || (selected && selected.id === node.id);
      const baseAlpha = dim ? 0.18 : 1;
      const focusAlpha = focusId ? (inFocus ? 1 : 0.12) : 1;

      ctx.save();
      ctx.globalAlpha = baseAlpha * focusAlpha;

      const isOutline = mode === 'outline';
      // 卡体：线条框用极淡的底（不填会读不清字），实心用主题底色
      roundRect(x, y, w, h, 6 * scale);
      ctx.fillStyle = isOutline
        ? (theme === 'dark' ? 'rgba(20,22,26,0.42)' : 'rgba(255,255,255,0.62)')
        : THEME_UI[theme].cardBg;
      ctx.fill();

      // 标题栏：实心填类别色块；线条框只画一条 2px 的类别色线
      if (isOutline) {
        ctx.fillStyle = accent;
        ctx.globalAlpha = baseAlpha * focusAlpha * 0.95;
        ctx.fillRect(x + 1, y + 1, w - 2, Math.max(1.6, 2.2 * scale));
        ctx.globalAlpha = baseAlpha * focusAlpha;
      } else {
        roundRect(x, y, w, headH, 6 * scale);
        ctx.fillStyle = accent;
        ctx.globalAlpha = baseAlpha * focusAlpha * 0.9;
        ctx.fill();
        ctx.globalAlpha = baseAlpha * focusAlpha;
      }

      // 左侧身份色条（按**记忆 id** 着色，表示"这是哪一条"，和它发出的线同色）
      ctx.fillStyle = `hsla(${node.hue}, 72%, 64%, 0.98)`;
      ctx.fillRect(x, y + headH, Math.max(1.2, (isOutline ? 2 : 3.5) * scale), h - headH);

      // 边框
      roundRect(x, y, w, h, 6 * scale);
      const conflicting = conflictIds.has(node.id);
      const isAssoc = assocSet.has(node.id);
      ctx.strokeStyle = isActive
        ? THEME_UI[theme].ring
        : conflicting
          ? 'rgba(240,196,60,0.95)'
          : isAssoc
            ? 'rgba(206,160,255,0.95)'
            : (focusId && inFocus
              ? `hsla(${node.hue}, 72%, 64%, 0.8)`
              // 线条框：边框直接用类别色（深色底上也能看出是个框）
              : (isOutline ? accent : (theme === 'dark' ? 'rgba(150,155,165,0.32)' : 'rgba(60,70,85,0.22)')));
      ctx.lineWidth = isActive ? 1.8 : ((conflicting || isAssoc) ? 1.8 : (isOutline ? 1.2 : 1));
      ctx.stroke();

      // 命中的卡片：加一圈呼吸的蓝色描边 + 光晕（和普通边框区分开）
      if (matched) {
        const beat = 1.6 + 0.9 * (0.5 + 0.5 * Math.sin(performance.now() / 260));
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.shadowColor = 'rgba(74,144,217,0.95)';
        ctx.shadowBlur = 16 * Math.max(0.6, scale);
        roundRect(x - 1, y - 1, w + 2, h + 2, 7 * scale);
        ctx.strokeStyle = 'rgba(106,170,255,0.98)';
        ctx.lineWidth = beat;
        ctx.stroke();
        ctx.restore();
      }

      // 疑似冲突角标（左下角黄色小三角）
      if (conflicting) {
        ctx.fillStyle = 'rgba(240,196,60,0.95)';
        ctx.beginPath();
        ctx.moveTo(x, y + h);
        ctx.lineTo(x + 9 * scale, y + h);
        ctx.lineTo(x, y + h - 9 * scale);
        ctx.closePath();
        ctx.fill();
      }

      // 孤岛角标
      if (node.isolated) {
        ctx.fillStyle = 'rgba(217,83,79,0.95)';
        ctx.beginPath();
        ctx.arc(x + w - 7 * scale, y + 7 * scale, Math.max(1.5, 3 * scale), 0, Math.PI * 2);
        ctx.fill();
      }

      ctx.restore();

      // 文字：缩得太小时不画，免得糊成一团
      if (scale < 0.45) continue;

      ctx.save();
      ctx.globalAlpha = (dim ? 0.25 : 1) * focusAlpha;

      // 标题
      ctx.fillStyle = isOutline ? THEME_UI[theme].cardText : THEME_UI[theme].cardTitle;
      ctx.font = `600 ${Math.round(Math.max(8, 11 * scale))}px system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      const titleY = y + headH / 2;
      ctx.fillText(clipText(node.label, w - 14 * scale), x + 7 * scale, titleY);

      // 字段行
      const rowFont = `${Math.round(Math.max(7, 10 * scale))}px system-ui, sans-serif`;
      ctx.font = rowFont;
      ctx.textBaseline = 'top';
      const rows = [
        ['项目', node.project || '—'],
        ['类别', KIND_LABELS[node.kind] || node.kind],
        ['时间', ageLabel(node.createdAt)],
        ['连接', String(node.linkDegree || 0) + (node.isolated ? ' · 孤岛' : '')],
      ];
      const rowH = Math.max(9, 17 * scale);
      let ry = y + headH + 5 * scale;
      for (const [label, value] of rows) {
        if (ry + rowH > y + h) break;
        ctx.fillStyle = THEME_UI[theme].cardMeta;
        ctx.fillText(label, x + 7 * scale, ry);
        ctx.fillStyle = THEME_UI[theme].cardText;
        ctx.fillText(clipText(value, w - 52 * scale), x + 44 * scale, ry);
        ry += rowH;
      }
      ctx.restore();
    }
  }

  function tick() {
    if (stopped) return;
    const dragging = drag && drag.nodeIndex >= 0;
    if (layout && (!isSettled(layout) || dragging)) {
      // 卡片比圆点大一大截：力参数放宽松；alphaDecay 也调快——
      // 默认 0.985 要 ~250 帧才收敛，这段时间只有 26 帧/秒，用户会觉得"一卡一卡"。
      stepLayout(layout, mode !== 'dots'
        ? { repulsion: 22000, springLength: 460, gravity: 0.0022, alphaDecay: 0.94 }
        : {});
      needsDraw = true;
      if (!dragging && isSettled(layout) && !settledTold) {
        settledTold = true;
        lastFitW = box.clientWidth; lastFitH = box.clientHeight;
        statsEl.textContent += ` · 已收敛（${layout.iterations} 步）`;
        // 收敛后位置还会被分离/力推着微调，此时再适应一次窗口，否则边缘卡片会被切掉
        fitView();
      }
    }
    // 卡片模式：等力导向收敛后再压重叠（动画期间每帧比对 7750 对太贵，掉帧明显）
    if (layout && mode !== 'dots' && isSettled(layout)) {
      if (separateCards(layout)) {
        needsDraw = true;
        cardsSettling = true;
      } else if (cardsSettling) {
        cardsSettling = false;
        fitView();
      }
    }
    // 过滤框里有词时保持重绘：命中节点要做呼吸动画（清空后自动停，不空转风扇）
    if (filter.trim() && layout && layout.count > 0) needsDraw = true;
    // 收敛且没交互时不再重绘：rAF 空转会让风扇一直转
    if (needsDraw) {
      draw();
      needsDraw = false;
    }
    raf = requestAnimationFrame(tick);
  }

  function hitTest(clientX, clientY) {
    if (!layout) return -1;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width;
    const h = rect.height;

    // 卡片模式：点在矩形里就算命中（从后往前找，保证后画的在上层）
    if (mode !== 'dots') {
      const wx = (clientX - rect.left - w / 2) / viewport.scale - viewport.x;
      const wy = (clientY - rect.top - h / 2) / viewport.scale - viewport.y;
      for (let i = layout.count - 1; i >= 0; i--) {
        const r = cardRect(i);
        if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h) return i;
      }
      return -1;
    }

    let best = -1;
    let bestD = 14 * 14;
    for (let i = 0; i < layout.count; i++) {
      const x = (layout.px[i] + viewport.x) * viewport.scale + w / 2;
      const y = (layout.py[i] + viewport.y) * viewport.scale + h / 2;
      const dx = x - (clientX - rect.left);
      const dy = y - (clientY - rect.top);
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD) { bestD = d2; best = i; }
    }
    return best;
  }

  /* ── 右键详情弹层 ── */


  /**
   * 详情缓存。
   *
   * 为什么需要：关系图上的 node.label 是**画布用的截断文本**（太长会糊成一团），
   * 直接拿它当详情正文会显示不全。所以点开时再按 id 拉一次全文。
   * 缓存起来避免同一个节点反复请求。
   */
  const detailCache = new Map();
  function fetchDetail(id) {
    if (!detailCache.has(id)) {
      detailCache.set(id, api('/memories/' + encodeURIComponent(id)).catch(() => null));
    }
    return detailCache.get(id);
  }

  /** 把全文 + 后续进展补进已经渲染好的容器里 */
  function patchDetail(container, detail, bodySelector = '.nodemenu__body') {
    if (!detail || !detail.memory) return;
    const body = container.querySelector(bodySelector);
    if (body) body.textContent = inlineText(detail.memory.content || '');
    const ups = detail.updates || [];
    if (ups.length && body) {
      const last = ups[ups.length - 1];
      const line = document.createElement('div');
      line.className = 'hint';
      line.style.marginTop = '8px';
      line.textContent = `↳ 后续进展（共 ${ups.length} 条）：${last.text}`;
      body.after(line);
    }
  }

  function closePopup() { /* 预览框已移除，保留空实现给旧调用点 */ }



  // 点别处（含画布）就收起弹层
  const onDocPointerDown = (ev) => {
    if (popupEl && !popupEl.contains(ev.target)) closePopup();
  };
  const onKeyDown = (ev) => { if (ev.key === 'Escape') closePopup(); };
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onKeyDown);

  /** 侧栏是否展开：默认收起，点节点或点「帮助」才打开 */
  let sideOpen = false;
  function renderSide() {
    side.classList.toggle('hidden', !sideOpen);
    const wrapEl = document.getElementById('gWrap');
    if (wrapEl) wrapEl.classList.toggle('side-open', sideOpen);
    const hEl = document.getElementById('gHelp');
    if (hEl) hEl.textContent = sideOpen ? '›' : '‹';

    if (!selected) {
      side.innerHTML = `<h3>怎么读这张图</h3>
        <div class="hint" style="line-height:1.9">
          点：一条记忆，颜色＝类别，大小＝连接数。<br />
          边：共现（被一起用过）、共享标签、同项目、创建时间相邻；<br />
          配了 embedding 还会有<b>语义相近</b>（紫色点线，按向量相似度连）。<br /><br />
          红圈虚线＝孤岛：没有任何语义关系，通常意味着「写了但没人用」。<br /><br />
          <b>左键</b>点节点看详情，<b>右键</b>弹窗看全文。<br />
          「视图」按钮可在圆点图 / 工作流卡片图之间切换。<br />
          滚轮缩放，拖空白处平移，拖节点可手动摆位置。
        </div>
        <div class="bar" style="margin-top:12px">
          <button class="btn" id="gHelpClose">关闭</button>
        </div>`;
      const hc = document.getElementById('gHelpClose');
      if (hc) hc.onclick = () => { sideOpen = false; renderSide(); };
      return;
    }
    const meta = [
      selected.project ? `<span class="tag">${esc(selected.project)}</span>` : '',
      `<span class="tag">${esc(KIND_LABELS[selected.kind] || selected.kind)}</span>`,
      selected.importance && selected.importance !== 'important'
        ? `<span class="tag">${esc(IMPORTANCE_LABELS[selected.importance] || selected.importance)}</span>` : '',
      `<span>${ageLabel(selected.createdAt)}</span>`,
      `<span>连接 ${selected.linkDegree || 0}</span>`,
      selected.isolated ? '<span class="tag tag--warn">孤岛</span>' : '',
    ].join('');
    const tags = (selected.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
    side.innerHTML = `
      <h3>记忆详情</h3>
      <div class="meta">${meta}</div>
      ${tags ? `<div class="meta" style="margin:6px 0">${tags}</div>` : ''}
      <div class="body">${esc(inlineText(selected.label || ''))}</div>
      <div class="mono" style="margin-top:8px">${esc(selected.id)}</div>
      <div class="nodeState" id="gState">读取状态中…</div>
      <div class="bar" style="margin-top:10px">
        <button class="btn btn--primary" id="gGoList">在列表里打开</button>
        <button class="btn" id="gClose">关闭</button>
      </div>`;
    const close = document.getElementById('gClose');
    if (close) close.onclick = () => { selected = null; sideOpen = false; renderSide(); };
    // 侧栏里先把截断标签显示出来（立刻有反馈），再补全文
    const pickedId = selected.id;
    fetchDetail(pickedId).then((d) => {
      if (!selected || d === null) return;
      patchDetail(side, d, '.body');
      // 底部小字：这条记忆"现在什么状态"——为什么排在这、还用不用得上
      const st = document.getElementById('gState');
      const m = d.metrics;
      if (st && m) {
        const bits = [
          '权重 ' + m.weight.toFixed(2),
          '衰减 ' + m.decay.toFixed(2),
          '重要度 ' + m.impFactor.toFixed(2),
          '频次 ' + m.usage.toFixed(2),
        ];
        if (m.kindFactor !== 1) bits.push('类别×' + m.kindFactor);
        const use = [];
        if (m.searchedCount) use.push('检索 ' + m.searchedCount);
        if (m.injectedCount) use.push('注入 ' + m.injectedCount);
        bits.push('用 ' + (use.length ? use.join(' / ') : '0 次'));
        bits.push(m.lastAccessed ? '最后使用 ' + ageLabel(m.lastAccessed) : '从没用过');
        if (m.pinned) bits.push('★ 已置顶');
        st.textContent = bits.join(' · ');
      } else if (st) {
        st.textContent = '';
      }
    });

    const goList = document.getElementById('gGoList');
    if (goList) goList.onclick = async () => {
      // 跳到记忆列表并定位到这一条。
      // ⚠ 不能直接引用列表里的 queryEl——它声明在 renderList() 内部，
      //   这里是图的作用域，引用会 ReferenceError（踩过：点了没反应）。
      //   所以走 DOM + 真实点击事件，并且等列表 DOM 建出来。
      const d = await fetchDetail(pickedId);
      const text = ((d && d.memory && d.memory.content) || selected.label || '').slice(0, 12).trim();
      pendingFocusId = pickedId;
      // ⚠ 不能只改 location.hash：应用只在启动时读 hash，没有 hashchange 监听，
      //   改 hash 只会变更 URL，页面不会切换（踩过：跳过去一片空白）。
      //   点页签按钮才会真的 switchTab → 渲染列表。
      const tab = document.querySelector('.tab[data-tab="list"]');
      if (tab) tab.click();
      else location.hash = '#list';
      const tryFocus = (n = 0) => {
        const input = document.getElementById('lQuery');
        if (!input) {
          if (n < 30) setTimeout(() => tryFocus(n + 1), 100);
          return;
        }
        input.value = text;
        const btn = document.getElementById('lSearch');
        if (btn) btn.click();
        else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        setTimeout(() => focusCard(pickedId), 700);
      };
      setTimeout(() => tryFocus(), 100);
    };
  }

  /**
   * 从关系图跳到列表后，把目标卡片滚到眼前并闪一下。
   * 列表是重新渲染的，所以要在渲染完成之后再找 DOM。
   */
  let pendingFocusId = null;
  function focusCard(id) {
    if (!id) return;
    const el = document.querySelector('.item[data-id="' + CSS.escape(id) + '"]');
    if (!el) { pendingFocusId = null; return; }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('item--flash');
    setTimeout(() => el.classList.remove('item--flash'), 1800);
    pendingFocusId = null;
  }

  function fitView({ allowTiny = false } = {}) {
    if (!layout || layout.count === 0) return;
    const b = bounds(layout);
    const w = box.clientWidth || 640;
    const h = box.clientHeight || 480;
    // 卡片模式的包围盒要把卡片自身的宽高算进去，否则边缘卡片会被切掉一半
    const padX = mode !== 'dots' ? CARD_W : 0;
    const padY = mode !== 'dots' ? CARD_H : 0;
    const spanX = Math.max(1, b.maxX - b.minX + padX);
    const spanY = Math.max(1, b.maxY - b.minY + padY);
    const scale = Math.min((w - 80) / spanX, (h - 80) / spanY);
    // 卡片模式不硬缩到"全部可见"：75 张卡片挤进一屏会小到看不清字。
    // 保底 0.55 倍保证文字可读，装不下的部分靠拖拽/滚轮看——这本来也是工作流图的用法。
    // 卡片模式默认保 0.55 倍（文字才看得清）；点「适应窗口」时允许缩到 0.25 看全貌
    const minScale = mode !== 'dots' ? (allowTiny ? 0.25 : 0.55) : 0.15;
    viewport.scale = Math.max(minScale, Math.min(3, scale));
    viewport.x = -(b.minX + b.maxX) / 2;
    viewport.y = -(b.minY + b.maxY) / 2;
    needsDraw = true;
  }

  /* 交互 */
  canvas.addEventListener('pointerdown', (ev) => {
    const idx = hitTest(ev.clientX, ev.clientY);
    if (idx >= 0) {
      drag = { nodeIndex: idx, startX: ev.clientX, startY: ev.clientY };
      if (layout) layout.alpha = Math.max(layout.alpha, 0.6);
      selected = layout.nodes[idx];
      sideOpen = true;   // 左键点节点：直接把详情栏划出来
      renderSide();
    } else {
      drag = { nodeIndex: -1, startX: ev.clientX, startY: ev.clientY, origin: { ...viewport } };
    }
    canvas.classList.add('dragging');
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (!drag) {
      const next = hitTest(ev.clientX, ev.clientY);
      if (next !== hover) { hover = next; needsDraw = true; }
      return;
    }
    needsDraw = true;
    if (!layout) return;
    if (drag.nodeIndex >= 0) {
      const rect = canvas.getBoundingClientRect();
      layout.px[drag.nodeIndex] = (ev.clientX - rect.left - rect.width / 2) / viewport.scale - viewport.x;
      layout.py[drag.nodeIndex] = (ev.clientY - rect.top - rect.height / 2) / viewport.scale - viewport.y;
      layout.vx[drag.nodeIndex] = 0;
      layout.vy[drag.nodeIndex] = 0;
    } else {
      viewport.x = drag.origin.x + (ev.clientX - drag.startX) / viewport.scale;
      viewport.y = drag.origin.y + (ev.clientY - drag.startY) / viewport.scale;
    }
  });

  const endDrag = () => { drag = null; canvas.classList.remove('dragging'); needsDraw = true; };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointerleave', () => { hover = -1; endDrag(); });
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    viewport.scale = Math.max(0.15, Math.min(6, viewport.scale * (ev.deltaY < 0 ? 1.12 : 1 / 1.12)));
    needsDraw = true;
  }, { passive: false });

  filterEl.addEventListener('input', () => { filter = filterEl.value; needsDraw = true; });

  isolatedBtn.addEventListener('click', () => {
    isolatedOnly = !isolatedOnly;
    isolatedBtn.textContent = isolatedOnly ? '孤岛视图：开' : '孤岛视图：关';
    isolatedBtn.classList.toggle('btn--on', isolatedOnly);
    load();
  });

  const modeBtn = document.getElementById('gMode');
  modeBtn.value = mode;
  modeBtn.addEventListener('change', () => {
    mode = modeBtn.value;
    graphMode = mode;
    location.hash = 'graph/' + mode;
    try { localStorage.setItem('lm-view-mode', mode); } catch { /* 存不了就算了 */ }
    closePopup();
    // 卡片比圆点大得多：切过去重新热一下布局，再适应窗口，不然会挤成一坨
    if (layout) layout.alpha = 1;
    settledTold = false;
    renderLegend();
    setTimeout(() => { fitView(); }, 80);
  });

  const semBtn = document.getElementById('gSem');
  semBtn.addEventListener('click', async () => {
    semanticOn = !semanticOn;
    semBtn.textContent = semanticOn ? '语义：开' : '语义：关';
    semBtn.classList.toggle('btn--on', semanticOn);
    // 持久化：这是在设置页之外也能改的开关，改完要能记住
    try {
      await api('/config', { method: 'POST', body: JSON.stringify({ features: { semanticEdges: semanticOn } }) });
    } catch { /* 存不上也不挡当前这次显示 */ }
    load();
  });

  document.getElementById('gReload').addEventListener('click', load);
  document.getElementById('gReheat').addEventListener('click', () => {
    if (layout) layout.alpha = 1;
    settledTold = false;
  });
  document.getElementById('gHelp').addEventListener('click', () => {
  sideOpen = !sideOpen;
  if (!sideOpen) selected = null;
  renderSide();
});

document.getElementById('gFit').addEventListener('click', () => fitView({ allowTiny: true }));

  /**
   * 窗口尺寸变了要重新适配：否则自适应是按旧尺寸算的，
   * 窗口变大后图就缩在中间一小团（用户实测截图就是这个现象）。
   * 只在尺寸变化超过 12% 时重算，避免拖拽窗口时一直跳。
   */
  let lastFitW = 0; let lastFitH = 0; let resizeTimer = 0;
  const onResize = () => {
    resize();
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!layout) return;
      const w = box.clientWidth; const h = box.clientHeight;
      const changed = !lastFitW || Math.abs(w - lastFitW) / lastFitW > 0.12 || Math.abs(h - lastFitH) / lastFitH > 0.12;
      if (!changed) return;
      lastFitW = w; lastFitH = h;
      fitView({ allowTiny: true });
    }, 250);
  };
  window.addEventListener('resize', onResize);

  resize();
  load();
  raf = requestAnimationFrame(tick);

  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onKeyDown);
    closePopup();
  };
}

/* ══════════════════════════════════════════════════════════════════════
 * 记忆列表
 * ══════════════════════════════════════════════════════════════════════ */

function renderList() {
  view.innerHTML = `
    <div class="bar">
      <input type="search" id="lQuery" placeholder="搜索记忆（中文二字也会命中）" style="width:260px" maxlength="200" />
      <button class="btn" id="lSearch">搜索</button>
      <button class="btn" id="lAll">显示全部</button>
      <button class="btn" id="lDeleted">含已删：关</button>
      <button class="btn btn--primary" id="lAdd">新增</button>
      <span class="stat" id="lStat"></span>
    </div>
    <div class="bar" id="lKindBar">
      <span class="stat">类别：</span>
      <button class="btn btn--on" data-kind="">全部</button>
      <button class="btn" data-kind="work">工作</button>
      <button class="btn" data-kind="emotion">情感</button>
      <button class="btn" data-kind="preference">偏好</button>
      <button class="btn" data-kind="unknown">未分类</button>
    </div>
    <div id="lAddBox"></div>
    <div class="scroll" id="lList"></div>`;

  const listEl = document.getElementById('lList');
  const statEl = document.getElementById('lStat');
  const queryEl = document.getElementById('lQuery');
  const deletedBtn = document.getElementById('lDeleted');
  const addBox = document.getElementById('lAddBox');

  let showDeleted = false;
  let editing = null;
  // 类别筛选：情感轨要有地方看，否则记了也等于没记
  let kindFilter = '';

  async function load(q) {
    statEl.textContent = '读取中…';
    try {
      const params = new URLSearchParams({ limit: '60' });
      if (q) params.set('q', q);
      if (kindFilter) params.set('kind', kindFilter);
      if (showDeleted) params.set('includeDeleted', '1');
      const data = await api('/memories?' + params.toString());
      statEl.textContent = `共 ${data.total} 条` + (q ? ` · 命中 ${data.memories.length}` : '');
      render(data.memories || []);
    } catch (err) {
      statEl.textContent = '';
      toast('读取失败：' + err.message, true);
    }
  }

  function render(rows) {
    if (!rows.length) {
      listEl.innerHTML = '<div class="empty">没有记忆。</div>';
      return;
    }
    listEl.innerHTML = rows.map((rec) => {
      const meta = [
        rec.project ? `<span class="tag">${esc(rec.project)}</span>` : '',
        rec.kind !== 'unknown' ? `<span class="tag">${esc(KIND_LABELS[rec.kind])}</span>` : '',
        rec.importance !== 'important' ? `<span class="tag">${esc(IMPORTANCE_LABELS[rec.importance] || rec.importance)}</span>` : '',
        `<span>${ageLabel(rec.createdAt)}</span>`,
        rec.accessCount ? `<span>用过 ${rec.accessCount} 次</span>` : '',
        rec.deletedAt ? '<span class="tag tag--warn">已删除</span>' : '',
      ].join('');
      const tags = (rec.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('');
      const editingThis = editing === rec.id;
      return `<div class="item" data-id="${esc(rec.id)}">
        <div class="itemHead"><div class="meta">${meta}</div><span class="mono">${esc(rec.id)}</span></div>
        ${editingThis
          ? `<textarea data-edit="${esc(rec.id)}" rows="5" style="width:100%;margin-top:6px">${esc(rec.content)}</textarea>
             <div class="itemActions">
               <button class="btn btn--primary" data-act="save">保存</button>
               <button class="btn" data-act="cancel">取消</button>
             </div>`
          : `<div class="body"><span data-bs>${esc(compact(rec.content, 160))}</span><span data-bf hidden>${esc(rec.content)}</span></div>
             ${rec.updatesCount ? `<div class="meta" style="margin-top:4px">↳ 有 ${rec.updatesCount} 条后续进展</div>` : ''}
             ${tags ? `<div class="meta" style="margin-top:4px">${tags}</div>` : ''}
             <div class="itemActions">
               ${rec.deletedAt
                 ? '<button class="btn" data-act="restore">恢复</button><button class="btn btn--danger" data-act="purge">彻底删除</button>'
                 : `${rec.content.length > 160 ? '<button class="btn" data-act="expand">展开全文</button>' : ''}<button class="btn${rec.pinned ? ' btn--primary' : ''}" data-act="pin" title="钉住后每轮自动回忆都会带上它">${rec.pinned ? '★ 已置顶' : '☆ 置顶'}</button><button class="btn" data-act="progress">追加进展</button><select class="input" data-act="imp" title="手动调权重：关键 > 重要 > 随口 > 易过期" style="width:auto;padding:2px 6px">
                  ${IMPORTANCE_CHOICES.map((i) => `<option value="${i}"${rec.importance === i ? ' selected' : ''}>${IMPORTANCE_LABELS[i]}</option>`).join('')}
                </select>
                <button class="btn" data-act="edit">编辑</button><button class="btn btn--danger" data-act="delete">删除</button>`}
             </div>`}
      </div>`;
    }).join('');
  }

  // 列表里直接调权重（不用点进「编辑」）
  listEl.addEventListener('change', async (ev) => {
    const sel = ev.target.closest('select[data-act="imp"]');
    if (!sel) return;
    const item = sel.closest('.item');
    const id = item && item.getAttribute('data-id');
    if (!id) return;
    try {
      await api('/memories/' + encodeURIComponent(id), { method: 'POST', body: JSON.stringify({ importance: sel.value }) });
      toast('权重已改为「' + (IMPORTANCE_LABELS[sel.value] || sel.value) + '」');
      load();
    } catch (err) { toast('保存失败：' + err.message, true); }
  });

  listEl.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-act]');
    if (!btn) return;
    const item = btn.closest('.item');
    const id = item && item.dataset.id;
    if (!id) return;
    const act = btn.dataset.act;

    // 展开/收起全文：只在卡片内切换两个 span，不重新请求
    if (act === 'expand') {
      const bs = item.querySelector('[data-bs]');
      const bf = item.querySelector('[data-bf]');
      if (bs && bf) {
        const opening = bf.hasAttribute('hidden');
        if (opening) { bf.removeAttribute('hidden'); bs.setAttribute('hidden', ''); }
        else { bf.setAttribute('hidden', ''); bs.removeAttribute('hidden'); }
        btn.textContent = opening ? '收起' : '展开全文';
      }
      return;
    }

    if (act === 'edit') { editing = id; load(queryEl.value); return; }
    if (act === 'cancel') { editing = null; load(queryEl.value); return; }
    // 追加进展：原记忆不改，只往后加一行"后来怎么样了"
    if (act === 'progress') {
      const text = prompt('这条记忆后来怎么样了？（不会覆盖原文，会追加在后面）');
      if (text == null) return;
      if (!text.trim()) { toast('内容为空，没保存', true); return; }
      try {
        await api('/memories/' + encodeURIComponent(id) + '/updates', {
          method: 'POST',
          body: JSON.stringify({ text }),
        });
        toast('已追加进展');
        await load(queryEl.value);
      } catch (err) { toast('追加失败：' + err.message, true); }
      return;
    }
    if (act === 'save') {
      const ta = item.querySelector('textarea[data-edit]');
      try {
        await api('/memories/' + encodeURIComponent(id), { method: 'POST', body: JSON.stringify({ content: ta.value }) });
        editing = null;
        toast('已保存');
        await load(queryEl.value);
        await refreshMeta();
      } catch (err) { toast('保存失败：' + err.message, true); }
      return;
    }

    try {
      if (act === 'pin') {
        // 置顶/取消置顶：钉住的记忆每轮自动回忆都会带上（见 recall.js）
        //
        // 注意：这里**不能**用 fetchDetail()——它定义在关系图的作用域里，
        // 列表页调用会抛 ReferenceError，表现就是"点置顶没反应"（曾因此坏了很久）。
        // 直接按按钮当前文字判断状态，最省事也不会跨作用域。
        const cur = btn.textContent.includes('已置顶');
        await api('/memories/' + encodeURIComponent(id), { method: 'POST', body: JSON.stringify({ pinned: !cur }) });
        toast(cur ? '已取消置顶' : '已置顶：每轮自动回忆都会带上它');
      }
        else if (act === 'delete') await api('/memories/' + encodeURIComponent(id), { method: 'DELETE' });
      else if (act === 'purge') await api('/memories/' + encodeURIComponent(id) + '/purge', { method: 'POST' });
      else if (act === 'restore') await api('/memories/' + encodeURIComponent(id) + '/restore', { method: 'POST' });
      toast({ pin: '置顶已更新', delete: '已删除（可恢复）', purge: '已彻底删除', restore: '已恢复' }[act] || '完成');
      await load(queryEl.value);
      await refreshMeta();
    } catch (err) { toast('操作失败：' + err.message, true); }
  });

  document.getElementById('lSearch').addEventListener('click', () => load(queryEl.value));
  document.getElementById('lKindBar').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-kind]');
    if (!btn) return;
    kindFilter = btn.dataset.kind || '';
    for (const b of document.querySelectorAll('#lKindBar button[data-kind]')) {
      b.classList.toggle('btn--on', (b.dataset.kind || '') === kindFilter);
    }
    load(queryEl.value);
  });
  queryEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') load(queryEl.value); });
  document.getElementById('lAll').addEventListener('click', () => { queryEl.value = ''; load(''); });
  deletedBtn.addEventListener('click', () => {
    showDeleted = !showDeleted;
    deletedBtn.textContent = showDeleted ? '含已删：开' : '含已删：关';
    deletedBtn.classList.toggle('btn--on', showDeleted);
    load(queryEl.value);
  });

  document.getElementById('lAdd').addEventListener('click', () => {
    if (addBox.innerHTML) { addBox.innerHTML = ''; return; }
    addBox.innerHTML = `
      <div class="item" style="margin-top:8px">
        <textarea id="aText" rows="3" placeholder="要记住什么？写成能独立读懂的一句话，带上「为什么」" style="width:100%"></textarea>
        <div class="bar" style="margin-top:6px">
          <input type="text" id="aTags" placeholder="标签，逗号分隔" style="width:200px" />
          <select id="aKind">
            <option value="unknown">未分类</option>
            <option value="work">工作</option>
            <option value="preference">偏好</option>
            <option value="emotion">情感</option>
          </select>
          <select id="aImp">
            <option value="important">重要</option>
            <option value="key">关键</option>
            <option value="casual">随口</option>
            <option value="transient">易过期</option>
          </select>
          <button class="btn btn--primary" id="aSave">保存</button>
        </div>
      </div>`;
    document.getElementById('aSave').addEventListener('click', async () => {
      const content = document.getElementById('aText').value.trim();
      if (!content) { toast('内容不能为空', true); return; }
      const tags = document.getElementById('aTags').value.split(/[,，\s]+/).filter(Boolean);
      try {
        await api('/memories', {
          method: 'POST',
          body: JSON.stringify({
            content,
            tags,
            kind: document.getElementById('aKind').value,
            importance: document.getElementById('aImp').value,
          }),
        });
        addBox.innerHTML = '';
        toast('已记住');
        await load(queryEl.value);
        await refreshMeta();
      } catch (err) { toast('保存失败：' + err.message, true); }
    });
  });

  load('');
  return () => {};
}

/* ══════════════════════════════════════════════════════════════════════
 * 补标
 * ══════════════════════════════════════════════════════════════════════ */

/**
 * 「情感」页签：只列 kind=emotion 的记忆。
 *
 * 和「记忆列表 → 情感」筛选同一份数据，但这里专页展示：
 * 按时间倒序列出「用户的心情」和「助手（我）当时的感受」两类，
 * 顶部可按谁的情绪筛选。记录时由 memory_emotion 的 who 参数区分。
 */
function renderEmotion() {
  view.innerHTML = `
    <div class="bar">
      <input type="search" id="eQuery" placeholder="搜索情感记忆…" style="width:240px" maxlength="200" />
      <button class="btn" id="eSearch">搜索</button>
      <span class="stat" id="eStat"></span>
    </div>
    <div class="bar" id="eWhoBar">
      <span class="stat">谁的感受：</span>
      <button class="btn btn--on" data-who="">全部</button>
      <button class="btn" data-who="user">用户</button>
      <button class="btn" data-who="me">我（助手）</button>
    </div>
    <div class="hint" style="margin:2px 0 8px">只列 kind=emotion 的记忆：用户的心情，和助手当时的感受（记的时候 who="me" 就是我自己）。</div>
    <div class="scroll" id="eList"></div>`;

  const listEl = document.getElementById('eList');
  const statEl = document.getElementById('eStat');
  const qEl = document.getElementById('eQuery');
  const whoBar = document.getElementById('eWhoBar');
  let whoFilter = '';
  let rows = [];

  function draw() {
    const me = rows.filter((r) => r.topic === 'me').length;
    statEl.textContent = '共 ' + rows.length + ' 条 · 用户 ' + (rows.length - me) + ' · 我 ' + me;
    const shown = whoFilter ? rows.filter((r) => (r.topic === 'me') === (whoFilter === 'me')) : rows;
    if (!shown.length) { listEl.innerHTML = '<div class="empty">还没有情感记忆。</div>'; return; }
    listEl.innerHTML = shown.map((rec) => {
      const isMe = rec.topic === 'me';
      const when = new Date(rec.createdAt).toLocaleString();
      const tags = (rec.tags || []).map((x) => '<span class="tag">' + esc(x) + '</span>').join('');
      return '<div class="item" data-id="' + esc(rec.id) + '">' +
        '<div class="itemHead"><div class="meta"><span class="tag">' + (isMe ? '我（助手）' : '用户') + '</span><span>' + esc(when) + '</span></div><span class="mono">' + esc(rec.id) + '</span></div>' +
        '<div class="body">' + esc(rec.content) + '</div>' +
        (tags ? '<div class="meta" style="margin-top:4px">' + tags + '</div>' : '') +
        '<div class="itemActions"><button class="btn btn--danger" data-act="del">删除</button></div>' +
        '</div>';
    }).join('');
  }

  async function load(q) {
    statEl.textContent = '读取中…';
    try {
      const params = new URLSearchParams({ kind: 'emotion', limit: '200' });
      if (q) params.set('q', q);
      const data = await api('/memories?' + params.toString());
      rows = data.memories || [];
      draw();
    } catch (err) { statEl.textContent = ''; toast('读取失败：' + err.message, true); }
  }

  document.getElementById('eSearch').addEventListener('click', () => load(qEl.value.trim()));
  qEl.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') load(qEl.value.trim()); });
  whoBar.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-who]');
    if (!b) return;
    whoFilter = b.dataset.who;
    whoBar.querySelectorAll('button').forEach((x) => x.classList.toggle('btn--on', x === b));
    draw();
  });
  listEl.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-act="del"]');
    if (!btn) return;
    const item = btn.closest('.item');
    const id = item && item.dataset.id;
    if (!id) return;
    try {
      await api('/memories/' + encodeURIComponent(id), { method: 'DELETE' });
      toast('已删除（可在记忆列表的「含已删」恢复）');
      await load(qEl.value.trim());
    } catch (err) { toast('删除失败：' + err.message, true); }
  });

  load();
}

function renderClassify() {
  view.innerHTML = `
    <div class="bar">
      <span class="stat" id="cStat">读取中…</span>
      <button class="btn" id="cAll">只看未分类：开</button>
      <button class="btn" id="cAuto" title="按内容把未分类的粗分成 工作/偏好/情感，先预览再执行">自动分类</button>
      <button class="btn" id="cConsolidate" title="把同一件事反复出现的几条合成一条高阶结论（原文保留，先预览）">归纳候选</button>
      <button class="btn" id="cReload">刷新</button>
    </div>
    <div class="hint">逐条读正文再归位。分类只影响<b>半衰期</b>（工作 365 天 / 偏好 730 天 / 情感 60 天）和图的着色，写错了随时改，不丢记忆。</div>
    <div id="cAutoBox"></div>
    <div id="cConsBox"></div>
    <div class="scroll" id="cList"></div>`;

  const listEl = document.getElementById('cList');
  const statEl = document.getElementById('cStat');
  const allBtn = document.getElementById('cAll');
  const autoBox = document.getElementById('cAutoBox');
  let showAll = false;
  const expanded = new Set();

  async function load() {
    statEl.textContent = '读取中…';
    try {
      const params = new URLSearchParams({ limit: '60' });
      if (!showAll) params.set('kind', 'unknown');
      const [data, state] = await Promise.all([api('/memories?' + params.toString()), api('/state')]);
      const unknown = (state.stats.byKind || []).find((k) => k.kind === 'unknown');
      statEl.textContent = showAll ? `全部 ${state.stats.total} 条` : `还有 ${unknown ? unknown.c : 0} 条未分类`;
      render(data.memories || []);
    } catch (err) {
      statEl.textContent = '';
      toast('读取失败：' + err.message, true);
    }
  }

  function render(rows) {
    if (!rows.length) {
      listEl.innerHTML = '<div class="empty">没有未分类的记忆了 🎉</div>';
      return;
    }
    listEl.innerHTML = rows.map((rec) => {
      const kindBtns = KIND_CHOICES.map((k) => (
        `<button class="btn${rec.kind === k ? ' btn--on' : ''}" data-kind="${k}">${KIND_LABELS[k]}</button>`
      )).join('');
      const impBtns = IMPORTANCE_CHOICES.map((i) => (
        `<button class="btn${rec.importance === i ? ' btn--on' : ''}" data-imp="${i}">${IMPORTANCE_LABELS[i]}</button>`
      )).join('');
      const full = inlineText(rec.content);
      const isOpen = expanded.has(rec.id);
      return `<div class="item" data-id="${esc(rec.id)}">
        <div class="meta">
          ${rec.project ? `<span class="tag">${esc(rec.project)}</span>` : ''}
          <span>${ageLabel(rec.createdAt)}</span>
          <span class="mono">${esc(rec.id)}</span>
        </div>
        <div class="body">${esc(isOpen ? full : compact(rec.content, 220))}</div>
        ${full.length > 220 ? `<button class="btn" data-act="expand">${isOpen ? '收起' : '展开全文'}</button>` : ''}
        <div class="row"><span class="label">类别</span>${kindBtns}
          <button class="btn${rec.kind === 'unknown' ? ' btn--on' : ''}" data-kind="unknown">未分类</button></div>
        <div class="row"><span class="label">重要度</span>${impBtns}</div>
        <div class="row"><span class="label">标签</span>
          <input type="text" data-tags value="${esc((rec.tags || []).join(', '))}" style="flex:1 1 200px" />
          <button class="btn" data-act="saveTags">保存标签</button>
        </div>
      </div>`;
    }).join('');
  }

  async function patch(id, body) {
    try {
      await api('/memories/' + encodeURIComponent(id), { method: 'POST', body: JSON.stringify(body) });
      if (!showAll && body.kind && body.kind !== 'unknown') toast('已归类');
      await load();
      await refreshMeta();
    } catch (err) { toast('保存失败：' + err.message, true); }
  }

  listEl.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-kind], button[data-imp], button[data-act]');
    if (!btn) return;
    const item = btn.closest('.item');
    const id = item && item.dataset.id;
    if (!id) return;
    if (btn.dataset.kind) { patch(id, { kind: btn.dataset.kind }); return; }
    if (btn.dataset.imp) { patch(id, { importance: btn.dataset.imp }); return; }
    if (btn.dataset.act === 'expand') {
      if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
      load();
      return;
    }
    if (btn.dataset.act === 'saveTags') {
      const input = item.querySelector('input[data-tags]');
      const tags = input.value.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean);
      patch(id, { tags });
    }
  });

  allBtn.addEventListener('click', () => {
    showAll = !showAll;
    allBtn.textContent = showAll ? '只看未分类：关' : '只看未分类：开';
    allBtn.classList.toggle('btn--on', showAll);
    load();
  });
  document.getElementById('cReload').addEventListener('click', load);

  /**
   * 自动分类：**先预览再执行**。
   * 分类会改半衰期（一条工作记忆被误判成情感，60 天就衰减掉了），所以不能一键静默改完。
   */
  document.getElementById('cConsolidate').addEventListener('click', async () => {
    const box = document.getElementById('cConsBox');
    box.innerHTML = '<div class="hint">正在找同一件事的多条记录…</div>';
    try {
      const data = await api('/consolidate');
      if (!data.groups.length) {
        box.innerHTML = '<div class="hint">没有找到需要归纳的组（同一件事至少出现 3 次才会入选）。</div>';
        return;
      }
      box.innerHTML = `
        <div class="item">
          <div class="itemHead">
            <strong>归纳候选（${data.groups.length} 组）</strong>
            <span class="hint">原文一条都不会删；整合后碎片退出自动回忆，但还能搜到</span>
          </div>
          ${data.groups.slice(0, 20).map((g) => `
            <div class="item" style="margin-top:8px">
              <div class="meta">
                <span class="tag">${esc(g.by === 'similar' ? '同一件事' : '同一话题')}</span>
                <span class="tag">${esc(g.tag)}</span>
                <span class="tag">${g.size} 条</span>
                ${g.spanDays ? `<span class="tag">跨度 ${g.spanDays} 天</span>` : ''}
              </div>
              <div class="body" style="margin-top:6px">${esc(g.suggestedContent)}</div>
              <div class="itemActions">
                <button class="btn btn--primary" data-cons="${esc(g.id)}">应用这组</button>
              </div>
            </div>`).join('')}
        </div>`;

      for (const btn of box.querySelectorAll('[data-cons]')) {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-cons');
          btn.disabled = true;
          try {
            const r = await api('/consolidate', { method: 'POST', body: JSON.stringify({ dryRun: false, id }) });
            toast(`已归纳：影响 ${r.affected} 条原文`);
            box.innerHTML = '';
            await load();
            await refreshMeta();
          } catch (err) {
            btn.disabled = false;
            toast('归纳失败：' + err.message, true);
          }
        });
      }
    } catch (err) {
      box.innerHTML = `<div class="err">读取失败：${esc(err.message)}</div>`;
    }
  });

  document.getElementById('cAuto').addEventListener('click', async () => {
    autoBox.innerHTML = '<div class="hint">分析中…</div>';
    try {
      const preview = await api('/classify/auto', { method: 'POST', body: JSON.stringify({ dryRun: true }) });
      if (!preview.scanned) {
        autoBox.innerHTML = '<div class="hint">没有未分类的记忆，不用补。</div>';
        return;
      }
      const byTo = preview.byTo || {};
      const fmt = Object.keys(byTo).map((k) => `${KIND_LABELS[k] || k} ${byTo[k]}`).join(' · ');
      const samples = (preview.samples || []).map((s) => `
        <div class="hint" style="margin:3px 0">
          <span class="tag">${esc(KIND_LABELS[s.to] || s.to)}</span>
          ${esc(compact(s.content, 70))}
          <span style="opacity:.7">（${esc(s.why)}）</span>
        </div>`).join('');
      autoBox.innerHTML = `
        <div class="item" style="margin-top:8px">
          <div class="meta">
            扫描 ${preview.scanned} 条未分类，可推断出：${esc(fmt)}
          </div>
          <div style="margin-top:6px">${samples}</div>
          <div class="hint" style="margin-top:6px">推断不出的会保持未分类，留给你手动处理。</div>
          <div class="bar" style="margin-top:8px">
            <button class="btn btn--primary" id="cAutoDo">应用到 ${preview.scanned - (byTo.unknown || 0)} 条</button>
            <button class="btn" id="cAutoCancel">取消</button>
          </div>
        </div>`;
      document.getElementById('cAutoCancel').onclick = () => { autoBox.innerHTML = ''; };
      document.getElementById('cAutoDo').onclick = async () => {
        try {
          const r = await api('/classify/auto', { method: 'POST', body: JSON.stringify({ dryRun: false }) });
          toast(`已自动分类 ${r.updated} 条`);
          autoBox.innerHTML = '';
          await load();
          await refreshMeta();
        } catch (err) { toast('失败：' + err.message, true); }
      };
    } catch (err) {
      autoBox.innerHTML = `<div class="err">分析失败：${esc(err.message)}</div>`;
    }
  });

  load();
  return () => {};
}

/* ══════════════════════════════════════════════════════════════════════
 * 直觉：该想起的 + 疑似冲突
 * ══════════════════════════════════════════════════════════════════════ */

function renderInsight() {
  view.innerHTML = `
    <div class="scroll">
      <div class="item">
        <div class="itemHead">
          <strong>该想起的</strong>
          <span class="hint">重要、放了很久、几乎没被用过的那几条</span>
          <button class="btn" id="iReload" style="margin-left:auto">刷新</button>
        </div>
        <div class="hint" style="margin-top:6px">
          按「重要度 × 搁了多久 ÷ 用过几次」排。经常被用到的不会出现在这里——它们没被遗忘风险。
        </div>
        <div id="iReview" style="margin-top:8px">读取中…</div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>疑似冲突</strong>
          <span class="hint">说同一件事、但关键处不一样的两条</span>
          <select id="iSens" style="margin-left:auto;flex:0 0 auto">
            <option value="strict">严格</option>
            <option value="normal">标准</option>
            <option value="loose">宽松</option>
          </select>
        </div>
        <div class="hint" style="margin-top:6px">
          只看痕迹，不懂语义：两条说的是同一件事（正文高度重合或语义很近），
          而且<b>出现了互斥表述</b>（需要/不需要、成功/失败…）或<b>关键值不同</b>（版本号、路径）。
          <b>这里只列候选，不会改你任何数据</b>——到底哪个对，你自己判断。
          <br />「严格」少而准，「宽松」会多挑一些（噪声也更多）。
        </div>
        <div id="iConflicts" style="margin-top:8px">读取中…</div>
      </div>
    </div>`;

  const reviewEl = document.getElementById('iReview');
  const conflictEl = document.getElementById('iConflicts');

  function renderReview(rows) {
    if (!rows.length) {
      reviewEl.innerHTML = '<div class="empty">暂时没有需要复习的。写了不到 14 天的、经常被用到的都不会列在这里。</div>';
      return;
    }
    reviewEl.innerHTML = rows.map((r) => `
      <div class="item" style="margin-bottom:8px">
        <div class="itemHead">
          <div class="meta">
            <span class="tag tag--warn">${esc(r.why)}</span>
            ${r.kind && r.kind !== 'unknown' ? `<span class="tag">${esc(KIND_LABELS[r.kind] || r.kind)}</span>` : ''}
            ${r.project ? `<span class="tag">${esc(r.project)}</span>` : ''}
          </div>
          <span class="mono">${esc(r.id)}</span>
        </div>
        <details style="margin-top:6px">
          <summary class="body" style="cursor:pointer">${esc(compact(r.content, 110))}</summary>
          <div class="body" style="margin-top:6px;white-space:pre-wrap">${esc(r.content)}</div>
        </details>
      </div>`).join('');
  }

  function renderConflicts(pairs) {
    if (!pairs.length) {
      conflictEl.innerHTML = '<div class="empty">没找到疑似冲突。这通常是好事——说明记忆之间没有互相打架的结论。</div>';
      return;
    }
    conflictEl.innerHTML = pairs.map((p, idx) => `
      <div class="item" style="margin-bottom:10px">
        <div class="itemHead">
          <div class="meta">
            <span class="tag tag--warn">第 ${idx + 1} 对 · 强度 ${p.score}</span>
            ${p.reasons.map((x) => `<span class="tag">${esc(x)}</span>`).join('')}
          </div>
        </div>
        <div class="pairGrid" style="margin-top:8px">
          <div>
            <div class="meta"><span class="tag">A · ${esc(ageLabel(p.a.createdAt))}</span><span class="mono">${esc(p.a.id)}</span></div>
            <div class="body" style="margin-top:4px;white-space:pre-wrap">${esc(compact(p.a.content, 260))}</div>
          </div>
          <div>
            <div class="meta"><span class="tag">B · ${esc(ageLabel(p.b.createdAt))}</span><span class="mono">${esc(p.b.id)}</span></div>
            <div class="body" style="margin-top:4px;white-space:pre-wrap">${esc(compact(p.b.content, 260))}</div>
          </div>
        </div>
      </div>`).join('');
  }

  async function load() {
    reviewEl.textContent = '读取中…';
    conflictEl.textContent = '读取中…';
    try {
      const r = await api('/insight');
      if (r.disabled) {
        reviewEl.innerHTML = '<div class="empty">「该想起的」和「疑似冲突」都在设置里关掉了。</div>';
        conflictEl.innerHTML = '';
        return;
      }
      if (r.sensitivity) document.getElementById('iSens').value = r.sensitivity;
      renderReview(r.dueReview || []);
      renderConflicts(r.conflicts || []);
      if (r.conflictNote) {
        conflictEl.insertAdjacentHTML('afterbegin', `<div class="hint">${esc(r.conflictNote)}</div>`);
      }
    } catch (err) {
      reviewEl.textContent = '读取失败：' + err.message;
      conflictEl.textContent = '';
    }
  }

  document.getElementById('iReload').addEventListener('click', load);
  document.getElementById('iSens').addEventListener('change', async (ev) => {
    try {
      await api('/config', { method: 'POST', body: JSON.stringify({ conflictSensitivity: ev.target.value }) });
      toast('灵敏度：' + ev.target.selectedOptions[0].textContent);
      await load();
    } catch (err) { toast('保存失败：' + err.message, true); }
  });
  load();
  return () => {};
}

/* ══════════════════════════════════════════════════════════════════════
 * 设置
 * ══════════════════════════════════════════════════════════════════════ */

function renderSettings() {
  view.innerHTML = `
    <div class="scroll" id="sScroll">
      <div class="item">
        <div class="itemHead"><strong>概况</strong></div>
        <div class="meta" id="sOverview">读取中…</div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>外观</strong>
          <span class="hint">界面和关系图一起换，点一下立刻生效</span>
        </div>
        <div class="row" style="margin-top:8px">
          <span class="label">主题</span>
          <button class="btn" data-theme-pick="dark">深色</button>
          <button class="btn" data-theme-pick="light">纯白</button>
          <button class="btn" data-theme-pick="warm">米白</button>
        </div>
        <div class="hint" style="margin-top:6px">纯白＝#fff 底黑字；米白＝偏暖纸色，长时间看不刺眼</div>
      </div>


      <div class="item">
        <div class="itemHead">
          <strong>语义检索（embedding，可选）</strong>
          <span class="hint" id="sEmbState"></span>
        </div>
        <div class="hint" style="margin:6px 0">
          开启后会调用外部向量服务。填 OpenAI 兼容的 <code>/embeddings</code> 端点即可
          （硅基流动、智谱、Jina、OpenAI 都兼容）。<b>DeepSeek 没有 embedding 接口</b>，它的 key 用在这里没用。
          不填/失败时自动退回关键词检索，不影响使用。
        </div>
        <div class="row"><span class="label">启用</span>
          <input type="checkbox" id="eEnabled" />
          <span class="hint">勾上并保存后生效</span>
        </div>
        <div class="row"><span class="label">端点</span>
          <input type="text" id="eBase" placeholder="https://api.siliconflow.cn/v1" style="flex:0 1 420px" />
        </div>
        <div class="row"><span class="label">模型</span>
          <input type="text" id="eModel" placeholder="BAAI/bge-m3" style="flex:0 1 240px" />
        </div>
        <div class="row"><span class="label">密钥</span>
          <input type="password" id="eKey" placeholder="留空=不修改" style="flex:0 1 420px" />
          <span class="hint" id="eKeyHint"></span>
        </div>
        <div class="row">
          <button class="btn btn--primary" id="eSave">保存</button>
          <button class="btn" id="eTest">测试连接</button>
          <button class="btn" id="eBackfill">给历史记忆补向量</button>
          <span class="hint" id="eResult"></span>
        </div>
        <div class="hint" id="eCoverage" style="margin-top:6px"></div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>功能开关</strong>
          <span class="hint">只影响显示，不会删任何数据；关掉的东西随时能开回来</span>
        </div>
        <div id="fList" style="margin-top:8px"></div>
        <div class="row" style="margin-top:10px;border-top:1px solid var(--line);padding-top:10px">
          <span class="label">冲突灵敏度</span>
          <select id="fSens" style="flex:0 1 160px">
            <option value="strict">严格（少而准）</option>
            <option value="normal">标准</option>
            <option value="loose">宽松（多而杂）</option>
          </select>
          <span class="hint" id="fSensHint">嫌「疑似冲突」太少就调宽松，嫌吵就调严格</span>
          <button class="btn" id="fReset" style="margin-left:auto">恢复默认</button>
        </div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>事件连线</strong>
          <span class="hint">谁来决定「哪几条记忆属于同一件事」</span>
        </div>
        <div class="row" style="margin-top:8px">
          <span class="label">连线方式</span>
          <select id="elMode" style="flex:0 1 280px">
            <option value="lexical">字词相似（自动，零成本）</option>
            <option value="local">本地小模型（离线，不联网）</option>
            <option value="ai-dsh">AI 整理 · 用 DSH 里的模型</option>
            <option value="ai-key">AI 整理 · 用下面填的 key</option>
          </select>
        </div>
        <div class="row">
          <span class="label">整理间隔</span>
          <input class="input" type="number" id="elDays" min="1" max="365" step="1" style="width:90px" />
          <span class="hint">天（比「体检」勤一些）</span>
        </div>
        <div class="row" id="elModelRow">
          <span class="label">整理模型</span>
          <input class="input" type="text" id="elModel" placeholder="如 qwen4-max" style="flex:1 1 220px" />
          <span class="hint">复用上面 embedding 的端点和 key（本地小模型不用填）</span>
        </div>
        <div class="row" id="elStartRow">
          <label style="display:flex;gap:8px;align-items:center">
            <input type="checkbox" id="elOnStart" />
            <span>打开应用时也整理一次</span>
          </label>
        </div>
        <div class="row" style="border-top:1px solid var(--line);padding-top:10px">
          <label style="display:flex;gap:8px;align-items:center">
            <input type="checkbox" id="elContextFull" />
            <span>上下文快满时提醒先整理记忆</span>
          </label>
          <span class="hint">只在真的用到阈值时注入一次提醒，不占常驻提示词</span>
        </div>
        <div class="row">
          <span class="label">上下文容量</span>
          <input class="input" type="number" id="elCtxWindow" min="1000" step="1000" style="width:110px" />
          <span class="hint">token（不同模型不一样，按你用的填）</span>
        </div>
        <div class="row">
          <span class="label">触发比例</span>
          <input class="input" type="number" id="elCtxRatio" min="10" max="98" step="1" style="width:80px" />
          <span class="hint">% ，用到这么多时提醒一次（每个会话最多一次）</span>
        </div>
        <div class="row">
          <span class="label">固定占用</span>
          <input class="input" type="number" id="elCtxOverhead" min="0" step="500" style="width:110px" />
          <span class="hint">token，系统提示词 + 工具定义的大致占用（默认 4000）</span>
        </div>
        <div class="row" style="border-top:1px solid var(--line);padding-top:10px">
          <button class="btn" id="elRun">立即整理一次</button>
          <span class="hint" id="elResult"></span>
        </div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>衰减速度（半衰期）</strong>
          <span class="hint">数字＝多少天后"相关度"掉一半。只影响排序，永不删数据</span>
        </div>
        <div class="hint" style="margin:6px 0">
          想让某类记忆留得更久就调大，想让它快点沉下去就调小。范围 7 ~ 3650 天。
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-top:8px">
          <label class="row" style="gap:6px">
            <span class="label">工作</span>
            <input class="input" type="number" id="hlWork" min="7" max="3650" step="1" style="width:90px" />
            <span class="hint">天</span>
          </label>
          <label class="row" style="gap:6px">
            <span class="label">偏好</span>
            <input class="input" type="number" id="hlPreference" min="7" max="3650" step="1" style="width:90px" />
            <span class="hint">天</span>
          </label>
          <label class="row" style="gap:6px">
            <span class="label">情感</span>
            <input class="input" type="number" id="hlEmotion" min="7" max="3650" step="1" style="width:90px" />
            <span class="hint">天</span>
          </label>
          <label class="row" style="gap:6px">
            <span class="label">未分类</span>
            <input class="input" type="number" id="hlUnknown" min="7" max="3650" step="1" style="width:90px" />
            <span class="hint">天</span>
          </label>
        </div>
        <div class="row" style="margin-top:10px">
          <span class="hint" id="hlHint"></span>
          <button class="btn btn--primary" id="hlSave" style="margin-left:auto">保存衰减设置</button>
        </div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>类别命中权重</strong>
          <span class="hint">数字越大越容易被想起；只影响排序，不改数据</span>
        </div>
        <div class="hint" style="margin:6px 0">
          默认都是 1。想让「情感」多被想起就调大（比如 2）；嫌某类太吵就调小（比如 0.5）。范围 0.1 ~ 5。
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin-top:8px">
          <label class="row" style="gap:6px">
            <span class="label">工作</span>
            <input class="input" type="number" id="kwWork" min="0.1" max="5" step="0.1" style="width:90px" />
          </label>
          <label class="row" style="gap:6px">
            <span class="label">偏好</span>
            <input class="input" type="number" id="kwPreference" min="0.1" max="5" step="0.1" style="width:90px" />
          </label>
          <label class="row" style="gap:6px">
            <span class="label">情感</span>
            <input class="input" type="number" id="kwEmotion" min="0.1" max="5" step="0.1" style="width:90px" />
          </label>
          <label class="row" style="gap:6px">
            <span class="label">未分类</span>
            <input class="input" type="number" id="kwUnknown" min="0.1" max="5" step="0.1" style="width:90px" />
          </label>
        </div>
        <div class="row" style="margin-top:10px">
          <span class="hint" id="kwHint"></span>
<button class="btn btn--primary" id="kwSave" style="margin-left:auto">保存权重</button>
        </div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>开机自启动</strong>
          <span class="hint">登录 Windows 后自动打开「本地记忆」，不用每次手动点</span>
        </div>
        <div class="hint" style="margin:6px 0">
          给不用 DeepSeek Harness 的人用：软件得在跑，别的 agent 才连得上。用的是 Windows 启动文件夹里的快捷方式，随时可以关掉。
        </div>
        <div class="row" style="margin-top:8px">
          <span class="hint" id="asState">读取中…</span>
          <button class="btn" id="asToggle" style="margin-left:auto">切换</button>
        </div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>装进 DeepSeek Harness</strong>
          <span class="hint">装完重启 DSH，对话里就有 6 个记忆工具 + 自动回忆</span>
        </div>
        <div class="hint" style="margin:6px 0" id="ipHint">正在检查 dsh 命令行…</div>
        <div class="row" style="margin-top:8px">
          <button class="btn btn--primary" id="ipRun" style="margin-left:auto">安装插件</button>
        </div>
      </div>

      <div class="item">
        <div class="itemHead">
          <strong>给其它 agent 用（MCP）</strong>
          <span class="hint">Kun / Claude / Cline 这类客户端配好就能读写记忆，不必打开本界面</span>
        </div>
        <div class="hint" style="margin:6px 0" id="mcpHint">点「下载 MCP」会下载服务器文件，并把配置片段给你</div>
        <div class="row" style="margin-top:8px">
          <button class="btn" id="mcpDownload" style="margin-left:auto">下载 MCP</button>
        </div>
      </div>

      <div class="item">
        <div class="itemHead"><strong>维护</strong><span class="hint" id="mInfo"></span></div>
        <div class="hint" style="margin:6px 0">
          维护只做安全的事：清掉指向已删除记忆的孤儿关系、记一份统计快照。
          <b>不会自动删任何记忆</b>。
        </div>
        <div class="row"><span class="label">间隔</span>
          <input type="number" id="mDays" min="1" max="365" style="width:90px" />
          <span class="hint">天（超过这个间隔，下次用到库时自动跑一次）</span>
        </div>
        <div class="row">
          <button class="btn" id="mSave">保存间隔</button>
          <button class="btn" id="mRun">立即维护一次</button>
          <span class="hint" id="mResult"></span>
        </div>
      </div>

      <div class="item">
        <div class="itemHead"><strong>数据</strong></div>
        <div class="meta" id="sPaths"></div>
        <div class="row" style="margin-top:8px">
          <button class="btn" id="sExport">导出 Markdown</button>
          <button class="btn" id="dataImport">从 Markdown 导入…</button>
          <input type="file" id="dataFile" accept=".md,.markdown,text/markdown,text/plain" style="display:none" />
          <span class="hint" id="dataResult"></span>
        </div>
        <div class="hint" style="margin-top:6px">导出的文件可以用任何编辑器打开，也能带到别的电脑</div>
      </div>
    </div>`;

  const $ = (id) => document.getElementById(id);

  /** 衰减速度保存：四个数字一起提交，后端会夹到 7~3650 */
  $('hlSave').addEventListener('click', async () => {
    const read = (id, fallback) => {
      const n = Number($(id).value);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
    };
    try {
      await api('/config', {
        method: 'POST',
        body: JSON.stringify({
          halfLifeDays: {
            work: read('hlWork', 365),
            preference: read('hlPreference', 730),
            emotion: read('hlEmotion', 60),
            unknown: read('hlUnknown', 365),
          },
        }),
      });
      toast('衰减设置已保存');
      await refreshMeta();
    } catch (err) { toast('保存失败：' + err.message, true); }
  });

  // ── 开机自启动 ──
  async function refreshAutostart() {
    try {
      const st = await api('/autostart');
      const el = $('asState');
      if (!st.supported) { el.textContent = '当前系统不支持（' + (st.reason || '') + '）'; $('asToggle').disabled = true; return; }
      el.textContent = st.enabled ? '已开启：开机自动启动' : '未开启';
      $('asToggle').textContent = st.enabled ? '关闭自启动' : '开启自启动';
    } catch (err) { $('asState').textContent = '读取失败：' + err.message; }
  }
  $('asToggle').addEventListener('click', async () => {
    try {
      const st = await api('/autostart');
      const next = !(st && st.enabled);
      const r = await api('/autostart', { method: 'POST', body: JSON.stringify({ enabled: next }) });
      toast(r.enabled ? '已开启开机自启动' : '已关闭开机自启动');
      await refreshAutostart();
    } catch (err) { toast('设置失败：' + err.message, true); }
  });

  // ── 一键装 DSH 插件 ──
  async function refreshInstall() {
    try {
      const st = await api('/install-plugin');
      const done = st.installed && st.linked && st.bundled;
      $('ipHint').textContent = done
        ? '已经装好了：' + (st.pluginDir || '') + '（重启 DSH 生效）'
        : '还没装进 DSH。点右边按钮会写入 ~/.dsh/plugins 并改当前 profile（改前自动备份 package.json.lm-bak）。';
      $('ipRun').disabled = false;
      $('ipRun').textContent = done ? '重新安装' : '安装插件';
    } catch (err) { $('ipHint').textContent = '检测失败：' + err.message; }
  }
  $('ipRun').addEventListener('click', async () => {
    $('ipRun').disabled = true;
    $('ipHint').textContent = '安装中…（要联网拉仓库，可能要一两分钟）';
    try {
      const r = await api('/install-plugin', { method: 'POST' });
      if (r.ok) {
        $('ipHint').textContent = '装好了。重启 DeepSeek Harness 生效。' + (r.changes && r.changes.length ? '（' + r.changes.join('；') + '）' : '');
        toast('插件已安装，重启 DSH 生效');
      } else { $('ipHint').textContent = '安装失败：' + (r.error || '未知原因'); toast('安装没成功', true); }
    } catch (err) { $('ipHint').textContent = '安装失败：' + err.message; toast('安装失败', true); }
    finally { $('ipRun').disabled = false; }
  });

  // ── 下载 MCP ──
  $('mcpDownload').addEventListener('click', async () => {
    try {
      const b = await api('/mcp');
      if (!b.ok) { toast('找不到 MCP 服务器文件', true); return; }
      // 直接下载服务器文件
      const blob = new Blob([b.source], { type: 'text/javascript' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'dsh-local-memory-mcp.mjs';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      // 把配置片段也给他（各家键名不同，粘 command/args 就行）
      const snippet = JSON.stringify(b.config, null, 2);
      $('mcpHint').textContent = '已下载。填进 agent 的 MCP 配置：' + snippet;
      try { await navigator.clipboard.writeText(snippet); toast('已下载，配置片段已复制'); }
      catch { toast('已下载 MCP 文件'); }
    } catch (err) { toast('下载失败：' + err.message, true); }
  });

  $('kwSave').addEventListener('click', async () => {
    const read = (id, fallback = 1) => {
      const n = Number($(id).value);
      if (!Number.isFinite(n) || n <= 0) return fallback;
      return Math.min(5, Math.max(0.1, n));
    };
    try {
      await api('/config', {
        method: 'POST',
        body: JSON.stringify({
          kindWeight: {
            work: read('kwWork'),
            preference: read('kwPreference'),
            emotion: read('kwEmotion'),
            unknown: read('kwUnknown'),
          },
        }),
      });
      toast('类别权重已保存');
      await refreshMeta();
    } catch (err) { toast('保存失败：' + err.message, true); }
  });

  /**
   * 功能开关清单。文案里写清"关了会失去什么"，因为开关本身不该需要猜。
   * 顺序按"最有用的在前"排。
   */
  const FEATURES = [
    ['pinAlways', '置顶每轮必带（强制命中）', '钉住的记忆不管这轮问什么都会进上下文，最多 3 条。关掉＝置顶只在检索命中时排最前面'],
    ['semanticEdges', '语义连线', '图上按向量相似度连紫色点线。用已有向量，不额外花钱'],
    ['conflictMarks', '疑似冲突标黄', '关系图上把疑似冲突的记忆标黄圈'],
    ['conflictScan', '疑似冲突扫描', '直觉页列出"说同一件事但关键处不一样"的两条'],
    ['dueReview', '该想起的', '直觉页列出重要、搁得久、几乎没用过的记忆'],
    ['projectEdges', '同项目边（弱）', '只说明"同一摊事"。59 条同项目曾连出 1711 条边的毛线球，默认关'],
    ['timeEdges', '时间相邻边', '本身信息量很低，但它是把记忆按时间串开的力——关掉后布局会塌成一团'],
    ['graphExpand', '图扩展召回', '关键词命中少于 3 条时，沿「被一起用过」的边补几条邻居。默认关——共现边用多了会自我强化'],
    ['softForget', '软遗忘（降权不删）', '长期没用过的低价值记忆会往后排，但一条都不会删；关掉＝纯按相关度和时间排'],
    ['autoKind', '写入时自动分类', '按内容粗分工作/偏好/情感，决定衰减速度；误判可以到补标页改'],
  ];

  function renderFeatures(feat) {
    $('fList').innerHTML = FEATURES.map(([key, label, desc]) => `
      <div class="row" style="align-items:flex-start">
        <label style="display:flex;gap:8px;align-items:flex-start;cursor:pointer">
          <input type="checkbox" data-feat="${key}" ${feat[key] ? 'checked' : ''} style="margin-top:3px" />
          <span>
            <b>${esc(label)}</b>
            <span class="hint" style="display:block">${esc(desc)}</span>
          </span>
        </label>
      </div>`).join('');

    for (const el of $('fList').querySelectorAll('[data-feat]')) {
      el.addEventListener('change', async () => {
        const key = el.getAttribute('data-feat');
        try {
          await api('/config', { method: 'POST', body: JSON.stringify({ features: { [key]: el.checked } }) });
          toast((el.checked ? '已开启：' : '已关闭：') + (FEATURES.find((f) => f[0] === key)[1]));
          await refreshMeta();
        } catch (err) {
          el.checked = !el.checked;   // 存不上就回滚勾选，别让人以为生效了
          toast('保存失败：' + err.message, true);
        }
      });
    }
  }

  function fillState(s) {
    const kinds = (s.stats.byKind || []).map((k) => (KIND_LABELS[k.kind] || k.kind) + ' ' + k.c).join(' · ');
    $('sOverview').innerHTML = [
      `<span class="tag">${s.stats.total} 条记忆</span>`,
      `<span class="tag">${esc(s.backend)}</span>`,
      `<span>未用过 ${s.stats.neverUsed} 条</span>`,
      `<span>${esc(kinds)}</span>`,
      s.maintenance && s.maintenance.lastAt
        ? `<span>上次维护 ${s.maintenance.lastAgoDays} 天前</span>` : '<span>还没维护过</span>',
    ].join('');

    setDocumentTheme(s.config.theme || 'dark');

    const e = s.config.embedding || {};
    $('eEnabled').checked = e.enabled === true;
    $('eBase').value = e.baseUrl || '';
    $('eModel').value = e.model || '';
    $('eKey').value = '';
    const stored = Boolean(e.hasStoredKey);
    $('eKey').placeholder = stored ? '已配置（留空=不修改）' : '粘贴密钥，或留空用环境变量';
    $('eKeyHint').textContent = stored ? '已保存' : (s.embedding && s.embedding.hasKey ? '来自环境变量' : '未配置');

    const emb = s.embedding || {};
    $('sEmbState').textContent = emb.enabled ? `已启用 · ${emb.model || ''}` : '未启用（走关键词检索）';
    const v = emb.vectors || { total: 0, withVector: 0, models: [] };
    $('eCoverage').textContent = `向量覆盖：${v.withVector} / ${v.total} 条`
      + (v.models && v.models.length ? `　模型：${v.models.map((m) => m.model + '(' + m.c + ')').join('、')}` : '');

    $('mDays').value = String(s.config.maintenanceIntervalDays || 7);
    renderFeatures(s.config.features || {});
    // 衰减速度：把当前值填进输入框
    const hl = s.config.halfLifeDays || {};
    $('hlWork').value = String(hl.work ?? 365);
    $('hlPreference').value = String(hl.preference ?? 730);
    $('hlEmotion').value = String(hl.emotion ?? 60);
    $('hlUnknown').value = String(hl.unknown ?? 365);
    $('hlHint').textContent = `情感 ${hl.emotion ?? 60} 天半衰 ＝ 两个月后相关度剩一半；改完只影响排序`;
    // 类别权重
    const kw = s.config.kindWeight || {};
    $('kwWork').value = String(kw.work ?? 1);
    $('kwPreference').value = String(kw.preference ?? 1);
    $('kwEmotion').value = String(kw.emotion ?? 1);
    $('kwUnknown').value = String(kw.unknown ?? 1);
    $('kwHint').textContent = `情感 ${kw.emotion ?? 1}× ＝ 情感类命中排位按此放大`;
    $('fSens').value = s.config.conflictSensitivity || 'normal';
    // 事件连线设置
    const feat0 = s.config.features || {};
    $('elMode').value = feat0.eventLinkMode || 'lexical';
    $('elDays').value = String(feat0.eventLinkIntervalDays ?? 7);
    $('elModel').value = feat0.eventLinkModel || '';
    $('elOnStart').checked = feat0.eventLinkOnStart === true;
    if ($('elContextFull')) $('elContextFull').checked = s.config.organizeOnContextFull !== false;
    if ($('elCtxWindow')) $('elCtxWindow').value = s.config.contextWindowTokens || 128000;
    if ($('elCtxRatio')) $('elCtxRatio').value = Math.round((s.config.contextFullRatio || 0.75) * 100);
    if ($('elCtxOverhead')) $('elCtxOverhead').value = Number.isFinite(s.config.contextOverheadTokens) ? s.config.contextOverheadTokens : 4000;
    elModelRow.style.display = (elMode.value === 'ai-key') ? '' : 'none';
    elStartRow.style.display = (elMode.value === 'ai-key') ? '' : 'none';
    $('mInfo').textContent = s.maintenance && s.maintenance.lastAt
      ? `上次 ${new Date(s.maintenance.lastAt).toLocaleString()}`
      : '还没跑过';

    refreshAutostart();
    refreshInstall();

    $('sPaths').innerHTML = [
      `<span class="mono">库：${esc((s.paths && s.paths.db) || '—')}</span>`,
      `<span class="mono">配置：${esc((s.paths && s.paths.config) || '—')}</span>`,
    ].join('');
  }

  async function load() {
    try {
      const s = await api('/state');
      fillState(s);
    } catch (err) {
      $('sOverview').textContent = '读取失败：' + err.message;
    }
  }

  $('eSave').addEventListener('click', async () => {
    const embedding = {
      enabled: $('eEnabled').checked,
      baseUrl: $('eBase').value.trim(),
      model: $('eModel').value.trim(),
    };
    const key = $('eKey').value.trim();
    if (key) embedding.apiKey = key;           // 留空就不覆盖已有 key
    try {
      await api('/config', { method: 'POST', body: JSON.stringify({ embedding }) });
      toast('已保存');
      await load();
      await refreshMeta();
    } catch (err) { toast('保存失败：' + err.message, true); }
  });

  $('eTest').addEventListener('click', async () => {
    $('eResult').textContent = '测试中…';
    try {
      const r = await api('/embedding/test', { method: 'POST' });
      $('eResult').textContent = r.ok
        ? `连接成功：维度 ${r.dim}，耗时 ${r.ms}ms`
        : `失败：${r.error || '未知原因'}`;
      $('eResult').style.color = r.ok ? '' : '#f0a6a4';
    } catch (err) {
      $('eResult').textContent = '失败：' + err.message;
      $('eResult').style.color = '#f0a6a4';
    }
    await load();
  });

  $('eBackfill').addEventListener('click', async () => {
    $('eResult').textContent = '补向量中…（一次补 20 条，可重复点）';
    try {
      const r = await api('/embedding/backfill', { method: 'POST' });
      $('eResult').textContent = r.ok
        ? `本次补了 ${r.result.filled} 条，还剩 ${r.result.remaining} 条`
        : `失败：${r.result.error || '未知原因'}`;
    } catch (err) { $('eResult').textContent = '失败：' + err.message; }
    await load();
  });

  /* 数据：导入（导出按钮的监听在下面既有代码里） */
  const dataImportBtn = document.getElementById('dataImport');
  if (dataImportBtn) {
    const fileInput = document.getElementById('dataFile');
    dataImportBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      const box = document.getElementById('dataResult');
      box.textContent = '导入中…';
      try {
        const text = await file.text();
        const r = await api('/import', { method: 'POST', body: JSON.stringify({ markdown: text }) });
        box.textContent = '导入完成：新增 ' + r.created + ' 条' + (r.skipped && r.skipped.length ? ('，跳过 ' + r.skipped.length + ' 条') : '');
        await refreshMeta();
      } catch (err) {
        box.textContent = '导入失败：' + err.message;
      } finally {
        fileInput.value = '';
      }
    });
  }

  /* 外观：点一下立刻换，同时写进配置 */
  for (const tbtn of document.querySelectorAll('[data-theme-pick]')) {
    tbtn.addEventListener('click', async () => {
      setDocumentTheme(tbtn.dataset.themePick);
      try { await api('/config', { method: 'POST', body: JSON.stringify({ theme: tbtn.dataset.themePick }) }); }
      catch (err) { toast('保存失败：' + err.message, true); }
    });
  }

  $('fSens').addEventListener('change', async () => {
    try {
      await api('/config', { method: 'POST', body: JSON.stringify({ conflictSensitivity: $('fSens').value }) });
      toast('灵敏度已保存');
    } catch (err) { toast('保存失败：' + err.message, true); }
  });

  /* ── 事件连线设置 ── */
  const saveEventCfg = async (patch) => {
    await api('/config', { method: 'POST', body: JSON.stringify({ features: patch }) });
  };
  const syncEventRows = () => {
    const mode = $('elMode').value;
    if ($('elModelRow')) $('elModelRow').style.display = mode === 'ai-key' ? '' : 'none';
    if ($('elStartRow')) $('elStartRow').style.display = mode === 'ai-key' ? '' : 'none';
  };
  if ($('elMode')) {
    syncEventRows();
    $('elMode').addEventListener('change', async () => {
      syncEventRows();
      try { await saveEventCfg({ eventLinkMode: $('elMode').value }); toast('连线方式已保存'); }
      catch (err) { toast('保存失败：' + err.message, true); }
    });
    $('elDays').addEventListener('change', async () => {
      const n = Math.max(1, Math.min(365, Number($('elDays').value) || 7));
      $('elDays').value = String(n);
      try { await saveEventCfg({ eventLinkIntervalDays: n }); } catch (err) { toast('保存失败：' + err.message, true); }
    });
    $('elModel').addEventListener('change', async () => {
      try { await saveEventCfg({ eventLinkModel: $('elModel').value.trim() }); } catch (err) { toast('保存失败：' + err.message, true); }
    });
    const saveCtx = async () => {
      const win = Number($('elCtxWindow').value);
      const pct = Number($('elCtxRatio').value);
      const ovh = Number($('elCtxOverhead').value);
      try {
        await api('/config', { method: 'POST', body: JSON.stringify({
          contextWindowTokens: Number.isFinite(win) ? win : 128000,
          contextFullRatio: Number.isFinite(pct) ? Math.min(0.98, Math.max(0.1, pct / 100)) : 0.75,
          contextOverheadTokens: Number.isFinite(ovh) && ovh >= 0 ? ovh : 4000,
        }) });
        toast('已保存');
      } catch (err) { toast('保存失败：' + err.message, true); }
    };
    $('elCtxWindow').addEventListener('change', saveCtx);
    $('elCtxRatio').addEventListener('change', saveCtx);
    $('elCtxOverhead').addEventListener('change', saveCtx);
    $('elContextFull').addEventListener('change', async () => {
      try { await api('/config', { method: 'POST', body: JSON.stringify({ organizeOnContextFull: $('elContextFull').checked }) }); toast('已保存'); }
      catch (err) { toast('保存失败：' + err.message, true); }
    });
    $('elOnStart').addEventListener('change', async () => {
      try { await saveEventCfg({ eventLinkOnStart: $('elOnStart').checked }); } catch (err) { toast('保存失败：' + err.message, true); }
    });
    $('elRun').addEventListener('click', async () => {
      const box = $('elResult');
      const mode = $('elMode').value;
      if (mode === 'ai-dsh') {
        box.textContent = '这个模式请在对话里说「整理一下事件连线」，我会用 DSH 的模型来做';
        return;
      }
      if (mode === 'lexical') {
        box.textContent = '字词相似是自动算的，不需要手动整理';
        return;
      }
      if (mode === 'local') {
        box.textContent = '本地小模型整理中（不联网）…';
        try {
          const r = await api('/event-links/local', { method: 'POST', body: JSON.stringify({}) });
          box.textContent = '完成：候选 ' + (r.candidates || 0) + ' 对，写入 ' + (r.written || 0) + ' 条，库里共 ' + (r.total || 0) + ' 条连线';
          await refreshMeta();
        } catch (err) {
          box.textContent = '失败：' + err.message;
        }
        return;
      }
      box.textContent = '正在整理…';
      try {
        const r = await api('/event-links/run', { method: 'POST' });
        box.textContent = r.ok ? ('已写入 ' + (r.written || 0) + ' 条连线') : ('失败：' + (r.error || r.skipped || '未知'));
      } catch (err) {
        box.textContent = '失败：' + err.message;
      }
    });
  }

  $('fReset').addEventListener('click', async () => {
    try {
      const def = await api('/state?defaults=1');
      await api('/config', { method: 'POST', body: JSON.stringify({ features: def.defaults.features }) });
      toast('已恢复默认');
      await load();
    } catch (err) { toast('恢复失败：' + err.message, true); }
  });

  $('mSave').addEventListener('click', async () => {
    try {
      await api('/config', { method: 'POST', body: JSON.stringify({ maintenanceIntervalDays: Number($('mDays').value) }) });
      toast('已保存');
      await load();
    } catch (err) { toast('保存失败：' + err.message, true); }
  });

  $('mRun').addEventListener('click', async () => {
    $('mResult').textContent = '执行中…';
    try {
      const r = await api('/maintenance', { method: 'POST' });
      const o = r.result.orphans || {};
      $('mResult').textContent = `完成：清理孤儿共现 ${o.cooccur || 0} 条、更新 ${o.updates || 0} 条、向量 ${o.vectors || 0} 条`;
      await load();
      await refreshMeta();
    } catch (err) { $('mResult').textContent = '失败：' + err.message; }
  });

  $('sExport').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = API + '/export';
    a.download = 'dsh-local-memory.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  load();
  return () => {};
}

/* ══════════════════════════════════════════════════════════════════════
 * 图片库
 * 独立于记忆：不参与检索打分。用户说"找一下上次那张图"时按时间/说明翻。
 * ══════════════════════════════════════════════════════════════════════ */

function renderMedia() {
  const view = document.getElementById('view');
  view.innerHTML = `
    <div class="bar">
      <button class="btn btn--primary" id="mAdd">选择图片</button>
      <input type="file" id="mFile" accept="image/*" multiple style="display:none" />
      <input type="search" id="mQ" placeholder="搜说明 / 文件名 / 标签" style="width:240px" maxlength="100" />
      <button class="btn" id="mAll">全部时间</button>
      <button class="btn" id="m7">最近 7 天</button>
      <button class="btn" id="m30">最近 30 天</button>
      <span class="stat" id="mStat"></span>
    </div>
    <div class="hint" style="margin:2px 0 6px">
      也可以把图片直接拖进来，或在页面里 Ctrl+V 粘贴。图片不进记忆检索，只在这里按时间/说明找。
    </div>
    <div class="mediaGrid scroll" id="mGrid"></div>`;

  const grid = document.getElementById('mGrid');
  const stat = document.getElementById('mStat');
  const qEl = document.getElementById('mQ');
  const fileEl = document.getElementById('mFile');

  let since = null;   // 时间筛选（毫秒）
  let editingNote = null;

  const fmtSize = (n) => {
    if (!n) return '';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  };

  async function load() {
    stat.textContent = '读取中…';
    const params = new URLSearchParams({ limit: '200' });
    if (qEl.value.trim()) params.set('q', qEl.value.trim());
    if (since) params.set('from', String(since));
    try {
      const data = await api('/media?' + params.toString());
      const rows = data.media || [];
      stat.textContent = '共 ' + data.total + ' 张' + (qEl.value.trim() ? ' · 命中 ' + rows.length : '');
      if (!rows.length) {
        grid.innerHTML = '<div class="empty">还没有图片。点「选择图片」，或直接拖进来。</div>';
        return;
      }
      grid.innerHTML = rows.map((m) => {
        const src = API + '/media/' + encodeURIComponent(m.id) + '/file?v=' + (m.createdAt || 0);
        const when = new Date(m.createdAt).toLocaleString();
        const isEditing = editingNote === m.id;
        return `<div class="mediaCard" data-id="${esc(m.id)}">
          <img class="mediaThumb" src="${esc(src)}" alt="${esc(m.note || m.name || '')}" loading="lazy" />
          <div class="mediaMeta">
            <div class="mediaNote">${isEditing
              ? `<textarea data-note="${esc(m.id)}" rows="2" style="width:100%"></textarea>
                 <div class="itemActions"><button class="btn btn--primary" data-save="${esc(m.id)}">保存</button>
                 <button class="btn" data-cancel="${esc(m.id)}">取消</button></div>`
              : esc(m.note || '（没写说明）')}</div>
            <div class="hint">${esc(when)} · ${esc(fmtSize(m.bytes))}${m.width ? ' · ' + m.width + '×' + m.height : ''}</div>
            <div class="itemActions">
              <button class="btn" data-edit="${esc(m.id)}">改说明</button>
              <button class="btn btn--danger" data-del="${esc(m.id)}">删除</button>
            </div>
          </div>
        </div>`;
      }).join('');
      // 编辑态的 textarea 回填原值（不能塞在模板里，否则 HTML 转义麻烦）
      for (const ta of grid.querySelectorAll('textarea[data-note]')) {
        const id = ta.dataset.note;
        const m = rows.find((r) => r.id === id);
        if (m) ta.value = m.note || '';
      }
    } catch (err) {
      stat.textContent = '读取失败：' + err.message;
    }
  }

  async function upload(fileList) {
    const files = Array.from(fileList || []).filter((f) => /^image\//.test(f.type));
    if (!files.length) return;
    stat.textContent = '上传中…（' + files.length + ' 张）';
    for (const f of files) {
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result));
          fr.onerror = () => reject(new Error('读取失败'));
          fr.readAsDataURL(f);
        });
        await api('/media', {
          method: 'POST',
          body: JSON.stringify({ dataUrl, name: f.name, note: '', tags: [] }),
        });
      } catch (err) {
        toast('「' + f.name + '」上传失败：' + err.message, true);
      }
    }
    toast('已存入图片库');
    await load();
  }

  document.getElementById('mAdd').onclick = () => fileEl.click();
  fileEl.onchange = () => { upload(fileEl.files); fileEl.value = ''; };
  document.getElementById('mAll').onclick = () => { since = null; load(); };
  document.getElementById('m7').onclick = () => { since = Date.now() - 7 * 86400000; load(); };
  document.getElementById('m30').onclick = () => { since = Date.now() - 30 * 86400000; load(); };
  qEl.addEventListener('input', () => { clearTimeout(qEl._t); qEl._t = setTimeout(load, 250); });

  // 拖拽上传
  grid.addEventListener('dragover', (ev) => { ev.preventDefault(); grid.classList.add('dragging'); });
  grid.addEventListener('dragleave', () => grid.classList.remove('dragging'));
  grid.addEventListener('drop', (ev) => {
    ev.preventDefault();
    grid.classList.remove('dragging');
    upload(ev.dataTransfer && ev.dataTransfer.files);
  });

  // 粘贴上传（只在这个页签生效）
  const onPaste = (ev) => {
    const items = (ev.clipboardData && ev.clipboardData.items) || [];
    const files = [];
    for (const it of items) {
      if (it.type && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) { ev.preventDefault(); upload(files); }
  };
  document.addEventListener('paste', onPaste);

  // 点缩略图看大图
  grid.addEventListener('click', (ev) => {
    const img = ev.target.closest('.mediaThumb');
    if (img) {
      const big = document.createElement('div');
      big.className = 'mediaOverlay';
      big.innerHTML = '<img src="' + img.src + '" alt="" /><div class="hint">点任意处关闭</div>';
      big.onclick = () => big.remove();
      document.body.appendChild(big);
      return;
    }
    const id = ev.target.closest('[data-id]') && ev.target.closest('[data-id]').dataset.id;
    if (!id) return;
    if (ev.target.closest('[data-edit]')) { editingNote = id; load(); }
    if (ev.target.closest('[data-cancel]')) { editingNote = null; load(); }
    if (ev.target.closest('[data-save]')) {
      const ta = grid.querySelector('textarea[data-note="' + id + '"]');
      api('/media/' + encodeURIComponent(id), { method: 'POST', body: JSON.stringify({ note: ta ? ta.value : '' }) })
        .then(() => { editingNote = null; toast('说明已保存'); load(); })
        .catch((err) => toast('保存失败：' + err.message, true));
    }
    if (ev.target.closest('[data-del]')) {
      if (!confirm('删除这张图片？（不可恢复）')) return;
      api('/media/' + encodeURIComponent(id) + '?purge=1', { method: 'DELETE' })
        .then(() => { toast('已删除'); load(); })
        .catch((err) => toast('删除失败：' + err.message, true));
    }
  });

  load();
  return () => document.removeEventListener('paste', onPaste);
}

/* ══════════════════════════════════════════════════════════════════════
 * 外壳
 * ══════════════════════════════════════════════════════════════════════ */

const TABS = { graph: renderGraph, list: renderList, emotion: renderEmotion, classify: renderClassify, media: renderMedia, insight: renderInsight, settings: renderSettings };

function switchTab(name) {
  if (cleanup) { try { cleanup(); } catch { /* 忽略 */ } cleanup = null; }
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('tab--on', b.dataset.tab === name));
  cleanup = TABS[name]() || null;
  location.hash = name;
}

document.getElementById('tabs').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.tab');
  if (btn) switchTab(btn.dataset.tab);
});

// hash 形如 #graph/cards：第一个是页签，第二个是关系图的渲染模式
const hashParts = (location.hash || '#graph').slice(1).split('/');
const initialTab = TABS[hashParts[0]] ? hashParts[0] : 'graph';
if (['cards', 'dots', 'outline'].includes(hashParts[1])) graphMode = hashParts[1];
switchTab(initialTab);
refreshMeta();
setInterval(refreshMeta, 20000);
