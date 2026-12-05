/**
 * retrieval.js — 关键词检索（倒排索引）
 *
 * 分词策略：
 *   - 中文（CJK）：按单字 + 相邻双字 gram 切分，兼顾“预算”这类词的召回
 *   - ASCII：按小写词切分，去掉常见停用词
 * 检索：query 与 doc token 做交集打分（命中 token 数加权），返回带出处的片段。
 * 纯函数，不改动传入数据。
 */

/** 常见停用词，过滤掉无检索价值的 token */
const STOPWORDS = new Set([
  '的', '了', '和', '是', '在', '对', '为', '与', '等', '及', '或', '一', '中',
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'and', 'or', 'is', 'are', 'for',
]);

/** 判断是否为 CJK 字符（中日韩统一表意文字区） */
function isCjk(ch) {
  const code = ch.codePointAt(0);
  return code >= 0x4e00 && code <= 0x9fff;
}

/** 文本 → token 数组（小写化、去停用词） */
export function tokenize(text) {
  const tokens = [];
  // 先按非 CJK 字符把 ASCII 词提取出来
  const segments = String(text ?? '').split(/([^\p{L}\p{N}]+)/u);
  for (const seg of segments) {
    if (!seg) continue;
    const chars = Array.from(seg);
    if (chars.every(isCjk)) {
      // CJK 段：单字 token
      for (const ch of chars) {
        if (!STOPWORDS.has(ch)) tokens.push(ch);
      }
      // 相邻双字 gram，提高词组召回
      for (let i = 0; i < chars.length - 1; i++) {
        const bigram = chars[i] + chars[i + 1];
        if (!STOPWORDS.has(bigram)) tokens.push(bigram);
      }
    } else if (/[a-z0-9]/i.test(seg)) {
      const word = seg.toLowerCase();
      if (word.length > 1 && !STOPWORDS.has(word)) tokens.push(word);
    }
  }
  return tokens;
}

/**
 * 建立倒排索引（输入 parser 产出的 chunks：[{text, page, para, fileName}]）
 * 返回 { index, docs }，docs 保留原始片段供检索后直接取回。
 */
export function buildIndex(chunks) {
  const postings = new Map(); // token -> Map(docKey -> 命中次数)
  const docs = new Map();     // docKey -> chunk 原始信息

  chunks.forEach((chunk, i) => {
    const key = String(i);
    docs.set(key, {
      text: chunk.text,
      fileName: chunk.fileName ?? '(未知文件)',
      page: chunk.page ?? 0,
      para: chunk.para ?? 0,
    });
    for (const token of tokenize(chunk.text)) {
      if (!postings.has(token)) postings.set(token, new Map());
      const m = postings.get(token);
      m.set(key, (m.get(key) || 0) + 1);
    }
  });

  return { postings, docs };
}

/**
 * 检索：query 与倒排表求交，按命中 token 数 + 覆盖词组数打分
 * 返回按相关度降序的片段数组（最多 topN 条）。
 */
export function search(index, query, topN = 8) {
  const { postings, docs } = index;
  const qTokens = tokenize(query);
  if (!qTokens.length) return [];

  // 每个 docKey 累计命中次数；同一 token 多次命中也计入
  const scores = new Map(); // docKey -> { score, hitTokens }
  for (const token of qTokens) {
    const m = postings.get(token);
    if (!m) continue;
    for (const [key, freq] of m) {
      const cur = scores.get(key) ?? { score: 0, hitTokens: new Set() };
      cur.score += freq;
      cur.hitTokens.add(token);
      scores.set(key, cur);
    }
  }

  // 门槛：查询含 ≥2 个不同 token 时，至少命中 2 个才返回；
  // 单关键词查询（只有 1 个 token）无法做交集比较，直接放行。
  const minHits = new Set(qTokens).size >= 2 ? 2 : 1;
  return [...scores.entries()]
    .filter(([, { hitTokens }]) => hitTokens.size >= minHits)
    .map(([key, { score, hitTokens }]) => {
      const doc = docs.get(key);
      // 覆盖分：命中的不同 token 种类越多越相关
      const coverage = hitTokens.size / new Set(qTokens).size;
      return { ...doc, score: Math.round(score * (0.5 + coverage) * 10) / 10 };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);
}
