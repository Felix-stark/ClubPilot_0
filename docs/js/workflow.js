/**
 * workflow.js — 生成 → 校验 → 修正 闭环编排
 *
 * 流程：需求表单 → 检索资料片段 →（用户确认发送内容）→ LLM 生成方案 JSON
 *      → 本地规则引擎校验 → 展示报告 → 用户点"重新检查" → LLM 按问题修订
 *      → 再校验 → 直到通过或用户停止。
 *
 * 确定性检查（预算/容量/时间/材料）全部在 rules.validatePlan，不交给模型。
 */

import { callChat, parseJsonLoose } from './llm.js';
import { validatePlan } from './rules.js';
import { buildIndex, search } from './retrieval.js';
import { loadChunks } from './storage.js';

/** 方案 JSON 的字段说明（发给模型的 schema 约定） */
const PLAN_SCHEMA = `输出一个 JSON 对象，字段如下（均为必填，除非标注可选）：
{
  "title": "活动名称",
  "type": "活动类型",
  "expectedAttendees": 人数（数字）,
  "venue": "场地",
  "date": "YYYY-MM-DD",
  "startTime": "HH:MM",
  "endTime": "HH:MM",
  "budget": { "total": 总额数字, "items": [{"name": "项目名", "amount": 金额}] },
  "schedule": [{"time": "HH:MM", "content": "环节"}],
  "staff": ["负责人/职责"],
  "materialsPrepared": ["已备材料名称"],
  "risks": ["风险与应对"],
  "publicity": "宣传安排"
}
只输出 JSON 对象本身，不要输出任何解释文字或代码围栏。`;

/** 生成方案的 system prompt（含 schema 与社团规则摘要） */
function buildSystemPrompt(rulesDigest) {
  return [
    '你是高校社团活动策划助手。根据用户需求生成结构化活动方案。',
    '要求：',
    '1. 严格按上述 JSON schema 输出，只输出 JSON 对象本身。',
    '2. 时间必须为 YYYY-MM-DD / HH:MM 格式。',
    '3. 预算 items 各金额合计必须等于 total。',
    '4. 参考下方规则摘要，主动规避违规项（预算上限、人数区间、时段、材料清单）。',
    '5. 无法确定的信息给出合理默认值，不要留空字段。',
    '',
    '【社团适用规则摘要】',
    rulesDigest,
  ].join('\n');
}

/** 把规则压缩成给模型看的可读摘要 */
function rulesDigest(rules) {
  return rules
    .filter((r) => r.check?.type !== 'custom')
    .map((r) => `- ${r.title}（${r.check.type}）：${r.suggestion}`)
    .join('\n') || '（暂无规则）';
}

/**
 * 生成方案：form = 需求表单，chunks = 该社团全部分块（内部自行检索）
 * @returns {Promise<{plan, snippets}>} plan 为规范化后的方案
 */
export async function generatePlan(form, chunks, signal) {
  const query = [
    form.title, form.type, form.venue,
    `人数${form.expectedAttendees}`, `预算${form.budgetTotal}`,
  ].filter(Boolean).join(' ');
  const index = buildIndex(chunks);
  const snippets = search(index, query, 6).map((s) => ({
    fileName: s.fileName, page: s.page, para: s.para, quote: s.text,
  }));

  const messages = [
    { role: 'system', content: buildSystemPrompt('(规则在本地确定性校验，这里仅供参考)') },
    {
      role: 'user',
      content: [
        `活动主题：${form.title || '(未填)'}
活动类型：${form.type || '(未填)'}
预计人数：${form.expectedAttendees || '(未填)'}
预算总额：${form.budgetTotal || '(未填)'} 元
活动日期：${form.date || '(未填)'}
开始时间：${form.startTime || '(未填)'}
结束时间：${form.endTime || '(未填)'}
活动场地：${form.venue || '(未填)'}
必备材料：${(form.materials || []).join('、') || '(未填)'}
补充说明：${form.notes || '(无)'}`,
        snippets.length
          ? `\n\n【检索到的校园规定片段（${snippets.length} 条）】\n` +
            snippets.map((s, i) =>
              `${i + 1}. ${s.fileName}${s.page ? ` 第${s.page}页` : ''}${s.para ? ` 第${s.para}段` : ''}：${s.quote}`
            ).join('\n')
          : '\n\n（未检索到相关片段）',
      ].join('\n'),
    },
  ];

  const raw = await callChat(messages, { signal });
  const parsed = await parseJsonLoose(raw, signal);
  return { plan: normalizePlan(parsed), snippets };
}

/** 按问题清单修订方案：返回修订后的完整方案 */
export async function revisePlan(plan, issues, signal) {
  const issueList = issues
    .map((i) => `- [${i.ruleId} / ${i.severity}] ${i.title}：${i.problem}。修改建议：${i.suggestion}`)
    .join('\n');

  const messages = [
    {
      role: 'system',
      content: '你是活动方案修订助手。按用户给出的问题清单逐条修改方案，输出修改后的完整 JSON 方案对象。只输出 JSON，不要解释。字段结构保持不变。',
    },
    {
      role: 'user',
      content: [
        '【当前方案】',
        JSON.stringify(plan, null, 2),
        '',
        '【问题清单（须全部修复）】',
        issueList,
        '',
        '请输出修复后的完整方案 JSON。',
      ].join('\n'),
    },
  ];

  const raw = await callChat(messages, { signal });
  const parsed = await parseJsonLoose(raw, signal);
  return normalizePlan(parsed);
}

/** 规范化模型输出：补默认值、类型纠正，交给校验引擎前先兜底 */
export function normalizePlan(parsed) {
  const p = parsed && typeof parsed === 'object' ? parsed : {};
  const arr = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  return {
    title: String(p.title || '未命名活动'),
    type: String(p.type || '综合'),
    expectedAttendees: Number(p.expectedAttendees) || 0,
    venue: String(p.venue || ''),
    date: String(p.date || ''),
    startTime: String(p.startTime || ''),
    endTime: String(p.endTime || ''),
    budget: {
      total: Number(p.budget?.total) || 0,
      items: arr(p.budget?.items).map((it) => ({
        name: String(it?.name || '未命名'),
        amount: Number(it?.amount) || 0,
      })),
    },
    schedule: arr(p.schedule),
    staff: arr(p.staff),
    materialsPrepared: arr(p.materialsPrepared).map((x) => String(x)),
    risks: arr(p.risks),
    publicity: String(p.publicity || ''),
  };
}

/** 便捷导出：直接检索（供视图展示“将发送的片段”） */
export async function retrieveFor(chunks, form) {
  const query = [form.title, form.type, form.venue, form.notes]
    .filter(Boolean).join(' ');
  return search(buildIndex(chunks), query, 6);
}
