/**
 * parser.js — 资料导入与分块
 *
 * 支持：PDF（按页分块）、Word .docx（按段落分块）、txt / md（按段落分块）
 * 每个 chunk 形如：{ text, page, para }
 *   - PDF：page = 页码（从 1 起），para = 0
 *   - Word/txt：page = 0，para = 段落号（从 1 起）
 *
 * pdf.min.js（UMD）在页面加载时已挂到 window.pdfjsLib，mammoth 同理。
 */

// 指定 worker 脚本位置（同目录部署）
pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js';

/** PDF：按页切块。onProgress(percent) 回调进度 */
export async function parsePdf(file, onProgress) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  const chunks = [];

  for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
    const page = await pdf.getPage(pageNum);
    const content = await page.getTextContent();
    // 按文本基线 y 坐标分行：同一行的片段拼接，行与行之间以换行分隔
    const lines = [];
    let lastY = null;
    for (const item of content.items) {
      if (typeof item.str !== 'string') continue;
      const y = item.transform ? item.transform[5] : null;
      if (lastY !== null && Math.abs(y - lastY) > 2) lines.push('\n');
      lastY = y;
      lines.push(item.str);
    }
    const text = lines.join('').replace(/[ \t]+/g, ' ').trim();
    if (text) chunks.push({ text, page: pageNum, para: 0 });
    onProgress?.(Math.round((pageNum / pdf.numPages) * 100));
  }
  return chunks;
}

/** Word .docx：按段落切块 */
export async function parseDocx(file) {
  const arrayBuffer = await file.arrayBuffer();
  const { value } = await mammoth.extractRawText({ arrayBuffer });
  return splitParagraphs(value);
}

/** txt / md：按段落切块 */
export async function parseText(file) {
  const text = await file.text();
  return splitParagraphs(text);
}

/** 按空行/单换行拆段落，段落号从 1 起 */
function splitParagraphs(text) {
  return text
    .split(/\n\s*\n|\r\n\s*\r\n|\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2) // 过滤空段与噪音行
    .map((p, i) => ({ text: p, page: 0, para: i + 1 }));
}

/** 入口：按扩展名路由。返回 chunks 数组 */
export async function parseFile(file, onProgress) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.pdf')) return parsePdf(file, onProgress);
  if (name.endsWith('.docx')) return parseDocx(file);
  if (name.endsWith('.txt') || name.endsWith('.md')) return parseText(file);
  throw new Error(`不支持的文件类型：${file.name}（支持 PDF / .docx / txt / md）`);
}
