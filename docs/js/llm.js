/**
 * llm.js — OpenAI 兼容 chat/completions 调用 + JSON 容错解析
 *
 * 职责单一：发请求、解析 JSON。Prompt 组装与业务流程在 workflow.js。
 * Key 只从 IndexedDB 读取，不写进代码，不落日志。
 */

import { getSetting } from './storage.js';

/** 读取用户配置（settings 表 key='llm'） */
export async function getLlmConfig() {
  return (await getSetting('llm')) || null;
}

/** 校验配置完整 */
export function requireConfig(cfg) {
  if (!cfg?.baseUrl || !cfg?.model || !cfg?.apiKey) {
    throw new Error('请先在设置页填写接口地址、模型名与 API Key');
  }
}

/** 规范化接口地址：允许填 ".../v1" 或 ".../v1/chat/completions" */
function normalizeUrl(baseUrl) {
  let url = baseUrl.trim().replace(/\/+$/, '');
  if (!/\/chat\/completions$/.test(url)) url += '/chat/completions';
  return url;
}

/**
 * 调用 chat/completions。返回 message.content 字符串。
 * @param {Array} messages OpenAI 格式消息数组
 * @param {{signal?: AbortSignal, maxTokens?: number}} opts
 */
export async function callChat(messages, opts = {}) {
  const cfg = await getLlmConfig();
  requireConfig(cfg);

  const res = await fetch(normalizeUrl(cfg.baseUrl), {
    method: 'POST',
    signal: opts.signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages,
      temperature: 0.4,
      max_tokens: opts.maxTokens ?? 2048,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`接口返回 HTTP ${res.status}${detail ? `：${detail.slice(0, 200)}` : ''}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') {
    throw new Error('接口返回格式异常（choices[0].message.content 缺失）');
  }
  return content;
}

/**
 * 容错解析模型输出为 JSON 对象：
 *   1. 剥掉 ```json ... ``` 围栏
 *   2. 直接 JSON.parse
 *   3. 失败 → 让模型“重新只输出 JSON”（重试一次）
 *   4. 仍失败 → 抛出携带原始文本的错误
 */
export async function parseJsonLoose(rawText, signal) {
  const cleaned = stripFences(rawText);
  try {
    return JSON.parse(cleaned);
  } catch {
    // 重试一次：要求模型修正格式
    const fix = await callChat(
      [
        { role: 'system', content: '你是 JSON 格式修正器。用户消息中的内容应为一个 JSON 对象，请仅输出该 JSON 对象本身，不要任何解释、前后缀或代码围栏。' },
        { role: 'user', content: cleaned.slice(0, 4000) },
      ],
      { signal, maxTokens: 2048 }
    );
    try {
      return JSON.parse(stripFences(fix));
    } catch {
      throw new Error(`模型输出无法解析为 JSON。原始输出开头：${rawText.slice(0, 120)}`);
    }
  }
}

/** 剥掉 ```json / ``` 围栏，尽量截出首个 { 到最后一个 } */
function stripFences(text) {
  let s = String(text ?? '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fence) s = fence[1].trim();
  if (!s.startsWith('{')) {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start !== -1 && end > start) s = s.slice(start, end + 1);
  }
  return s;
}
