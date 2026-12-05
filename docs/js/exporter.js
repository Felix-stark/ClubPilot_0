/**
 * exporter.js — 导出材料：策划书 / 预算表 / 风险清单 / 审批要点核对表
 *
 * 输出：Markdown、HTML（可打印）、预算表 CSV。
 * 纯函数生成文本，文件下载与打印由视图层调用浏览器 API。
 */

/** CSV 转义：含逗号/引号/换行时加引号并转义内部引号 */
function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 生成策划书 Markdown */
export function planMarkdown(plan, meta = {}) {
  const items = plan.budget.items
    .map((it, i) => `| ${i + 1} | ${it.name} | ${it.amount} |`).join('\n');
  return [
    `# ${plan.title}`,
    '',
    `- 活动类型：${plan.type}`,
    `- 预计人数：${plan.expectedAttendees}`,
    `- 场地：${plan.venue || '（待定）'}`,
    `- 时间：${plan.date} ${plan.startTime}—${plan.endTime}`,
    `- 预算总额：${plan.budget.total} 元`,
    '',
    '## 预算明细',
    '',
    '| 序号 | 项目 | 金额（元） |',
    '| --- | --- | --- |',
    items || '| — | — | — |',
    '',
    '## 活动流程',
    '',
    ...(plan.schedule.length
      ? ['| 时间 | 环节 |', '| --- | --- |',
        ...plan.schedule.map((s) => `| ${s.time || ''} | ${s.content || ''} |`)]
      : ['（待补充）']),
    '',
    '## 人员安排',
    '',
    ...(plan.staff.length ? plan.staff.map((s) => `- ${s}`) : ['（待补充）']),
    '',
    '## 已备材料',
    '',
    ...(plan.materialsPrepared.length
      ? plan.materialsPrepared.map((m) => `- ${m}`)
      : ['（待补充）']),
    '',
    '## 风险与应对',
    '',
    ...(plan.risks.length ? plan.risks.map((r) => `- ${r}`) : ['（待补充）']),
    '',
    '## 宣传安排',
    '',
    plan.publicity || '（待补充）',
    '',
    meta.checkedAt ? `> 生成时间：${meta.checkedAt}` : '',
  ].filter(Boolean).join('\n');
}

/** 生成预算表 CSV（含 BOM，保证 Excel 中文不乱码） */
export function budgetCsv(plan) {
  const head = ['序号', '项目', '金额（元）'];
  const rows = plan.budget.items.map((it, i) => [i + 1, it.name, it.amount]);
  rows.push(['', '合计', plan.budget.total]);
  return '﻿' + [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
}

/** 生成风险清单 Markdown（含依据） */
export function riskMarkdown(plan, issues = []) {
  const ruleIssues = issues.filter((i) => i.ruleId !== 'SCHEMA');
  return [
    `# ${plan.title} — 风险清单`,
    '',
    ...(plan.risks.length
      ? plan.risks.map((r, i) => `${i + 1}. ${r}`)
      : ['（模型未识别风险项）']),
    '',
    '## 规则校验风险',
    '',
    ...(ruleIssues.length
      ? ruleIssues.map((i) =>
          `- **${i.ruleId}**（${i.severity}）${i.title}：${i.problem}；建议：${i.suggestion}`)
      : ['（无）']),
    '',
  ].join('\n');
}

/** 生成审批要点核对表 Markdown（要点 + 是否满足 + 依据） */
export function checklistMarkdown(plan, issues = []) {
  const passed = new Set(issues.map((i) => i.ruleId));
  const rows = [
    ['预算总额在上限内', plan.budget.total > 0 && !issues.some((i) => i.ruleId === 'R-BUDGET-01')],
    ['预算明细齐全', !issues.some((i) => i.ruleId === 'R-BUDGET-02')],
    ['人数符合区间要求', !issues.some((i) => ['R-ATTEND-01', 'R-VENUE-01'].includes(i.ruleId))],
    ['场地已填写', !!plan.venue && !issues.some((i) => i.ruleId === 'R-VENUE-02')],
    ['时间在规定时段内', !issues.some((i) => i.ruleId === 'R-TIME-01')],
    ['结束时间晚于开始时间', !issues.some((i) => i.ruleId === 'R-TIME-02')],
    ['必备材料齐全', !issues.some((i) => i.ruleId === 'R-MAT-01')],
  ];
  return [
    `# ${plan.title} — 审批要点核对表`,
    '',
    '| 核对项 | 是否满足 | 依据 |',
    '| --- | --- | --- |',
    ...rows.map(([k, ok]) => `| ${k} | ${ok ? '✅ 满足' : '❌ 不满足'} | 见校验报告 |`),
    '',
    `生成时间：${new Date().toLocaleString('zh-CN')}`,
  ].join('\n');
}

/** 触发浏览器下载一个文本文件 */
export function download(filename, text, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

/** 打开打印窗口（新窗口写入 HTML 后调 print） */
export function printHtml(title, htmlBody) {
  const w = window.open('', '_blank');
  if (!w) { alert('浏览器拦截了弹窗，请允许弹窗后重试'); return; }
  w.document.write(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <title>${title}</title>
    <style>body{font-family:"PingFang SC","Microsoft YaHei",sans-serif;
      max-width:780px;margin:24px auto;padding:0 16px;color:#1f2937;line-height:1.7}
      table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:6px 10px}
      h1{font-size:20px}</style></head><body>${htmlBody}</body></html>`);
  w.document.close();
  w.focus();
  setTimeout(() => w.print(), 400);
}

/** 把方案 + 校验问题渲染成打印用 HTML 表格页 */
export function planPrintHtml(plan, issues = []) {
  const esc = escapeHtmlGlobal;
  const issueRows = issues.length
    ? issues.map((i) => `<tr><td>${esc(i.ruleId)}</td><td>${esc(i.severity)}</td>
      <td>${esc(i.title)}</td><td>${esc(i.problem)}</td><td>${esc(i.suggestion)}</td></tr>`).join('')
    : '<tr><td colspan="5">全部通过</td></tr>';
  return `
    <h1>${esc(plan.title)}</h1>
    <p>类型：${esc(plan.type)} · 人数：${plan.expectedAttendees} ·
      场地：${esc(plan.venue || '—')} · ${esc(plan.date)} ${esc(plan.startTime)}—${esc(plan.endTime)}</p>
    <table><tr><th>时间</th><th>环节</th></tr>
    ${plan.schedule.map((s) => `<tr><td>${esc(s.time || '')}</td><td>${esc(s.content || '')}</td></tr>`).join('')}
    </table>
    <h2>预算明细</h2>
    <table><tr><th>项目</th><th>金额（元）</th></tr>
    ${plan.budget.items.map((it) => `<tr><td>${esc(it.name)}</td><td>${it.amount}</td></tr>`).join('')}
    <tr><td><strong>合计</strong></td><td><strong>${plan.budget.total}</strong></td></tr>
    </table>
    <h2>校验报告</h2>
    <table><tr><th>编号</th><th>级别</th><th>问题</th><th>内容</th><th>建议</th></tr>
    ${issueRows}</table>
    <p style="color:#888;font-size:12px">生成于 ${new Date().toLocaleString('zh-CN')} · ClubPilot</p>`;
}

function escapeHtmlGlobal(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
