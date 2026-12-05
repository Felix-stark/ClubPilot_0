/**
 * storage.js — IndexedDB 数据层
 *
 * 四张表：
 *   clubs     社团: { id, name, createdAt }
 *   settings  键值配置: { key, value }（LLM 配置、当前社团、草稿等）
 *   documents 资料: { id, clubId, filename, mime, createdAt, chunks: [{ text, page, para }] }
 *   drafts    表单草稿: { clubId, key, value }（API 失败不丢用户已填内容）
 *
 * 数据隔离：一切文档/草稿查询都按 clubId 过滤。
 */

const DB_NAME = 'clubpilot';
const DB_VERSION = 1;

let dbPromise = null;

/** 打开（并复用）数据库连接 */
export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('clubs')) {
        db.createObjectStore('clubs', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('documents')) {
        // 按 clubId 建索引，便于按社团过滤
        const store = db.createObjectStore('documents', { keyPath: 'id' });
        store.createIndex('byClub', 'clubId');
      }
      if (!db.objectStoreNames.contains('drafts')) {
        const store = db.createObjectStore('drafts', { keyPath: 'key' });
        store.createIndex('byClub', 'clubId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

/** 事务快捷封装：tx(store, mode) => Promise<transaction> */
async function tx(storeName, mode) {
  const db = await openDb();
  return db.transaction(storeName, mode).objectStore(storeName);
}

/** 取出事务结果（oncomplete 语义） */
function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/* ---------------- 社团 ---------------- */

/** 列出全部社团（按创建时间倒序） */
export async function listClubs() {
  const store = await tx('clubs', 'readonly');
  const clubs = await reqToPromise(store.getAll());
  return clubs.sort((a, b) => b.createdAt - a.createdAt);
}

/** 新建社团，返回 { id, name, createdAt }。重名抛错 */
export async function createClub(name) {
  const trimmed = (name || '').trim();
  if (!trimmed) throw new Error('社团名称不能为空');
  const existing = await listClubs();
  if (existing.some((c) => c.name === trimmed)) {
    throw new Error(`社团「${trimmed}」已存在`);
  }
  const club = { id: `club-${Date.now()}`, name: trimmed, createdAt: Date.now() };
  const store = await tx('clubs', 'readwrite');
  await reqToPromise(store.add(club));
  return club;
}

/** 删除社团，级联删除其文档与草稿 */
export async function deleteClub(id) {
  // 级联删除：先删社团，再删其文档与草稿（各自独立事务，顺序保证一致性）
  const clubStore = await tx('clubs', 'readwrite');
  await reqToPromise(clubStore.delete(id));
  const dstore = (await tx('documents', 'readwrite'));
  docs.forEach((d) => dstore.delete(d.id));
  const drafts = await reqToPromise((await tx('drafts', 'readonly')).index('byClub').getAll(id));
  const dstore2 = await tx('drafts', 'readwrite');
  drafts.forEach((d) => dstore2.delete(d.key));
  if (await getSetting('activeClubId') === id) {
    await setSetting('activeClubId', null);
  }
}

/* ---------------- 设置 ---------------- */

/** 读配置，key 不存在时返回 fallback */
export async function getSetting(key, fallback = null) {
  const store = await tx('settings', 'readonly');
  const row = await reqToPromise(store.get(key));
  return row ? row.value : fallback;
}

/** 写配置 */
export async function setSetting(key, value) {
  const store = await tx('settings', 'readwrite');
  await reqToPromise(store.put({ key, value }));
}

/* ---------------- 资料 ---------------- */

/** 列出当前社团的全部资料（不含 chunks，仅元信息） */
export async function getDocuments(clubId) {
  const store = await tx('documents', 'readonly');
  const docs = await reqToPromise(store.index('byClub').getAll(clubId));
  return docs
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(({ chunks, ...meta }) => ({ ...meta, chunkCount: chunks.length }));
}

/** 保存一条资料（含分块），返回记录 */
export async function saveDocument(clubId, filename, mime, chunks) {
  const doc = {
    id: `doc-${Date.now()}`,
    clubId,
    filename,
    mime,
    createdAt: Date.now(),
    chunks,
  };
  const store = await tx('documents', 'readwrite');
  await reqToPromise(store.add(doc));
  return doc;
}

/** 删除一条资料 */
export async function deleteDocument(docId) {
  const store = await tx('documents', 'readwrite');
  await reqToPromise(store.delete(docId));
}

/** 读取当前社团的全部分块（检索用） */
export async function loadChunks(clubId) {
  const store = await tx('documents', 'readonly');
  const docs = await reqToPromise(store.index('byClub').getAll(clubId));
  // 展开成扁平片段数组，保留出处
  return docs.flatMap((d) =>
    d.chunks.map((c) => ({ ...c, fileName: d.filename, docId: d.id }))
  );
}

/* ---------------- 草稿（防丢失） ---------------- */

/** 保存表单草稿（workflow 页用） */
export async function saveDraft(clubId, key, value) {
  const store = await tx('drafts', 'readwrite');
  await reqToPromise(store.put({ clubId, key, value, savedAt: Date.now() }));
}

/** 读取表单草稿 */
export async function getDraft(clubId, key, fallback = null) {
  const store = await tx('drafts', 'readonly');
  const row = await reqToPromise(store.get(key));
  return row && row.clubId === clubId ? row.value : fallback;
}

/* ---------------- 危险操作 ---------------- */

/** 清除全部本地数据，不可恢复 */
export async function clearAllData() {
  const db = await openDb();
  await Promise.all(
    ['clubs', 'settings', 'documents', 'drafts'].map(async (name) => {
      const store = await tx(name, 'readwrite');
      await reqToPromise(store.clear());
    })
  );
}
