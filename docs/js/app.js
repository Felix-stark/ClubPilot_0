/**
 * app.js — 应用骨架
 * 职责：hash 路由、社团切换、社团管理视图、设置视图、通用 UI（toast/loading）。
 * 具体业务视图（导入/检索/规则/工作流/导出）由后续模块在 registerView 中注册。
 */

import {
  listClubs, createClub, deleteClub,
  getSetting, setSetting, clearAllData,
  getDocuments, saveDocument, deleteDocument, loadChunks,
} from './storage.js';
import { parseFile } from './parser.js';
import { buildIndex, search } from './retrieval.js';
import {
  ensureSampleRules, listRules, saveRules, validatePlan,
} from './rules.js';
import { getLlmConfig } from './llm.js';
import { generatePlan, revisePlan, retrieveFor } from './workflow.js';
import { saveDraft, getDraft } from './storage.js';

/* ---------------- 通用 UI ---------------- */

/** 弹出提示，type: '' | 'error' | 'ok'，2.6s 自动消失 */
let toastTimer = null;
export function toast(message, type = '') {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = `toast ${type}`.trim();
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

/** 显示/隐藏全局加载遮罩 */
export function showLoading(text = '处理中…') {
  document.getElementById('loadingText').textContent = text;
  document.getElementById('loading').hidden = false;
}
export function hideLoading() {
  document.getElementById('loading').hidden = true;
}

/** 统一异步包装：自动 loading + 错误 toast，返回用户取消/成功 */
export async function runAsync(label, fn, { quiet = false } = {}) {
  if (!quiet) showLoading(label);
  try {
    return await fn();
  } catch (err) {
    console.error(err);
    toast(err.message || String(err), 'error');
    throw err; // 调用方可继续处理
  } finally {
    hideLoading();
  }
}

/** escapeHtml 防止检索片段等注入 */
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

/* ---------------- 视图注册表 ---------------- */

/** key -> 渲染函数(ctx)，返回 HTML 字符串 */
const views = {};

/** key -> 事件绑定函数(el, ctx)，在 HTML 写入后调用 */
const setups = {};

export function registerView(key, render) {
  views[key] = render;
}

export function registerSetup(key, setup) {
  setups[key] = setup;
}

/* ---------------- 社团切换 ---------------- */

/** 填充顶部社团下拉框 */
async function refreshClubSelect(selectedId) {
  const clubs = await listClubs();
  const select = document.getElementById('clubSelect');
  select.innerHTML = clubs.length
    ? clubs.map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`).join('')
    : '<option value="">（还没有社团）</option>';
  if (selectedId && clubs.some((c) => c.id === selectedId)) {
    select.value = selectedId;
  }
  await setSetting('activeClubId', select.value || null);
}

/** 获取当前活跃社团 id */
export async function activeClubId() {
  const id = await getSetting('activeClubId');
  if (id) return id;
  const clubs = await listClubs();
  return clubs.length ? (await setSetting('activeClubId', clubs[0].id), clubs[0].id) : null;
}

/* ---------------- 社团管理视图 ---------------- */

function renderClubManage(el, clubs) {
  const rows = clubs.length
    ? clubs
        .map(
          (c) => `
      <li>
        <strong>${escapeHtml(c.name)}</strong>
        <span class="where">创建于 ${new Date(c.createdAt).toLocaleDateString('zh-CN')}</span>
        <div class="btn-row">
          <button class="btn ghost small" data-activate="${c.id}">切换到此社团</button>
          <button class="btn danger small" data-delete="${c.id}">删除</button>
        </div>
      </li>`
        )
        .join('')
    : '<li class="empty">暂无社团，先新建一个吧</li>';

  el.innerHTML = `
    <div class="card">
      <h2>管理社团</h2>
      <p class="empty">各社团的数据（资料、规则草稿）相互独立，删除社团会连带删除其全部数据。</p>
      <div class="row">
        <label class="field">
          <span>社团名称</span>
          <input type="text" id="newClubName" placeholder="例如：计算机协会" />
        </label>
        <div style="display:flex;align-items:flex-end">
          <button class="btn" id="createClubBtn" type="button">新建社团</button>
        </div>
      </div>
      <ul class="clean">${rows}</ul>
    </div>`;

  el.querySelector('#createClubBtn').addEventListener('click', async () => {
    try {
      const club = await runAsync('新建社团…', () => createClub(el.querySelector('#newClubName').value), { quiet: false });
      await refreshClubSelect(club.id);
      toast(`社团「${club.name}」已创建`, 'ok');
      render(el); // 重新渲染列表
    } catch { /* 错误已 toast */ }
  });

  el.querySelectorAll('[data-delete]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const club = clubs.find((c) => c.id === btn.dataset.delete);
      if (!confirm(`确定删除社团「${club.name}」？其全部资料将一并删除，不可恢复。`)) return;
      try {
        await runAsync('删除社团…', () => deleteClub(club.id));
        const remaining = await listClubs();
        await refreshClubSelect(remaining[0]?.id || null);
        toast('社团已删除', 'ok');
        render(el);
      } catch { /* 已 toast */ }
    })
  );

  el.querySelectorAll('[data-activate]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      await refreshClubSelect(btn.dataset.activate);
      toast('已切换社团', 'ok');
      location.hash = '#/workflow';
    })
  );
}

/* ---------------- 设置视图 ---------------- */

function renderSettings(el) {
  el.innerHTML = `
    <div class="card">
      <h2>模型接口设置</h2>
      <p class="empty">配置仅保存在本浏览器（IndexedDB），Key 不会写入任何代码或联网传输给除目标接口以外的服务。</p>
      <div class="row">
        <label class="field">
          <span>接口地址（OpenAI 兼容 chat/completions）</span>
          <input type="url" id="llmBaseUrl" placeholder="https://api.example.com/v1/chat/completions" />
        </label>
        <label class="field">
          <span>模型名</span>
          <input type="text" id="llmModel" placeholder="gpt-4o-mini / qwen-plus …" />
        </label>
      </div>
      <label class="field">
        <span>API Key（仅本地保存，保存后不再回显）</span>
        <input type="password" id="llmApiKey" placeholder="sk-…" autocomplete="off" />
      </label>
      <div class="btn-row">
        <button class="btn" id="saveLlmBtn" type="button">保存设置</button>
        <button class="btn ghost" id="testLlmBtn" type="button">发送测试消息</button>
      </div>
      <p id="llmSavedHint" class="where"></p>
    </div>
    <div class="card">
      <h2>危险操作</h2>
      <p class="empty">清除全部本地数据：删除所有社团、资料、规则草稿与设置，不可恢复。</p>
      <button class="btn danger" id="clearDataBtn" type="button">清除本地数据</button>
    </div>`;

  getSetting('llm', null).then((cfg) => {
    if (!cfg) return;
    el.querySelector('#llmBaseUrl').value = cfg.baseUrl || '';
    el.querySelector('#llmModel').value = cfg.model || '';
    el.querySelector('#llmSavedHint').textContent = '已保存的配置已加载（Key 出于安全不回显）';
  });

  el.querySelector('#saveLlmBtn').addEventListener('click', async () => {
    const baseUrl = el.querySelector('#llmBaseUrl').value.trim();
    const model = el.querySelector('#llmModel').value.trim();
    const apiKey = el.querySelector('#llmApiKey').value.trim();
    if (!baseUrl || !model || !apiKey) {
      toast('接口地址、模型名、API Key 均需填写', 'error');
      return;
    }
    await setSetting('llm', { baseUrl, model, apiKey });
    el.querySelector('#llmApiKey').value = ''; // 立即清空输入框
    toast('设置已保存到本地', 'ok');
  });

  // 测试消息：验证接口可通（发送固定无害文本）
  el.querySelector('#testLlmBtn').addEventListener('click', async () => {
    const cfg = await getSetting('llm');
    if (!cfg?.baseUrl) { toast('请先保存设置', 'error'); return; }
    try {
      const res = await fetch(cfg.baseUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          messages: [{ role: 'user', content: '回复两个字：收到' }],
          max_tokens: 16,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      toast(`接口连通，模型回复：${data.choices?.[0]?.message?.content ?? '(空)'}`, 'ok');
    } catch (err) {
      toast(`测试失败：${err.message}`, 'error');
    }
  });

  el.querySelector('#clearDataBtn').addEventListener('click', async () => {
    if (!confirm('确定清除全部本地数据？此操作不可恢复。')) return;
    try {
      await runAsync('清除数据…', clearAllData);
      toast('本地数据已清除，即将刷新…', 'ok');
      setTimeout(() => location.reload(), 800);
    } catch { /* 已 toast */ }
  });
}

/* ---------------- 路由 ---------------- */

async function render(el) {
  const key = (location.hash.replace('#/', '') || 'workflow').split('/')[0];
  const clubId = await activeClubId();
  const clubs = await listClubs();

  // 顶部下拉同步
  await refreshClubSelect(clubId);

  // 高亮导航
  document.querySelectorAll('.navbar a').forEach((a) =>
    a.classList.toggle('active', a.dataset.nav === key)
  );

  // 没有活跃社团 → 强制到管理页
  if (!clubId) {
    location.hash = '#/manage';
    renderClubManage(el, clubs);
    return;
  }

  // 首次进入社团：播种示例规则（只执行一次）
  ensureSampleRules(clubId).catch((e) => console.error('播种示例规则失败', e));

  // 社团管理页不走 HTML 注册表，直接渲染
  if (key === 'manage') {
    renderClubManage(el, clubs);
    return;
  }
  if (key === 'settings') {
    renderSettings(el);
    return;
  }

  const ctx = { clubId, clubs };
  const view = views[key] || views.workflow;
  // 视图函数返回 HTML 字符串，统一写入；事件绑定由 setups[key] 在写入后执行
  el.innerHTML = view(ctx);
  const setup = setups[key];
  if (setup) setup(el, ctx);
}

// 顶部下拉切换社团
document.getElementById('clubSelect').addEventListener('change', async (e) => {
  await refreshClubSelect(e.target.value || null);
  toast('已切换社团', 'ok');
  location.hash = '#/workflow';
});

document.getElementById('clubManageBtn').addEventListener('click', () => {
  location.hash = '#/manage';
});

window.addEventListener('hashchange', () => render(document.getElementById('view')));

/* ---------------- 资料导入视图 ---------------- */

function importHtml(club) {
  return `
    <div class="card">
      <h2>资料导入</h2>
      <p class="empty">支持 PDF（按页分块）、Word .docx（按段落分块）、txt / md（按段落分块）。仅导入到当前社团「${escapeHtml(club)}」。</p>
      <label class="field">
        <span>选择文件（一次一个）</span>
        <input type="file" id="importFile" accept=".pdf,.docx,.txt,.md" />
      </label>
      <p id="importProgress" class="where"></p>
      <div class="btn-row">
        <button class="btn" id="importBtn" type="button">开始导入</button>
      </div>
    </div>
    <div class="card">
      <h2>已导入资料</h2>
      <ul class="clean" id="docList"></ul>
    </div>`;
}

/** 文档列表 HTML（删除按钮带 data-doc-del，由 bindDocDeletes 统一绑定） */
async function docListHtml(clubId) {
  const docs = await getDocuments(clubId);
  return docs.length
    ? docs.map((d) => `
      <li>
        <strong>${escapeHtml(d.filename)}</strong>
        <span class="where">${d.chunkCount} 个分块 · ${new Date(d.createdAt).toLocaleString('zh-CN')}</span>
        <div class="btn-row">
          <button class="btn danger small" data-doc-del="${d.id}" type="button">删除</button>
        </div>
      </li>`).join('')
    : '<li class="empty">暂无资料，先导入一份校园管理规定或活动指南吧</li>';
}

function importSetup(el, ctx) {
  const club = ctx.clubs.find((c) => c.id === ctx.clubId)?.name ?? '(未知社团)';

  const refreshList = async () => {
    el.querySelector('#docList').innerHTML = await docListHtml(ctx.clubId);
    bindDocDeletes(el, ctx.clubId);
  };

  el.querySelector('#importBtn').addEventListener('click', async () => {
    const fileInput = el.querySelector('#importFile');
    const file = fileInput.files?.[0];
    if (!file) { toast('请先选择文件', 'error'); return; }
    const progress = el.querySelector('#importProgress');
    try {
      const chunks = await runAsync('解析中…', async () => {
        progress.textContent = '正在解析…';
        return await parseFile(file, (p) => {
          progress.textContent = `正在解析（${p}%）…`;
        });
      });
      await saveDocument(ctx.clubId, file.name, file.type || '', chunks);
      toast(`「${file.name}」导入成功，${chunks.length} 个分块`, 'ok');
      fileInput.value = '';
      progress.textContent = '';
      await refreshList();
    } catch {
      progress.textContent = ''; // runAsync 已 toast 错误
    }
  });

  refreshList();
}

function bindDocDeletes(el, clubId) {
  el.querySelectorAll('[data-doc-del]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      if (!confirm(`删除文件「${btn.closest('li').querySelector('strong').textContent}」？其分块将一并删除。`)) return;
      try {
        await runAsync('删除资料…', () => deleteDocument(btn.dataset.docDel));
        toast('资料已删除', 'ok');
        el.querySelector('#docList').innerHTML = await docListHtml(clubId);
        bindDocDeletes(el, clubId);
      } catch { /* 已 toast */ }
    })
  );
}

/* ---------------- 关键词检索视图 ---------------- */

function searchHtml() {
  return `
    <div class="card">
      <h2>关键词检索</h2>
      <label class="field">
        <span>检索关键词（支持中文，按词分组匹配，命中越多越靠前）</span>
        <input type="search" id="searchInput" placeholder="例如：预算 场地 容量" />
      </label>
      <div class="btn-row">
        <button class="btn" id="searchBtn" type="button">检索</button>
      </div>
    </div>
    <div class="card">
      <h2>检索结果（按相关度排序）</h2>
      <div id="searchResults"><p class="empty">输入关键词开始检索</p></div>
    </div>`;
}

function searchSetup(el, ctx) {
  const doSearch = async () => {
    const query = el.querySelector('#searchInput').value.trim();
    if (!query) { toast('请输入检索词', 'error'); return; }
    try {
      const chunks = await runAsync('建立索引…', () => loadChunks(ctx.clubId));
      const results = search(buildIndex(chunks), query, 8);
      el.querySelector('#searchResults').innerHTML = results.length
        ? results.map((r) => `
          <div class="result-item">
            <div class="where">${escapeHtml(r.fileName)} · 第 ${r.page || '—'} 页 / 第 ${r.para || '—'} 段 · 相关度 ${r.score}</div>
            <div class="quote">${escapeHtml(r.text)}</div>
          </div>`).join('')
        : '<p class="empty">没有匹配的片段，换几个关键词试试</p>';
    } catch {
      el.querySelector('#searchResults').innerHTML = '<p class="empty">检索失败，请查看提示</p>';
    }
  };

  el.querySelector('#searchBtn').addEventListener('click', doSearch);
  el.querySelector('#searchInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
  });
}

registerView('import', (ctx) => importHtml(ctx.clubs.find((c) => c.id === ctx.clubId)?.name ?? '(未知社团)'));
registerSetup('import', importSetup);

registerView('search', searchHtml);
registerSetup('search', searchSetup);

/* ---------------- 规则库视图 ---------------- */

/** 规则表单 HTML（新增与编辑共用，editingId 非空时为编辑态） */
function ruleFormHtml(editing) {
  const r = editing || {
    id: '', category: '', title: '', check: { type: 'max', field: '', value: '' },
    severity: 'error', suggestion: '', source: { file: '', page: '', quote: '' },
  };
  const c = r.check || {};
  return `
    <div class="card">
      <h2>${editing ? '编辑规则' : '新增规则'}</h2>
      <div class="row">
        <label class="field"><span>规则编号（留空自动生成）</span>
          <input type="text" id="ruleId" value="${escapeHtml(r.id)}" ${editing ? 'readonly' : ''} /></label>
        <label class="field"><span>分类</span>
          <input type="text" id="ruleCategory" value="${escapeHtml(r.category)}" placeholder="预算/容量/时间/材料/安全/宣传" /></label>
      </div>
      <label class="field"><span>规则标题</span>
        <input type="text" id="ruleTitle" value="${escapeHtml(r.title)}" /></label>
      <div class="row">
        <label class="field"><span>检查类型</span>
          <select id="ruleCheckType">
            ${['max', 'min', 'required', 'timeRange', 'custom'].map((t) =>
              `<option value="${t}" ${c.type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select></label>
        <label class="field"><span>检查字段（点路径，如 budget.total）</span>
          <input type="text" id="ruleField" value="${escapeHtml(c.field || '')}" /></label>
      </div>
      <div class="row" id="ruleValueRow">
        <label class="field"><span>对比值（max/min 用数字；timeRange 用起止时间如 07:00 与 22:00）</span>
          <input type="text" id="ruleValue" value="${escapeHtml(c.value ?? '')}" /></label>
        <label class="field"><span>（timeRange）开始时间</span>
          <input type="text" id="ruleStart" value="${escapeHtml(c.start ?? '')}" placeholder="07:00" /></label>
      </div>
      <div class="row" id="ruleItemsRow">
        <label class="field"><span>必含项（required 用，逗号分隔）</span>
          <input type="text" id="ruleItems" value="${escapeHtml((c.items ?? []).join('，'))}" placeholder="活动策划书，安全预案" /></label>
        <label class="field"><span>（required）条件字段（如 risks 非空时生效）</span>
          <input type="text" id="ruleCond" value="${escapeHtml(c.conditionalOn ?? '')}" /></label>
      </div>
      <div class="row">
        <label class="field"><span>严重程度</span>
          <select id="ruleSeverity">
            <option value="error" ${r.severity === 'error' ? 'selected' : ''}>error（阻断）</option>
            <option value="warn" ${r.severity === 'warn' ? 'selected' : ''}>warn（提示）</option>
          </select></label>
        <label class="field"><span>修改建议</span>
          <input type="text" id="ruleSuggestion" value="${escapeHtml(r.suggestion || '')}" /></label>
      </div>
      <label class="field"><span>出处文件名</span>
        <input type="text" id="ruleSrcFile" value="${escapeHtml(r.source?.file || '')}" /></label>
      <div class="row">
        <label class="field"><span>出处页码</span>
          <input type="text" id="ruleSrcPage" value="${escapeHtml(r.source?.page ?? '')}" /></label>
        <label class="field"><span>出处原文片段</span>
          <input type="text" id="ruleSrcQuote" value="${escapeHtml(r.source?.quote || '')}" /></label>
      </div>
      <div class="btn-row">
        <button class="btn" id="ruleSaveBtn" type="button">保存规则</button>
        <button class="btn ghost" id="ruleResetBtn" type="button">清空表单</button>
      </div>
    </div>
    <div class="card">
      <h2 id="ruleCountTitle">当前社团规则</h2>
      <ul class="clean" id="ruleList"></ul>
    </div>`;
}

/** 从表单收集规则对象 */
function collectRule(editingId) {
  const v = (id) => document.getElementById(id).value.trim();
  const type = v('ruleCheckType');
  const check = { type, field: v('ruleField') };
  if (type === 'max' || type === 'min') check.value = Number(v('ruleValue'));
  if (type === 'timeRange') {
    if (v('ruleValue')) check.start = v('ruleValue');
    if (v('ruleStart')) check.end = v('ruleStart');
  }
  if (type === 'required') {
    const items = v('ruleItems').split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    if (items.length) check.items = items;
    if (v('ruleCond')) check.conditionalOn = v('ruleCond');
  }
  return {
    id: editingId || v('ruleId') || `R-${Date.now()}`,
    category: v('ruleCategory'),
    title: v('ruleTitle'),
    check,
    severity: v('ruleSeverity'),
    suggestion: v('ruleSuggestion'),
    source: {
      file: v('ruleSrcFile'),
      page: Number(v('ruleSrcPage')) || null,
      quote: v('ruleSrcQuote'),
    },
  };
}

function rulesSetup(el, ctx) {
  let editingId = null;
  let rules = [];

  const refresh = async () => {
    rules = await listRules(ctx.clubId);
    el.querySelector('#ruleCountTitle').textContent = `当前社团规则（${rules.length} 条）`;
    el.querySelector('#ruleList').innerHTML = rules.length
      ? rules.map((r) => `
        <li>
          <strong>${escapeHtml(r.id)}</strong>
          <span class="badge ${r.severity}">${escapeHtml(r.severity)}</span>
          <span class="where">${escapeHtml(r.category)} · ${escapeHtml(r.title)} · 检查：${escapeHtml(r.check?.type)} ${escapeHtml(r.check?.field || '')}</span>
          <div class="btn-row">
            <button class="btn ghost small" data-edit="${r.id}" type="button">编辑</button>
            <button class="btn danger small" data-del="${r.id}" type="button">删除</button>
          </div>
        </li>`).join('')
      : '<li class="empty">暂无规则，使用上方表单新增，或等待示例规则自动导入</li>';
    el.querySelectorAll('[data-edit]').forEach((btn) =>
      btn.addEventListener('click', () => {
        editingId = btn.dataset.edit;
        const r = rules.find((x) => x.id === editingId);
        el.innerHTML = ruleFormHtml(r);
        bindRulesForm(el, ctx, editingId);
      })
    );
    el.querySelectorAll('[data-del]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        if (!confirm(`删除规则「${rules.find((x) => x.id === btn.dataset.del)?.title}」？`)) return;
        rules = rules.filter((x) => x.id !== btn.dataset.del);
        await saveRules(ctx.clubId, rules);
        toast('规则已删除', 'ok');
        refresh();
      })
    );
  };

  const bindRulesForm = (el2, ctx2, editId) => {
    el2.querySelector('#ruleSaveBtn').addEventListener('click', async () => {
      const rule = collectRule(editId);
      if (!rule.title) { toast('请填写规则标题', 'error'); return; }
      if (editId && rule.id !== editId) { toast('规则编号不可修改', 'error'); return; }
      if (!editId && rules.some((r) => r.id === rule.id)) { toast('规则编号已存在', 'error'); return; }
      const list = editId ? rules.map((r) => (r.id === editId ? rule : r)) : [...rules, rule];
      await saveRules(ctx2.clubId, list);
      toast(editId ? '规则已更新' : '规则已新增', 'ok');
      editingId = null;
      el2.innerHTML = ruleFormHtml(null);
      bindRulesForm(el2, ctx2, null);
      refresh();
    });
    el2.querySelector('#ruleResetBtn').addEventListener('click', () => {
      el2.innerHTML = ruleFormHtml(null);
      bindRulesForm(el2, ctx2, null);
    });
  };

  refresh();
}

registerView('rules', () => ruleFormHtml(null));
registerSetup('rules', rulesSetup);

/* ---------------- 工作流视图（生成—校验—修正闭环） ---------------- */

const DRAFT_KEY = 'workflow-form';

/** 需求表单 HTML */
function workflowHtml() {
  const d = lastDraft; // 草稿在 setup 里恢复
  return `
    <div class="card">
      <h2>活动需求</h2>
      <p class="empty">填写需求后，系统会检索本社团的资料片段，经你确认后发送给模型生成方案，再做本地规则校验。</p>
      <div class="row">
        <label class="field"><span>活动主题 *</span>
          <input type="text" id="fTitle" value="${escapeHtml(d?.title || '')}" /></label>
        <label class="field"><span>活动类型</span>
          <input type="text" id="fType" value="${escapeHtml(d?.type || '')}" placeholder="体育/文艺/学术…" /></label>
      </div>
      <div class="row">
        <label class="field"><span>预计人数</span>
          <input type="number" id="fAttendees" min="0" value="${d?.expectedAttendees ?? ''}" /></label>
        <label class="field"><span>预算总额（元）</span>
          <input type="number" id="fBudget" min="0" value="${d?.budgetTotal ?? ''}" /></label>
      </div>
      <div class="row">
        <label class="field"><span>活动日期</span>
          <input type="date" id="fDate" value="${escapeHtml(d?.date || '')}" /></label>
        <label class="field"><span>场地</span>
          <input type="text" id="fVenue" value="${escapeHtml(d?.venue || '')}" /></label>
      </div>
      <div class="row">
        <label class="field"><span>开始时间</span>
          <input type="time" id="fStart" value="${escapeHtml(d?.startTime || '')}" /></label>
        <label class="field"><span>结束时间</span>
          <input type="time" id="fEnd" value="${escapeHtml(d?.endTime || '')}" /></label>
      </div>
      <label class="field"><span>必备材料（逗号分隔）</span>
        <input type="text" id="fMaterials" value="${escapeHtml((d?.materials || []).join('，'))}" /></label>
      <label class="field"><span>补充说明</span>
        <textarea id="fNotes">${escapeHtml(d?.notes || '')}</textarea></label>
      <div class="btn-row">
        <button class="btn" id="genBtn" type="button">检索资料并生成方案</button>
        <button class="btn ghost" id="stopBtn" type="button" disabled>停止</button>
      </div>
      <p class="empty">草稿自动保存：模型调用失败也不会丢失已填内容。</p>
    </div>
    <div id="reportArea"></div>`;
}

let lastDraft = null; // 草稿缓存（模块级）

function workflowSetup(el, ctx) {
  // 恢复草稿
  getDraft(ctx.clubId, DRAFT_KEY).then((d) => {
    if (!d) return;
    lastDraft = d;
    const set = (id, v) => { const n = el.querySelector(id); if (n && v !== undefined) n.value = v; };
    set('#fTitle', d.title); set('#fType', d.type);
    set('#fAttendees', d.expectedAttendees ?? ''); set('#fBudget', d.budgetTotal ?? '');
    set('#fDate', d.date); set('#fVenue', d.venue);
    set('#fStart', d.startTime); set('#fEnd', d.endTime);
    set('#fMaterials', (d.materials || []).join('，'));
    set('#fNotes', d.notes);
  });

  // 输入即存草稿（防 API 失败丢内容）
  const collectDraft = () => ({
    title: val('#fTitle'), type: val('#fType'),
    expectedAttendees: val('#fAttendees'), budgetTotal: val('#fBudget'),
    date: val('#fDate'), venue: val('#fVenue'),
    startTime: val('#fStart'), endTime: val('#fEnd'),
    materials: val('#fMaterials').split(/[,，]/).map((s) => s.trim()).filter(Boolean),
    notes: val('#fNotes'),
  });
  const val = (sel) => el.querySelector(sel)?.value.trim() ?? '';
  el.addEventListener('input', () => saveDraft(ctx.clubId, DRAFT_KEY, collectDraft()));

  // AbortController：点「停止」可中断进行中的请求
  let ctrl = null;
  el.querySelector('#stopBtn').addEventListener('click', () => {
    ctrl?.abort();
    toast('已请求停止…', '');
  });

  el.querySelector('#genBtn').addEventListener('click', async () => {
    const cfg = await getLlmConfig();
    if (!cfg?.baseUrl) { toast('请先在设置页配置模型接口', 'error'); return; }

    const form = collectDraft();
    if (!form.title) { toast('请填写活动主题', 'error'); return; }

    try {
      // 1. 检索（本地，不发请求），拿到将随请求发送的片段
      const chunks = await runAsync('检索资料…', () => loadChunks(ctx.clubId));
      const snippets = await runAsync('整理发送内容…', () =>
        retrieveFor(chunks, form)
      );

      // 2. 发送前确认：展示将发送给模型的全部文本，用户确认后才发请求
      const confirmed = await confirmSend(el, form, snippets);
      if (!confirmed) return;

      // 3. 正式生成 → 4. 首次校验
      ctrl = new AbortController();
      const { plan } = await runAsync('生成方案…', () =>
        generatePlan(form, chunks, ctrl.signal)
      );
      await checkAndReport(el, ctx, plan, { first: true });
    } catch (err) {
      if (err?.name !== 'AbortError') console.error(err);
      // 表单与草稿未动，用户可直接重试
    }
  });

  /** 校验 + 渲染报告；返回是否有 error 级问题 */
  async function checkAndReport(el2, ctx2, plan, { first }) {
    const rules = await listRules(ctx2.clubId);
    const issues = validatePlan(plan, rules);
    await setSetting(`plan:${ctx2.clubId}`, plan); // 存方案供导出页使用

    el2.querySelector('#reportArea').innerHTML = reportHtml(plan, issues, { first, clubId: ctx2.clubId });
    bindReport(el2, ctx2, plan);
    return issues.some((i) => i.severity === 'error');
  }

  /** 发送前确认弹窗：展示将发送给模型的文本，提示删除敏感信息 */
  function confirmSend(el2, form, snippets) {
    return new Promise((resolve) => {
      const payload = [
        `活动主题：${form.title}`,
        `活动类型：${form.type || '(未填)'}`,
        `预计人数：${form.expectedAttendees || '(未填)'}`,
        `预算总额：${form.budgetTotal || '(未填)'} 元`,
        `活动日期：${form.date || '(未填)'}`,
        `开始时间：${form.startTime || '(未填)'}`,
        `结束时间：${form.endTime || '(未填)'}`,
        `活动场地：${form.venue || '(未填)'}`,
        `必备材料：${(form.materials || []).join('、') || '(未填)'}`,
        `补充说明：${form.notes || '(无)'}`,
        '',
        snippets.length ? `【检索到的校园规定片段（${snippets.length} 条）】\n` +
          snippets.map((s, i) => `${i + 1}. ${s.fileName}${s.page ? ` 第${s.page}页` : ''}${s.para ? ` 第${s.para}段` : ''}：${s.quote}`).join('\n')
          : '（未检索到相关片段）',
      ].join('\n');

      const mask = document.createElement('div');
      mask.className = 'modal-mask';
      mask.innerHTML = `
        <div class="modal">
          <h3>确认发送给模型的内容</h3>
          <div class="warn">⚠️ 下列内容将发送到你配置的模型接口。请确认已删除敏感信息（真实姓名、手机号、身份证等）。</div>
          <pre>${escapeHtml(payload)}</pre>
          <div class="btn-row">
            <button class="btn ghost" data-cancel type="button">取消</button>
            <button class="btn" data-send type="button">确认发送并生成</button>
          </div>
        </div>`;
      document.body.appendChild(mask);
      const close = (ok) => { mask.remove(); resolve(ok); };
      mask.querySelector('[data-cancel]').addEventListener('click', () => close(false));
      mask.querySelector('[data-send]').addEventListener('click', () => close(true));
    });
  }
}

/** 校验报告 HTML */
function reportHtml(plan, issues, { first, clubId }) {
  const passed = issues.length === 0;
  const issueHtml = issues.length
    ? issues.map((i) => `
      <li>
        <span class="badge ${i.severity}">${escapeHtml(i.severity)}</span>
        <strong>${escapeHtml(i.ruleId)} ${escapeHtml(i.title)}</strong>
        <p>${escapeHtml(i.problem)}</p>
        <p class="where">依据：${escapeHtml(i.evidence.fileName)}${i.evidence.page ? ` 第${i.evidence.page}页` : ''}：${escapeHtml(i.evidence.quote)}</p>
        <p>建议：${escapeHtml(i.suggestion)}</p>
      </li>`).join('')
    : '<li class="empty">✓ 全部规则校验通过，可以导出材料了</li>';

  return `
    <div class="card">
      <h2>校验报告${first ? '' : '（修订后复检）'}</h2>
      <p class="empty">${passed
        ? '方案通过全部确定性校验。'
        : `发现 ${issues.length} 个问题，其中 error 级 ${issues.filter((i) => i.severity === 'error').length} 个。点击「按问题修订」让模型修正，或人工调整方案后重新检查。`}</p>
      <ul class="clean">${issueHtml}</ul>
      <details>
        <summary style="cursor:pointer;color:var(--ink-soft);font-size:14px">查看方案 JSON（点击展开）</summary>
        <pre style="white-space:pre-wrap;font-size:12.5px;background:#f3f4f6;padding:10px;border-radius:8px">${escapeHtml(JSON.stringify(plan, null, 2))}</pre>
      </details>
      <div class="btn-row" style="margin-top:12px">
        ${passed ? '' : '<button class="btn" id="reviseBtn" type="button">按问题修订并重新检查</button>'}
        <button class="btn ghost" id="recheckBtn" type="button">仅重新校验</button>
        <a class="btn ghost" href="#/export" style="text-decoration:none">去导出材料 →</a>
      </div>
    </div>`;
}

/** 报告内按钮绑定：修订循环 / 仅重新校验 */
function bindReport(el, ctx, plan) {
  const reviseBtn = el.querySelector('#reviseBtn');
  if (reviseBtn) {
    reviseBtn.addEventListener('click', async () => {
      // 重新取最新方案（可能已被人工编辑过）
      const latest = await getSetting(`plan:${ctx.clubId}`);
      const issues = validatePlan(latest, await listRules(ctx.clubId));
      if (!issues.some((i) => i.severity === 'error')) {
        toast('已无 error 级问题，无需修订', 'ok');
        return;
      }
      try {
        const revised = await runAsync('按问题修订…', () =>
          revisePlan(latest, issues)
        );
        // 修订后立即复检（迭代直到通过或用户停止）
        let cur = revised;
        for (let round = 1; ; round++) {
          const rules = await listRules(ctx.clubId);
          const issues2 = validatePlan(cur, rules);
          await setSetting(`plan:${ctx.clubId}`, cur);
          el.querySelector('#reportArea').innerHTML =
            reportHtml(cur, issues2, { first: false, clubId: ctx.clubId });
          bindReport(el, ctx, cur);
          if (!issues2.some((i) => i.severity === 'error')) {
            toast(`第 ${round} 轮修订后通过校验`, 'ok');
            return;
          }
          if (round >= 5) {
            toast('已修订 5 轮仍未通过，建议人工介入', 'error');
            return;
          }
          // 自动再修订一轮（用户随时可点「停止」）
          const again = confirm(`第 ${round} 轮仍有 ${issues2.filter((i) => i.severity === 'error').length} 个 error 级问题，自动再修订一轮？`);
          if (!again) return;
          cur = await runAsync(`第 ${round + 1} 轮修订…`, () => revisePlan(cur, issues2));
        }
      } catch { /* 已 toast */ }
    });
  }

  el.querySelector('#recheckBtn').addEventListener('click', async () => {
    const latest = await getSetting(`plan:${ctx.clubId}`);
    const issues = validatePlan(latest, await listRules(ctx.clubId));
    el.querySelector('#reportArea').innerHTML = reportHtml(latest, issues, { first: false, clubId: ctx.clubId });
    bindReport(el, ctx, latest);
    toast(issues.length ? `复检发现 ${issues.length} 个问题` : '复检通过', issues.length ? 'error' : 'ok');
  });
}

registerView('workflow', workflowHtml);
registerSetup('workflow', workflowSetup);

/* ---------------- 导出视图 ---------------- */

import {
  planMarkdown, budgetCsv, riskMarkdown, checklistMarkdown,
  download, printHtml, planPrintHtml,
} from './exporter.js';

async function exportSetup(el, ctx) {
  const plan = await getSetting(`plan:${ctx.clubId}`);
  const issues = plan ? validatePlan(plan, await listRules(ctx.clubId)) : [];
  const area = el.querySelector('#exportArea');

  if (!plan) {
    area.innerHTML = '<p class="empty">还没有生成过方案。请先到「生成方案」页完成生成与校验。</p>';
    return;
  }

  const stamp = new Date().toLocaleString('zh-CN');
  const base = plan.title.replace(/[\\/:*?"<>|]/g, '_');
  area.innerHTML = `
    <div class="card">
      <h2>${escapeHtml(plan.title)}（${issues.length === 0 ? '校验通过' : `存在 ${issues.length} 个待处理问题`}）</h2>
      <div class="btn-row">
        <button class="btn" data-md="plan" type="button">策划书（Markdown）</button>
        <button class="btn" data-csv type="button">预算表（CSV）</button>
        <button class="btn" data-pdf type="button">策划书（打印 HTML）</button>
        <button class="btn ghost" data-md="risk" type="button">风险清单（Markdown）</button>
        <button class="btn ghost" data-md="check" type="button">审批要点核对表（Markdown）</button>
      </div>
      <p class="where">导出时间：${stamp} · 数据保存在本浏览器</p>
    </div>`;

  area.querySelector('[data-csv]').addEventListener('click', () => {
    download(`${base}-预算表.csv`, budgetCsv(plan), 'text/csv;charset=utf-8');
  });
  area.querySelector('[data-pdf]').addEventListener('click', () => {
    printHtml(`${plan.title} 策划书`, planPrintHtml(plan, issues));
  });
  area.querySelector('[data-md="plan"]').addEventListener('click', () => {
    download(`${base}-策划书.md`, planMarkdown(plan, { checkedAt: stamp }));
  });
  area.querySelector('[data-md="risk"]').addEventListener('click', () => {
    download(`${base}-风险清单.md`, riskMarkdown(plan, issues));
  });
  area.querySelector('[data-md="check"]').addEventListener('click', () => {
    download(`${base}-核对表.md`, checklistMarkdown(plan, issues));
  });
}

registerView('export', () => `
  <div class="card">
    <h2>导出审批材料</h2>
    <p class="empty">基于最近一次校验通过的方案生成。可导出 Markdown 打印面、预算表 CSV 与打印版 HTML。</p>
  </div>
  <div id="exportArea"><p class="empty">加载中…</p></div>`);
registerSetup('export', exportSetup);

render(document.getElementById('view'));
