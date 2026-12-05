/**
 * rules.js — 规则库管理 + 确定性规则引擎
 *
 * 规则存储：IndexedDB settings 表（key = 'rules:<clubId>'），与社团绑定。
 * 示例规则以 data/sample-rules.json 内联（避免 fetch 静态文件在 file:// 下失效）。
 * validatePlan 为纯函数：不碰 DOM、不联网、不读库，方便单测与复用。
 */

import { getSetting, setSetting } from './storage.js';

let sampleRulesCache = null;

/** 加载示例规则（data/sample-rules.json，只取一次） */
export async function loadSampleRules() {
  if (sampleRulesCache) return sampleRulesCache;
  const res = await fetch('data/sample-rules.json?v=2');
  if (!res.ok) throw new Error('示例规则文件加载失败');
  sampleRulesCache = await res.json();
  return sampleRulesCache;
}

/** 读取某社团的全部规则 */
export async function listRules(clubId) {
  return (await getSetting(`rules:${clubId}`, [])) ?? [];
}

/** 保存某社团的全部规则（整体替换） */
export async function saveRules(clubId, rules) {
  await setSetting(`rules:${clubId}`, rules);
}

/** 首次进入社团时导入示例规则，返回是否新增 */
export async function ensureSampleRules(clubId) {
  const existing = await listRules(clubId);
  if (existing.length) return false;
  await saveRules(clubId, await loadSampleRules());
  return true;
}

/* ---------------- 规则引擎（纯函数） ---------------- */

/**
 * 按点路径取字段值：'budget.total' → plan.budget.total
 * 中间层级缺失时返回 undefined
 */
function getField(plan, path) {
  if (!path) return undefined;
  return String(path).split('.').reduce((acc, key) =>
    acc && typeof acc === 'object' ? acc[key] : undefined, plan);
}

/** 方案 JSON 缺字段时的告警（结构性检查，不依赖具体规则） */
function structuralIssues(plan) {
  const issues = [];
  const requiredTop = ['title', 'type', 'date', 'startTime', 'endTime', 'budget'];
  for (const key of requiredTop) {
    if (plan[key] === undefined || plan[key] === null || plan[key] === '') {
      issues.push({
        ruleId: 'SCHEMA', severity: 'error', title: '方案字段缺失',
        problem: `方案缺少字段：${key}`,
        evidence: { fileName: '(模型输出)', page: null, para: null, quote: '方案 JSON 未包含该字段' },
        suggestion: '补充该字段，或要求模型重新生成',
      });
    }
  }
  if (Array.isArray(plan.budget?.items) && plan.budget.items.length) {
    const sum = plan.budget.items.reduce((s, it) => s + (Number(it.amount) || 0), 0);
    if (Math.abs(sum - (Number(plan.budget.total) || 0)) > 0.01) {
      issues.push({
        ruleId: 'SCHEMA', severity: 'warn', title: '预算总额与明细不一致',
        problem: `明细合计 ${sum} 元，总额填的是 ${plan.budget.total} 元`,
        evidence: { fileName: '(模型输出)', page: null, para: null, quote: 'budget 字段自相矛盾' },
        suggestion: '让模型统一总额与明细',
      });
    }
  }
  return issues;
}

/** 单条规则的确定性检查，命中返回 Issue，否则 null */
function checkRule(rule, plan) {
  const { check } = rule;
  if (!check?.type) return null;

  switch (check.type) {
    case 'max': {
      const v = Number(getField(plan, check.field));
      if (v === undefined || Number.isNaN(v)) return null; // 字段缺失交给 SCHEMA
      return v > check.value
        ? issue(rule, `「${check.field}」为 ${v}，超过上限 ${check.value}`)
        : null;
    }
    case 'min': {
      const v = Number(getField(plan, check.field));
      if (v === undefined || Number.isNaN(v)) return null;
      return v < check.value
        ? issue(rule, `「${check.field}」为 ${v}，低于下限 ${check.value}`)
        : null;
    }
    case 'required': {
      // 形态一：字段本身必填（type 必填、venue 必填、预算明细非空…）
      if (check.items === undefined) {
        const v = getField(plan, check.field);
        const empty = v === undefined || v === null || v === '' ||
          (Array.isArray(v) && v.length === 0);
        return empty
          ? issue(rule, `必填项「${check.field}」为空`)
          : null;
      }
      // 形态二：列表中必须包含 items 全部（如材料清单）
      const list = getField(plan, check.field) ?? [];
      const names = Array.isArray(list) ? list.map((x) => (typeof x === 'string' ? x : x?.name || x?.title || '')) : [];
      const missing = (check.items ?? []).filter((it) => !names.some((n) => n.includes(it)));
      // 形态三：conditionalOn 引用的方案内容非空时，items 必须齐全
      const cond = check.conditionalOn ? (getField(plan, check.conditionalOn) ?? []).length > 0 : false;
      if (cond && missing.length) {
        return issue(rule, `方案含风险项，但材料缺少：${missing.join('、')}`);
      }
      return missing.length
        ? issue(rule, `缺少必备项：${missing.join('、')}`)
        : null;
    }
    case 'timeRange': {
      // 形态一：单一时间须在 [start, end] 区间内
      if (check.start !== undefined) {
        const v = getField(plan, check.field);
        if (!v) return null;
        return v < check.start || v > check.end
          ? issue(rule, `「${check.field}」${v} 超出规定时段 ${check.start}—${check.end}`)
          : null;
      }
      // 形态二：endTime 须晚于 startTime
      if (check.after) {
        const a = getField(plan, check.after);
        const b = getField(plan, check.field);
        if (!a || !b) return null;
        return b <= a
          ? issue(rule, `「${check.field}」(${b}) 早于「${check.after}」(${a})`)
          : null;
      }
      return null;
    }
    case 'custom':
      // 预留：语义类检查（宣传审核等）交回模型层，这里不产生确定性问题
      return null;
    default:
      return null;
  }
}

/** 组装 Issue（带上规则编号与出处） */
function issue(rule, problem) {
  return {
    ruleId: rule.id,
    severity: rule.severity || 'warn',
    title: rule.title,
    problem,
    evidence: rule.source?.quote
      ? { fileName: rule.source.file || '(内置规则)', page: rule.source.page ?? null, para: null, quote: rule.source.quote }
      : { fileName: '(未标注出处)', page: null, para: null, quote: '规则未填写 source，建议补充' },
    suggestion: rule.suggestion || '请人工复核',
  };
}

/**
 * 校验方案：返回 Issue[]（空数组 = 通过）
 * issues = structuralIssues + 各规则命中，不排序（调用方决定展示顺序）
 */
export function validatePlan(plan, rules = []) {
  if (!plan || typeof plan !== 'object') {
    return [{
      ruleId: 'SCHEMA', severity: 'error', title: '方案格式错误',
      problem: '模型返回的不是有效 JSON 对象',
      evidence: { fileName: '(模型输出)', page: null, para: null, quote: '' },
      suggestion: '重新生成方案',
    }];
  }
  const issues = structuralIssues(plan);
  for (const rule of rules) {
    const hit = checkRule(rule, plan);
    if (hit) issues.push(hit);
  }
  return issues;
}
