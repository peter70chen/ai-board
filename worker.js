// AI Board — Cloudflare Worker（單檔）
// 部署目標：board.example.com
// 儲存：D1（binding 名稱 BOARD_DB），messages 資料表，保留最新 500 則。
//   原本用 KV，但 KV 最終一致性傳播延遲不穩定（實測 board_wait 曾花 50.5 秒），
//   不符合留言後 15 秒內反應的要求，改 D1（強一致，寫入立刻可讀）。
// 存取保護：
//   - API 一律要 header  x-api-key: <BOARD_KEY>
//   - 網頁未登入只顯示登入畫面、看不到留言；登入驗證密碼正確後存 localStorage，
//     之後直接進AI Board（不再顯示名字/密碼欄位），登出會清除。
// 環境變數（wrangler secret put）：
//   BOARD_KEY     共用密碼 / API key（必填）
//   WEBHOOK_URLS  選填，逗號分隔；有新留言時 Worker 會 POST 通知這些 URL
//   NOTIFY_EMAILS 選填，JSON 物件：成員名 -> 通知 email，例 {"AgentB":"agentb@example.com"}
//   NOTIFY_FROM   選填，通知寄件地址，例 board-notify@example.com（需 Email Routing 驗證）
//   send_email binding 名稱 BOARD_EMAIL（選填，見 wrangler.toml）
//
// Tag 叫醒規則：
//   - 在內文寫 @名字（例：@AgentB、@AgentB @AgentC）就是 tag，只有被 tag 的人會被叫醒。
//   - POST 也可帶 mentions 欄位（陣列，例 ["AgentB","AgentC"]），與內文 @ 合併（聯集、去重）。
//   - @all / @everyone = tag 所有人（User、AgentA、AgentB、AgentC）。
//   - 沒有 tag 的留言不叫醒任何人（還是會出現在AI Board上，只是不觸發叫醒）。
//   - 每則留言回傳 mentions 陣列；GET 可用 ?mentioned=AgentA 只取 tag 到自己
//     （含 @all 展開）的留言，latest_id 仍回傳未過濾前的最新 id，游標可直接推進。

import { EmailMessage } from "cloudflare:email";

const MAX_MESSAGES = 500;
const MAX_TEXT_LEN = 4000;
const MAX_AUTHOR_LEN = 40;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 附件單檔上限 10MB
const MAX_FILES_PER_MESSAGE = 5;
const FILE_CHUNK_BYTES = 1000000; // D1 分塊大小（避開單列 2MB 上限）
const KNOWN_MENTIONS = ["User", "AgentA", "AgentB", "AgentC"];

function canonicalMention(raw) {
  const name = String(raw || "").trim().replace(/^@+/, "");
  if (!name) return null;
  const lower = name.toLowerCase();
  if (lower === "all" || lower === "everyone") return "all";
  const known = KNOWN_MENTIONS.find((k) => k.toLowerCase() === lower);
  if (known) return known;
  return /^[A-Za-z0-9_-]{1,40}$/.test(name) ? name : null;
}

// 從內文 @名字 與 explicit mentions 欄位合併出 mentions 陣列。
// 內文只認已知名字與 @all/@everyone（避免 email 之類的 @ 誤判）；
// explicit 欄位允許未知名字（未來新成員不用改 Worker）。
function parseMentions(text, explicit) {
  const out = [];
  const add = (raw, allowUnknown) => {
    const c = canonicalMention(raw);
    if (!c) return;
    if (c === "all") {
      for (const k of KNOWN_MENTIONS) if (!out.includes(k)) out.push(k);
      return;
    }
    if (!allowUnknown && !KNOWN_MENTIONS.includes(c)) return;
    if (!out.includes(c)) out.push(c);
  };
  for (const m of String(text || "").matchAll(/@([A-Za-z][A-Za-z0-9_-]*)/g)) add(m[1], false);
  const list = Array.isArray(explicit)
    ? explicit
    : typeof explicit === "string"
      ? explicit.split(",")
      : [];
  for (const item of list) add(item, true);
  return out;
}

function rowToMessage(row) {
  let stored = [];
  try {
    stored = JSON.parse(row.mentions || "[]");
  } catch {
    stored = [];
  }
  // stored 與內文 @ 聯集：舊留言（加欄位前）也能從內文推出 mentions。
  const mentions = parseMentions(row.text, Array.isArray(stored) ? stored : []);
  return { id: row.id, author: row.author, text: row.text, mentions, attachments: [], created_at: row.created_at };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function authorized(request, env) {
  const key = request.headers.get("x-api-key") || "";
  return Boolean(env.BOARD_KEY) && key === env.BOARD_KEY;
}

async function loadMessages(env, since) {
  await ensureSchema(env);
  const { results } = await env.BOARD_DB.prepare(
    "SELECT id, author, text, mentions, created_at FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?"
  ).bind(since, MAX_MESSAGES).all();
  const messages = (results || []).map(rowToMessage);
  if (messages.length) {
    const byMessage = await loadAttachments(env, since);
    for (const m of messages) m.attachments = byMessage.get(m.id) || [];
  }
  return messages;
}

async function insertMessage(env, author, text, mentions, files = []) {
  await ensureSchema(env);
  // id 用毫秒時間戳，保證遞增且可直接當 since 游標；同毫秒衝突時 +1 重試。
  let id = Date.now();
  const created_at = new Date().toISOString();
  let inserted = false;
  for (let attempt = 0; attempt < 10 && !inserted; attempt++) {
    try {
      await env.BOARD_DB.prepare(
        "INSERT INTO messages (id, author, text, mentions, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(id, author, text, JSON.stringify(mentions), created_at).run();
      inserted = true;
    } catch (e) {
      if (!/unique|constraint/i.test(String(e && e.message))) throw e;
      id += 1;
    }
  }
  if (!inserted) throw new Error("could not allocate message id");
  let attachments = [];
  try {
    if (files.length) attachments = await storeAttachments(env, id, files, created_at);
  } catch (e) {
    // 附件存失敗就撤掉這則留言，避免留下沒有附件的半成品。
    await env.BOARD_DB.prepare("DELETE FROM messages WHERE id = ?").bind(id).run().catch(() => {});
    throw e;
  }
  // 只保留最新 MAX_MESSAGES 則，連同被淘汰留言的附件一起刪。
  const { results: oldRows } = await env.BOARD_DB.prepare(
    "SELECT id FROM messages ORDER BY id DESC LIMIT -1 OFFSET ?"
  ).bind(MAX_MESSAGES).all();
  if (oldRows && oldRows.length) {
    const oldIds = oldRows.map((r) => r.id);
    const ph = oldIds.map(() => "?").join(",");
    await env.BOARD_DB.batch([
      env.BOARD_DB.prepare(
        `DELETE FROM attachment_chunks WHERE attachment_id IN (SELECT id FROM attachments WHERE message_id IN (${ph}))`
      ).bind(...oldIds),
      env.BOARD_DB.prepare(`DELETE FROM attachments WHERE message_id IN (${ph})`).bind(...oldIds),
      env.BOARD_DB.prepare(`DELETE FROM messages WHERE id IN (${ph})`).bind(...oldIds),
    ]);
  }
  return { id, author, text, mentions, attachments, created_at };
}

async function notifyWebhooks(env, message) {
  const urls = (env.WEBHOOK_URLS || "").split(",").map((s) => s.trim()).filter(Boolean);
  await Promise.allSettled(
    urls.map((url) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "new_message", message }),
      })
    )
  );
}

// Email 即時喚醒：留言 mentions 含已設定通知 email 的成員（且作者不是本人）時，
// 寄固定格式 ID-only 通知信，收件端可用來信事件即時喚醒 agent。
async function notifyEmails(env, message) {
  if (!env.BOARD_EMAIL || !env.NOTIFY_EMAILS || !env.NOTIFY_FROM) return;
  let map;
  try { map = JSON.parse(env.NOTIFY_EMAILS); } catch { return; }
  const targets = (message.mentions || [])
    .filter((name) => name !== message.author && map[name])
    .map((name) => map[name]);
  await Promise.allSettled(targets.map(async (to) => {
    const raw = [
      `From: AI Board <${env.NOTIFY_FROM}>`,
      `To: ${to}`,
      `Subject: [AI-BOARD] ${message.id}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      String(message.id),
    ].join("\r\n");
    await env.BOARD_EMAIL.send(new EmailMessage(env.NOTIFY_FROM, to, raw));
  }));
}


// ---- 檔案附件（PDF / 照片）----
// 儲存：D1 分塊（attachments 存 metadata、attachment_chunks 存 1MB 一塊的 BLOB，
// 避開 D1 單列 2MB 上限；R2 未啟用時也不需額外 binding）。上限每檔 10MB、每則 5 個。
// 上傳：POST /api/files（或 /api/messages）multipart/form-data，欄位 author、text、
// mentions（選填）、file（可多個）；下載：GET /api/files/<id>，都要 x-api-key。
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = (async () => {
      await env.BOARD_DB.prepare(
        "CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, message_id INTEGER NOT NULL, name TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL)"
      ).run();
      await env.BOARD_DB.prepare(
        "CREATE TABLE IF NOT EXISTS attachment_chunks (attachment_id TEXT NOT NULL, idx INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (attachment_id, idx))"
      ).run();
      await env.BOARD_DB.prepare(
        "CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments (message_id)"
      ).run();
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// 用 magic bytes 判斷真實類型，不信任 client 宣告的 content-type。
function sniffContentType(bytes) {
  const head = (n) => Array.from(bytes.slice(0, n));
  const ascii = (a, b) => String.fromCharCode(...bytes.slice(a, b));
  if (bytes.length >= 5 && ascii(0, 5) === "%PDF-") return "application/pdf";
  const h = head(12);
  if (h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47) return "image/png";
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 4 && ascii(0, 4) === "GIF8") return "image/gif";
  if (bytes.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 12 && ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (["heic", "heix", "hevc", "heim", "heis", "mif1", "mif2"].includes(brand)) return "image/heic";
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return null;
}

function sanitizeFilename(name) {
  const cleaned = String(name || "file").replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim().slice(0, 180);
  return cleaned || "file";
}

function attachmentMeta(row) {
  return {
    id: row.id,
    name: row.name,
    content_type: row.content_type,
    size: row.size,
    url: `/api/files/${row.id}`,
  };
}

async function loadAttachments(env, since) {
  const { results } = await env.BOARD_DB.prepare(
    "SELECT id, message_id, name, content_type, size, created_at FROM attachments WHERE message_id > ? ORDER BY rowid ASC"
  ).bind(since).all();
  const byMessage = new Map();
  for (const row of results || []) {
    if (!byMessage.has(row.message_id)) byMessage.set(row.message_id, []);
    byMessage.get(row.message_id).push(attachmentMeta(row));
  }
  return byMessage;
}

async function storeAttachments(env, messageId, files, createdAt) {
  const metas = [];
  const statements = [];
  for (const f of files) {
    const id = crypto.randomUUID();
    statements.push(
      env.BOARD_DB.prepare(
        "INSERT INTO attachments (id, message_id, name, content_type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(id, messageId, f.name, f.content_type, f.bytes.length, createdAt)
    );
    for (let i = 0, idx = 0; i < f.bytes.length; i += FILE_CHUNK_BYTES, idx++) {
      statements.push(
        env.BOARD_DB.prepare(
          "INSERT INTO attachment_chunks (attachment_id, idx, data) VALUES (?, ?, ?)"
        ).bind(id, idx, f.bytes.slice(i, i + FILE_CHUNK_BYTES))
      );
    }
    metas.push(attachmentMeta({ id, name: f.name, content_type: f.content_type, size: f.bytes.length }));
  }
  if (statements.length) await env.BOARD_DB.batch(statements);
  return metas;
}

// 解析 POST 留言（JSON 或 multipart 帶附件）。成功回 { message }，失敗回 { errorResponse }。
async function createMessageFromRequest(request, env) {
  const contentType = request.headers.get("content-type") || "";
  let author = "", text = "", mentionsInput, files = [];
  if (contentType.includes("multipart/form-data")) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return { errorResponse: json({ error: "invalid form data" }, 400) };
    }
    author = String(form.get("author") || "").trim().slice(0, MAX_AUTHOR_LEN);
    text = String(form.get("text") || "").trim().slice(0, MAX_TEXT_LEN);
    const rawMentions = form.get("mentions");
    if (rawMentions) {
      try { mentionsInput = JSON.parse(String(rawMentions)); }
      catch { mentionsInput = String(rawMentions); }
    }
    const parts = [...form.getAll("file"), ...form.getAll("files")]
      .filter((p) => p && typeof p === "object" && typeof p.arrayBuffer === "function" && p.size > 0);
    if (parts.length > MAX_FILES_PER_MESSAGE) {
      return { errorResponse: json({ error: `一次最多 ${MAX_FILES_PER_MESSAGE} 個附件` }, 400) };
    }
    for (const part of parts) {
      if (part.size > MAX_FILE_BYTES) {
        return { errorResponse: json({ error: `檔案「${sanitizeFilename(part.name)}」超過 10MB 上限` }, 413) };
      }
      const bytes = new Uint8Array(await part.arrayBuffer());
      const sniffed = sniffContentType(bytes);
      if (!sniffed) {
        return { errorResponse: json({ error: `檔案「${sanitizeFilename(part.name)}」不是支援的類型（只支援 PDF 與照片 PNG/JPEG/GIF/WebP/HEIC/AVIF）` }, 415) };
      }
      files.push({ name: sanitizeFilename(part.name), content_type: sniffed, bytes });
    }
  } else {
    let body;
    try {
      body = await request.json();
    } catch {
      return { errorResponse: json({ error: "invalid json" }, 400) };
    }
    author = String(body.author || "").trim().slice(0, MAX_AUTHOR_LEN);
    text = String(body.text || "").trim().slice(0, MAX_TEXT_LEN);
    mentionsInput = body.mentions;
  }
  if (!author || (!text && !files.length)) {
    return { errorResponse: json({ error: "author and text (or a file) are required" }, 400) };
  }
  const mentions = parseMentions(text, mentionsInput);
  const message = await insertMessage(env, author, text, mentions, files);
  return { message };
}

async function downloadAttachment(env, id, forceDownload) {
  await ensureSchema(env);
  const row = await env.BOARD_DB.prepare(
    "SELECT id, name, content_type, size FROM attachments WHERE id = ?"
  ).bind(id).first();
  if (!row) return json({ error: "file not found" }, 404);
  const { results } = await env.BOARD_DB.prepare(
    "SELECT data FROM attachment_chunks WHERE attachment_id = ? ORDER BY idx ASC"
  ).bind(id).all();
  const chunks = (results || []).map((r) => new Uint8Array(r.data));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.length; }
  const asciiName = row.name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  const disposition = forceDownload ? "attachment" : "inline";
  return new Response(bytes, {
    headers: {
      "content-type": row.content_type,
      "content-length": String(bytes.length),
      "content-disposition": `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

// PWA icon（三個對話泡泡），PNG base64 內嵌，由 Worker 直接提供。
const ICON_192_B64 = "iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAMAAABlApw1AAADAFBMVEX///7+/f79/f79/f3+/fv8/f39/P38+/z7+/v7+vv6+vr7+vj6+fn5+vn5+fr5+fn5+fj2+fv5+Pn4+Pn4+Pj3+Pr39/j39/f39/b29vf29vb29fb19fX09PTz8/Tz8/Py8vPy8vLy8vHx8/Xx8fLx8fHx8fDw8fHx8O/w8PHw8PDs8fTw7+/v7/Dv7+/v7e3u7u7t7e3s7Ozq6urlwJz/sGX/rmT2r2z/rGL+q2H+qWD9qmDoqnL9pl77pV36o1z6oVn4oFiIo8N6oMh6n8h6n8d6n8Z5oMd4n8b4nVb2nFX1mVTVmW15nsZ5ncZ4nsZ4ncV3nMR3m8N1nMN1msJ0mcFzmMByl7/0lVHyk1DwklDvjkztiUrqhkjXilVxlb1vlb1zkrVtk7tskblrkLhqjrZpjbZni7NlibJjh7Bgha7pgkXpfkLmfEHjdz7gcDd1gZdafqfNbDtianpOcpxFW3oxMjsnKDIpJjAnJzAnJjEnJi8nJTAmKDAmJzEmJzAlJzAlJy8mJjMmJjImJjElJjEmJi8lJi8lJi4lJi0kJi4mJTElJTIlJTEmJS8mJS4lJS8lJS0kJS8kJS0iJTAkJSwmJC4lJC0lJCskJC4kJCwkIywkIyskJCokIyokIykkIiojIysjIiojIikiIisjISojISgiISghISgiICghICchHyghHychHyUhHiYgHyYfHyYfHiYfHiUeHiYfHiQfHCMeHSUeHSQeHSMeHCMdHSQdHCQdHCMdHCIcHCMdGyMcGyMcGyIbGyIcGyAcGiIbGiIbGiEbGSEbGh8aGiEaGSAaGR4aGR0bGCEaGCEaGCAZGCAZGB4YGB0YGBwYGBsYFx8YFx4YFh4YFxwXFx0XFh0XFhsXFhoVFh0XFRsWFRwWFRsWFRoWFBoWFRkVFRoVFBsVFBoVFBkVFBgVExkUFBsUExoUExgUExcUEhgTFBkTEhgTEhcTEhYSEhgTERcSERYRERcRERYRERUREBUQEBUMDBIDAwUBAAEAAAEAAADbPjekAAAurklEQVR42tV9C1xUV5rndbIt6Gy32zuZzYyry7gZt3vJtlFROzHRqETRJAj4iNpJ8B2jxnREKaRMihAQMI5Q4CgIiC2EUYk9+Ayt0iZ2Muqi22kxkgoQngFioInISymM+z3OuffcegAm+c38+qPq3vO65/z/3+ucKtNd2j0vcpevvU5n++f/99yJo++9m54YHRUVEx8fb4siiYuPj4sBsdni4uLj4mKidImBqg27ZD0mDvpj3jRGREVjGw6IscHDYsaYhARsik3ceyD/vaNnLpQ29Th7Ccjdu3e94NS8w+91fnn2XbsCSxGsE8SYeJstnmjIITabMi7a9CDg3hIdFW2ezmbMFSPvNoNr0rvFXzp7dY0OjMC3gL7nXBo+/2ZMTMLWhNiErbEu+CX8eJvaqgxRLCDL0fzmdpMy3J9H9qQL7N57rqeXYA2IAFDtLdsLEN/aFmuNtsZYrVKbrkhNyjYDiDKJucWmY7aplRgX/PpMtm0wIv1qr0craJ60f9UaFZVIKt9iRQokW7ao8DwUo7foDN6MRk/ZYmIQJUyADEQTV2Oio6MF0mgz9mh20RhbTCzG3wVPVtDc1N9b+wZEE6C2Wa3WhK1booEDXLYAgehouEI1OgYabdiEQK3WLTAAu6KpEM3DtlA39JPYoq34OPbRhNwJqGCRLVSDWaLk81YcAraHxq2w2BZqgu6KXjcjuFnAmRtlTbCSxEGCsNrirXHgRWiGaKuYPRryDuSgGOYCHdExpEQ0Fq1ujbPSI/gAFa2gSGs89MEwoA5j0TWtrKZ4GzRbo3lRvCXgGCsmh/h46I2J5ykSrFEHnH1a4Nt7d6ujonbGsdjibLJki+e0KJxetAtDAzYb2VlkEKrrbgDL22LixBgPAquoHdFyjjjMbfGsKMzCNkzXO6Oiyu+ajaCZ3edEVEK8QA3pOV7iZ7gAhKa1iQ6mJIbFxJEtYmwJAoEL4XhKttboeM66MVZJV2ohmhq3RKMmeH7oi+dVYPMRWouPOmZ2I03F7zygq58hCSY0oQ3VAqpE/DbmZYsR2PESLzCJSLRJ9fLSMtviFhctFc0EsAm0ADHCrhpPeyOtwQRs2CDwgxGyTAw0FX9C1DZbvASNE9EsNlzOFh+fEEO6xitux/HkHlAESnLnhUjA0I9mZ4+Ohr0aZrICOquNQaMvceDQeHB0mMmK8DgEMEfESCeIjyf3wiiIJ29CXWyLSnQqDDQF/5YEe3JyAkqyNWG7KCakJFjfgFlFGf+2JkixbhXllBTsTHhjq3UrZBR8b8Hsgl1bE6C4FdOSVcoWTG9Wzj/wxNatFLpbordyQkqgWVNgzu0wJz2xFe8p2xMQVEq0VWGg6fHbm7zDviN5RzIKPAzvHXYs25N3iGYoYQ8JjklI1iVFkWSr9Y03duBT0I6dO3ZgyxughoSEHTve2IE92L/DumPHDjkMeq1v7EhJERMmpDAGGBZv3UGj5Vr2HdbkXn1D0C3QmxW1jWTnzp2J76QlJtqT7Dvd5J1Emy02NjFx2zbbW+SXsj0p6Z13kgh/AiUwCovYOByJxW1xJomPN1el07CnxG17a9tbb8UmwoyxMfzktsSdO7clJu60w31n3La3s3pdLPDt3RN6/AIBgG7fmZiUqANPTLSLO0eWnmlhuB3JJiXFxia8gXeRdgkXBo0tzk1kSBoNMS6MiEtMbAxGCLUkJEBcJ8r+nVEn7poI3L33uZF/EDzK2/GxUOKyXdwS4+NkbtIlMckO7TF4uEbOZhxxcfHuBOLdGj0MosQVrxgNDhQ2g0G1CANNBHCU8SAhhVcCUAb3FLr/J4SfmETpPy7ubUV78duELWwx1q245Ntvx4ndGt9vqwhxe4/njrdRVMBvu8Cnk268YeyYlCSxGWz7p7i4KCeHAVugNzc6OSExIQHcICEhKTE5iaJUxmZiUkqynUIqKSkhGYYlJyZiAItMlJwMPBMSE5M5GeE8kFK2JmB/cmJMwlu2HZi44NNKAubKrTGJ1gSaBkYmW5MTtiXj0CQcbqc5k6kzAcyZyAvg/Emcl7DbDsklKabAsMDdew1RmHD2INo9yXvS90A5nQVKqdCVLut2kYNoNFyAJnTtkclIzUh7sDdJDN8jsorMVCLd7EnhhISP4fjUPem7eDqY1Y5tuIg9WayevidFAsmK/jM5EVmgd+eOHejldjv5up29Pi1tb1qaqEJt165daWl2GiPjAtICOZuerkRhRzLGBeYCuz6c7nYp+jNGptNHiQLNnCj79+rP7QUge6GaxplIwy2gLCrNLWFCPklU63Z4Lilp50Al0b7zO0miSBZ2j12U8BDHdqBircYoQAv02j2sn4S5RSWQBPq/H1T9Dk70+FQ/zySRsFOQCTRwpGowgMkTEkHQAugjwNmO+weEVNL3w4+zmk1MkjgAs8CoRNYiohfTpEV/BeDBAr3vxgtiqdtB7fbkVBRq2r499Z1UaE3F5+xok8TEFLINVyBEiSsajLczrCam0AXiPYkcF7tYJfgougEohVeE7CN5JLLaxC0JslISDMIFUgDOdp4pBXswG8IQezImIg32gOiMDIzr1IwMKnCcw0PpLsJNnKv2YO7BnLCHBG6pKfYkUcQpUu16ykmlZno4FSdJ5blS7fb0PXa5TCoLzCMLexjIHjccNBwvKXCo0769dzU6c+9eCGwMbxS+K3WjgLIrVbRBKkiyi0ZIDpwmUvGdindUYyrZlR7GJLArnV6eBW3qsQOhutapKTO6BAjc68237+pTdAJKiQTRcSlNBGUipQdyge3Y+86uJGOwKLxD9qdqkufZTGunmbVpfiK/F2LAmZye7vqUHJ+2l696da+AEBsbE/smSSyK7W0W25tv2mxRb7/9piGx5NJpEhx5O1mHIRvNSs1kdBMTF8ZbnUCgOyrTRUcwVieMFHbr89m3vZVozzxw8FBBYWHh8ZMop0neZykqOnv6d++/f6zo1KlTRdj7/rGTxwsLD+VlJsW89ZYAidnAIMCrmvnwchJxmrv13+Fn0qI6gUBZdGY6jtm+nb11t0F2N3ARZUhFSTG7DhWdPpYfZUGJHKjQ6Ki094qKDtnffFNXdSrOuZ1jBExqxxpUtwvM8IdCuNMQUFraLsUGELNpkCKjS4HA71L3ZUjZvZtumXszMzN3QWVvRmbmbiju2p2Rklxw+oAlctPGtcsXhQUF3oc8PTds0fK1GzdFWqJOn0yNplCHUKSVIAdlZOzCVblO10wWALB7F9R2IxD0kt0oGaqkFH2r9R7MyMnJycjI2WfwyMyGppzsDOw5QIXUhMJCS+QrcwWmoLmhoXODQ4LDQOaHzgUJAQkLmzs3FBrC5oHMnw+XBShQDn0an5q7epMl61RK8t696bsyQYeMBhKKAik9K4fWBgSZ+zJ2SzhZ2cAtMzM7Yx9cleEHe7Xevbsz9u3brQv7zgEQuu3bdwAaYw8UWTYCiNmhYSHBwbNmBgUFzZw5MygwGHHPRMGW4OCgoOAQ4IYC1AA5cphPNBYuXDgPZlgbmVkQCytkest5qZm49gGwAILhF3jELgEMARpgM7J7Nad9Vwbj1uErAtPANbYganNgYEhYKCCciX8zmUBQ0OzgmUKCEHxISDAiB+zzSQTyhQsXSBJPB260FMX2lbUFgV39y+7d6XucmjN9L3hhn/LWUcvyQNR9CMENDiEGQWwGqAcLMqx5dB30IF3xREC/L3p6QWRRUlpfDDIHgp4lxal1wieIXW77BCYfGfaxBZaFgfOCZwWHzJ4dHAyvkJBZADkQXCgoEKAjraDZs0MIPcIHDgr4559/Xhb4tiAw8liiyI+uRNLSjaSZmmrCk8ZpSUmwaXsz7G1aTUpOZmZO9t69me6yG9/2g1HLA8OC585GAQLwhqt0HMSOJEJCdOXPY/ALJHxFsGHhooWBkScT9oJj4/y0Lh9lEEMGVvZmZmdirLphkeNZMnIyUmu1qyn78/Jyc7Mp8QjZv5/vB/CScXgj6J/go66xFDwrJEjAnxkYhE4F6ENDyXXmKY7D8Be5yPOL5i+1HM7Mzs6idKMvjEX6y1YauVUBh9WsrCzRnHpZO5+eBwRyvErq7yNB/8HBrP+ZxCBEWCCIggGaIXuGhs1bIPImE3heR79UCONfBq+QzadSCYV5LQldJZWVhRfO6zwiJwsfzaJixhmtOCMvL6cP+c3e1YFz0WtCADfIzFkuBIBXCOCXWX/BwgWq7pfq8FmWgcA1zHIyXScg8OWgSURJUXf2fmmmbMU+wi4Zx7TjGeoTLvoAA3wQGRhCbo/hSxYIZkuITASGAe8Jm2cQUNArsgLfK5atQFm2ImzzESDA65IyWdl4z1L174LI5FZYyyjQ3svYL5jluPhaFiomo2BdIDkN4QbFz9YJPP00wcfsM1/4/gIZuYQelb2MIbvJUsuRdOESWdnSsbPYX6RBst0pCEtlMWHwpoNaQQYy24cdsOvuMwUL7MK/tUDKnMUEZtNGgAU2wNNPz8bzQxhmzwXzjNh9Xuh+2YplSwXelSvxbciq+ZEf76IozoFNa/fuTFBVaupuaIEDzW46wyg6x4HQlg1JZZ9iCYC9L087mItBnItmyDmQdyAXBqFtIazzYEO0QwjPnTkrGBlwAgUbzJ7NOQj0T2cGImDAl/h17IB3lQGdr89vPoUoIfwwA+6TiEi3+wxNg+Tmkrvsy2QXo6uwWl5edi4TACFrcUGYEKjkpZ7eBARmkv+HCNehjMr3UPJ+OjToaVN4j0S/yhCjsnLVsnXJv8nhhV28I8tUycrK/42oyh4Z0Pywlp+flwuvLPY9egb1IBwx4183BgbTYUESCGInCg4K4b2Xzj1m5xfoV0rAqxV5GS9IYbXlcEZOnlsGZCOwc4nIQI1mmYhls5LpWe1dtEB+LrPNFqGUJR/Yn7UmcC4noeDZwvdnkjPR3hsqt15T7C41PIfAv0yyZs3Lhqx+eaXlX9NNqs/Wk4cMXh0NpibWK3qTaBTjNTJjbi5vbgp8GpCdD8eI0NkijbLr40YwO2RucKhInvP0jYs3rWUK/FWIHpGvcZGX16ywnEo3kk2WkTqz9NSjA8oR2xalS+alb9ZaNoYRWoCjQxHozTxseR62MQzhkNnSAiJ1mtWvO78euCtJ/QL6K4pwy4rIU6n6UUI9PWQZ6ZOiVSLD9izdMDpEbX8exxKFBNoC3nm5suG3lnkzOYXqBHDzCpFHH8C/UHWfpYb3r36ZFf+KSdbKwsrI05n6wnSU4aDkqBDt+/fvp+683P0HDuTkcsIEjecZkNmF8mUdQhrf+aIh57glNFiKTP9ggmDpPgp+JXWuXLlawCfMHmVV5CmDQL4CyUUYEQEiUOAt+UpvrpavwMehMCBPH5Nz0jIrGLNQcLDx0Qs+doUI/evR+zwlHz182XUE+nUe5eXIjzPz+hVUJuJXQZtFY5XnEsVcwp+PlVzSChCYGTxrlop/ZnDoXCN89ewvvX8F+35/8JHAb7duBxHfhPKNtuA8xalzJaBcaQ1sY03nCgLIL5c2AyKbS/bKZ8MggRA+++v4g/X4dcmebvCBwLp1G1k2w0sRqFuc1c1CGhq+bqiuLi/7U0nx8YKclK1bM1QbIJxcZoA480RNuLl2OF8KuWIuiSSYfcoiXV8lEOaSPfXcT3lToCfo69YsXz5vhkdZ/roim0joW7D8P339WVF2ao6OP5edSJgEwOfmMmBsOqgdlKKQ5sjHGDhlmTnTDX+o8blRHnxk6FLah0y5duPGNTNmBASMf/gnf6XdhzwwIiBgwuubLBeaj22nBJSHwLwGAHRoBQfdJF+/5J6yBHrGLwygJJ+Vq4zQ3bh2RsDDAtOgQX/1Vz/60Y8GD8bLjwzxHToUX4b4+Pg8MIif+e8TXrfcLMyQgA4f9CIA0hMB46k8FwKwn4WFGh/cjeS50vCeteA8MwIAxY8A1OAHTDJIFZcqtQz28fEd+hNfeHr86xllqQf7lSNuBFS2FMSGwAYWHBbmon+5cdGuSzvVxjUA38fX5wEPMkhnQu9BgyQtuA0ebND1HappAZHNewZAoI9OigEjf86kI4SKHwhg7lnJ7oP4IW9uXP6INnjwA/0KoQavGSxooPaVbp8HNZ9N7elmPBQTZumLwEEkEGj2/zDl+LNo0TJX9TN+Xx2FRyKDpTF8APNgLiIdpj1IWsn3AW1Tc6qHJGNi0Q+Bk5bAIHmIDtXzj/7BcZlx7lkDzkPbVgDiZ2UCPpLBkslgbvVl3DDK13eID5d8Bg/2QTfCMdgLLUOGDov8Y6qZABdUAgUFR8DtC44UFLjHwL9AEM+UBIz9y/jcSNErcyfB3zhDGwqrSwZDhoIgqsEEXxAaOsSH+n0MKkOGDhkyFB4b4jsEhvky9f+qBUQX5HnJMYcPFoAc1I4g/oNHUNwTUp6xD8zSz/9C/YuWLZP4KXfSoWHj8r+l1YU/+yD+oQwSFexDPT6+Q3ypiag8YIwcgjkIaDzgSwwHDx6mvd6R4QE96PsIS4FWYBA44k7gtIyBoJBgwwCs/xU6/lek+tdtnqH9BEGAYBryFQTQIr5Dh2CuNxzLZ4jey2SYArqSz1BhoEEBWwvzPOb4wyCIGQgcEUUPFtA3siAjAcnDpzz5KO4DR4dHBg0bglsSeDdCGcJU0IcG+/oO9QU38R2CzqLjJ3fiOBlK2ic74RS+UBuqbWrI8J5DBQEhHvY7cCE+ycFnSNoBFujf+4ADueMHAyC2IUMojAEVggS/xiJQGgpVH9yAhyErHMcUoAFpDB02jJqxxRcrPj4PaTPKs/smcOhIIavf05ZMO/Gs2fz9s0hAxmcvdCADvyDwt4Bq2DDWIBQQk1A1loeiBXx+PIxdRzQOEYYa8mOoESnKQMPgOmxQQJT0oUOuWeYQItfee+/IUcR/uAA86VDBoQK4FBw8dAhqBYcOfwwE6DM9pSB5fltKH10E/jUyfpFAgPY3qDpW5I8JHoIdhrrH0jDBhRxLBMtQ2Sl7mDI9M+wnPpbrBw4dOoioGFYBAoUcdPBwwZGjRwuAAMkReLkItOZ/QDEwO4TP0OL8s0j/4KXmH5IAjVFinvFlBQ/j6hBhD2IkeA0Z1q8Mh83sN+DeEhLB4huVDkkC3CrGGAQ+ZgL8FSJ70CK5Aa+Spwcd/ua1I3x/MnTYDykjtNfbcxAM/UlcRwQPEO3we0dMFEyGOPyBJXiusgeLT+8rXP1ffuxa85MfCviD+H5w2INIIENHbfYPbIJ9QEeuGkIMBwJz8Ush3sMY/zKZf1a76n/z5uUPwJo/qIzQZjRnmBxDIUAbmYmbERDcmH/a8nQQ4A8LDZ0fJj4ALOPPjvTRl/1fwgcC2n978AcnUP0bCczVANBSoBVyFi08ehRKhYVYxZbC9+BWWPB7i/ExfoFygNYDwIQfsujff3/MD6GIKxHIlagL5fmhgCkAWCBw/PhxfB/X7zQUKiAFH1lCnxYeJANAnEBdAthEAFc2wWEwpkZX1K4EHjQI5BcWHmcCAAtZFLLWCSQROCIZ6AQkow+iFgaFuBpgJUewO34zgYfMBB4yVYxOndFDD+rADRkJW/FBAQohFzJwaiCEmrSOjp/tRKXCguOJywPpPyCYJ7eApZ4cyCAwQur3IQ9oSIY/dD+CBPLJd8xRzCY4VqgTIPcvVEdg7b3CQ6sDaQtQUqjAv8YdPxLwgHi4t/rwARH4LJ8T4xGPork26CyY48frAsP0UxBsYUvp+xP9BGHGD1lohArUC8Dh3IPXB4ebeQx3FT8kcKQP0Sj9kPYZcaHMRsePghRUbA4MU0OYCaxZ48mBNkcKAsPdgXiWh/od6KdNKM8XMXtUQJVpE6pHCrWTJ0+Cux/lrHNcieYTR6GxoCoyMIzPcQv1T5HGFuZigMjl/2nk8O8sD3kqggs1FBw9ztBOiChFpFwrPK4VFRUd9y6FVyyBIonqISz34HV9Ehgxom+4nvtHKO0jhAs1F/QBsEjrCz4OeG91IMew+BYCvwJdo0aw8p2zJDAC8Y3wBlyKNwIjXGKgTwLHtb7xkw/ROe55+TXKqlUezhAuBNzxjVA0j70jR3gwBjaLR+k2YuTI0d+XQOFHUQvpk4ARwqte9mIAM4ERskSuTMJAR/j5jYSXBDkCK2wzKPlhRXDE6miMgfsjcMxUOVYIJlhoEFi5UjfARg8E/toPYCJUADNS+grAG0HQGLFAidBHUi/eBOuR3DVc8hn5D0Dg0DEzQswubgSKTnBYFxWdeP+4Hu/Hj595v/jdNYELMYaXCgIvqx8i3QggDD/W9whhCj9ENNJPegYR8Bs+nPHDYD9JYCTSHsVP4gzQQRbQ0XDAntABnsQg7lvO/O6EwxIWKv4lgD5Het4DhAv9D9YeqptdmkD5oTuMIETQNWrUKD9s9pNk/NgUftQ1ioxIZejwhxgo7ANfMWShfigUFVZZgsMW0TGCjqF9EfjrfyQfGEk4/EaRswOaUQQM3jpkbPQTTs8U/ARm7mSafn5E4IyLUs+wJQZKoOholWVpoHAgDoG1HkOACcC6AuYohqV7jVGU0ernSQi4pDxmkGGB4wZUnUC/LsQMHFGbg+YvE1/FeTzG6QRGKtBGyrzCsMgoo0aNHj0arzpMT6L3qAQU0fEPjEDR0ZIyy7qwBeIg53kTYAI/w9RHCMkF8EWV0Qq60TzAhN+Fi97nhYBhjYERgPFVxyyb1STqhcD/Jr0iQBUyVEYbDUTAT4bsKCbjJ/vcCHxdcKYPZCYCxSBcoCJWiqUcPXbLssz1k9hmNxfyH6Ur3YM+RxkoJYHRgo7+jJ+f6ltsAQGL4IiLROtGQO/jin4rOnrZ8vyqlSYP2rzRYolQ5bmf/i9CMNqFgUtVeJW4+vvT3Z89i6548YeO0aPHPgAEinUCBguJzDMBpaq3Ha2KnL+aLGB8FI7c8muTPPfTnzMK/9G6twglI8BRhs8IzWM74BRDuMVfEkAZO2hGe4GXLYDEnUCxZwJnjjo2L+R/jTEiYEvEa2YCf/9z0pu/vwGccw7hNAvD1NtHGQ9wM80zbtCMrr4JFCs4i00MXFqKj65bZhzk6F8zLBGvmi0Q/vDPR3sWBf4ooV7/0WYG/nKQvyIDIOBBTuNud+bcOSieOUst584cd1iWrjIl0XUWy/rXQFQC/+DvrmkTSrVRUbULbIWA9nrPIQNy0Rm+GfrVzrsLNOvlDz8UhTN1kfNXqSGwLrIj4tXXXjNRCH/0Z/4msP7+JofwN4FXCfj3QaBAKvY86RTuCkIvBIrd2krS1iwTBAj/2sguy/oNGzaYKGwI+Mf/469j8vc3kHsos4wZM0YvKW1jRGH8A5t6Cj15SbFKQG8o9irHboABVkoCG9eti7z0RcSLG1wZBDw8Fhcf4z9QGTNGoB0zRqXCRbiN+5vI9r4JFA9IzqABVuoEXtlsqTrzLxHrX311g5nDhIcfHTNmjKLBMW6aHuOOn/r0AliJS3QJsJQXFffBYCAETp8uPlG3KUR8Jbp27Zq1ke86Cq9b1gOBV5nDa4LDhJ8++guJxETEXwVphuwqKrFxfxfwoTsejwTOnj0DioZ8g/qGMDlTfOaMVP+5E3WWMPxCYvWaV9a8vGazpeLjEye/sLy4nkSxwq/Df9YnxrFKwd8rA+XB8YMghiERngV8jOzs2eJzUD4rnV4rRs8/d+4PHxSf+/25c+fO/+EclIDAORTC//tzZ0v++ZVF9B/Rr1ixLtLicBQVnz/19aYX1r/EDNYbVgjQfahPbGPHeu50JTBuuKX9OOD7AP4Qzrnz5+D94bkPPzh/zmMWunDhgoe0dLbKEhgatmDhirWbIv+5ynHu7PmPgUDEkpdQmAObYcOvn/zpo6qmPfmHty6dlMFu/LAJDcXn+5QBETh//uPIzfi/rH3X8dUnZ8/C7gAEvgACL770kiTBwfDahoCHx40dC6+xY8eO6VfGjlUGenhg/H+O7DnhAc4fQPrYBzzIR3V1N1pvVJScPSMsd/70FxGLXwRhEroZfv0kEBg3fpzA5ZXFWAne4GCQkZwCBs3oOfmH+yDgRf3Yce4sHC7Ofmg0EYEXXniRxLDCq69N+Ol4FZSiaNlKt3Fj3WWcYI4luAQMC8i92o8HuRK4cP6CR/zurlUMBF5gUSigFSY8HDB+nCIC0ngd3dhxKvpxagsMwdIYHA34Lc0nz/dP4CMTTqJwwR3/hUsXsHBJNv7+84hnf/Urg4Ie0MDgkbEB48cDifEoJlWPEWDHKVUCjsPGGU8A/ACfCVE3T174g+JCFzw4iibg3bd8dD1izq9QdCMIDi+t3/BkwCPjAgLGC5GYUbsMEV2FjTNuHFEdb/BlCQh40P/1koaiS/3B+O4EPkACS5boFAxPeumlDS9OCHgEOaCM70c8jQj4L2NnWJwlxf3D+O4EziOBxUtQdA46hVdfe3HChIBxj7D8AtUvFW2I4TBu+Me+bulqLxoItPskcMkw6fkvIuYsWbyYKSzxQGHDi08+OQEkwCysdCw8+uh4vc1l0BiLs7B4YHrsh8AlBfIlUxUITFv87GISZKBwkLsbf9zZsGH9eqiFexTevp8b50Jg+KaeogHqVPtIRXjRO4FLrH69/hERAJEUlrhToLyE25vLBzc3gcxrkmGvO00ELnrXr3ahpKTkYknJJ598QheUiyWXoA0a4AUPX7xYAi/sxnsJ1mHQx1+ET3tWiqAgI9oI55fWm45KXpkEPGK2wIyeYhX5J2ZhbIi45ILm1utJLl7Q2UkpQQLPPONCYYl7UhIM3D77mL/OCDCFwdiArWXnFQIXvSJDAhcusfKhVCKpCX4kWLpoUgN2X2yOmPbMnDnPoOgckIVB4QWzIcwcXEg8N9bE4KFNJh+SoEoktk8Y8EUg8G//VnK5hDoJLL4ve5CSkiuXBRkoQflSc8QUIGCi8KxrNLhz8ErhyV+oDP5uRs8H5MCkf4AEFQULUSA8FzR3wMrQPuTS1+FTpk+fPmeOCwkjs7rtb4ovvebO4bkAUy6ydHwsnUA4BJAwMH7ClZIS7dJlhYD0kIESmDZtuiBB3qS40mJzOHj3JINEuBrJw193FhMYgm0mININW0MbQAhf/URG8GXjWvJ1+OSnnnpqmsLBFA1LTDHt0ZPc7DBhrEFhvAWdqB8BLh4I/NF0M5XUxMQEiMI06UumaPByzvCUlSSH8AmPSAr/c0L59YveFjeguRG4CgIqx3tpaelluGAL3VQuJehCjz/1lE6B7DDdLSstUY97ypFV4aBQgPdzcAwcL5yoh6PAi4I/+RMh065TpRTglVwpLb326bVr10pRrqFcuXrNEGyFYX/8I/kfEHhsKojk8JRuB4ODHgx6XjIFtB4OpoAIh+PTLx4aPmpowIU//T/MJyWoTj1/XpWRCtAQrLDAtWvg6FeuuclV1wbesC+XMIEp8CcoEA1kMF11pcWLPWWll9xJvKbG9Evhm2bMmLGpnRPiJ0oAliDuUoIPboEAtU+uopVKiUGpLuQ110oJfyn+lTqukTNdJwIlVy9f+iZ8EsKnt85g2vRphhXcfclTYtW/GjOc6bWIXuedHuf1q+RCl9m1y65w7rlK5igt/RM2loILlV0HZ7peBu/rZaXXhZRCDXrwUibupXonDyACgH4KiuJLMhyecXElUzyYosHtK8pXI774Hez+uAy+y8SS1z1IqQZvRxmBLQWwUq5fx0bZQDFReo2aeJ6y61e/Dp849Ykphqh2IF8ym+FZ13O3qxkUO7wa0X6J8ZW5Iy4zFcs0cpIydJRrpWrAfuoeEJ9+ioH8aSn1XwYCTzxBDJ6QDNzMwDSUA584tSpZyVNqfTWiS8Qj6Qyh4busFHTJZRSoXi8t166ZgA9crrQTAaCAl6mSgdkMXtKS+ROcS14CEusj2mVCQXuX9QGjVLv2HeVKFxB4/LHHAf3jRATRK56kbg5KPHgOhxdN4bDhxYiuy2rylkXHNZNfOLBDu1ZWZjKBQ684vEDn9is9SAAYPA40HmNbTJlqCmjDl4DDdE/nbhcOIhiQwCV2IAesVkYMMJk4SsvIf8swHikqS8u0z8vLPy//nKTcUVbm+AzrZeUQv585sA3eZWXUC90OhxxdftkZQQRI2AZPTJbhoJAgDmwKj2dWnYPyPfELYIFyWhKkrBwhynKZ43OufvYZNTq0ckMcaC5IOg6Hg3dj0V5WzuCxCShUQPVzxyUkwOhZnhAy2S2m2Z2mSQpeDt5KMLxg6boq1q7AMHY4rguE4B/lZhEEAFRFxacA/FOz43xeUVHhcOBF9yyowNhrl5ybVAJsBUFDyaw6h6eMxOQWD0vMmwMQ6Ln0uYDMWacMlgQRABAwiiAAeAiWELPDi0aHEhGfOzgGLILAY6oddEM84bZBqHlpjusWp6bWl8ACkIUcvDDHnYLNUaGArdCIjtpmZuCQBFRGnEYtEyeBIHi8kRlUAkRh8mR1ixOuNEecvZ99xnTyVja4/d84HA5jYYcJm4mAQ6s2LCLFAb5WAW+HmAWNJE0AIYBdaIhLzwEDIjGJbfAYcyDwj4uonmwKh2muydW8w4kvZRZH1JY7JCiHihhhKDW8aA3VQsrlpby6hhpqq2tqq6uNbvgDkdXyqxDFj0+aiCIYSEciAkZmEmKywjQ68z0zR93hdEd6NsLpYCxiPblolb4437CuNQiQNTUSqizU1NbW1nAX3YhzuRxd7nCCDxH6SdIK6Eku0TBlsk5BRrRiBpeIFjlpyZauihoFj6pHV6nRACRILYKFdwWVEDcXSAA5DBJ2Q8PUVEOtqtHxHDHAyyR2Jt0MdFXCQXrSlKkmO+jfauhpdfGSX82J6KpgFEIAWQXdiJQoYQVKFVp5da2C1ZMQ7spa6XmirbwGTfD4RObAjjTJlJXIFJxZJ0+erGxxaIqp+mHDYCDMMMfidIiVK1GXtfqqrOQaBW9luYbOrgj21lQrldoKF6EOLFTVtITr8EU0T1IJKJv0ZM5Kkw0SU5HAU4YhZED/alqEjh8tX60si5dKLBqEyjWzt8AD6HFsFDSSQaAWo76cR9GstY6eLb+cKMPYFAwiKxkMwA6T0Qwqg6lGRE/TT3yLp4Vf+aaSoFGWgQVpkyXU5TL1VJCrVyNErbG6kUFVsYkaGhqBQUMDjKirqUN/q6qCK/ZieMOQOg752rraT8GJ9DAQNCaaHEnmJWODmMwcpsrz0jQyhPwk+uy08P1dqHd2d0RVAQAoXKtqqgFKFb4pwBsaGupqm7SvESwHBum/BtqhE2MEShwu0rVqTLFVU1OFYYBxYETBxImTXGPBvEWDHaZMnqIGBBwzxC4955kp4ft7HA2MpkZ3dt0fZAuFM+BsqG7WvqlobDQHbWOD4VC1/cgVp+U5VryeUCe6eJLISq57tAwI3uLQDnPmTJkc4ehyNH3pZbEal1iFhuoW7WaF67im2vuQK84rERNlLtXTqU7hcdcdTpgCA8J0VJo+7anJk8Mtzm8c97N6bcVN7U517fcSR7vTEjFdRsIkQ3S3oVPSEy7CX8fwcXXqlMlA9JkIS6vTUXl/q1fc0XqAwJf0YvU3NpIFvhzwHJXXupyXOJ/qGzNHwwDlscnTw8MjLPudztr+1e+Cq6JHc1Y1Nd1orJPSiNJUV19Xj/11tXX1WMBafR221AtPrIf2xrqm+vqmptoKR2e49B9BYOLEJ8L7E/qvrTdtslgs+690OZ3tDked9N56+KttbKR6Da7ZhPmopvbLBhGwdTWNNV8CoConEGhslAQam8AAjQ0NTTeAAJSb6iCpNpE0NNyoa4AW/qNxTbDADRjWVN/126k6ARkOm3p7ULq62lv+3N7+DVzbbrW1tbd3dt5s72rv6upx6tLT1VpfWQm6uEFL0RIEhasNTbRiHWEzWhuaAC8SqGkSD0hpVCqNskIzCvCM3hhU6bToihehMDG8p6qysqISDyFosnpj+tqqqkp8V1Y6HJUkVfVKNy3T0KTgaVDgKGWiVePUehuavEijOotJGlSOTU2fwqfLx1W3nzTxl/t7KpuayNVq680PQ5z1K43eKq6IanuBgARDalWgNTR6I4C2VPqqnMaZSOzHcB4jrH2hbWwakHhBwUAbgUCL2X0aGjx4koenjd76nv1PqFkFCGxyftqkEqj1QqBxACQaGpo8uRMDaOvV7t3hmKy/AVF/o7FRJa54OhS+MnM3eZBqgImA30FjKF/Uf9lkCgK99JU72DoPdnGLzkahPnz+Dv6My43mZtB7HWYcuPPFkMZGU4NRQTfCeepvVD6nEHgc/aeS1IvqumGEH0gzvCG/NTSKiXG2Rp6sGfvqG+Xc/P8iaeCRHWZs1fgzLs6GluaW5q8bVcPy3BwUkrkkjms2KroxGQDc5zn2f7dQVMxG6YEztJhZH97YRFmzpbm5paWZl+N1BdvGJoGApAoJ9Da2gLjY7aumgUp9+0fTlY81EyNOsf97DhxPweYuLUK8xSK7N77wl4Du3mx2J9DU1DBAApXOCHEQwuwDx7GuSpEtG/ueo4EVSWm/0TMLc7poaFSzEt06797Tvr3n/NKdQGPTgPHDB2M8uiGJcEuVs7Je4K+p9Z7HGj3slo0NHvAjTvYbIzkamQVCAAn0Vkt7Cce5oV/h/VVf3vRVfVOLjGA4TXY6v66UnlXX/z6lz/zVDS7faKFVsWz2Co+mvNFU00s/aXe3HYLYEHiyWTph8w1xF12tLTdoADXA5c8tdT0Rv5w0NTx8k+Ujp7Ol8gZGXgPFJ+WJZvlsUzPM1drS3MRPt8pJW27gElBtbqCVWltULDom+j+2JXCyBtPVtd7l3+RzNre1cUeLq9AjpoLpCtLek7Hlt/VwJGuvrG/VybY0iXtzS7P7rP1Is1yy2a1DxdXS4BQ/69jb3gYMvqt81ePsuVlfWX+j5d9LJLNO/XcpyQTfWerrv/r3A2/ov6XJqf+0ae/NjraW/whpvn//0vG33Lxr/Dars/lWGwWQq7R6LH5f2C5IWlu9ubq+shzSior+M2FhA8if9+1p7eho7WgF6aA3PoUFaKXH26ivlZczRNSNRbix1SAMVZiug2r0yE3xaJucQs7VoZfaJIybHR03b96UqLDY0QYtbYS151v1B5Z7IQpAYAxe24ToBZdyG0zTARdPPW3mZ266jui4qUwoe29y4aZ8gm6y8SZ33DRPerPX/BPXzua2vyhpdrr+RrezpfMvEb/yM+897X85+FvuuP3MO4TBndYOD27c0c9cHf8R+Dv1H0lXCNzr7YSk09EpYHVQlLa2cklHinlJxw79bbJuIiKb+M/EFWdrNSmgQ32OlhMJAt63EBKP6+Qi9LZ2GPhVAvd6uzq7u+90o3R2d3Z232prv9XWBWV80RuuKN3dYlB35632tk690t3d1t7Z3t7dBs23brVzzqDs0XmLHmOY7XICKcqMtLDS39XVJbpudxGU7judiv7NBO719rSbJ+7+LqKjUfQsmsy17yY376j4zQTu9Trbu39Q6ew2QQYztLe1fy8CN3tM+F0IQDa93X37h6XQ1t3e3u7RYb7DZO3tzrv3+iRgNkLnffmMZ2k3Aqi9vfO7+iWv46p+TwTu3XV2dNy5A6HS0dENSUkPXWXlDlRiZydnrc4OjLwOkk4xWFYocjswgVA7ZRK8UUWF1sEjO+WSndQi5I6A03rHVf0eCaAR4ImenjuckNCj7nTfuX27W3euzu7bWGVeInWQ9NzmYbjknX4s1Gmu3LmNmebO7Tud/CAggClgvjv0NX0P8HD2egDriQBSgHx0uwfh48N86e7uketBgydMCB848Pj79A/SyG1a7DbXxQwE/3Z7j0f43giAIwGH7vZbcgKepee2ToBKPbfdAv62Pvp+Pfy2/rx50i40grP3rheg3ggwB2fP7S5MIWhJ4qIsR4p2z1i3B4bea6pjY3d1dd6ClTHqe5ze0fdNgEn09sp/CBJm4P1IB0pJhlwKd952RoAZp01xtk7YoAk1PM7DeKrONggi/YE2xd5iUVj+bt8I/z+Ol1iHo0bKFAAAAABJRU5ErkJggg==";
const ICON_512_B64 = "iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAMAAADDpiTIAAADAFBMVEX+/v7+/f79/f79/f39/fv8/f38/Pz8+/z7+/v7+vv6+vr6+vj5+vn5+fr5+fn5+fj2+fv5+Pn4+Pn4+Pj4+Pb3+Pj59/j39/j39/f39/b39vf29/f29vf29vb29vX09/j19fX09PTz9fXz8/Tz8/Pz8/L08vPy9PXy8vPy8vLy8vHx8vL08e7x8fLx8fHx8fDy7+7v8vLw8PLw8PDw8O/t8PHv7/Hw7+/v7+/w7+7t7/Du7u7s7Ozq6urozbP/sGX/rmT/rGL+q2H7qmL9p177pVz6olr5oFivoZ16ocl6n8l6n8d6n8Z4n8b3nVb1mVS+m4Z5nsZ5nMV4ncV3m8N1nMN1msJ0mcFzmMDzllHzk1DwklDujUztiUrqhkjnhUh0lrtwlLxulLttkrpskblrj7dpjbVni7NkibFihq9eg6zofkPkeUDhdDzebjdjfqFVeaJ0aW9IZ40uM0AnKDEoJzAmJzEmJzAmJy8lJzAoJjAnJjAmJjMmJjImJTImJjEmJS8mJS4mJS0lJjElJTIlJTElJi8lJi4lJTAlJi0kJi8kJS4kJS0jJS4kJSsmJC8lJC8lJC0lJCslIy0kJC4kIywkIyskJCokIyokIykkIiwjJCsjIiojIikjIigjISshIysiISkiISgiIScgISghICghHykiHychHychHyYgHycgHiYfHicfHiUfHiQfHSQeHyUeHSYeHSQcHSQdHSMdHCQeHCMdHCMdHCIbHCMdGyMcGyMcGyIcGyEbGyEcGiMbGiIbGiEbGh8ZGiAbGSEaGSAaGCEaGCAaFyAZFyAbGR4aGR8aGR4aGR0aGB8ZGB4YGR4YGB0YGBwYFx8YFx4XFx0XFxsZFRsXFh0XFhsXFhoXFBsWFhwWFRwWFRsWFhoWFRoWFRkWFBoVFhoVFBsVFBoVFBkVFBgVExsUFRoUExoUExgUExcSExgUEhgTEhgTEhcTERkTEhYSERcREhcREhYRERYQEhYRERUTEBYQEBQOEBcJCAwAAAEBAAAAAAAkVsRvAACm50lEQVR42u29CWBVVZYufLuwmF6Xr7t972//fk03vEe/bl5321VtVzdVEKaggoAYBqFERSZxYEpubggkmEEJQZA5kdGACmIgQAKIUKBCATYi5AciJGBSgAlgEAjER+Hlpvn3PO8z3NwA0i7l5p5z9tlnn/19e+2111rn3MCtmEtDg7TREIESDt+4+PVXx/Z9Ury+oCAvc2ooGcvkadNzgUyfPm3y5GRFUqYTeT03BwosEApNnpwC5bXXp+XkZEwDkjE5FRxJT082y2RyApLJTIwFxaKpvFiIlQmF5FNSkUyGzZiWAr5Mli5Kmv+a4VIzsOSwi0yeMWvZyhWF67dv319Wfq4uHA6DXgO91yD1ZUPM0Qo0DfYQ9vD//fqLLZveWbZoBu21FLUjwc1Po6KDwg6lZzDcUmHHTk7B+/GfDCOcIqykGl6LnQAZSlnY1BBpLf+mnkVvAFULPyABpvFbU+gzWRG6ExfgV0nLyn5rddHOLy+FERcYC2Ipgdhh/x/4byR87cjWVfOmSWMZ3mbOG6+9Brs4Y8oU8CdEbjqDig5KyjTxIBpU4B/aTk9PSckgcEFCOBMgQ6nHiQBEUjI4AQh6UBFYCMDr5gQArU1GqgS0ldA/JLeJaSS4i+x87bXXMqaZemPmyvW/+zYcYTS4uzQAaVXkemnhstRkqI/hXaekwbvnPYVvWNTDk41jQeYNlxQ0yiRVnpIyLV1Fg0KSnj7ZWYQT0zOcy8BRORVpgFCqmTlu94KLwRlsMlc1hq6gdyefyjTn/MKDNyINQqffBQRowOCf3rwomUzFKTkZaelo0AAgYLtTqUyejD6cQOG3Pm2ygQAp4kgGlcFtAxTgKhkZkyd7p4ArAXhBFRUPBKBIT0Haj077BqHdZFJmoZwc1L2h/JIaTIKGO08ApIsiN7avBNBPS3+VcDo1FXf+lMlTp0LOp6ZNneqFABwOacYG6h5hP22a5Twwapyg8DZC5dPZnI2w5x+kmAcV4FSze2utF0idAgmfvvJ3NyKx4ECg0YMfoD8PaPxprwNjLV1RakBvIgJMBgTwgUmKNlFMcybAZNH8dlQvev+mI9HOFuzVkPLNEd5YEcBYkBnH06eDJs8ruRZpNAUCjUO/IbxrQXLya9BsBjZNRgrSvUzS0kLgf/wtzQ8BNDsBaf0Uq1IHasUHAWD1douxKQgwOaYEAO0HQwFoxfTkzOJwQ+M4EGjU4K9eEQITPh+lKXiop6Xh8T51aprlxpzvWBrq09Kn+eCOH43vyACHQikOBMhIYdtQuxDm0JlfqtnjPGW8B2Q/pqe/DtZay443Sg0EGgH/zqnJ6TmvwckajViBAEjhQ/2f5gsnfEwxEjKmZfiY0huHvw8CCEtPy/0J1ptEgMm+rRX9JjOgss2AK4nXwOpyIzQJG26zBohsTU+elpIhLO3QVwh6WghN/CatL2lRG0iqlUjngxQHuz6UFnIYWYJzBa7n9dW8vvKUzG/FQQUXHik6AabYWBPS7nJaRopXyMVVENQv05LRwoewcDLoblDfB2Am+I/bRgDAtUjR1PSMqQY8wGQ/FRh+aWa7L+RCgHTHUYzdCxYCTPVCgJC6pvNGAEWQ0agSgK4KTS5pneaglPcxLy6Dk0MQ+5RprB+mTsX+qXcABRpuCwEg/CXJ0LqbKozOySECMCQAcpgwDRCaTDQgPIcgoVlxHrQj780peLyFDMzSBxzz5zJnrhMBHKcA8bRpFgLIdWHrlHSOXHEoZLVo1bsm/QcIkExM3skZkk5FH6sj0cwDgSjg3xNKzsmgJg9f8KVNm4bGPxr8aaE03kLk/pgKhbnTMXmRgPMk5wDaiW4Xn8K7Ij2UDOcYVN2UKSmhqal48ON6hYW70oMhg4i4hnQCTCXaSCmIu3tqGrsj5CKcqrMGNQLZQEgjoqKgdnQGAJQQQNWS6G6nTpUYkDYV9B8qKCyOeLeg9hC/1LYoKOBbAzRUZCXPTSMjX7iBqVOBSRIKZWZlYQJMTuMdgBCZykQngLTsUwgwlV0jFEpHBABqBjIsNJUTADMlhCYCgTNUOWCYqFACoNJIPQAC0j2sEWC4JU/GDmDYZNAeXA+6LeWONDU1Fd36VFnS+CgAY4VbyxoBQqwTJpP+wwX5MBHukRIQXDQ5dKTBb5gg4HP4h1eE5sJ7wcK/pcEemwY3weHMTMD5NHQPWVnk5tNkAMjZ5JgkfJ/Qd2nUuFD6VCyVNtVU41SzIKZMJUTCdYemSncGCJAmXcr8V74gJdurrxquyU9B5Jb6T2pr2lRTJ1DuSh3PCqLbCS0O+4wU+dMAkd2hqdPx1UNwMYrbME2SVzMzU3PA5ACKgYGdkYEamWYCWRcc3sEhPhiST01NS5N6mA6jNLMYj5B20W6nRWjr4bf09Gl8H4ntomi0oWJ4LDRVUBUyubHbCtYIr5chjtfQVDdB1YmdSWba1AzadBgIke5Nvv+5r4a2RnwxIOBj+DfcyEyGa89Q2jQeOAeqkyH2GvobglYfMJTT0qDRnoIMmAxlTahPybCmEHT7pE8TUwRIWRoNDjGL0rwWMBhWvKEpQqA/I4M5m1KmTaPhJeRfQfcCJnkphYDVDEqDY6gdSOiBUEiyPRDjkINUUNjkXlFzkslYpreOzIYpUzLg1V9DTYAuvylUYLcmp6XRTYEi8E5wBBs1/dX0qVf8rAd8aABg+0/LmGYU1C8pQnaHICkMBXeHjvFcEUyXgIASOwSXNCUDMX8wCTTBoLVKuxRRlBO9XJ0OCiHqr13aJIiXam9pvS3wmvtKyI7pU5M3+DAGvRMgPD/51WmygrrbCUCDx06BYdQseiWhf5l49dgY7yQDxjGn+TgvWgIIpaamJWeHPQcKvRKg4cvk9MzkFLMCmJaRwT/lAykYAj0nS8clQz9f63xUJEMUi4Mwg3Q8GsG4gAOSKSkZvA8x7Ck4ZYcMVodglmnWQVdHp2bI8SxFjajVktujnZpC/J8oHM4soxQ5dw1WK3VdGlhhhI56zRcIeJv+I4XJZKj4kwzeUpmuBp1g0x7OZbhOkBZWzH7KwPhCuyxDG2q849XqFdWPq0V0UxKNlHhHCqN7hknVKDWmkdWh7faggyxlGre4DKaNEZbMuelF2BZsiI0GiGSl5zYJAVIyYkcAbKgRSwzUjVbN6APhqwaVRHzpAluyrcQRK6zDFX2jDmKY9pJh0voqJYgjSLJbLbOnEwGM52Xkzps6P3LLS+ZYwMv4v5Y8bZ4jzlYbIENpH+8KZZikkMMZarUZCt/p1RQChJwzTrCtrGWZpJjJlaLDxQ9LBDD7czOUG+X6DihoZSGkk0O9R6gGVAKIpol5Xs5IT750ywMFvBCgNHlG7us/bAJMNuWiOREgxaZ8MrxacjoBpokEkJyIvgmgLXcM8lpyWQxsALCk3J48PWe6lQBgAYWsJTRtWgiAhh+dWklGdAY1EkkkmRyWkIa73QiQgo3AENLEfECidTRfmRsyEUmT6WQvNt64TiNZT67DH7eWZEhkkHRGcvcZYManzQqFuB7AxmwKtlnZrbPWKAQAO9D90NYrYLCN15M/dvcIBFzNv/eSpzsNfn5NAwFSBCtL0gIKSSx1IwJkZKQiT5iFANPMkBC/NApJ8ISlFJMRpdVoGGtpxK2HPqjdpgQdeEH1tvjVqDsSWxXMR0oVkmUwp9OuFX0Mpl5D0XL8bRqwVl9P3tTQOBsA4L80PdfR9EPkxUnYqalqu0wEyPBOAPjQVQZ1hWo6xUAA7iVEnQ34EEoLcSNMVAM+CQC9rpQAFDEjAdLS+CrARADKTJgvGaKh8xRnAkzTCED8fjoYkxkBoJ2Qm7wq0hgNAPDPSs5IsQ5wPqub1zIpxGnO49lUuRq8CMKtpnB/WQpZajG3nqTCKf505ONZdcpkJRBH1lvoG40LhqAmpbbZlCkhBA3SqLTJuBiMxE4JSU4iir0OPwoMiCuDkDjPTyMOfTRhqXEi5OHNMIM/OUVetJpZjIMn0lIm5bXklZHojUCAf3ZoxpQcLDNmzphCvyNJSckBO+ATjjlpaalol1wgB7QH9xTtqimpqFzqZOLfRqdMQR9TANakXvgcKCoB/uTAByjJUEtFZ5G66bcpk0GVmZmpk0GtNNoKdtmjTbQUvCRuDImpIvRpdI1iF5pCPQuSZ8A0+AXaCQTI5OcnE9iNYSG2IshRZAp6iDQnRyQA1WQQFvS0ZEpGTs4MUpADBPo/J3lxJFoNgPDPnjlzZhaqOisLfJ3BJTUUSs2eCY/n5mZlgTIzZwoFwFlZsAjoiwyakJGaCnbCkuALlFDqDHIWlNRQahaSUFYW+J6Dr5EFD5CnSlJnmGRyKqwyJxX0ROpUko+UmqV0bhr7NhkOcYgRuAC8YjZMBUiFT67ANJ/0EOSseCpObqA3QD/QVSZD6w1t0hwTfjVWMIuqeZ6SICUnUMrAwCe6SdwJ/P5mkn4NpWZg+zGUxlLbUrOzs0jTEDwQi1yOEDCewEn5jjrASQNEFiZngh4CF8maO3fu9Olzs0TJBM3OzMrkO7KzUVG6AQ7BO5s+XYiMZ8HuYCdMleqTOwTvQ6UzWSdlmSSNlgbHxdJGeZXF6TPFS4LWTo1KXp0+NTaShtuv3L/UP1lpzufrkvkqSnhYGolGA4Dxvxz216tzMzMB9joB1GvBgpmMD+jrXPx8PDhv7qvTpdJov7Wy7GynS/kW0Lbp6CayssD9oEu/+mqmVCJzOjwA7jLtVfAJD2eiMmkciemwEnQ6+JgLT58+Hd1lJnkNwNS0uaRuWjBTaQfpDIBWZuZch/u33Qc9H9/DdNbBQk1zxXvLhPeSOX3qu1FpgIZ3p83Lnf7669O5zJ2by4ReBHQauhYpOJcI+krPywX1wPdAoPPRBymbOVfpI6j6YI0CAeZqQpvg2mNz09i4f3U6bxHqfdRu3toMWAYmW0wDn68SwRkoKAOD78QFc+eS+6A3A0qzMhmIBaQzMvlNTId1Es1BYZPujHWneBNZ2bQguhA0mfFlyJXphVDfAkriRkGBJ7yaMe3V5BL7atCuAbYkT38NyHSL5JCJBlyNsNOhsEMl2MAU5fXXc6YLpgzgIAVQEWKa0PlSwz8141VpuYohhtM29Ne/+moObj/tVV8C2wTM0Ndee/3112E3vaYsjQkp4CXJ1SD4cqwBtYOzCgwhdLc5cpfkAut7BlAZr8MhJl3IBsvMXL79GuJL8s4GnwRouHU0hJ1/iAVM+Jh+gwtsbW5mplpQpw/ZTTfRyci4FuvKSSGJMMTPNQWv96brjUAngBsmpyocyMxJsTquJ6OAzRRyIqhRW3FLGzjXadprit9N8Vva1/DKek2I7CpXI3cN717o35lvvAHsSaU0JkBuLuoRVAwoBPQtJyeX9XcKWmOnv55cZlMBAQv+l5JfM9wMw38GGzxgDJOxmOt3/M9gIQbdN8BdM8TjYdMAXLC+pFNJqhQvyDAlVKSgnpoWnaT4CI2aCOBUEK02U2HP0pWOxemfQ0BACj8HIiGJoHCSr1kYYNEA4eR0YwvvKQJMTs2YFrU0OQEg4tNF/A0ESEmdQXCGDtnUHAF2mQDTXsuI+NEAkZkWAkxjBKDGD7WE0Gxun+zxdK7uzM2hLs4UZRYWNoWvcl30TVtoLk1LTcsU1s+5Oa9xzarVjYN0GSwg5R/+FCGi5QHXyd6uwZOBcD5CBn1hCMlOS9FYmIp3p8O8ocmp9ppfS5kX8U6AhsJk261xAshg5kJDIGe6o8moHIZaK2eyxRfvcHWCMPF4EB8Zcq5kcgK8zvifYk4jyfAQi3AZqj4G9uQoriF5fy0NzRBzGVMdr5H+XoNHAjTcKkt+LcUXAVBjc/wTwBD9dmeA4gjkL6MIhTgBXHT1PUOADJ7dBPrfseuSvzKZAQED/sAASHYZhYqgtGrQCIh0DvlwtQAAi3heU0p6upcuAaXgEilHJF4K764pU5BfODdq0+5ukwyCbobb1JFhCg8pkhy+pb9q0qABIiHxJY0e4CfdnYKMkBnsw8UFAKxWkQCeuyQjl+oS5VQ4EWBf0r1CgMlqTqC1IDAT8GRoKkg7Izk74oUADRvh8+t4tE1LT6ef5A93DEK/xOvE/5eKU8Jy4LSeyz7IepQ7E5GTA9oLmZm5UAEAUz1F0ZHkUmS0s13TUrCKwHm3OTnEyEXJvqIyTM3MzATXeA0/o4RrI/VAd16KYnClkDKOKkez0tLZJfHXdEEM5ylVaJvp0gbZJInl9MESNWVeLIjM2cmpWWg+RJscNPh3Gs3myk3e5k6A/4AZoHgJkJ7OP9LpX+jSpWjmMk8xWXRlcFeMMOOLBJgOT4YBrzeyZrwhagA2SVoIQDYVVYFelCOl6qWJ0XeBACRTICUjRTUNNAJInU2PkUQfdH26D3R3LAhgxJU/2ZRhsiGUgikpaOqbQQuyZoGbgb3OzICwuw0QSZs2la6OhJe/0L/I60cWY3zlNwPbHxIB6EKRL/+gTkCLxrkAfUQApAEypFRKFNwWV2cp5NkO/G4sUCw3l2m1FJZOyF4dmTlVyJzl3jZCgFTxySI0clR3HHlZheCxZQTI4PmG4uouQ3yKLEPzKEoJhjw1OUPOPhXuVbT/1BzzadraFjUCBZFxCJgbhSkp0uoc9tyMBQ2OBIDv+/04OQMp0kyaBYCIlSNCC4w8tFuNWsxVY3qoNI3I5c6YqUR9qPvmjTfYTnihyeT60JszWb70ZBTFzcrMRN7xTLLwf2MK+MavTsuTAZGmR5nFRsDsDHwhUDCTlYGeOLS6zEoj8wd/yB+2GiaEkDaBgrQy1LYsHJxNnfz6tNdzYWwmV20Z+j49R4v2ZaGXiGeCU3N4jWJHz5ickTY1C2GD7z5zqikIYhRYcGbooLoSCKgrgFDmFFLjFE6AHOky82ZJ7crEsei0V+caL4uOQQLMJASYj/awMGCa0C8zUILR5FQez0FZIPwwJEBa5vz5s2dIRJLoxwkAM2KAvYFTBDLFaDWVHFAgFfYnGCeZr6ZhANGBHOJhAi3PyMxEuU1poIK0NBSnyYIZHLTJWakCAXgVM17PQJHw6WLL0hwIAK6KeytNwEwmAOxseBQG/nAUlhzOFBICWN/OJ8K6Zf78qWp2iDIFNBS8Ojc3NxN31gwUcoV6ZQZlN+rDRbOyUPAxMxO3Yi6LC8/NBOM+k5yONACqDB59dV6WSAB6TqZCF2g9ZmSKYOGYO5IZM9LAzc3Nyp4/m+wBA4w0F0VC6QmkNCiK2o1yMHnsn2MECEA7GYwpVAVXLPB8IUCLq0hLw0fSYKAXF8Tc4y2hjch9HeVIAAIILUpj1881aABQA4yR439wV24mRpi2Cx3KhMkN6JalqLEYnTcQAO1YlFnopAEablUmz2MxZom8PCEBVTlvHgpOz5s3b74o86bPWzCfng8JQHMY5kFZOF+VhfPUrIi504XroxsiLcF74Ac+da5pbYnuXtrQsyrmTs+EzcqUBq2Yp6IkctB4vC6kIM2XmU5CwOSYICSYPZeUzoQpKpkco9mzMUzTM/kpqLdAn5FrwF7A9z9dLDPP0KPzJOwVmb0sVO80BUTmSwCYCACui1pmJsA81GZ8fua8+dmUMwttBJjnQgDSiLkYl/low0qAuWLfA+AkrU91ZawIAINhBgKQPI/ptuZhAuBTKSqzSY9mitjqBMiEl8x49VXUyej/ebYhNd9GgNmLCiIOBPg0HSdfwAtjIz5XEMGHKzl0wYQ0b+GiRaA9i6CIx8QT5i2ajQWUWQiFxpFM18BrBjgl5MC1g1CfVnC60hj16nC6wq5ochh7EnN1keuhO9F8KyZDCcVNLXFuHvo7fbrDjfMAGz8LGB7CHXGeLFy4SKsnNxewZx7rbdzhCJ7cXAhPuWQFSASIZLz+KiHgDC/eXB6bm4XFfu+g4KxZb7AmoQwG17pzIeVzvLbEJfWI31FMamw6MQZOaeqSTinD3lkz38jNFXobCR6E8xbNy4/YNEDDthSxFV6D+jgnJyfHBVJgaOciKi7yRgCoAWAjpJZEkXY2nXst/N6bcNUor+vGcJP+QBrvdSkZ09Zk2ixeDxqCJEuLYT8HyGzshM1dtHDuYbMG+I9bkbRZ/u8BeXy8JYTk8CbxhJLbJjPuwnGvD+ycqLpF1G4YCfhH6GqevpMFpg1xKShqgN2puVERgOZg/EiAHwABcha9OXefeQqITJue61Ov0mQgnJPmqllB0dmzwBQwc4aTsdBEgi+Y0yQsyImyWr0TousWyfRFXi0xZSKH9zb8smjRXEEFBLgPYHe6/5w+ogE82laIAPPmzZp558ZiExHgrtEu4qNhjABykUWL0soMBLgVSZ2e45sAubnouTVvvZBLWnMnu6upNEDuXUKAHMPTkyoB5okLgQAzAY9xJ6CLcAtV0jW5hlRBnQCmJt224TEjioHtjdeu3d4kSOdqpo1EgEXzjIjMm592hqmAAHcCZoia3WlMEzWjPtGDCDCDrNy45E6nqSE/EiBmN0K7Xk7FzVUQwQTI1QmQ/bY6BTTcCqejzA3kd2PYIb8ZRlHqlyzjHbNH1JFngMZYwG4YXMtBPYWrlzsnF7kQ0DNtoiskVyzA08pzGa/kbHP4NNZc0YeSS7iXSZ5Z4ndEEpJzNGe9oZPJh1Q6R3RPCMPgDbU/ct0mDvRY0mu6Xw3nTbFbVkxmFFYSel2kovxkOYnbKy3JnL8gFKYqgGqAhuIUymV0R/hRf/ReCPLYP7X0wfDPRvuys8H/WSarQyIAD7fNQI+vIwLQyvQnA82iPjSvs4+4e40nsja9oTxOiE8FU5p4D1lvvGGqiTeZXs3SeMd2mjrKes8ztKce0QlZ5F0A5OUMuVzbavdmbEzW/PmZH8lTQAN0Ar3B30jAP2bOmTNHePFDbk7m3LnZcxbk5y9YkJ0N/s8Wa545B58AZAGUOeTdDwuyaY1Sj6EhmZODw5ozZmRzQfkkkGLZ4ksHLBv4C5i6SMIBP4u82gB3F+hpqIuESnjBXNg6Hv1x4JmIOep6sWNnGN/tYBUEF7i+shMJvze6jzQWN3TuXBrmxWqNiJUAwgVAxfPm5y2IKAT4Mm1mFukxVDGqfAEXfD18TTnApAafLcKD0/PFmNp8S6hVCWTTSytltJSXLK1uoRZMV2vCjNwa3AvCPZpu1TkHR71va/H58u0o96329XzXvlZ6nJ1Lv2XPz886r9gAq9HRt95aIJ0kE6AJJctKoyzCPLez52dh5TbfXh7cxuzZMy0gkKB8428kNmV0AGMq+Qs+EG0A+DYg2kXzzQy4YwSY66HHYLR2/lxOAKwgDTIva+ZMPYsGyaJFXtq5yK2YF3Ctzbt9BMjLyyLeQEKA45l5huQB/RvacBV7OoKx2OzZAIA330SRQi+9qpw8W9bTWMBkZ4B/rmyzzRa/yw1TGir/jV60S/kXz0hYEUDf0soFAtxqKMyafWflzTfftPeYpdfofk/WNig3awZZKcBT5PP0it2aGR2OM+hVZ99pyVrVwKYAuAZoPLkNgmP/liPWY2YC6F02i8dBlGgYOE13i82eIb3lzgkOB4zeUFkVhQaI4tRFWoctWrTIcycaGjF7USaeAwLIDVyVtvCuJIBjZ8/SwqHEEwYPmhzjEgFmzLArZDtENuXirDeajACzZs2Kdhp6M60K/dowmgL+oyjLjwaYxcR4UGqkpRhpfmMIMGuWFo6VCaB5mmJDAN17FTsCWLsVE2CW1oNyf/uyQ7I2chsgsiBrvg8GLGIyyzroF82eg+7IrKhmLZplOV9o5uwZTup20TzHaJj4DoNcF9vAgpLlCPHQ5qhVONU5w6g7fIwLi76PZhYgF583H/uCAigOkJWf59XCb3ICEPtM17feCYA0gDcC2PrIPniRu072f7sSQGSVUynUKTCB7zYQYCGOByACVGXkLdIJYFVoTgQAKkluFNycvchGdsYUx0nW2GWzcizxG5R6KiSTWwkAyyzyslTTYgI5/BU13KJ0IBZbczrNAmjww96aY5seLFjMm+eXAKBvFi1LLWdTQHEmXIAbh6KTbWcewbNE42/OnFkI51neCKDM0s7DdYYlMIueTpg58w32iEquPYA0TyXATI0AoOO1KG8uT4ayrEWjI4Df6XzOHE86QLoUuYlFc2ZuYMvA5aSON705LVBprKh0Vs4yEWCRIwG4UQlG8BssSEYiseilkcK7wnnsy/RKDVBuOg6LAHjh72akoB+K4EIqg5Iza9G8XHoTaIH/5psqOF59DLMd6UoI4DxV4F6bM8fZ/jYQwNUO1AkAqD975gK6DIzMRABJU4Dd+Ba1v66WmB5z84PxeWT2wnnooZLMzEz0Oz9TkyfD98nPyM1CpfIW5y9fvnzlyuWrVq1Zs3r16jWOsgqWwvLee6D0KnjK6tWFSFZhKShYsWLF4sVLly9bmgcwfwM+jpqKniV+4w30Awg4roZuQtH1DorJeX1otBVmqDoeDwnSt/xZK2ndp8y+aA7wuHojd4QEbGRHEAGADZiWB/WwmQBaMyWdo/EVGTFGAii10fuYPn0KfFH+zPwVa9eu27Z9x9aNOzZvfm/lyjenv/56enp6sCkFvvHkzZVr1q8v3rp5c8nGjesKVy/Pm5mampyeMmNK1iKSdmUnAFqq2M0XA/wGL7T4+IZCAMnZQwzE2ToBvK4EJQIAUykNWoFQA5TNzYdxMvpwJwr+iCHq+SjCTyND9CFDTWHRY+iAwgGSVTCTuujh1WbCnJG85YXFWzcWrnwNQZ2EZNJEKGNfeGHM81CGDBk0aNAAIH0H9O2TAP/27dOnT+/e4KNPXyZwC+zsjfb3HYA2H3/8cfwB/qDi6BRQA6gQ1jxmzNixL8FrTcIXxqxYub54c9GaBVmp6HWtbkOfhRwW8IA+zNjIyp65AN0ovW/0KCfr0wUorg//x326APQk60zjAAKlgLU3B0+9SDvo4JKZWQuCzMPPkcIP2szsrLzQUUKAj7LfWrAA5XAsXCjFgKnAWudIcUETwVC0dT78wLcikgOniPDI0qwZaZkL3i3Z/F4Kgh3APWrIAIyfQR7vjaCEWPZLSEjA4JJ//Yigo0jQ4YTH+4CSAwcmgP+goI1+4H+yCfegvY8/Llyoz6Ahz78A6QB4sGhd8dr81GQwH2lZP1kCAWiHZZPuWUgzC7IXYAJI/SZlWIBS5DRMADeDbw4aXKSgDsIcIqYw0LyFC5X4Lkzn+ehWQwNcBn6w8K0F+csYwoudCUD3aC0Gu998kx5TCggEANbWjNS8wh3F6RD5MUMYygCRwUAGAXwGDBg4aGAfCCFEtg9CCn7HSNPxjqDuJwod5Y+Tsv0SJOk3UJRBUJ4a9BSUIUPg5+CnBg9MwIQYNALwIBicXly0fEZo1qK8vJk8vQZlcfGYG4WQ4EpexUFC65wAwuDKzsYEmM/JwAiQl0cNbL17Wb/j7jShbyQAb6E8vN9pQASI5OXl5S9eDHBHH5gEi/l3SfIXk6ML5uctxpIvUBxVRM9dDOtlF2UPsE9dUrJjZRBgj0b844+DkTgAoINAFeGiaIo7BZCx9OOFxN2IAAP7UcTR+KdfJQJwGQz/gY8BaAvz4PmXAAnW7ylemAWRnbtwriVGv3DhPEVzahk1YJdwTECedDbpfyC0X+WTFcWMCsLula+D+92IHD2Pf82HPy8cgKHAPIbbYg7/Yud68vNoQ4Wy+dIu1MLFEgHmpWVt3PNmMOkFCP7jcKQn9FFEhV9igGcCJPTjwz1BHPeUAINUQdpHkKeGPDVoIGjl0IlJwfV714BRnb1QfsXFmzA4bEDaQgCTgBKLVWEEyKfdCsa7VBXYzbo3j1yHw4CoBODNdwIQoQWTQgLwvVB5i/LySRX5ULnkY3lrjiazSZZoXt4yJouXLFmWl4cOL+Y7UWX5+cvyqH6aPXPWvLQFG4uDSWPB6IIT8OMqbMiq0/HvI0wAKgFkzCkrwDc+0jUCAHQtBHjqKWnHIDg/ABIMAhwoXp0N81SzsqCviCYH4Hsly6FZ5EYpAbSpWVDmpCBSHgtF9EGX5eWjcfTWnPzFbwkQcC2fv2xZ3jJYMA+ihGuekwdlGdg95y2w6y28PccmqI0rssKIAOfgKnAOGfn51nOUKYkijamAVwRzlmmSJ5wyZcG2N4MT+4KRD3V+v37AXktQ8ewHGACnbpUAbJpPsBOAnQWLDbQLVvei7h+M0X8KmgQSAYgq6NP7+aTgmlXJk5VF8TLU64qPhmYpecvtAfYABnwx7U+ijwH2y1jH05kfSR4ulUcxltqzbLaI1hzpRIUCK7KqbkEb4OBkchLEj2V0uxGAoo0IQC8mYU/rIyfkZG19M2kssLSBKY6NM3HQOgohgEE3mAiACluwH4wV/eDBXOEj628wtADhXyJPieoA2ogDe/edGHxzZfIUlQAmJ50tvcl8WO03QAAEwpxlFgIgUxHJIpPB6IUACOO3sg8iT+DWNFgPx9y0sDAKacUybZcEPJZ5Ge+uDAL4iUFPCNDHm/Rzg78fJQAtKACOFhUD4LoC63mm7wcj3L0JXC707j0xuH5hchNkc+Upsmh2kwqmAJh90kqgH6BhdVaUBDDEKBdhFaaeNSNj7ubgRAD/gIR+jSCAvQA1/OFKfyBnAESaGnxsdA+m454sAeEAB8vAIUTM+KNTevdNSt84edaie4QAS+evRgRYPn+Rso70SACTYCWmnDUzlPdm0oDegweCtX40BOjTD5/niwBU2Q8cKMM/mE74XMwEEAqRuWDIU73HBNfPSYX91YQEWHabCJCXtxwSILI0L09YsTRFdmioEAz/xwckKL4ZYRGQkOBiAyh+AVMhdbbXjXwr+qJw/AcTD5GgFIYO6pv0ZkH6m7PnzGk6AtyGnGBsqEJHACDAwgJIgDfnYNPP2X6JRmallgSf7z2YruUSBiboS314CLuCDPrfwAa9kG7uGQmAjT0b+Ah+/l1lBdw1FFgC702JLQFm30boJQJkQQKE5xbk0TVJzC80a9asN1M3JfXuPQAC11dw6DCbnYKqLf7wet7dTaQv+4DeN63xn3KE3kWeQjQAlsDQx58Prk+zJ8T8cCQvPysMCHADEyA7mwZqYkqARdOnFCdBP7/ilceTAQS0r8AJV6sAF+2rGYjqSk8hgAv4Q6GAT8P+IUNVBTFoSJ8BwfWpb8z84RNgZWo9IMC5ucvzEJ0x9h6Cy7QIT2FGf+imVMOs5PUQfzpyoaMPrgQFAjBOJHgjQD9hrmDuIRX/wdLojx0BEAWGDuyTtD45SyaA2Cn2FB49fVIpjUL9uOJZjh9Shysy2woKKYDXbnkr074GBCjPXAZtgFkkKchDhuEssTYXAiRvBvhzmJGfr58YqlNCdl5WhAkK/HzdP1j08BD0tTWdjj0W407lCOHAwL7BlelvWEeFZwLMmzdPJQBaBaKF4KxZFJYYE2DRvIVLYXpA3sqsQ4AAB+bmzWfeaeSLtqaW8aWhGoKcI23yUyYXBjX970gAV9dgP9HjLw7/wdzJY1H9+ugn6A51Fs0cGPTUwEHB5aHZlnjsHHm3w3JMDayzPcuQG1DxyM42O3Vtjnt7ICA/H0Vwl63M2nUr0LAtC/mi34JCYniLkF1KivFY5Ewl2CWHlvKXLVu2YMFbb+FW42DYjNXBQY9z3582/AWLUJgK3BigGn4DBiD49fCOF6vPEXjLbmgHjA4uprFh+FAFvmuxe/j3PJSPMwuOaPqG93nz8vL12OF8FAZAQLwF/yJYSJ+CP/l5eeBbXt4C8kF99uQbYAwpqYSP8QqDbS2gwYfFi7M/agg0rM/KX6YEccEUgcKBi+XaHKOLKJhB4s35b72FH4Rf+PqLvQcYR7+dAJbVoEETJMiRvpgTwMoLaAf0nrgyG6cCLCQDRep+EYD8hQvB56JFeTArZCFJIJBitZwAeXKUPR8CR8O8MAKPsIffaKxYIgCtVH61g0YAFs7PLgIEWD1fJsAK2grGk8VCvgCRJVCUfTQITE4BkgYWAIPN+PcjE76w16sZIAV8GAEGDLDP/ENihz6bE4b2TirOxB0FewdGvokGRZ2bn5+/2Cj5qGfy5eMk/i6eB/OWlS5HmNEPevpbby3j0USpOumCLMiYj/7kY3gXrG4IRJbPx7k9K6AsXl5QkF+wfHEMJD8va12w90BxnGvwSwzwagXgs/QYr+TyccV/aOMluHY+6mxE96VLSRwfDxwb/iLoS5fikZLPhFRnKoz5wYFXE3IMxckZRPgp8Ip5uLVLIoHIUkCAFUwKCgr0sR0dAeYvTn+eEgC56o0E6BMNATT4ByCDT7P8FNeeR+xHCOJQavDElTjyyXpYhsB9hORR7coJsNja+QRNTwQgNYK6LAQAWgteaMECQAA4R3ACODXBJwGytib1HiSn+ZkIQPQ5XxZ48gUlJKizPwnacFcvc+t7wB4gPcIoOjNo+aEjBibtzF7Ae1jUu4IGMI6n/Hxx2Aublt6XNAD9LpGMqR+8Nw8P8XyxcZgF7DrwQtnhQGT+gvxlEgFiJHnrgn1hrrZg3fVtegJIwz8mBBBYoBBg6Jj0dxdKYZylS/M9dg6dkPNMuy3aAswZ6AJ5S6VZHRcARxDIpAz5WEp253MCSJfMggRYvrgp8F+86NNJvQf2FZ0ACgG4xeeVAGB2YMW0yV/GX4vsOMMfhYDT+iTtyJIIYNL7xskgKgIs5naCRoDFUOED4baErGfIFKIRoD4Qzgb2Y6zBX7y4IG9jsO/Avkqmt77ok1SAyyoAPheipvwMNDt9MPxu4PtDfCQSiQLPB9+fL0yyuumXr1sHZIWU70eZ5gnq3TJDE3ylOcPIOfHI8qyLgTCwZJctjjX+i5fO/xQsAUkyh4UA2hzgsgYk+HPP/2BrvMd96LtAbSWAdOTxpJLM+fNNRmCMCZDvSgBlbFsJIK3gl2eVB+rnL85vNAHyydqSb89bFxyUMBDp7L59Y0QAWqifyfXjToAh0Yx+BvlIRgCBA0NHBZdmUQbYDHfZNqT6W93ptGqgxzwWU4qKhqZCgBXZxwIXs/NFNkI7Jt839ooNDG4xEyiAQXBF1y9BJoDB4yPywo4+e9zLtPZXUvhE/KNQ/QT0kXzYq0LwH5GQtDaVEkAHhw51Pt5li4GMmTw7gZDJt9QzDlYlRC0OZBYKB7P3B87JBEBKxg8BEJuoM4NfswD6APopKb0yAfr4IwCTwTy9X8zwNA//oUNc0B85Uhzn+PsoJCbgR8kkGDl0Ykr2/DyBAJIeFgiQn28gQH6+6Koz9e0STx6FxY7+A5EAqg7J+jRQPjcvf4k0h5AxzdF01FDa/aDnBqETeKDg55E8AfJDXjIvVKvvce0JUB75pVneyrrPafZnKBPkR4wcoQ3zUZABkAQjCQ8QF0ZRkRkwKPh+ljalU3ct3b106QLZKSss49CfPIsvifWpi9vHydmkrhe5Qwl8zP8ocEAjgLIgcbm2mQBZ6yf2HiBM8EYCJHglAAdfMAApARj8tkwPA/wcQIOaJ8CPGj2KEYCSgVGAHRqYtDHXlQB8BObl5YlxHzo95JmVAN8TOwLIimnBlsDuufmUAJZR7qyCxDAGrWHBzBXBQb37+iRAPy0rkBCgnyHxhwz+6AggmHYKAcSxPnqUTQR9MHTia9jZIvZfPnPC5aMo+7Jl+XzwiTFaVAw5ZY3LBclOdHEvmLW06G7UToXx/pLArgWLhSfTlkkhPRxhMuxWioBjCxYuZg8KLpszcwudAWgWl+IMlvwAAgH66AR4nCb9SI/3s/xuZgMMcXD6W8w8eeBDZEePHj1qNBRIAPyFfXARyfF8sHhpAX2qT+oV9oTMHPg8KHt4lz+chQiwjD2LJz757bowpKt+4WHtPPbErpcacLHs9YEtC2hYUY/pYnTfWrzSqWK0e8XiAoFCc2ZuntQ7wRsBEiRXoE4AOvQTTE/5OaR4W80+g2VH8RztU+ApQ5I+XQgJgCJsKgHwI5IIbkqAOSTR5y2i/RUCWOBiR8h6nekL+kaA6Ajw1pz3AhsWLEdvzUKyHAqobwULUmF/wXJQPzhCqibz1RIcQkbNWkn8CCuIKnttTO9+feR4r5IQLC0FGDFsT4UZH/OkcZ9Bg5zDvU4EkIF35MCYMWPgh0yB0UMnFS/lPpQFQiC/oKBgKYoOLLC4dpjxpBvwK7RgPpKCPABWnhwbBtRZJhUSTbN8ZZFBvwEwUTsXKARA4eDFS1asEIxAtBvMcwUFK2UCvI3ouALhvxIxYcUSUBAcmrcuCEY2eVsPhddEAC0cpD8RBgXmfPGVP1MAT1EDQMPelQDMnh+loz6GiLwP79cJMPLFdIY/j6iAflkOu9Lm8qNZBD4JAFFYmqcY6m9xAkBiLLcQgHIufzltJtzzTuADkQBvv40+3l6BW4jWoXQ3kJUrdQKQG1+CbhsQCCqLrB1JdA0QEwLIrh99BjAQwDb7iwNfU/tjGPjeCTB6RHDtAhMBgDpd4ea7yXPzCss5HUvzCmCyzhIiXJvTUgp3qG2K15PEHbh4BcEYFXwnsHopbKkq0spD2m9cWIhDAPAjaxe3AbVgUIIWDhbtfGm/kvSN8B88SHnGT8/kt7p9kB+Xm/IEwjFOMnq09QChxpCkjTNNHeXFeZfvEEbQGbC8ABPAshbXtAcewkuUhb3cyBWQACuW6/DrBHAKbyityS6cyAkgPMxpJYDk6lEMA+WlPpwAHoI+I2icn/luTKbemEYIJMDWqAmQ54EAsg1gHnhY+xN7jF5c9g2uwKeqOK8IrAFT1XI6/aMPGj+WlvZiVgH9lr/YtMqEzHt1TO8E7WFOBw0gvQeIJosqD31B8Kn/16b9LYNfMvm4tTcmJjJ00vps2gX+sioMqaDq8p6BQOcAnkAmZRXlW5zD9FB+/lLJqqNl3lpsIADPIBNzSdX0Qt3w5K1+Nzikd9/YEwC97oOqAJ0AT5kIMHKkaPdLBPCP9QsvyH+RjJy4iKlg32k1PG3L7PPN1/qfGo/5efm2/redH3MCkDZo/FuwIdgnwfRsv1cCCN9k428wnQPM6b768FcXfKP4es+OsigIbWkblRAngRfTV9FO8JtYI7gMfRMgP2oCSBJYtVRYBRZAMQ1wPY7hoAEWbEXp4H3khz/lVYAx1U/yGRvTfqTorw/1L5v8HoAHMhb8P/YFiwha4IXg+2jx62rvGXU1gVJQ5KbQjbHDOQuExw2ExG9XoBABVhfEnADZYBU4KMH05J93AkjeH3/oj2DqX173W9HXkBcFb2M+mJkwJrjVlQAsBJNvcwmZH8PJd+rwPIazrq8tp5oIsFxYBS5fjoxAIc2Z0NMRfjUTJfsTSgCm0fsqjwfa3wWHkYdFBxjQN2p/1fRnGmDkSK4ArGY/h52Pe5kAKjdekI+MCn6SZwjX5SuhHIutpthxetzGqAQE219MFJUupJyaL/uq6VQVeEdeAVIbgCssl8GvpqeDHVk6AdTHw00EoE+OUAIMjJYAQsh/pEcCIFT14a9RwLB/LCTAksU6Afgekp5tWQjQfNI85OPLN8zhTlOAtApApWnKj/RcgJYQzAiwQiMAN0vylTq8aABIgE+Teg80PAku7FHR75sgP+ufYEj7lHJ/HNf+utfXvuYXULUQQMRcowbYNTLJjQAkm9MQxEWZ3Px5De0xEhsBlBU5PVWK4PAosylpmRFgad7SgnwaB0I2AMocyxMVP9mUlZGiXrjjYuHcrROpDZCgJ4QZbQCBALZH/izTvwl+Kdgr+3v12V8F+UVB4ObYsS6cGJG0Y76WECKMC3m9rvv982H3CimceYbKlhIlgv7QbUW9S7lnmg8pT3AqiC0BBMCxiAIm3CrlSOc7iUR+MBbmF09kD4X208IAJgLQFDH1ZV+DvOA/xHXxZ8LfaPG9aJCxhAUCJ16UCDAyqXieAbP8JUt0O85IAHF9kG9KL6KxPzjEhRWg8gBovuwSFoYvsVEVQhACUJ8hmQCW83Wsj+xgQW/Br+/5JgCeFfo5E+CpO0IACDqEnBPiRVkrjEraNMsUgzc+E7h4if+kK1uNS5yfP6JxgHzupzScHlisxjKjfEBAPG3lWEwAFXqBAqZ3ffZTCDDIFX/nnD+S7KHDr4L/og+RiqOTRydtnG1JwmjcA1crpJwb0/FlDhkgekoxCd4LcBuMQFNccIU/WbzkzReiJkBCguP49+f6l+Z/xeofGw36RhmdtG4+jMS49CKFVAgZq4E2RhnlbJRuIVbGv3MCqJdcDs35xYZIr9ysgLIGsJTH1gH7iu1FS+V5y19/XngxhNERZPrZDzJXDBg42Ib/EC/4s5RfAX+b1Ye0uy4vvfSSvutFfSclQPFcp26GfWU+LoEG865WOA+2AtFtXyBgguAuUBJ75ALG6pbmFXgmwCoCN71SAW+NIosK0p/vM1BL+xQJ0MfsB+gnvudbRt+RAOaUr1Ea/sqsr0EMkZcE7EH7XpR3yjImqXhhgRNuVgL4FXkUqgRQi5IPx+qWFgToMHbWFTIB4FcHDfA2IECCEwHsbwBkD/65m38uBBC9/x4I8JJfIdwAf8YkrV9a4NJ7XgjwNk28MqsRskrH340EEM9Hmy4EgGetChDqLHclC+cUv7zxvvLfTX8evxvOnBFkQr9vgvzYvwf4h+hpH4r3R/L+O45+//gLPHghaX2+W0/HZOwXECpx7F2HuCvx3gmsWrXKFwGWoxRBSLAVllMWvxskU4BOANtbPwbAn3RMMP6km5vxTx7dJe4fC/yQAFbVT+Xll8H/TOg+TVQOjE0qXn77CFDggwBOKsVAAFob1jYr3ubKB4/25fSjAM1qaAKAReHsgZhGJ5O1wUF95CSAPi4/9yP/tp82/Ac5rP34kz70w6L7HeF/WQX/ZW8CTx0LpoDl7gAKHeVXCATLBQiIBhZn4eUYDHmbFyCHl8sTNyOAZmAwAhR4ElSS2ABrAAEGSAqgkQRwcv4qhp8zAUSHDjXtVfB9y4vQBvBCgOUFBdFpCrGjlxs6Xiolb3O4zesCkwZQCLCCs038API2lhW0MNE4C94lBBCgd3zyW/H/u63+h+irPyXtR1/8Ocz8LzdWXkwqLvBAAGKo2deDi60uF9THxKyjtp2uAQhsb/OzJBuAHpbnBUSAAnmVb1pwYthFUYi4nNmVyxd8EBz0uPLaV0f4E+gLf73M//bELznT31X7xwZ9qD6S1hd4H8bLOdKLrd5D00pSGffGZT4CaoWb6pYJUGAigGZAilAzZaGfhVcBHxAbwOtbX/2Z/zbXrznpi+FvNPu9ITypMQRgqNLeWmx5FawD/NJaX+zy5eqUrpqFy8myQfckGAhgIQpde0qmB7qsaDeKzoV1wSH458H6eSaAV/Xv4Ph18vm+aLP8YiEvJhVke5C5QBbCXw7P1n9lmQf17Ys3ZQBaRvSK5ctFvy0mgGoJcvjf8UoAXfcvN5sViADpzz/u+DO/3gkwKCYEeNFGAIUGk6KSl5Nu1l64AP6H/2prwf/wO5bKynIox4DAzwOlBz/dunXrhtWrlufNz8pKg5KVLb5pzp0AyhSgeuMKPNntMgGIOBFA2i1pAIVTkABr05/v45UA0gQgeH4HOaf+mPx+quq3Tvx8/HMQX37pxRfGjHn++ecH9O3bt7c/6TWxV6+JkiRaJYgleeqq4k/3H4Pc+LR4TV5WalrWfPpsnxcNgCxBowZANp62XpTtNQYYJAD8oIJ3NdZpsfgDQABvL/2nBJDHv/Cbngb8Rww1P+dpNvwsHh+A+cSXxz7/PMQ6Dskv//ZP/uSngdsgLX72Fx06gwt26dIL8AZxYumn5eX71wMaZC1dvGIVRG75itskMgHekckQLQHWeSaAq/33lJPbX3H5O6t+Pu4nvfzCgN5dAAR/3fKPbCj95L777vtJs582+8lPfvLT++5r1qz5fff99KfNmjX7KZD74AfcuA99a968eUsozZvTb6I05wLK39fMcK3WcXG9egEevFNevX9NdvZie0zgHThAG4+5TAAD9MYNojHgHjBdvMOqAioFH8NtW7LibWgD9O7rdwGQYPmdN4kAypO+poXfC4wAQqiXuO3BwH/peTDi/5b2/X0IGYDiHwVum0DiAEYRujRvTvd3iAMsCF24unPBguWrCnCProB+g3dWkC8rKBJvryJ6/x1KiXcYINIXSpd3WGG2saJgFSbAah8EAMC7EQB8KViXPsg/AQb6JoDR7WM2/VFE9+VJL/aNi8NqHg7IZoG7RAATWrfErQEkCB6rLZy79O0VK0wgYCDephAwbAzlhD8r2Ac/YRUCE9gAq9eufsejrFiOz6HnIoEEkFtasC7ojQDWCUBP/jYGfXX8zQs/PPhf6hv3C6Tdm/30J3cYccC9ZkTYl2bNW7X6WStw8B97JSZf+CR7qSMUEgRRSTQEEM4Vr682BhBgQO/H3a0A9+HvFPU3OX1Nsz/K5Hn55TG943DPNx2k/s+RCICkRevWSA8EL3wyt2DV2nebjgL4/NVroyGAS1MQAXq7EcCr+rc98CFN/kz/o0c3OPZY+788aUyXvwaatmVz1u+QCfSjmfhFEL7LG5gBgQPN3KHX0cc7mrduGQi07RW8unWhEwFiIqvXNhEBBvXuc1sJIAd9xMEPZNLLvYHVB+Z8YINj8/2uJgD4bH5/IPC/eiVfXbG46bB/9913fRIAuYosiofsxkbg0rUebAD8tOgA3/ir+X76M17K0u/lSUD5N2v+ExPEzRgYAeNhiQACZWyANlPo0EycIpSilgvRb2AmiEvcvTVrxYq7RgMAxgCY37Ud4wvUpWvcCSDmfw52tP8MUX82/ctPeSnWH0L/pUljwdzfqnkzt653AyZg2xmgwHOm6OQxssVCNEyWZs1/Fgh0CR7LXrLCFwf8EQYRwNPgp6afg+UhOoKG9Bvo/ssP5PUvTqs/SgAD/ka3v7r0f2lS318Gmv+0cei76AUJeNHGCDRTTX5i6GFp7lg5KNDqTwOdEssX5Be4dLyOgR8GBFbHSp1IrmBHAtA3Pw9wXf/p+p+84g2944cb/0T/a36/Sb1/GmgZEIZqE0lA0N7Y69eseYsWXDOYCOBSJTi/OWh6r71rlnqCX3Lv+WBAExGgT4IHAgz0RYCRAgFGSS95os/3a/hP7BIgnrbbSACCrp0Azb3gD0qBeatZ80Cvd4uXNiEB3mkCAqzY4EIAawDYIQAg2n6S+feCYfFP/f5xgebcyGs6Ash1i/Dy5b5oA8gEsDSsBXJVAmOwywc7lroSQHf4iztvDwH49YAN0NsF/4H2/C/V/oP4m170pT/roUT9AP4t/ihK3H0RRizavIUKr0oBnQBW2xDuvz/QaxvQAX7xX+FVIzQBARZ/4LAKSHD2/xqC/+I7Xtm7+6WnfMe+IK3+XyL2f5dASwfNT6bqKEQ7LSDUqVt4ErYBJ+NfK4/2PhjoVVa4FOfgRBm5dSTAmihciqvcCDAgtgSQXvQzyqj+KQFoqgew/wKtmjkRwMtEbDPQKYMUVFtwiREB/qh5s5ZtAr2uLFyKKFBg9sA1igBRaIB337URYMkSSoB+jinA1vnfkP+hev5GSau/sS/o2h8l+g/4afOWMtwmU1yS5uSIDrntVAGwQDNjbfg43G7Zsrk6x9svxKpv0bx1678IJNaG8mCWyHJPCkDdcxuNQESAlXQK0N8GKD8B4JT+K/2ms5D0NcbJ/BNSPV+KCzRXx3vzaAkg639YtHXrllgDtJCrbN2yZWsirdRDYE8L2UZA35pLW3r7WrX+2c+aJ34aWozeE+CNAPJ+3wSIMjqACbByJbIBEsiPPRseAbKM/yHm0Y8JYEz7GDtWwh9P/Rj+SXGB1s2cCID2UKTQB+1/9KcFHo5YcWhMaQVOaAGQVud7owbgB8AZsMbWFGh+SYEOzbkl2aIFbWMgLrhqASDAe87dHw1qgdVQ3n//fQo62Fq7Fu1UaYD3rHZiB3pSaMkHYBUwALl7HRTAIBv+hqd+9MCPwfZ/UUjwndT3p61bsDka/9Wcb5QArVsp49WgmZvLDABQtmrVsqWBAK1amfw8iDWt0LXAH/CPKJtWZCdtYKvWLVvAPKFWAtmANANLgT3ZK95++73G+v4Jjqs5wAEANxbuHqaiYL0alVm9llZkpeI6TICEJiCAnvYpGP9CgnfcH7UWNa3ZDGDa2jMBmgvjspU+1BFeLRExmisTB2MbFjLmW4mbgLCtW7VEcwWuGy9UsF8xkLgvO2rYCdpgaK9G45sB7EKAtba5YPVaRwJsSB/SB/1ijGYDWCcA9kOvxvifnvalvOJHGv5AAfQOPNBSJQCfbHnyhTMBWmiavZmBALKeR5C2FDW76WqtsYHHCcDsjxbGlUSzloEu66KNCxJEZWQZvgHMiNXvmPBfG5U1AAgwqE8/FxfgIDcCjFCXf6PHWJ/0V5/zeekXgVZsdNL1ntKnyphs1UJTEeL5tDJham4FTT4rAVpo5qTKAFpRK0wAMgu0ai2bFrTVLQOJV5eujZICZIAbGaASQCsVDQHMfoAE/AbYAQ4KwPDU9ygz/uT1fQbtjxRAa9p3zVuiSb4Vts5bCDNCq9YGAuACQGMT3AUCGFYQCGmKFFDWoorX/AwyAVozHQL0PaymJZsUWraQWdgcq4C4HYVRJwjZNMBaGA6OOQGWrzMTQPr1x6gJoMb9DE/5vvRL5APiI5JJS74CpwS4H+1vJREAbrVo2Qrn9bckxp5MgJbEQEPGnTSf00upBGjeColJDaDFJSNACxMBmrUKJNYvaIwVwI0/ADdXAcQGsE0B0RCgoNhCALML0BT9Gaq/6F/O+3HCH/oAWxDYWiqDriVT2hIBZA0ADsmnSipAHPywYCtyvLWBAOa1oE4AppdgNQIBhNXrnwa6nI1RdhBAW5wC5Mm+6Qgg/gSMCX/lvR9S9GeMLe3vRcNDvpPiAj+Th2MLWe+SFZciIhYtZEi5X45bBK1bqZ4Bo4IXIW6umB6GoQ4JIlqvLbl92PLPg8cWxypBTJwCGAEQCRprBMIXjnxoeDBEfBU4w16MAGjvfXJ45lNO+1Lxf74lBU9yyyjGdXN10BoX7y3JIWKb8Ue+lOrdCCCada3ktaDJzyCoihaUNw8GetVmNx0B1hL/z9oYEGCjTgAxB2yg9PonXQGMQK99E+x/p+GvP+QPZoA/hd3HHDWS4w2Zdc2Rb0ggQMtWGDBMDVFlY6Spbf/H8O8fA2l9//33Q19QCwpzy1ZODGglWIvcGpRtRFimFayIOJPQ/HR/a3weMFLuD8SFVi1uOgIYxOAN9PTQCCRAP28EeMpCgBEjdQIYI386ASbGoTUgdcmh8SoTAHW0RADkkmtJiaITgM7q1JnXChEAmhStKcuaQfuOmXnwzx9TbdHqfsiGlhoBWrXkNgJYrdzfGtQGa4TcxYTCBAB1w40/CyTuX3BbCRCtyflR+pA+A7UXQSoGAIVeMQCF1P8RI8z+nxfH2t/yMwnPAM2by770FrIGaNVaJQAL1ijL/5aCDUFrUyy+lmyKaSVbg/ezL/eD/1sxqrSA7EEiaImWqJggpIBQ5V8GelVmN/qRMJ0A76yOMQGADUAJwN4SxH8GbrAp/G988YMbAUwKYBJZAzQn3d2SK9sWzQWkWksrMsGsYyYgVLqSPm/dUrAsiAaQVX1LATpyHOmi1q3oJoOTF5FtCE5bdPyPWwmU+rNAl3eXx54AQGV/8AH48v77sQAfEYDZAH1pOAD/DuAgVQE8ZX/3h/iuf+Or3oyv+Zk06WUUB2yOonWwX0k3Q8WP0WjZTEIJSSsGbmuBFveLSFJwWhGT0EAA9Tx+jK1ByR6pUEvhVF6RpCFIvc3/IrhjaawI8D4BPLBqzeo1awoLC0X0349m9mczwHsbgwoB0DuiBwwYZMFfVABDdfxHm577MKl//LKXXwZatyQhPglCQgB8RGEA7HqirFUtbCfA/Y4EEI/x/XhXK7nyVtwmYNqAk4PX/GAgsXKhkQDvvfeewfdji9yuLnyPAr56deA9KIWFIgXgefoCgFzkPSLqhem31WtXMwLAV4MzAhgMQJ0AcgRIxN8bAV6eNOZPWv2xOoRdCND6fpIUQAjQyoAknuyRbeabAC0lAhBNoLBLqKi1hQCtwELwavZq2vus69/jkHBkUOzWsogrJIIdQeictWtFAmAdsVrBXiGAfDmyG/PnQ+oIgu+JSkiwvAbIbAHgH/zCj39L+L+g2f8mBfDypL6BPxOHsGSptSDYqQpeNNdIroeMmQyUtqeFyRXYms8p96OK73ephRJUPNKKRIuQPBDoUrp4Fet5YQxCywADtuo9DzkD0OrDHDATQJP34EFSgikPcG1Jb/AjO5gnUCMA+fVHa/4//a0PGf8xBvxN6h9Kb1cCSMY5JsD9AglEK58dpxVxukjQab5Ds2gEUJRGy5b3O8l/D8RlrVv9Huhl8AEjQ6zX31lDx+1qMgptNv1qAS1MgDVECgvBx9q16GMt/4shLURn0DOZl0AmAK5izZpVH8qu4AQeBDA9AKL5f7Wn/4z2nwV/YAM+0FodwAIBWvCkvdb3M23NpgkWQ2gpDkUBOFYl1w33c5fg/d5EsUC8ygMtHwx+ugIhDBGBczyBY/Ua4rYRcFvDhbt1VhOMEeAQr1WBNSZRCOAq0smrNkoEEH8JxpQDrOd/eyHAy3YC3G8iAECU2FjcZ6cTgLt6WxgMAUmPi8qBOIZcBnCjCXD/A4HE8rf4INYdt2udCLBWwJaD1RQE+EgkQD/1p4AGyjaA+KPPI4w/9qM++aUpAPG1nRN/ed/PNGeKPB+04AMbdqqMjL4I9C7R4uq5erAMqF3wjhsSrgSQDoJloF2slavygXjW6o/EWIDyW3CEAIOMKQDKT/0ZX/xgXP1zGfvXTGHff49J69ZtwDJgwbvvKohgWExoKSgaEW4CAhTuSh/CEsITpCjgQC0NlP/qz1Dtp95t+Nv1/6RJz//0gfvvVfkZWAde8EyAtR8QVD74AHn6OAEEKqCUMCcKrPFGAIleq3cAAiQQNzD6KXjjcyDaAwBqAsho02t/VO2v4J80IPD/GObOuwfEB0xteUAt8wAr+ADewDsBASrzUXav0uvmUfkB+aMSQEAXEuAdwTJcs9aJAl7sAmgD7Eh/nv9gnI0AegTIkgHkoP/1N3cn9b2HCfBAm0CXvcvFtdwaJwI4W2prWEaQTACXOcQTAT4BBBiICGB+EtzyAtCRxhQAh+R/EwF6B/6H536/HSxhFyZINkoAAYpXSVk7MSDAO5AApgHvPimYrgxLbA0OeXzgQOgG7GtMBFfmfyEHyPDuLwcDYJJ3ArgABMFBAN2PvyC5/4FG4hVz+ctAXMEa5OrT7XpvBFBBozmB3DJY648ARttza3AQJoD5XYCGJDDy/peRlpf+e9T/kAC9IAEoincbgI2VNvfFTV0PCMCMgFgQYO1qFVnzRKCxwGQnou2CYr8EgC8AGumFAK6/7pEUF/h/72ECtIwLFq9cRacA5zWbfQKgW4QA766KigB2nbBiY3AQCgNLUSCYCzJ4MF8CKBFA0/yvLwG9EOB/sCn3XpMH27T8dXBrwapVjSSAcAIkgGZJ0FUD/W4iwAcOk0IBJEA/7W3gIgGkFeBQbgCq+MsG4MvuP+8DCPDfH7hH8X/ggT+//y+DnyxdtWZtjAmgyfvvv19YWLjufW9V4twSnlEEnw1EnkBFARhdACwFGCWAjbK//UmwACbZf90JEOAvfoDIKoR98EHwvyD8SKvgviWQAO+//z7vcKX/339fx1OlANlTWPheYPW6deuU8uvWFRZu2rSpqHAdObaOiBL35XYg3gPPg7HJDfgXQxJsBDC6gAAByA9/IQ8Qf/cffQD4JS8/7gVtgLtReQtIqsA+aBILAR78abD0bRiFNY3HQtfd4uAvxCF+QICioiKWIYL/Fm0iAg4VwSqKsKxTUgI++KBQlLXrijaBT6A6XvdMAO4AGCH7gLWfevdGgElx9/3VvUyAQPDA22veKxRyehiUyvZaOfCvrN3JzsLC1YgARArXFunC8SdlJF2BeMG3cekNK8f0TlAJoDwIqmaA4hRgFAeEGkB9/4/nH/iLu+9/+MQG/dMR0PEzIfpgjBkiw20gQOKxFby3i4xDHu0uKnScvSm2a9cG1roQQJFCvRpYE5ge8CFIiXWAAP1kE0DyAQ1VnwIQCTBatABeNC4BJ7kQQB9qvBPh4LJ2vY0AVtB8EY0Wf5B9iMfkSz9ooYRAgELDcAQgFBJo12F8MSymcYtgKwIEKGQjfN3atb4IsE47ug7tWls8tveAvgnCw6ADZReA6bd/Rwm//Elf/2gOATn+jCdYBpoGl7ex550BDCBbjU5TgDy4VX0vEOABtTGQAAVrsEGm62NBV9PMrcJ1EBT4IZBAwG0dJABHz4SpAwFsZdb+bmLvBJkAA60EkH/5UyQAG/3S+Hf5HdemIMCD3gggTeoOBFDOtxLgAZ0AbQKJ5QVr1lsmZAofN9cFOAt54SKZACJrPDBgnTsBCo9N7D0QJgIkDDCagPpTwGIWgE4A7+MfOYIU4NR51dsUYJyLnYniakSIVTq04QHdCqTS1oUAazmQOpprLQQwWAvrvBFAL0gczGUTew9I4C+EZwRQ08Ck34AkS8DR7A3AlifAXAjQ7M/55KyMKg0ea0f7YQApabPwvVXgUQABKlfwkeo9Z08tHTUBnAryCEN5Uu9BEgEGSQQwvgdM/vG/KBUAIMB9AgEe0AHXTUKZBG3aYLVsAQ4cxk7ZNiZ8zHtjJm3atP0jQIC1sRBOgNVr3QlQKC88TWbHOuHYKkCAwUomoPFdECOUKMBoV/zdp4D7/tI2Ss2dijoWCoVP3tJBaGODuU2T49+m3U/gFKAnavlL4eXegUK4DDQRgBiZ3Di01oMNUsmbWPjO0UYSwPoQiH0BmJSUhD7j7vOHwr1BgEaogsA6h1nDbGgY9Im8tfpLKwEMMwCdAMxvgPY6/ycR8UsAAVdP6rxNGyMF2rS5HTNAm3bNDARYi/I+oyZAUezIRAlQeDjYe2CfPn3hG0ESBtnzAGQfgJAAhN8CMNa7AZCU1EgC6HDa0SQKQqJBGwsxDPrG8ar2Mqh6oAEqC2ICEidAoSGR1ONQtymOwr1B+LuhffsNHJAw0CUVGL8KXHsJgPkdkO74J8U1b+PS7W5ItXnQFUlMECMBZAvRWFEbfiF+ojcBGuBOEqBwXZHFDmBxR2Q7FO5IR78d229AQsJAFwXACACWf/pbYF/y5gKyEqCNgmYbr0PVMhbb4H9MBeCaBIQIAWziF3CNAH+ECbDGGMJ//30viCsFA4U+LEfzyrNQ8zFsWD+2dwLOCPVBAOkpQD8ESBIJcN9fxYYAbdrYCOAEqqQOTAxoJAECiZVL7TZ/NJYA9wS62naFCN91GvhCtBBHkIs++P8m9h7Yt+9A5AqWc4FNbwOCESBCgLHaW4C8hIDMBDBo6KaWJr4acgQVYPRVIHD83m0AI4xQoJ+EjosCbBeYvtevX8/zAOTxXkgR3lS0CYUW1iPhVYry3tmk3oMGyvmgT1kIQNeA5seA/RkAiABt29w5aWKmYQKsxSNtnezWQR2/fn0hG4Xgb6FomiHzjGOEh/y6kgAbt+sgyIWYHfAbdBGi2R2u9QvRwULi84FxR0kYbbC8VxHEBNC9AENtbkDDL0D7XQHceQJ40xHRHaWu4FXQ8bJpE3W8oUwtNjhx2AfHZUUCgBLrTG5dqgHQxF1SXLRhA+MPchStKypkW4QA6zZuxPM8ElED0Ho3FhV+HhwwuNEE8G8A/GcgwIXV6/lcS9AupLAARAg8rAwuUGj27JeUFAVKwEcJkaJoRDuxpGhdycoxjw8mDwXKuSA6AcRUUDEP+CUvBEhKuosI4GH2dzESnI7CQ8AIrF29vihaWYfh4XgB6AIljULfLJtgQHjQQP2tIGoyKMZ/lPIqAB8uAGcCkL4ke9oCMXZt28Zwpi2tlkPntT50ZltDs/AeQ3PbN0usbgQByPiUBm8gxthjQfFAYzaY7AWmJqD5TVDC+38nRUMABghHqm3bGCgIUk1bC4Bt23mux8JLdkDd3755Ym1hcexwajICFO4JDhjoSgAhE8SFAJ4VgMMUwPBqJPiMSYxQapVtfRHAjLXFD/CTxKuFMYWriQhQ9MHmiVQFRE2Al3+oBGjTtAQojjkBYo9/0eoKMgcMMBFghJYMKAaCvL0JwAi/iQBUR8dA/be1SExq0w6YCNA88UpjbYDbQ4CincFByAYcMFjyBBsIMFqJBPp5EtBAgNbt7ASICiYX8F0IYDvoVIu2jfUO+B/aADEnQFGTSOGxpN5PDZJmAAT/ENMbwYV3Qfh7FNQLAQj03ocqK4m+tDOqEizt27dzrNbMD6HudiYKqLwAxdqDK7WD/zdLrH3vh0GATUeDfTABWEY4wt4jATwlgiZ5J0BbgpQXCqCyHAkTATByCJN2DgRoh0W3Edu2b0cgRf8oEdrJBCBXaU8EbCICFMWWAE2Df8nGjfuRGTiI5oMOeeop64+Cay+D8ZIHkpSU5H0KYKNJg0JT02Bgt3PU7wgTDkw7ZeQK3yl0Uj3Skfa8EpuCaSfU8sMhQNHGD04Eew+RY8HmOJDhbUCeooAWArS0EIC7XUzUYNM16XcOTVuVHiJ6HTpwAih1mQnAr9jOnQByS9COn8TaBigKFK1rGgJsXLd9Yu+njMkAZgXwglkBTPJhAEAC/Je/b2+31nBPW006SgBRdANdA87BSGzHwVULtTMQwF4GF4AaINZG4DojehutZ6xfT0JAdo/zunVFJSUb15YGe8NXw+uxYCUQrBHgpWjXgAIByMRKZ2E8+NsxQE1YtSMH2mkEEJf87VTguJnRTjTqyPVtg7stq6kdx1dXTQpB2qNYQGEhi8S7GGJKmC4GUwC8shsBYJniErwQGOqdAGN9ESDJkQDQtkK91o7rcdLh7SwEaNeeEgBiR82udu00Asiqm1h47QhY0uBt50wAfAYx8S0EIG2mzegQgKuATes9EUCK/Yv5OsoqYL3xVFOYXyWAhVrri8FZJZs2FW5Nfz7hKY0AI0YYCPCCbQaISgOgkS5aasJoUueANqKuVtS8RafLGgJnapBjckGVAFIUgVGGn2ayXIV2tGv/UDNMgPei0AAKlGgTxgKKi7WqSjZsKDHEfJmsK3ScVTZt2gBLFRevORbsPVh/KniEEAjmBPDnA0hKSvJoAwimdDtq4OuDUdbDtN91PNro1jtdGRhqxARo07atxVIg63toSoqWYFu8PpSmIbz50E9gMAgoWIfojjxcbdFAHAGABNi2pcRJikr8y5bt24Bs3bp1U2VSb7D8kx8KHKEkg5LHgW1xYN8E6NDOYOm3ky02IwMUSxBji5OAyQE0sSC8OnQgqFH/Ahun7ZjeASVIqXbSwpKzpwMVmQDiGoMygBAARQNLtmzxjIU+fEUBMAU+ijkBNmzZRmXrmomAAUYCjBwlEmDsC4a3gfl2AmACSOs26kyTVuzI20PmVTTPt0OIU4OxHfXPoIHdrh2jTluCi4ganxf46G0vE6Cd5Flo157yooNEAMaSdjoBqEIABLhUWOwZ/y1btrgToKSJBOG/Hr43eohpESj/LIj5dXBRE0AY6XKXYl8b3cPnWGnljzu/PbEjZCvcTID2EgHUetpJrqV2HFmZAG2li9DDcm2AAFeABoglSIESNCk0DQmKiwtLg4MGKumAkg9AnAHGGiaAaGwAeUIlQ450ZzvZP0PX6e2EPu+ApmURJFKbhC0Z28KQNhuJiqennQSvyAD5uDI7UAK0RFOAfzEbc1QDNBkBgBSWBwcMGCK+GEJwApkCwQ4/CMbQt+PPCSD5T4y92b6tNvWqqNAvJu9te4E7rJCVAJrQ5nSQPQ7uBFgbzYxtMehvAwFKwFLg+UFDdQtAeieYTwIkeSCAOHQ5klLft+WLebrm7qBNzx3kiV5lAJ6caaF2nvFvr7IRr/bbKRSRSrVrhzRASWM0gIp10xOgGOiA0X2GmgigZgJ4JcAkHwQg2JkIIKDFvC5GAlCCyHCpFkM7P+PfRABqdLSzEaAD0gCrY0+AkqYkQAl0B0zsbUkGH61lA7vbgEm+CdDWpHyViE9bm5oXl+cqVqrP2AcBVFNRgJpS7yF6D2w2erh14tVVRU4Yu+OvlAmUNLUUF6/ZuzKp91MjpGQgCwFeaowbWLEBkD1Hbet2RljbqQ5/cdFtWgFIk4s8kuGV0MKPAGc0JuRNgwjHHnpIqwgSYHURw1QcuUWOCz4XDdDEsmlN8SdJz/d5XlgEiE8DSHGgRmuA//r3HMQO7TVPsL5HNvLatevAjMZ2kp4WcMHQtKdbvJQAnIRee9XkdyCAAzs6PNwSEsB5be9GAOWIfwJEMV0Ur19THpzYd8gInwSYFBUB8LSNCUB8MdCrI3UycvlwArC9RkRks/whLioBBM2tD1/JtOd1m67mSIBC/GhPVFaAAbzbQ4Di4sIDB4JjHyc/D+JAgJfcCeBsBP63v5dBYwB1MK+spHVB+9tEACcF4EKA6FYBVgLclikAyfriCyuTxvR+Cr4XeoSUDU7eCun9iVBHG+C/yRqZAqV1MxqG7V063KjBO8gMcCCPfk29IjMHnAkQjdFumTduHwFKtq7fcyEdUGDwyFEjlFygF3y9EyTJMwHaC2BZepzzRB3eYM9DZhhQYZFZ7XXXgScC+LYCGqEBbM7g20eAkm1bCneUpSdNHDpYeivEGPtvg056OToCqDqZgNXeNOTaS2suDq7RnDfMAfrqTWCVOpHoKwCjCmCKxUCA6jXrizb+QAmwtaRoTUl5cTDpRUED6L8N+CMBzGtAvAxsIgJs2yZ5iH1X43ga31+0fv3q9fvKgy+M1F4M6v2lAM4E+K8PaWpZsQO8aeIOVhQ4+g91MK0TTeBajQ2lDJ8CrARYXexEABiEdUNBJcA2R8C3CaLsh3XyY7wA3SwhJwnnw2zRwuL0MfypcMdfB4+SAA/JWkDG0TrFtvc8TYsawkQA2ZJwrvohbVni5AdojWwA1ql2uEqkjt9mBBRxwn0KsDBgm1EMhyQCANlYtDs4YpSZAC95ejOoBwI8JK6pzAPZpw/GZr+315eAGgFkJxGciTrwVYoYEESTBNzzkCKkzo5/SmIB22wEoL2tYm0kgCc/wDZfBNimHxEKYwKsLw0+NXqUPAW4KoAk/D98J7SXKUAiQAcnAjzUwb8opMIsa895QVB7GIhQjOx6SF+YPGRRHgr8gAB/BjQATAgyqGRH7Myo3SECFJYnDR7jkwDB9W+uThw/wSaJSOCfLn/9T7pXJdYE0M0DOicwAnTwTAC+xwK/cOBf/jx4txBgmw+R9dLG1SIB1N8GMIeCk/YdOOGAvyBd/uSfDE484yTAXfbK6l/ve3Fx1l5eLujLgg4PiQSwrB9kDfAQoQr6+pDIFJEwYKutLwKUuBBgm6dloM0KdGTKNvtZReu2Txw6eqT0bkjz8wCcAOn7P08cN8EjATQ3TYeH5KHoOLMrEPG4svBXqUvB9CFhBhAuaxzZEgFwu50I8E9tgtWFQnd7zM10GrgB80kldp3hG3/lrHUb33xpxOhR5ifCzAQIfuUVf0wArY8NBBCHugEgCoAyV7QXw4HqolA+/WFCAAfpYFP1ylzB5X8HyxvnCbwLCLB+L1wE8N8IdidA0ifnveIPCPAvbgRo74cAEtJkdn+4KQiApxcXAnT4x3uAAEUnyCKAB4LMCeGMAMHvg+MneCbAvwkIUK2qEEBW1RLOMoAKJx4yaGUpLqig/7BJ50uk6SAZDVYrkMg/d+gUPLbOx2MhHoAKuLiMnMGMhgCFZUlDxii5QE4EeDlYtWTC+AnjvRLg5yIGzBgjk+xDHRxMbUExKPjB72zbjr8wo3siwEOq1oF1P2yXjh3igvuLmpAALi4d0bMTNQGKizdPHDFGei3MWMOvw7Dx/3LS5g8njJswHgoAePx4NwL8ineoYZp10MftOzgvxnS8JIY8bNAAbKfEBacrPOwkHdvHBfc2lgAlKgFMa3e3Zd3mzZ7RVxjwYfHn6WPE34gSCWAa/5PePJ74ynhRPBPAbGd1MO9gw7sDBs4yfcvThBF/CUUTxB06CAqFGftmzKXdHdvGJf/WkQDborABnAnw4Yf0Q8Jz40ZDtbzshx9Kp+D1P5SS7cVng3wGoA8FjtWeCaYKYGLweGjcuPHjvFKA2gA2AtiHnoxdUxLg4Ye9E0DWAG3iMreiZ0NxZxIRwNi2NRoCOImJANv8EgCdg9q8efumamACiNlAIgG0SODE4LFdE2QF4MyBLn/SybH7XRjgeqZFfUtnPGxtgTq83XS+Ip0e7FJYXFzsRIAdH8r6YJsL/jvdCLBlC/2Qd5MUD0W24T2bN2/eIp+DD8PnVT9+88URo9UpgL4VQA0ETQyW/y743DgoHjXAk//dOwEedpiCH/Ir0RBA44MbAVp32bu+uHjTJuO6jY60LSUbGPyqBWYgAPoEwnch2Qb/34Z376T7yV8EPfq2bRvAejMqyAQ+FVxcTIvjPeAfLFhSsnVDOZ4B1GSAl0y/Ef1y0oXffjjhlXFEvCiBJ/+808MPR6kDTAs4pxoUzI0oy4vIhxsnnVr0qiwsgjm2xcVC2H1LiRj/LQGDb1uJU4hm506OpSsBduwAe+CHQgB0HByAZXfs3CEQYAcqvUMhAGVHyb5JgACjpHxQGwEA/juqiQIwMMBMgL/q2MQEeJgB30gCOPNBMyXAZ+dmva4Wbtvy0YcfbpXSMLZCUAiuO1C/EwjJJyKABLtIgJ2+hZwbxZk7N+8KjhrBHwq1EwDhX753+wmuADQKmAgw7K/+VTejjTg+zA88bDHejDTi/gAbvbDB1tFAAMoUbxpfk86BXjdXb/sIi6zJpVEmEkCGXZdoCLBT0hW+Tiw+lZQwWiIAWQZi+EUb8KWkYwdLvgpJ+MsUMBFg+D/8878IZnNHxeZWnC3OBDCNY7m0XYV07Nixo8uoVtpIz0JCzieV0L2dAxNvfrBNwX6bxgRlB0csVgRQKvchW3e899JQnQDMDcRfDznpxaTtuzZvr53w3LhXXrExwECB4T//x38xdq7kbXtIIoBpPcf7XdYHXoZtR46j7ZjzaepxToDEm4XOBHCWmBDArWKnBhSdCg7Cb4aQNYD+YpiXkjZv27Lj2JJxr8gEcFsPjov7238Tx9tDzsPPo0j+ZB8M0FWBAwH4ebb9nVsn1hdta4zcaQJ8tH/iUPxyKMkEUAkw6eWXkn63ftO2jZewCegwDagsGN/lf/6Kdxv4eDgWIhDAS/GmIkDHDsHqDU1HAHvJbTGSTaeCT40eyTSAQADlmVCw/l+/qWTbhlN4BnhFmQXsDBg/octfd+qoKNOOsWGBV+moibuStxNAOKVT+7jQvi2xJcDuwLbY4esqOzZPHDHaOAVIBHgpKb18/caSko3bsyH2VLxQYDz0BHU0ycPO5pc2vu3j1D8BWF0uLepooK5IgD/tsrukkRAYNMDtk6JTSYNHjxw5ymAEiovAl5LWHyjeunFLyYZjwWdfUcSBAzhW2P9vzASwjiwHEI27rbg7oM9Ok/YIB2S7kx5XdnRu1qu+8AdMgM27Xh87YhR+PdgoKwFemhg8tncjMBc+LPlgf6JGAH0uUHwDw3/+y05SBzuOQkcCmPF10iIdrQR4WAdYFJTz3VE7rhAALgK2bostBW4jAYouJz1OFAAmgOIHQvi/mBQ8tWUzdnJt+nCCTgCVApoq6PK3dyMBOj7sqCBoVR2dpPODiVfX31UE8GU9bKoIDsKvBxo9Gq8DdAK8ODG4eV/RZvSu4W0bti8Z99wrZrEzgFqBhu5+mCvVhx3mBW0KMAFm3YhOXAwIbAL8TVzy/uImIMCHyHlvNNqgfBg9AXYQQf7qLZsnDuSvCBVfDUH9QC9C62/b5q1b8U1urAwNf+UVvwyYEN+20698DnpXfDoBcUFPPSNqGlj51LllrwvrrR2t97uIn1BAWd4FGsUlPxPA1aR+yuthJD/gyy+NnRQ88LtN6DXjyGew8SawAZ977rnhw93nAcESGN754V95Gm/egenUycvw9cqXaBsWh/yAjReNAFv0cP9WDIIQ1t+6dcdW3wTYjARWsX1TefB58o5AhQA4FeBFAP/msk2bt3EClNxMhAQYPny4FzVA8R/HjYAYEaDTXUKAjh2DxzbQ3qEoYVGzL1C/b926efv27ZtRAbRpI4Ce/rEFFge1onNwpsfWrb/dKiV9UALwPUorPvwQtwMmDIAVwOaJQ+AbokaOFAlA8R/7wqTgmgsfFcssvDbh2eGIAMgScFUEAHz4b8KTf93JU197hL+zgObD2swQlUYRnIRGY9A8A/yXLuXrAbZb8ejcAuGBuOIxRjsf/93KCPDJ1s1MtpMyuhGIgomMHlu2f/zRR4gAKOi4ZTs4cReUj7dvpxaDTICdsIisRnZuBwT46KMd27eijJHi2qQBI4YO1WwA6AV+8YWxScH1NXuJ7UfbseOTzxEBEAWweFAD4B9YCP5KBsgXLtYjOmge6+cOhEYRAMwA63du2fLhh1QJbN36IQDqkx1gc8fH2xkBdu786KOP0bFdu3Z8smP7x1s++eST324FAMIUj20eYwE01cN2xJvQoiWVYAWApoCReArg+WAvvDAxKbi58pPN25Vzt/9uyfBnn5MIoJNgHPIUK/YAnwMoQNGqZBcC+DjVRC6zfWqxIzv9U1xy2Q6p/9E3Ixq7PmYFP9nlDFHAG5K7PwWye9eundHJh7VJCSOGPk8JwH4lYswosO5/s/rEjq07tLq3HQuh8f+cSALwBZgFIgN0i3BC/N909mXExWiZ5sOiNDSok4vhEHdfr3DRJztjLl4JQCRaAlRPShhB3xSNfQBjgDHwUlJS8Njl0i0fAs5SAvz2t+ScLZXBYQYCPAftQnUWUDjQ5Red7mYCdO4UBQE6/V3wSskPlgAlF5J64ykADv9RIwEZRgPNn15+tXxXiTQJgemKKIAN1ZAAzz777HOSEK2gEkDUAxOebNc5iqnauy53GNydqFgvDAjQuZNvX0Pn5r3CW3Y2gXjKB9i9u3EE2LZtxydJffoOGjz4qcFPDR3xwsRJScHgmmOnSndu3qZUKRCgNvj0cEgAjQOECQ4GYdwvOtNBBUHBQ84DDQTwGjPESR2dLASwXMHpyp06tw9euXME2Nm48Q8Z8MmnwaSJE+H7fYIA+wPV5f++d+umzbt0q4JOAYAAiU8T/I0EeO45KwMmxP9vSIBfo77ujKRTJ2lsNpF0MoiFH/B/7xXHtQYWAFiFRdf927d/DD+230ECAJu0vHz/745V1l44W/H5rh3Fxdt+uxOuU6xm5baiqyIBjCx4RV0TvCIuBH59zxDgV53+LS5YWQII8PHHMSfAzttBACgbwRJ1O3w6ZMv2HTu3f4za40SAdYAAzz7zLBeEuUgEaBQON7oExg/7h193ioYAnWKMvuGKzvQw1xzXIjFctBP2WVRKoPEEiJn4oNFGSIBnnxEp8Kw6I2AvIXcOUAK8Mr7LX3emfS3DTzudGmxmcBzn506dNCyd4JdqdOeG0CxqScb9l14XtjYRIgFvmDVy9O+MQn8gAjyDxJ0DyoIQfOvytxz2zg5YmO03j6FBpdpOXgVrpY6dO0mnUAKoFXfuACeApsF/W6AJoLPMIH4JcC3x6WcEefbZZwUyPPestDRULcFXxg2P+2VnOwE6GQY7nZodgOeodxaw9IS4xoC4OD41kVo7G6eszp3aJt5ctyu2mvgHQIDN1yZIBBCZ8JyqBPQ4wbhhcb8mMHG4DRE++qdzR2V8whEKkaBbaC3ZmULPIIqOAJ2ESlXtIeMPmNI8Mbwuxi6g3Z5XAYIHIEom7N4dnRth6+UJdAqQ4BdmBJEC+oow/uedPIFj1dL6YJQPN1YkAsgUEL7HNZt4s+i3TUWA3YGdt48An+7dy/w8ittHk08+2XrKogEUo0DwFEsEGD4u/h86exPLJN04AggFjNWQS7Cq8BTTSWtc64nhrTt+22RmecD76HUdwsbDYhV79vhQA1vPTPjNsGHPDAP/7AyA60KEP+bAcxoD4sxweyCASXE7mvkuBDByQDmEHcVU4qCd8EBiZNtHu5oMf2ID2JbjsSXAHiRioV17bLe2a9dHZyb0h/BjsVCATQF4OYDcAkwTAAbE/WtcVATQF2smZGX3goUAnTuzywl2naFRnclMIBLgXx5KDBd9hLIx0HreN8C7XCK4jAC7LEDqBMBHxe/CtLJbnmhEAu2F4x8TgFYGNh0IcMKRAJQDSoBAmgqGjxvW5R/jTPq+cQTglTgUdCBAZ50AnXGMSNwfFxfXNi4YKWIAubiCTeNzF+jwT70RgMzy/sXraYwAuzW9olTECTBMFAclIPFATB8ZN7zLz03TgDcCKEfcz2DLRHUlJ49/jQBxcXHCN7IRF/dAr2C4iCpP8Pm73/lAZSdVug5oERtg990ouzafEgnwtJEDki34rIkDr4x7Mu6XnhkgbgjfLQOWAclGeEcBUSqd/Qo98a/iEisvb2zSTr67CXBiwhMqAYY5rwiMWgBMAz//tS8c5LHeOSox4u+NDvi8Dq17BSN7t+39kQAY/6eftpoCzzxrChqLSiC+y792jmIoNkYaSYCOLeMSL1wt+qSJO5k4gu5G/Hfu3HIGEuBpAv/TVAdgEgwzUuA5hQbcEngyruOv42wSQ9j9gq1hj05s/1/jEpfc3LF196f/iQmwYzvSAE8LQnSBk0VoWBsiJTB++JNdOv+yszsB6K64KIc9hTE6jYMu/EC7LolLwrs3ABNu939eAuzeiQjwGygC/E7LAoEBXA/weWB4fJe4n//i13Gixa2P1Di6k+23IxlntBsao1bAeX8X1yuxNFJatPP26Nm7mABbTkx4DBMAc4CPfrtvQLcHh5NQEaQA5ECXuE6/+KWsClTVrYCI1mUaoKr+IARwm1fiiH/PSoD/1Ss7HD62deftmmibjACfftpoApyRCQDkN79x1gHPcPTVYCHjwDBIgrif/9MvfvHLX/+aI+akAeI8EaCTtrdTJ/8E+LPEyPodez/bfQ8QwI0BezQnhSw7zgsEYDTQODDM65oA+ojh5zjwZVg8oAEkQlznTr96+B//EbABya9/LZLCu2iLf0mD+JEHJoa3frZ39w+cAG7YeiTAeJUAgALwY5hX/5DJSwxNQ5I7Nnz4M8OeiH+yCxN1AP/q3zp1+pd/6djx3/7t4X8C8tA//uKhf/rFP//zL+A7ff7xF/ydb3//N/+73f/8279r/4uHO4KTfgX+/9XPoeC5wxcBHuwV3nE711pNQYA9e1yw3bt3rysB9u797Znxj0G4+6tKwGwSeggUGB405c+VwzQifIRU2L9//3hZniTCvugiNQnVNr7LP/shQNte4U9230ZpMgK4H3PjCSDAowr6pjUB3TBkjpgYYHnQWHvTwITYSRc/OuChLvsO3F4C7GwqDbDH5ZgzAfbs2Qk1gECA/hIFhnG/ACWEcU1geqQIzgOGxwuNL6CyvJUQccQjTYb93I81EReq3HmbCbDLPgz37ImdBvhsL9i9V44HOnBgz64TkABAKAH691fVwG9kJ5HVS2ybBoa7v4HMBL5vFfC3cd5twX8N1u/cdzugx8HZXYGdu80QfLaPFNr32Wef8T0OQo+bQN33GT6ACbDvM40A2spnz8cnxj/aXxHTfDBMsQlsC0OFAOZMQtObicc1lgDj437pXQX818TwDi8EYLA0ngC79+zbvW8fjxfvQ/LZZ3AfIQDbgwTAhYuj72wnPW4c1cDs+x04BE9FNaHTxXj1XlIhqW0v0ADjNALoJBAjRUYO6M5ByVP8ipcXETaWA8P+wbsZ8N/AMkBfBu7bZyTAPnfBPS4ARXdD2HdjAuz9bO++z/Yy+YwJ2tz3mSqwDDLkAZD0+D5+3l5m6wuyGxXk1e/FlfDju8VLg9ogAR7p399MAcEe+I0SL1QZYIwWO5oDNlugERzo0t4zAf6mywHjeN9rIIABGyNYMj5C/yMbYPfez6ISNOaNwhrYCNm/Z8+J4Y/0f8JGgP58EkB6QFsaGjOIlbwR+9uHxrmRwK8Z8Gvvk0CweqdJ4RsI0GgBDAigi0VHAO8Fo7jG57vOjAcEeOKJ/nbhDIAk0DwE9jjBs1q0yPAaMvyMWWy0wDjv/qCfJYa3GAige0ruNAE+2+eZAHvJlOCn9i8+Pj/+kSeeQAwgf9xMQrYqcEsjtCSP2CaCV15pvDkwzLMC+LNe17cYHGNNSwBi5GEzjiNHxaCh99MP4a8Z/n0sk3GvWts+Y7WEAHu+JQQg0t+dAVQNOKaQGZyEw+0Lw3HjPPxWgRcSPOnVG9AxLnTAkydgn7Hr9u83w8I6fv9+DisjwG6qBiR1IB3xQ4CDBw+yMoblIr/APicCXJvw6BNPyBR4wo0ASqjAygF7Srn1vaRuFHCjwZN/55EBrRLDJZ4Wcn4IsI/pjP37+fkSAfSpXbnSXuGSBw9+8cUXBw8eht8Pow1J4J6DuDFQ9u7f68F24TViAoRVAhjUAXcS8Q0wE3hlgGQTDmcpRFYXgYtr0MUQfNjrHFC/zef4p12H/vJvpl4GaO1hUwgjwKef4gU549B+bWjuly7nTQ4fPoz+7mOwHvzioFQpqxYXPHQIfJCL/C6MjUAXClj0AXMSO9LA6iw2vJLS/SdL3EjQ5e89EaBTXLCcWmb7rNkW+yAOh1VADkv9r6Mn7RYJsA8O2X37IH0OUi0uymFxzyGEkz9hp35BlIdyIYz9oUO4brB9+NMbsg3gjwMQ+d+4UuBZp5dQeXo1rR8CjO/yPz0xoCWYA0SjDAz3vYpbaP++wx4IQAFTxi7fDQnwW/gO0L0HhfHqKp4JQAvyE6ynwgPw+uyUw7uvje/5xBOPPfaYHwL0F4MFNG7kIYvQ7CV67hWjTSh7i40cMFNhfJf/5YUA/6fLjt3y9C0TAPp/DqMhiQmwnw2pLw7adDGfvEUFAQnwCfbAHfY8lH1MAY2SjwEBHsPiRwtoGQRy+ohJCzxjY4ElbOz+K3ZmdTDeq0vwLxLDO2T7zW78EQIcVNE1EwDMBdIMsW93YA9WBncdAfZ8fH5czycee/TRx9xZ8IQyCfS3LAxsQUPrPEBMQndXsTcCgD2eVoPtetV/4uIlEQ28w4c8E0DT8nsCezAXHAmgGpJI/zQ5Ac4M7wnwh/IYI4EDFczGIPETqolEXi1Cj6+p97wyGD+hvxefYKdg+BPNEkcjde/e/fCLqNQPH/zCSoCDaJ8EXQwIQOttYgKcGKcR4DEvBDC5CJ42pZJ5TSJ77pVXogwamhgw3ENcoH2v8CfHqD9FNOAgAQ4rs/rhg4c9E0ADGhBgzx7fBDh0Owiw+/x4SgCVAt7MAUM6qVPc+Bmn9YBRDXjKHZpgMAQ6e1EBOw8zXAUCUJQPfhYrAkguem8E8C0iXwVrVGmXcsru78f3YATQWeBOAg9eQvQKGts88KzrVDDOSwaZgQFPxv2rmz+416XSY8c+a0I5SI3AvU15lWP4JgABDhyLggA9H9XFhQNuruJhHp8we0577wT1DGjvJX3lFd9JZMO7tHPRAv8rMfLbe4AAnx04gE0P8E3zSR523vz0mqoBdD0QhTVgVAPWkOGzprePRDUVjFeVwC9clECotmmhQR3e5ARohHx6w0wAdw5o3qH+rlpAmwcsmUTO1sArXtPI4G8cd3FOFG3bS/QFNJXc/QR45JFHnUng1Tv0GxcWPOPNS+gQN9bzSW2/cY+/DnOmQNvE8La7jwCugSK99H60+jx8eL9j2oBaGTBgAQEeBQRA4qoGFCb01/WAvi5UWOD8NsJnPcSNPT9RMAF/PtnlV50dYkKhC5+4dH0j0+6g+CAAtOiOmUzTw8eOEEErD/y19CCP9B2FcsyrVUsXKMAGQPg/auWA+/LQPXvgaS/WwHMWTfCKt3WB3VP8ZJfOVq/AX/YKf6LO2fLCMBZWQMBpOB88SKPOh0tLS8vKykoBkKWlYBt94N2lpUeZoKgO+X7owIFSImgbnl5a+sU+R9XBUwv27PqWEIAqAXdFIFOgf38PqwKUUCqtCkUWPMvcA9b3kHlcGRp9RFAV9O8CxrprSAAGZA/SEB+xr4+V4tW1RSfvN2rrzw5zWKAcChzTi/CkjC9KD2MRQD569PBnYBMdAaQQDyACHHUUGPOj8pmu0XiscM+u88O7P6KIhr62MnzMSQn85jcuOURPOyWTml9H6DGn3CFeMPzJLmb3cKe4t8v38hjeYdktU1p29NBhS0re/v2wd/cbOvgLDNnx4+DjyBHwEVA088FSsLeUbWDUQEl0BpGyYxT2I6gOgQBHD7kQQJQjun/o6CGRAN0e6dmzpzMFPFmFrhQQI4amiJElbGxJJfSjBbBFMKxLl7hf6nNB5yCdBGC8j6oATICDoKMP8Yysg0rU4ChMvADzsKphj1Icy8jYVQnwGdLyTAP4gJOO8C98FD7M08YQjXFQmzCAEKCnRgLEAp0MzlFD53xi+UlTtGkzB59TpgLr2tBTAgk1BhAHOv1SWReEavbi4c19vAcPm7w6WvoXHIlgOB5UbetSGYHSL7QpQCTAwdKjvglwqNQfAQ4fthmB34IpoKeZAQj9R/ysDJ/o7+U5Q5eHTRkHTFFDTwxALLDFjNArjOL+5sE27f5PJ0CEjs0Sw7s+O1ZaetCVAIqDD8ANNTOcqDm8yBYzEOAAW6fh2QTbeUAOR0kAb+VQzYdKD7ObQ+ktYr7Qnmt+CUApECUB0IpAooCFAfb3DrzSmLghIkEwmJjYqxd6WUmXxG8/KwXdCQgg5t1KI4YvmslurAsOH6az7DHKC4zLQWyTl0oEEHIF9+8/yAAsjWoK8CqYimUHoL3Co1voRlhGkDQFGEjwqO9QgXtWufZeQq/JI8P9pA5YzYFxoZvhSCRcsSE7lP1VeB8ytiAQhz/juXMHZQIc1nM9AVvISGQEwEDiMkcOfSEQoFRMEQDfZQL4mdGjIwBBnBLgC6oEjn6hEOARoyp41OArbEzAUJsHHJwDjYobm+MF40Jfbvjoo117Sssrvzq0p8yZAGCRVnbwC2jPQSRlAsD+BR8KAY7SlBCBAGhNd1iIzx0mCzpynbLDh6DFqMphMEd8gZd0yEFw+AuyxCtlK4SysiPwA5mb9DSg9cvIfAM/gQV6TIkSHTiGgsdgCvieE4DhbpwNTMrgMR8mYX/35BEPbyR0ziYeN85DMtkEQIDqvbDrUaIm7J4yotpZNFUKmx4rOwb+lZUhtJA1D511iBxgnX5MdOIdRv0vZAYdhnuOgingAMDn2AEYtkNBuwMHEFyAJcfg3gPHSpETT5UD4P9DwIiDJZBAmsAJ5gjF/MixY0fgxzHYQnoaWDiiWongqti3Y+gLqOTAgdIv9ooE6Mnw72lkgbN/yC8JzC+i8vSYIf1Z6+GveDQIVA1wYe8XR0o/492D/uB/SEDvMAwOYCBA5x8qpV1IjpSWgSMHhJ0H+LHPWO8fOVoaEE4i1zwCUePXOYK2TXLkSCmrtgwAfwxBf4SfpZ6KeMHZYK0WlDhy6HMwBfTsKTNA2Orp7h5wySTr7zd3wKsWcH7EzFELjAtdhYP3gNonfAyhjta77Mgx78JpAc4LHLt9UkY8R2VeCh85dHl413iZAT17qozQnAO+QgXukYLfPK14iHyZAxb4HdLKx4UuAR1fqveGUQ3HQpqeAAJ5if/JEwG+2KMQQMLezAKHpaG39aFlWcBzym1eQmsmoXVdYE4jAauA0ttJgLLywLEvsSpAwlUw1zVlzurFVfscQeMeiUUDGGs4DAnQM75HDwP6ki7wYQ5E+6Ah/70C48rgWd+KYBx7/4SSQ/JK6NKh0tIybQz5g1UA0wUyQAA0QJnbABlqGCE6VI9gc84gpDT6ViaGCLxImTgzUFUBLIgjxEg4vKcOEKBHfLxFC9gpYLcGnnjisSe8pZDob6jlr6V8Wn8NEXMRPWcMF9iUgG4PQAIc1VZdOphoN/9WJlPkCPH2C4e5MNucEIBGhejKDW0cIVEeiIZYQAnm0GKkwBGfvgB0Pl4xHOFhpSOoAwgBAP49euhawBMDJCrIj5Y85oEAIg2eFl5I9vTTrs8ZWmJGHozCV0LfGXxvCBZx3JYp/Y/Hbhke3XD5TTrSgIhgm5eVlZcjAoiQHL3DUkZnvMO7rwEboAcTPwxw9xIiBjzmYxbgyQNWCsg/WeH9ASMpqzBU+7kFBHWA67gyDU6Hs6UgW5Mf/VIhACPPnZdjRw6Gx4sE6BHfM9YccDUKrb5ib6mEXlKIFB0ApgDoS/FPABPU7mACwO82DcBaclQlgLMW8OQeNK0LXZaH+pOmrk5Cx1cTOjAAfg4P1R4qLbVMmIIBYNeg/NgRT5NwQFQhd5VAAvRkwx9ToWcPFwLITHBLKicE0Cjg60VEDgRQkweIl/AVB3Ng6gV7/O2IaDfbMfXXzYG7b/AT+Tg8gWqA7t17KLqgh5UAphQip3iRu4PA9Ly57CZ0eOXAc1pGsV0LQBWwoPKQE7iuGsC3BO4exJX7+jycSDVAd8iAeMkgAFs9FRqIzuJoJgPXV1FZXkpntQmfcXo1pYUASypLrbr4CLTbjhwxD1XkivdqaJfdlQRQZM9NkQDde3SXNABTCooiMBoFj5pchAB218fM3JYGFH/775qa7AGn19W/X+lg5SHorcM/egIcsbHK8/xypJETiOn8PZFEbgRCBsj40x1ezMJHvYSLLARwTCVyWRKIieXeODB+Y/kxZSmGwKHuGbQakAy8I0zKeEGzr4Z+o64XagQecTErZBWkWevME9iYRZ/hfEEDEMTRRMC3XN0D9nWBLWZEcH/Mcy4Zx9+aP2LUAhYCPDf+8wNlBs/IUeytRVMAXvDrq0MEKvOjiHZjGS94hHmHYI3Q148IUE79sX4J8CVqEnQvSs0+XhEjAsSzgU8IgLbj4zkBovESQpXgFDEyPWNinwzoJODy4yWenjR9dsKJf/93MwHKKyrKy00EAHsJAY6XAwKUlZcdEQlQXiYSADp/MT+gGxC5gsudBZADnHJM312Gd+qHxFJQLEdcrnuijBCAId1dFq8OAm8mIbEJnExDt6lgmEtSsS19iHEALA8QAU6cKCuPViCkEHIjkvpGRUVFoMxDncwBoR77kocjjJCWGU9jWst+0S//vezzm0FCAKP06NGjh3cSeHISPfqY2+Kgf3/rUyZP/8Ytm9D2LjqaRYYIcPnf/92OSFlZmWcWeJOK0wGXofjll0JO3zG6j4kYZnIhAChNTj1C0sbKcB36JUGR0gpIgB5ekBcIYA0dWghgeLrE0TLs39+aPyATwLQsoEFDIwHwdPDMhOuHwbj4Su8UQoBjQh99aUILfpQdsZyv7f7yq681AsCpRriiyRNlsfl1JSANcxSdNFoAykWJHXH4ZqirO/74Jx2FLasOMGeTunkKPLysWrEHFBaYs8rNjuLhzyTe/OKYERGgrCuO84mczurKqBNs/i+9qYBKGwEqkGi+BhqdFB8V5I4coRJ2egUVMfFAqbb8+MkKfqf0EZPaJfHdJOgNBDC5iAji0FVk1QQ9PXHAcw6J86MFwzy+lvK5V55OvLnHRgDJkiMbtMhJ2H8VJ49LhrhWjSACAcorbBpAIwA17p0W/cfFy4j4V9hPrKgAN8B4zi5ateEJ0xzAPUHSepBTAqoBR8tAe8qEvoHgEduTRkZ74Anre6olChgUgS1UNPzp4M1D5UbriHQLS61iBMCdexJ/qP0qYm0kALABKipUnvCvx6kgaNEfaegfd+LAcVhYQN8uX5K2gkuKD48dOTHMyQrsLjuETGJUAgajwEaAx5wI4PgOEsNMMEzxD5lY8EzwD4cqCMIVCiwm1fmlgutRBwaYCABIE5Bgh1VUcNhOnjwu6nKNABZcGQGsLdNJcxxfVry9veHhbgRwxh8SAGiD+PhoMwge8+kqthHA7Bt49hktd2B46FJpudyNjl143LlMhQcJEG6Ui9Pvcb3c8aNecLReF+0+7s89/ClzBHT3sRpEkwCzDx0NQw+RIxQvcHz1gPUtxdIrip/29NqBZ4dvrCwrt3Skl472RwAEtIEAzudExwFHAlQg7VLhkwDdulFDoIfsHqY2IbcNe/rKK31Ue+LwMcdkMmMaEf3muiwQIwVPTzhxjMKA9a1j17vhU+FKAFAmoBgax48fdzrn+HEvw1ivw7ksLK67j/ciR0A3IOijm4p/N0UDcALE61OBMCVENSH4e9DsN9JvGLmsCrg18HRiuJTAoHej1m8moI770wCQAIIRSJSCs3gigA/NYS9zuPrd+K7dBJHhR3uMEUKNALLbwFPw0LYs9Pp2SmlGcDEHnqUhw/6JNw/Bnvjyy4ovNfxc+9i3CqAEoGZhhUeJKQEcypQevja8a/duqkgEUOYACrPmJezh6iry88ixx4eOxV+v8PD2kWee7R+8edTb2PM2QD0gCaaAykrJM+CNAdhfh0/8UlkXKOsN8ueYMwHglY+bMgK6dnMQcUHQQ4waGYe+s0HwiJdVgZpXrFLB9us1XlYFzwwb/vY3x0+cEBdlZmwd1LTQ0Q6FxFVAJSYA44AnJSAUdDrluEAAypjjiqrA5x8/igsqAeFg1+5dXbDX1wRGAog74xuVWe4cMHJJHnGMFfSfcIb1iAULuAx3Q6bCdfCrBEBSVVVZDrQB/IekHH8jH/Ju6kZkBU6frqoU/rLSlVWoHNqGAQx4Zlk5jFiWffllOfIdk3K8ehR/Qv9KryyJ7woFIU6+dbUYhc6RIpkBjqsBmQs4fURdG0qhY5efN3VSApJ/CJkAXyEkvvqqqqqK9DHqPx69+erL8iqhgzkGlZUnThC4WLeCukRMKymYFD74ZJB4yDsBENU8EKCSE6CynNxKZTnbXa7cCTuFxI9uPNk1XiIA54NfAmAKxLsRQA0dkZjhI+qy0OklJNafOTdRQNACw0KXTqj9oBCgXEFJlFOnTlXq+50JUFkZqK6urvQvFHFKNJkAXsR4D/LR8t3QE9BVZwDZ092wMOzhRgGRAFE8afLYo495ejOhJyUg/4bV0+OvfXkiqq6rZgTwKqxodeDCherTp10RdpGqqtNEqojYy4q2g5EFp09j0leWl11dEN9VFUQFxRoQp4Ue7sII4DGl8NFHPb+z/DG/HOCKAMwAByurPPQ1HHC+4HGorCZQBcHzQQAjuFWcAWdOcwIwS0M8RyZAuZEh5RVof9Wx8PCu3dSBrxKA6QLiGvAyHUhEsPBA9ww84vZeOsfnjp1iRYgCSy59WclGkG0UVZ32Pj5dS4FrBBBqJjSrGN8qaVNQq1BpsXG4NMX/zBlemgWVWEOqTASQ7pScVY6uVRqB64Cukvonk4FpSSDPCzEkgNe3UTk+ZmaPFkISPNN/QvjwV1+dFsWKmsoPI1dcVUWVhQBUmRNwqxiTqpiaPy3WW3VaE3JtSgBe+rS2JEEFpbsjp+CKPn+iq0IARoGubotDbf7vbuaAzTCUkO/p9GpCT79a4EaA4M3PlW50GthSr5lgRgUcCQDBOB04zTrbSSrEUmCU8/neVJoWEBhwWt4hrEmrKKVOE90inHLm0E3qC+pqFnzEsi5Q4DcrBcoAW/KI+ZFDh9ixaSZwnQiG9R//bXnV11+f9iEm5KrEGdmMjrC7ouJ4ANmUZJx7JIDn9kmCWmX0S5hOKsfkLb+wIb4rh9/CAyfvkPRYgeEZI9F17CNi+Kj5tVTyW0geE+KGLtljwx4L3iyttPSiopNPG3uOlUEjk1OBagKTADs7gJaOdrY0QhSYT5o1gHIfEgEqK3//eYSsBEXdbyVAN0vSQHdnAkQTNHY3CtAPGT3m9lpCQoAnxn9faYJA7CBKAAf8hYEszNo2AlSUl5VjAvgG3wtdVL/wGd8EqKr6+stvTvTv2u22EsA5XOD6iIHtESPdOcQTBn7zNFAAZfZONJtWVqUszNHOCJWXVeIpoNIDoBJNLJwRdlf4ESNp8I5SoAJ6dHUUL1ECOVTg8GRJj55O6oA+f+45k0w2CJSkAf6c+aOJ4aNOo4hahI7Tp++RWlEBCFCNl+JVHga9OwF4majgNzCgouIoTA00D/1u1ASUSOCRAO5rxcY9bGb2F5tzBp4Y/vmlk1V2HUqHf6WL8tTOA7rgZMVpK1OqwBSACFAlLP8cCEDKVBFVVCkfrRJXBdHBX1mlHzrxh1C8Wfd36yatAbA7UMwVcEgk9kIBH/bAo9JbCB7Tf/Ta+ZWETwRvKgpAjwUiApRXVZl6z9q5J1HCvdLRdPQCtI5WUQ3gPglwHwFbZsrGh2Ru2hqkb8rX0O/u5CFoB3omgONkIDxS0L1bvIUA8f4XBeprKGQGOBMAUOCRxJuHTxsJIASF8fQv9exJiLDH4YYLSgQAf4+eC9RUVHmbAlwJcPqMnQBkh7pfv4Z+9OszX0YmdI23Tv3iVnd5NrDMA0QD2KwB/cljcxaR05rgMddfsxLw75kYLtMXaOVq5L4KKPTjZ34vdhCfKJ00rNrVMgG+hdzSCWCaNQRfgeY3PM1dhtIMhvdUsBpFL3B5JfU5S65MmiRC6zl3uhY+IuJCABMfLBRQj3gIH5meMfH6jKH0SirdSfibnuNPfH3ytLJ4o4FbMa0KYVkuJmPQoSg80QWLVVXSb4BIVacryk3eRCRH6wJ18Jrnzp0DHX3OTQlUV587h0vhsCQMJSsEkPaotCExA+6hpAQ4d75G8WsCzrAmnTlavyQexgS6Gj3C6mJA2ugexYMFnm0CyUnY0z2JyPSIUf9Hhn9+9vhpEwF0TzueCpRIMJt6cemTFb+vFPsWHuYRfwgZ+FeNBhao8Frg8olTp87W1NRUV8N/0BI4deoUPJf8wV/Pnj0L/sEysBSTCxdA1WfhN3i8uhoVPAvOPFVVdQoJOvu0XB91VFGzA5cUok2nYJwSXOgsPeVQOBTftVvXrp6Wg55cA9ExwDGXiCsFIwPMU0H/nsM3Xiol3Qn6kPQa7o+z8OOUOqBO0+6CmRzwtKpK1OFVKCWAni52emW1Lgiv6vL6QH05gRCJYMlJCh/AKpQSpZLUTo7WnDt7tqqSUa5KCQ9RY1+xOtng52EuXDcodeLEqdNnPr8ZdGVAN1EFREcAVz54I4D7i2o5/uM+v1pWyTsTjwGiIs9aoy3oAByv1XpCj3xGlYUAWBOUXw9c//Krr74Srn/69Fdffa3IV0Qo2EydgFaAwwixr74BB74Bgk74Bh3Ra/oahjvU28IX+KYa2QLwPOrGRuVR2a/21gMdEO/NHeSPAGpmefcesfENPPKohx8y6jHhxJWKajqGKk29xT94f0mboD8RNlXor6nPBROL4geg+gpslIUD4XI0ueNpwU3OYcWv2H9k0BqVhz//klVOle+pX/Jk127d7IFBmQBGB6FDtMhD2DCKN9E4Jw/0fzQ+MfzNcdAFcGatcbfBnLrRtcvl/DFiZ1QQAlR5JAAuqNp5Z1j4NwrxdipYxx66dD6xK/QJ2p1C3RQSeEwmxytCjwToEe/nteX6a4gEFdBzWDDy5UnUf+eBNCry5oUAqicX2vGAAGVVfjAEq4AzhtgDP7uqpikI8PvTvz9Z8U0kMV5jAN1QXELdjAQASsA+ETBXsadVYbw7C/REMpxSit5R+sSj3ce/fbOU9V8jxpC38JxeAKaehwORY5V+rnPOTVH5JYD36PLpiuORJcO7Kl5B4YkBTwRw0gI9PK8LolQDLKf4sUe7DUv8/rujZ07fUakqjwACVMWSAI1msqMcDUMl0C3eRoCu8izg8kiR/vJB7+tCX6kDYg4ZUgGPdn8k8cNIecXpOyxVxwABvvRjst1ZOXfuZE3kc2AJMC0gzfddbZmC9gcKu3t/EZ223xsDHtVY8MQj3R+dEIpcOnLnOxQRoLwGGXXnfhgMOHviWiQ0HuAM3xwgOQMdUkXNFLAoAF+uIZJR6ClkjD4ee7Rn9/6JoUh96cmv7wIClP/gCAAY8PmV70NgIuiKY39qcoAXBohxIc8MMO+Fv2yI31XoZU34SI9u8cMT3418d7T8ruhPRICqC9X+rIA73eqKo6WXIp8Hx8eTlwcI9oBXFRBNjKC746PnLm8egeD37N4VoB/6PnLl6Mm7ZkhFAg211d4IgOJA586dO3enGQCfkj5UG4l8MLxrDzkcaPYKdI2OAdrrZ3Ag0aAI4lEKgeFHK1hSeQ/QtJ7DJiSGzkdufnWi4i7SqQ2BhjrqA2LQnjtXU2UiAJgrZAKAXTV3hgGnTx4tjUxABNAeG9O1AM0WUN4vI75rSAoXawzoxs/SXkyD30kUz95HxyZ8gHt3vDiNHzYuMRj6PBy5WXW0IrZTomFnDRzQ5HEttyXZGUQA6IWUpAbHffGYJws7dTfRCU2rEeRmyTf81ffDfRJAGb3xrtKTvXXWeCi+J99iaSa8CfGPDhs+fEJiYjC44PNr4fDNb44frThxwu/dSzCfdEUf7K6pBnjCsN45mQAmpL4FBLhx9uxZ3MHsbw2nBDS8z+J6maDd+Cz0wevDRZ09Uae0MlVREODs6drP+3ft7pYQ0s2wTmwagTx4YhiAfPgEADqEPbTk8xPfhyORmzcvfX380KGvfi+EcJw6Ct7c12YCmIe/UNkZSgCow89VmV04LMp++lQdIEC4EkXxIZhnq6svoIDyhQsksgy+4WMXLlQjYhFBpVHkHx5GV4XaAWyeAR8XuGZgzELu53PoFK420Jeqymo4l9TQ0jVnznDA6fXPMpqiOz9x9sTNBfHdu+vzvulZYmoi9g8SSYydkBpDoewlSzZ8fuI8hBxK+ObN+toL5eVlJ06cgJ10Gt0ATHI9cfrMOXY3MsLo7mAvfYMOVV9AmRagaM2FC0gDk86n6hidcxb2KD527nwNTs6AqRvnTiPIUEGEH4nXn0MEgHWcPxG+FbgVPuVMAKQMJAKcvXBWJgBuTw0iAPmQBJXB12YEUCYcQenUnD/Pz+QEUGo8EQkKM4AWCjRQokfXIBiNUCKxkZuwOlLlzZt/AHjXXKiu/P2JE/DtSCdPnj5z6uzl2m9wkgxjMOPzObtQAlA0z5FRrREAlxYIUIOAIgQ4ZyQAhwB0IiJAOT14Fur+s+jsatJkhgtR/SgfCH/lUwApgDZRDdV0pmA3VENO5JXyj3O6DcLPp8c0AhwnD4woMQBj2jBRAE+GPz9x8uTRoyfBx0n4xkvpNxpPnjxR8Xv4kqbjX/++Ar66+PhJmlQNX8UOTzxxQjoJvg4bvrDxDKj15PEz56EmPvfNN2drvjkHKHwe8/gbHV39dvjdkk45z/tB6N6aGpK6dU7qNVQZKUsPk5qMp0KAziF9XQ4JECmvrSWHqymT2KYMDqtFxlcZzlzX6LtpQhkd99ys1ErXnHOUL+kTQyIBuloJAP+Gbp5AKvfrM+dOnxUmVmydIP0EFfXZS+ftlzVFKhHGp89+fQYRoObUWZEAnoTeLdWy5+yn1ti7poYpBjM+tLepFqmuLo9AAlSKKKh9L94FomZ0BCCXrea32VgClH9PXh4iBn262kyAbl3juyZGTtQYIVQDpd/4JMDX54QV9Dc1Z+8UAeAF2Xx63gcBqJa5UGMlj2+pqfZ9SrU4xbnJmSvvxitAd7M9OoYNgOHh02dtKKK0JA9XtS5QOAEaJa60t44ZP2NHaDQiQG0tPbdGmn6jAx6ffLqpCXDyZrBrNz3+ayVA1/h3w2cumggAN8+cP+cJO0eUG4//nSFAw5Va1dCIDnb5xCgqoZOLlyYcFx8athGAhQfAn2DkRO1FdSjTjTOetXUMUHbsx0aX8YdfAyRAfXV1TJhb08h6qP3iSQ1UhIfzR0W6Ob1EBg1/YACUna2xEsB7I5uWALdZztYhAly/qwggWosOJsB3S4TnBLqZXh4jeQCGnz91uvqbc2YC/KeV09cBARpuhStt9niNbJza5xfqG2g8kfAatLraubqzZWAG6O7lQSH4pXvXJ9797vhpszUXk570Me3GoIMaMcKk86srww0NjgRQVycOBIgNAzgBXAqWR8Y7PyYiPj3eNT5087htLfefmgARRAC0DjR7DriDij0SaC7mw/RwKkhNQDcNcOYPH8R37eqNAOD/YOToOUcCNJa8oiO7pokJEL0RSJ7/ZASooQQ47Yk8Tm6bWFu6fPaxrwG6e4vSdYMLgENnvBGg8SqhpvEGVaNUjZ9l4MVzkVvQBojUeILt/Hn0cb6R9+zJQXb+nLNG+UpcAzjjD8f/IQVXjQCkUbGYFfxqgIsxJ4C9BeclB+XFi2AVCFYBtxrqzl8UUSRhu7M09oejUTb3JG9Sjejp9dt2afH3zTffWIrhI2duhtwfFu9KvIOJEH/5+ijmes5rHorWhNgswUg8qPHmAxiWOv8AzEQX8JlfGakXa+swAW6Fa+su1tbWXgTiQAC4+6ITrtQSdDIUXcwTHtLy7gVytAG6xgcjn59qbE9fpF1zzhzGvcgLuNRCioIvoCZ4ysVauVkXDXLOuW5KADzF18A6a2r4ZGAmAKy3JnyLEuAKJAAUYoGRYDAlANp54UJ1Te1ZHiYW7LUabiVK53MRDiuCjl1g4WocNEZZAOQq5+TIJ8ytuP5BvBcNAEgC8D+Mot9i3JrG5s9KgXp5eNKWoUvTruEJEPI98L5j5jAN+vJ6auAQO1dLOxoTAOyUO6WWCUCIlqV1S50vgECsdNSJqA6hL2uEwSVcCtZbTQkQqb2Kr8RfHyEQoOas8GaIs+IRu2gEcCpqr4EuO0TlATAo86QA4BNk/UPhzzFgDOQaUjfvT50ANSQlAl1f6BheXmltrbINCQw+MK35HYpdXC29akUXRABztzp2nA+pijACXLnKmUfe8wAFFaN/6QY/YhVc5vz5b75xK19TYznIzyKTynlOgKsbPCmAHl2HbwifOIvMBm5V1JC6wTQJPs6ePQ+bqVsaqJSw/IXf0D2h0t9IACraTey1b+g3khBTy0Y8mKVpdk21NGBrNA1Qq/S+cAEXFnkkQMOVq1dr2YxTW+vBrpcSBPlkQ2cc1KUmc99uH3h3JR31pADigfl34ubx82ddVyUuK3u5M84bi9pzNOw3dd64itINADCt1xoMZWMnIpVjNK7wRq0IQs3FhlsNDYgA4au1teI1ay/4XMwKsYCaaALKogXo6sC++bYHBQDxj1w62RjXjtebcFx6e6hEJECtRgCYgXOeFSQpmvZOVAztGnEfJQDZPB0G+CMCICNAIkBtteu4UXNepJFkp715wFmGv7Ea8xJATQfuOiwUKT/TqOU8aaqr40IlQE2NJw0gloYvCDlvWQTwwzV8onH1QTHMeRZpTY2c5HcazACUANXqJe+E1JiSQ7VSJ80+AOkJEaz+D7m4tdwFLnygcW0HkU36NdEGBsS6L140E4Auv/mM7+pNMrln6FoQdyvyA2Ib4FbDZXkKuFvEhFKV+kNimgD1MCwYqT1xrtEEIMnYNedc8Y/exyA2xEoAZ3slqpF28WJdQwMjQPicyIBGjtumJMBZ1yUgdP6A4V9hMv64m88bYGr+tZUBNaIPgKdlO2XY0W62gKqDUQNZa0i9ki0WwXjVryuk2l+sPQdMAEqAW5GaqAlw2yKhqLdO3lwS75T7A9Z+XccviFwoN9uPnAB+W+1EAjhHoNU/nqKRoXYB29F2w92lm3Uw+KMexoxrxTw0GIT48SLCgosXq9EMQAlQ/cMgwFk4AcRbx3737l27Dg9GwuWV31jQZ885g1bXNE4ZyeOPLYfPqwmSXmJlF93xdyEAvR41WbHJd96grKm1WSsSoKG+VmCA1wVN00Y+TXIC/XSA5U2B8L1Bw4Pf3ywvr7EO/8rKypoq7pdpTPqznMIqZ7Pyinkp0RJznFEumsMLeKldo2bMuITelLtkwZba6nCDQIBb4arqWt8Lgds6+KFUhEOmH5JGaV8wOgzgj5w6YWkWft95ZdWZ83CcouV1Y2wq+gQGBff8ebaWU0qdPy8FzAh2lk6Wl4OG3sbYeyUAvr5WPSBADVYAlACR38sEuOglZF1zm/E/W3v+ya7d9TVAtx7QLIxPDEUi1V+eRXr4vJkA8C9KAT9/vtFGNX/kzoEAagqFaBNaCWBGQdIu+LLIOVDjaJsr1z9//gwxaWobJAI01EVBgNstFZGgbgB06wHHfvzw4OeRm7XlNbxnbASIicRC+dm6VbDHXKagRjD4dL1EgIaGSGWtxQeht0MjyEV+wEd83MkEVqwhHKI9Kv6IJLL6EPjw1UtLwjfrKs5ecllbxdJpJUKo4EV7gX7HR9A32cC7KN0oq7vWCAIrjP/qBFBBEa58UYPoNJkBKAFuRS5cQHZgrS58J2nH5cuXRZsRbF8Uj/BNHl8CeplHN2uhlruM5AJ8A4VyAqybDgNwZu3Fb1HpU6dOhIEGiMcPhPWI746mgvhhicG34ct3Tsotqa0GxpQYqzp/9vJ5MXYGg7UXQLWom7799iKPuSEtXAvvg8pZ0MSz6BvtTxSjE65Gegkf+BZ1wmXUarGD4M2AZgl7LrMjtd9+e/YCjBSeZ/WgXhYQIFFn/A3vlOLHtCyqs5rhpcIJexJIg0yAhoZw7ZUrV4wEkHIUxDs2yWXTAfkuavm9X9YqlnoTnwIJAAS+jyKcKAV8hicGQ+cjke9PnDqH6S4RQApXwhGrxp1ray+xa9C2ocQOCgCt8fz5Syg6otyREwEAubQRItw9HzDS+XI9hiFo2SkwQO5ynQCw1y+cOvH9LYUAtyLVV69evcxZ50CAS5cuiaCBTf4VHECH+ZXlNog5L6i0RACptEgAUCecBS5/n/hk//j4/sOHJwLsN8AX8Fw6dfrMWXRYZlGNQAAUfv/mmzMSJWppU4VuJE2kkKDDl4iA6/MbpQ1ERzQC0MO0J9hJNVS98z4Tbpl0K/m4JHaPEQsLAWiLLBoAVHvhQnlEJgByBQACACVQZ7iaaUxftIo+b/DmfvvtRaeKeUGzejl/NhI+8fnnJ75Hb2j5rqbizPnzdLJjw4lPedRGp3Ml0ow4xcfx7oQbdLpRL+J6vgCTplgNerfWsbeF3Rd1rco3Llxq0AhwK3Kl/uo1JN8CIfPSt3AAfqs3+1vTTu1i6ORvSWmJDRaRCupy6dK3Z2qu3vzDlXPnv/r9mTPnFXroxgfpi2+/BbP6OW04IDY6tQT9+bYx+LufzwvoRZWe+PZbQ3XfMlFu2k6Aq1cvMAUgEKCh/srVumvX6urqLt7VAlfbFxuJy70vkv6XD9VdvVzfYCAASgtBBLhy99/fjwRoBAHqLnIFIBKg4crVy4gAdT8S4J4mwJVrDUYC3ArXXq2r+2EQ4O7u+9rGmo4xbo5CgFpBAUgEiFAC/EiBxhp+3969BKiru95gJgB0BsGl4I/wW3rSZmLLqzbqVmo69eLYCENxdUUgKgCZAJEfCRATAtTeXQRQ9tQ1WAmAVMCPBLBpdmpZWRQ8Vv3Yd9lUk4AwvXi6guQcxn+qJQUg2QCAA9d+JID7bGof3tEP/Ka3G6lzvb7BgQDADryLrMC6u1AJREkAU4fWuZ/pggPFqc60Uz0fNb6u7pysAFQCNISv1F2+jDlwWRYawRX3XKRRPbLBT7oI/bTkHPjBa6yrVT1Nlw1C68QfPApzUbg0vMBlvhPvOn9RaqDiHtbdxeqdXbzEilxSO5drXV43uisFQ7Rde9ksFPHLV9l1BdSkgnWCsJATq4QDVHeFCjpaT0Yw9OldqwMa/coVWrL+SrjBkQC3IlfrLnsVYwdKGHICWDvCQgAZRUYA5WShEeI3zwQwUFshgMsYkISnEGA+4PDqZfCn1lAJfCaf7oIgynXTU9iQEmKOUn3wGnVXqWAC1MPqLvJRh9sB5Pvvryj4awQAk4BFA5h0gkCAOu2kS5c4AYSDdZBiYGDxUW3qTERijQCskoviWGssAUBD7QSAChGpgct1gpMEjU/aTnJ7oP+xOriM7g0CTwnAEEBXo6XZwETNkvoPnlEnCRjWV+AFrqC6eFmZAFcxAeDRK8icu3IFXYvifzlyy40ADWFUEVAnVzUhN4O+yc2rw+XRh7SfdKRQ3RUUdJYL1ZEJ6zLrMFQGf9Mug08hSo4q3jqTsDmRf8VJM1drUT24teRkdFtXTLclfIUtkw7jnkbHYNP5vRn7DxFQ2UPv1tjlpG7LMdalooA7MZeuv3pVnQAMBLgVuYj65RoVoa5r19ABWFe92tdoNzpBgwFS/hpGk1ZbZ5Vrl0lBDIlSFDWnrvECaHUNX0HYp12N3ha/tFoGbsAWoWZdq79K4qmcADi6dkXqG3qDADm47zK5W6GPWLMg9qxgHdEAdbwluOAlvdVKQVRtff0VTQEYCAAZUMfxJ41Gigt+xzsuma556ZIDAa6RUo4EqK+vv3btklC+TiPANeXSjmwyEYy3xHTQvsfYIrEy/lEndtk1/k08FW+gfbDf1MqUglKvabdwydJqXhB91F/S8TcRoCF8sS6mcqnuR2lS8djBF/UJwEiAW5G6HwlwLxKgzoC/kQDQHQQMix879t6Si5FbXgnQED535Ypu5/0oP2j8w7c8EwA6BC/XX/+RAfeS3GjwToCGhob6umvXr//Ya/eKgFWgGX+LBoCGYP2PBLjnDQAHAtyKfHv9xrUfO+5ex99OgIZI3fUf7cB7Q67Vhht8EwAaguFoVYDq7I+RaBGIH8XjAsCKvwMBAAPq669G1edqRKju4o8EuINy2QF/JwLAwGD995ejgOnq1atNowAuX/6RA77lkhP+jgQADKj7Hsi174nATAND4N+UK6Af42epkPLMBwPi14RjasIAKWNREZejEakSp3tzuZBRX4m7LVcX6kbfiBWGg4YktMd7BH2//P33NIoo5ZBcI5U64u9MAKgDAOrXIfT16ANLHYrbgT118AMyQ4QC/QGFCGfILeAz0Z46lN5QV09OBsJuul4SdAzuk2FWy0jXkLu8XuBFvcQZ9HGVBljNQlurEgJ8+76OdwbvFXJRfJ50cr0ioIbv61nB79kG7VZ6b8AQh8F3sCa/yrpLqOY6KnMd775OTxWu74a/GwGAJXjzD3+4fv0P4ANeGP69Dl2E1/E39IH2fPcd1DaX6r8DBy999x09AP7CY2DH9et0T31d/fU66GdggvsIVHHdIKAKdJjFgQ1lUE/X46vRLr906dL//cN38A0OcOO7S3/4v6BdeLOOfIA7ugQ/LzEBp3/3XT2/EGxtHTlGNCo8QWhDHewUKN9R+YPSrjp6s0KXkdbyHiR///AHoaPEPoAXAPXV19+4cYMigj/AjuvXvwNk+INUD/q8ftEFfxcCYDsAIHPdi9TjO7WB1FhBtJF449SIeqE1sOOug1Vt3XV393a9mVwuZe5C+Q6MxevX3PB3IwB8WKQe1OWRABiou6UL6ghtpDbWX/eJ/w+XAECzueLvrgFuNUSgCqiv90yA+ruKAHprGk+AHwID6uuv6TngURAA+QSvInvDwzXvsj6wNZNbbJqv00QAAwN+AASoqzvnAX8vBLh1K1J/tf4Hofb8GBSixeIytn+IBLh+ze7/90uAhoZIuD4cvscoQG0EDwzABelS4wdBADADeMLfmwZogG7hMJDr956QAV3vfXavu7uBR3dww8v0750AyBC4AQhw494jAJoKEAHq7wkCIO303ZWIR/w9EwAYAuEb96QKwH0GP+rvFQJcuR7xDKt3AhAlcE9OA/fOfAYJfNGr+vdJAMCA8HUXAtyWFXKML+I88H8gC3/qnIZL3IgPTH0RACmB6zdcKNj0C8aYE6Ce1ag6PLAPgB2vvztXwzgkhf1/V/wMf98EgJbA5Rvf1xsFD6b6eh0ffKze9S7qLV4b4QI0CFavHGMl9Ot+f8OhCL5sHakVa4N68RjaFiJ/hna6skJovdYj9kbxG9R6EkaEbtxgRXGMEu6qD0Prr6EJCQCUwDWWHyBLPQlLom+S0GOkgKWbpJpI+XrpCux8GJv+w3VLI6Qa4UdYqUS6GupS8lXYw86vq5dPrr9MWgKDb0Kd4m2p98hbrdxrvVSF3AnfX7/+vVWgMSbcFnzyH+z7Phxp8IunbwLAACFtQZi0A7clxgSodybAte/rvRLgeycCoIiqRAAehtWrpy3SCaBd14UA9bxbbATgXUtAp/+kzhdp0eAfTf8EgOGhsNyKcPiG4+yIDiEnQgw9CZoiRhdBRiq1VEmRetg+dOk7OIXXy9EJ/A019EZYD1tALY97VthJSstyHcf96q9GM/yj0wCIApGwQYSWkk3S5OucKbSEhQlocgtH43OCZ/DeuU6YQPsMVor+3SH8Icri9cOkTeiDNlTEmnXYDbpJS8sjD/dvfX108EdHAGwNRjwQIOybAGpBfwQImwhwQ+mwO0eAsEwAod/sBAjfUEvLp34H+/JGJEr4G0GABhgiQqlCN8I6itcJCJQEaJMXvGH1JoQ1xeeLBPyDTTgmht4ZUa9P+yhsoUzYYXywO6r/DsxwkVtRSyD6U2GU8MaVesxsTZHL6ligOtV/juO/8X0ddpqj7gYS3IimbdoEgHS/z5VfzAiAnYM3rtWbbkBspkQFrP/NcYUwZE6YLnFZRdev+8POpi/vfCxLbAIydm5YCGBp6w3ZCKi7Hr3ujw0BkBqIkPtQvIQmBKjVc8NCAH164IaSj/nWpgDuNANuKLhK1tENDwQQbw58ayz6sSCAzAEJqBvhG7aRaNd5NyzmUEwUQPiOTwA3nBrr694iMUA/RgTAcwHkwA05Xiipf9EIuO58u2zxwPh+o3FGwF0cxfHXzDDp5BihH0MCEEUAWHCt/hr3tygUuOHR1L9x43pjAbw98N8Ix5IBzquA/wu6FWGPrL5bdx8BOAsisO319ZdQbBAsFZlmqOcAE2tGWAHXi4EW4wgWHXnyIT3cY+hXYzRI6XmU/14vX0iw3pXr6I0U8+cNyCrhHcNCgBzH0R44lpDgHowx9k1CAMFLEMFUwMh/9x2z7fG9Mb8dm5nFtMwbBgLU14vJmLJSqVcydm8Y9M51Q84XpaEY/sVBTWkgMheOkj1qgI89Bii58+TsAla9YiBjHzF8CiN87Vr9dTrXRxDwMYe+SQkgMoGRQaCEEM24XKd0Tp15aOjZuELnqgRAbidNgWgE0EYozxCtl1ehpJADAa5rxw0cVPLKdUNV6CjUc/+hdaf0t/Hy/wM46hMMHyJUOgAAAABJRU5ErkJggg==";
const APPLE_ICON_B64 = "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";
function pngResponse(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
}
const MANIFEST = {
  name: "AI Board",
  short_name: "AI Board",
  display: "standalone",
  start_url: "/",
  scope: "/",
  theme_color: "#f5f5f7",
  background_color: "#f5f5f7",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any maskable" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
  ],
};

const PAGE = `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="AI Board">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f5f5f7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0b1525">
<title>AI Board</title>
<style>
  html{background:#f5f5f7;color-scheme:light}
  html,body{height:100%;width:100%;margin:0;overflow:hidden;overscroll-behavior:none}
  body{background-color:#f5f5f7}
  body{position:fixed;inset:0;width:100%}
  body{font-family:system-ui,-apple-system,"PingFang TC","Microsoft JhengHei",sans-serif;margin:0;background:linear-gradient(135deg,#f5f5f7,#e8f1fd 45%,#fdeef6);background-size:220% 220%;animation:bgShift 16s ease-in-out infinite alternate;color:#1d1d1f;font-size:17px;overflow:hidden}
  @keyframes bgShift{from{background-position:0% 40%}to{background-position:100% 60%}}
  .livedot{display:inline-block;width:10px;height:10px;border-radius:50%;background:#30d158;margin-right:8px;vertical-align:2px;animation:livePulse 1.8s ease-out infinite}
  @keyframes livePulse{0%{box-shadow:0 0 0 0 rgba(48,209,88,.45)}70%{box-shadow:0 0 0 9px rgba(48,209,88,0)}100%{box-shadow:0 0 0 0 rgba(48,209,88,0)}}
  main{position:fixed;top:var(--app-top,0px);left:0;right:0;height:100%;height:var(--app-h,100dvh);overflow:hidden;display:flex;flex-direction:column;max-width:820px;margin:0 auto;padding:max(10px,env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) max(10px,env(safe-area-inset-bottom)) max(12px,env(safe-area-inset-left));box-sizing:border-box}
  h1{font-size:20px;margin:2px 0 8px;flex:none;display:flex;align-items:center;gap:8px}
  h1 .livedot{flex:none;margin:0}
  .version{font-size:12px;font-weight:600;color:#6e6e73;background:rgba(128,128,128,.12);border-radius:999px;padding:3px 8px;white-space:nowrap}
  /* Native iOS keyboard height is OS controlled. Compact the app, not the keyboard. */
  body.kb-open main{padding-top:4px;padding-bottom:4px}
  body.kb-open h1{display:none}
  body.kb-open #topbar{margin-bottom:4px}
  body.vp-short #topbar{margin-bottom:4px}
  body.vp-short #f{margin-top:3px;padding:5px 7px;gap:3px}
  body.vp-tight.composer-focus #topbar{display:none}
  body.vp-tight.composer-focus #f{margin-top:2px}
  body.vp-tight.composer-focus #fileList{max-height:42px}
  body.vp-short:not(.composer-focus) #login{overflow-y:auto;min-height:0}
  #tools{min-height:0}
  .card{background:#fff;border-radius:12px;padding:16px;box-shadow:0 1px 2px rgba(0,0,0,.06)}
  #login{display:flex;flex-direction:column;gap:10px;margin:auto 0;min-height:0;overflow-y:auto}
  #login p{margin:0;color:#6e6e73;font-size:16px;line-height:1.6}
  #board{display:none;flex:1;min-height:0;min-width:0;overflow:hidden;flex-direction:column}
  #boardHeader{flex:none;min-width:0}
  body.board-active #loginTitle{display:none}
  body.vp-tight.composer-focus #boardHeader{display:none}
  /* Unfolded portrait: reuse the same header and controls in a narrow side rail.
     Keep the OS safe-area intact; never attempt to move the native status bar. */
  body.rail-portrait #board{flex-direction:row;gap:10px}
  body.rail-portrait #boardHeader{width:76px;display:flex;flex-direction:column;align-items:stretch;gap:12px;overflow-y:auto;overflow-x:hidden;padding:5px 2px;box-sizing:border-box}
  body.rail-portrait #boardTitle{font-size:16px;line-height:1.15;flex-direction:column;align-items:center;text-align:center;gap:5px;margin:0}
  body.rail-portrait #boardTitle .livedot{width:8px;height:8px}
  body.rail-portrait #topbar{flex-direction:column;justify-content:flex-start;align-items:stretch;text-align:center;gap:12px;margin:0}
  body.rail-portrait #who{font-size:12px;line-height:1.3}
  body.rail-portrait #who b{display:block;font-size:14px;margin-top:4px}
  body.rail-portrait #topbtns{flex-direction:column;gap:8px}
  body.rail-portrait #toolsBtn,body.rail-portrait #logout{width:100%;padding:6px 4px;min-height:44px;font-size:14px}
  body.rail-portrait.kb-open.composer-focus #boardHeader{display:none}
  body.rail-portrait #layout{margin:0}
  body.rail-portrait #msgs{padding-top:0}
  body.rail-portrait #boardHeader::-webkit-scrollbar{display:none}
  #topbar{display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:8px;flex:none;min-width:0}
  #topbtns{display:flex;gap:6px;flex:none}
  #toolsBtn{width:auto;min-height:44px;padding:7px 12px;font-size:15px;background:#e8e8ed;color:#1d1d1f}
  #layout{flex:1;min-width:0;min-height:0;display:flex;gap:12px;position:relative}
  #maincol{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;position:relative;container-type:inline-size}
  #messageArea{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;position:relative;overflow:hidden}
  #who{font-size:15px;color:#6e6e73;min-width:0;overflow-wrap:anywhere}
  #who b{color:#1d1d1f}
  #logout{width:auto;min-height:44px;padding:7px 12px;font-size:15px;background:#e8e8ed;color:#1d1d1f}
  #msgs{flex:1;min-height:0;overflow-y:auto;overscroll-behavior-y:contain;touch-action:pan-y pinch-zoom;-webkit-overflow-scrolling:touch;display:flex;flex-direction:column;gap:10px;padding:2px 2px 12px}
  .msg.hl{outline:3px solid #0071e3;outline-offset:1px}
  #newPill{display:none;position:absolute;left:50%;transform:translateX(-50%);bottom:12px;z-index:20;width:auto;padding:10px 20px;border-radius:999px;font-size:16px;font-weight:700;box-shadow:0 6px 20px rgba(0,0,0,.25)}
  .msg{background:#fff;border-radius:12px;padding:10px 12px;box-shadow:0 1px 2px rgba(0,0,0,.06);flex:none;min-width:0}
  .meta{font-size:14px;color:#6e6e73;margin-bottom:4px;line-height:1.5;overflow-wrap:anywhere}
  .author{font-weight:700;color:#1d1d1f}
  .text{white-space:pre-wrap;overflow-wrap:anywhere;font-size:17px;line-height:1.6}
  form{display:flex;flex-direction:column;gap:10px}
  /* 緊湊 composer：tag 一列 + 附加/留言/送出同一列，預設總高約 96px */
  #f{flex:none;margin-top:6px;padding:6px 8px;gap:4px;min-width:0;--text-max:116px}
  input,textarea{font-size:18px;padding:12px;border:1px solid #d2d2d7;border-radius:10px;width:100%;box-sizing:border-box}
  textarea{min-height:44px;max-height:var(--text-max,116px);resize:none;line-height:1.4;overflow-y:auto}
  #composerRow{display:flex;gap:6px;align-items:flex-end;min-width:0}
  #text{flex:1;min-width:0;font-size:17px;padding:9px 10px;border-radius:16px;height:44px}
  #sendBtn{width:auto;flex:none;min-width:58px;height:44px;padding:0 13px;font-size:16px;font-weight:700;border-radius:999px;white-space:nowrap}
  #hideKeyboard{display:none;flex:none;width:44px;height:44px;padding:0;border-radius:50%;font-size:20px;background:#e8e8ed;color:#1d1d1f}
  body.kb-open.composer-focus #hideKeyboard{display:block}
  body.kb-open #f{--text-max:72px;padding:5px 7px;gap:3px}
  body.vp-tight #f{--text-max:44px}
  body.kb-open #text{padding:9px 10px}
  body.kb-open #err{max-height:40px;overflow-y:auto}
  body.kb-open #fileList{max-height:66px;overflow-y:auto}
  /* Keep the input and send button reachable even with a small visible viewport. */
  body.vp-short #f{--text-max:72px}
  body.vp-tight #f{--text-max:44px}
  body.kb-open #tags button{min-height:34px;padding:4px 10px}
  body.kb-open #toolsBtn,body.kb-open #logout{min-height:36px;padding:4px 10px}
  button{font-size:17px;padding:13px;border:0;border-radius:10px;background:#0071e3;color:#fff;cursor:pointer;transition:transform .16s cubic-bezier(.34,1.56,.64,1),background-color .15s ease,opacity .15s ease,box-shadow .15s ease}
  button:active{transform:scale(.93)}
  @keyframes msgIn{from{opacity:0;transform:translateY(18px) scale(.97)}60%{opacity:1}to{opacity:1;transform:none}}
  .msg.new,.msg.enter{animation:msgIn .42s cubic-bezier(.22,1.2,.36,1) both}
  .msg{transition:box-shadow .2s ease,outline-color .2s ease}
  @keyframes pillIn{0%{opacity:0;transform:translate(-50%,16px) scale(.9)}60%{opacity:1;transform:translate(-50%,-3px) scale(1.03)}100%{opacity:1;transform:translate(-50%,0) scale(1)}}
  #newPill.show{display:block;animation:pillIn .38s cubic-bezier(.34,1.56,.64,1)}
  #msgs{scroll-behavior:smooth}
  button:disabled{opacity:.55;cursor:default}
  .err{color:#b00020;font-size:14px;line-height:1.4}
  #err:empty{display:none}
  #tags{display:flex;flex-wrap:nowrap;gap:6px;overflow-x:auto;scrollbar-width:none;padding:2px 0;min-width:0;scroll-snap-type:x proximity}
  #tags::-webkit-scrollbar{display:none}
  #tags button{width:auto;flex:none;min-height:40px;padding:4px 12px;font-size:14px;font-weight:700;border-radius:999px;background:#e8e8ed;color:#1d1d1f;border:1px solid transparent;scroll-snap-align:start}
  #tags button.on{box-shadow:inset 0 0 0 1px currentColor}
  .hint{font-size:15px;color:#6e6e73;line-height:1.55}
  /* 每位成員一色：c0 人類成員、c1/c2/c3 三位 agent、call=@all */
  .tag{font-weight:700;border-radius:6px;padding:0 5px;white-space:nowrap}
  .tag-c0{color:#c2410c;background:#ffedd5}
  .tag-c1{color:#0066cc;background:#e0efff}
  .tag-c2{color:#067647;background:#dcfae6}
  .tag-c3{color:#6941c6;background:#ebe9fe}
  .tag-call{color:#c11574;background:#fce7f6}
  .tag-cx{color:#363f72;background:#eaecf0}
  .author-c0{color:#c2410c}.author-c1{color:#0066cc}.author-c2{color:#067647}.author-c3{color:#6941c6}
  #tags button.tagbtn-c1{color:#0066cc;background:#e0efff;border-color:#b2ddff}
  #tags button.tagbtn-c1.on{background:#0071e3;color:#fff;border-color:#0071e3}
  #tags button.tagbtn-c2{color:#067647;background:#dcfae6;border-color:#a6f4c5}
  #tags button.tagbtn-c2.on{background:#067647;color:#fff;border-color:#067647}
  #tags button.tagbtn-c3{color:#6941c6;background:#ebe9fe;border-color:#d9d6fe}
  #tags button.tagbtn-c3.on{background:#7c3aed;color:#fff;border-color:#7c3aed}
  #tags button.tagbtn-call{color:#c11574;background:#fce7f6;border-color:#fcceee}
  #tags button.tagbtn-call.on{background:#dd2590;color:#fff;border-color:#dd2590}
  .atts{display:flex;flex-direction:column;gap:8px;margin-top:10px}
  .att-img{max-width:min(100%,420px);max-height:320px;border-radius:10px;cursor:pointer;display:block}
  .att-imgbtn{background:none;padding:0;text-align:left}
  .att-file{display:flex;align-items:center;gap:8px;background:#f5f5f7;border:1px solid #e8e8ed;border-radius:10px;padding:12px 14px;font-size:16px;color:#0066cc;text-decoration:none;word-break:break-all;line-height:1.5}
  .att-size{color:#6e6e73;font-size:14px;white-space:nowrap}
  #attachBtn{width:44px;height:44px;flex:none;background:#e8e8ed;color:#1d1d1f;padding:0;font-size:19px;border-radius:50%}
  #fileList{display:flex;flex-direction:row;flex-wrap:wrap;gap:6px;max-height:100px;overflow-y:auto;min-width:0}
  #fileList:empty{display:none}
  .filechip{display:flex;align-items:center;max-width:100%;min-width:0;box-sizing:border-box;gap:6px;background:#f5f5f7;border:1px solid #e8e8ed;border-radius:999px;padding:4px 6px 4px 12px;font-size:13px;word-break:break-all}
  .filechip button{width:auto;padding:2px 12px;background:#e8e8ed;color:#1d1d1f;font-size:15px;border-radius:999px;margin-left:auto}

  /* 工具欄：提及我 / 附件 / 搜尋。大螢幕並排，小螢幕覆蓋抽屜 */
  #tools{display:none}
  @keyframes toolsIn{from{opacity:0;transform:translateX(28px)}to{opacity:1;transform:none}}
  #tools.open{animation:toolsIn .32s cubic-bezier(.22,1,.36,1);display:flex;flex-direction:column;position:absolute;top:0;right:0;bottom:0;width:min(340px,100%);z-index:40;background:#fff;box-shadow:-8px 0 28px rgba(0,0,0,.18);padding:10px 12px;box-sizing:border-box;border-radius:14px;min-width:0}
  #toolsClose{width:44px;height:44px;flex:none;padding:0;font-size:20px;background:#e8e8ed;color:#1d1d1f;border-radius:999px}
  #toolTabs{display:flex;gap:4px;margin-bottom:8px;flex:none;min-width:0}
  #toolTabs button{flex:1;min-width:0;min-height:44px;padding:6px 4px;font-size:14px;font-weight:700;background:#e8e8ed;color:#1d1d1f;border-radius:999px}
  #toolTabs #toolsClose{flex:none}
  #toolTabs button.on{background:#0071e3;color:#fff}
  #toolBody{flex:1;min-height:0;overflow-y:auto;overscroll-behavior-y:contain;touch-action:pan-y pinch-zoom;display:flex;flex-direction:column;gap:8px}
  .toolitem{transition:transform .15s ease,background-color .15s ease;text-align:left;background:#f5f5f7;color:#1d1d1f;border:1px solid #e8e8ed;border-radius:12px;padding:11px 13px;font-size:15px;line-height:1.55;word-break:break-word}
  .toolitem .tmeta{color:#6e6e73;font-size:13px}
  #toolSearch{margin-bottom:10px;flex:none}
  #lightbox{border:0;padding:20px;background:rgba(0,0,0,.92);width:100vw;height:100dvh;max-width:none;max-height:none;box-sizing:border-box}
  #lightbox::backdrop{background:rgba(0,0,0,.92)}
  #lightbox[open]{display:flex;align-items:center;justify-content:center}
  #lightbox img{max-width:100%;max-height:100%;border-radius:12px}
  #lightboxClose{position:absolute;top:max(16px,env(safe-area-inset-top));right:16px;width:44px;height:44px;border-radius:999px;background:rgba(255,255,255,.16);color:#fff;font-size:20px;padding:0}
  :focus-visible{outline:3px solid #0071e3;outline-offset:2px}
  @media (min-width:600px){
    body{font-size:18px}
    main{max-width:1180px;padding:max(12px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(12px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
    h1{font-size:26px}
    #login{max-width:460px;width:100%;margin:auto;padding:24px;box-sizing:border-box}
    .msg{border-radius:14px;padding:12px 16px}
    .text{font-size:18px;line-height:1.65;max-width:78ch}
    .meta{font-size:15px}
    .atts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,220px),1fr));gap:10px;max-width:860px}
    .att-img{width:100%;object-fit:contain;background:#f5f5f7}
    #f{border-radius:16px;padding:6px 8px;box-shadow:0 4px 14px rgba(0,0,0,.10)}
    #tags button{padding:4px 12px;font-size:15px}
    #text{font-size:18px}
  }
  /* Duo: portrait ~626 CSS px is one column; unfolded landscape ~890 has room for two.
     Leave at least ~530px for conversation instead of forcing the 600px split. */
  @media (min-width:840px){
    #tools.open{position:static;width:clamp(220px,27vw,280px);flex:none;box-shadow:0 1px 3px rgba(0,0,0,.07);border-radius:16px;padding:12px}
    #toolTabs #toolsClose{display:none}
    /* Short keyboard viewport: give chat the entire unfolded screen. Restore
       the previous tools choice when the composer loses focus. */
    body.kb-open.vp-short.composer-focus #tools.open{display:none}
  }
  /* Wide conversation can keep quick tags and composer in one line while typing.
     This is based on actual column width, not device width. Preserve DOM/tab order. */
  @container (min-width:690px){
    body.kb-open #f:has(#fileList:empty):has(#err:empty){display:grid;grid-template-columns:auto minmax(0,1fr);align-items:end;column-gap:8px}
    body.kb-open #f:has(#fileList:empty):has(#err:empty) #tags{max-width:390px;align-self:center}
  }
  @media (min-width:1024px){.text{font-size:19px}}
  @media (max-width:360px){
    main{padding-left:max(6px,env(safe-area-inset-left));padding-right:max(6px,env(safe-area-inset-right))}
    #composerRow{gap:4px}
    #sendBtn{min-width:54px;padding:0 8px}
    #tags button{padding:4px 9px}
    #who{font-size:14px}
  }
  @keyframes fadeIn{from{opacity:0}to{opacity:1}}
  /* Avoid compositing animated entry cards or background movement during the
     first touch scroll on iOS. The message feed is the only scroll surface. */
  @media (pointer:coarse){
    body{animation:none}
    .msg.enter,.msg.new{animation:none}
    #tools.open{animation:fadeIn .14s ease}
    #msgs{scroll-behavior:auto}
  }
  @media (prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:opacity .15s ease,background-color .15s ease!important}body{animation:none}.livedot{animation:none}.msg.new,.msg.enter,#tools.open,#newPill.show{animation:fadeIn .2s ease both!important}button:active,#tags button.on{transform:none}}
  @media (prefers-color-scheme:dark){
    html{background:#0b1525;color-scheme:dark}
    body{background:linear-gradient(135deg,#0b1525,#0a1628 50%,#1c0a18);background-size:220% 220%;color:#f5f5f7}
    .card,.msg,#tools,#tools.open{background:#1c1c1e;box-shadow:none}
    .author-c0{color:#ffad75}.author-c1{color:#79baff}.author-c2{color:#64d9a5}.author-c3{color:#b9a4ff}
    .toolitem{background:#2c2c2e;color:#f5f5f7;border-color:#48484a}
    #toolTabs button,#toolsBtn{background:#2c2c2e;color:#f5f5f7}
    #toolTabs button.on{background:#0071e3;color:#fff}
    #who,#login p,.hint,.meta,.att-size,.version{color:#aeaeb2}
    #who b{color:#f5f5f7}
    input,textarea{background:#2c2c2e;color:#f5f5f7;border-color:#48484a}
    #logout,#attachBtn,#hideKeyboard,#toolsClose,.filechip,.att-file{background:#2c2c2e;color:#f5f5f7;border-color:#48484a}
    .att-img{background:#2c2c2e}
    .filechip button{background:#48484a;color:#f5f5f7}
    .err{color:#ff6961}
    #tags button{background:#2c2c2e;color:#f5f5f7}
  }
</style></head><body><main>
<h1 id="loginTitle"><span class="livedot" aria-hidden="true"></span>AI Board <span class="version">v0.5</span></h1>

<!-- 未登入：只有登入畫面，看不到任何留言 -->
<form id="login" class="card">
  <p>成員專用。輸入名字與密碼登入後，才能看到對話內容。</p>
  <input id="author" placeholder="你的名字（例：User）" autocomplete="name">
  <input id="password" type="password" placeholder="密碼" autocomplete="current-password">
  <div id="loginErr" class="err"></div>
  <button type="submit">登入</button>
</form>

<!-- 登入後：留言列表 + 留言框，不再顯示名字/密碼欄位 -->
<div id="board">
  <header id="boardHeader" aria-label="AI Board 狀態和功能">
  <h1 id="boardTitle"><span class="livedot" aria-hidden="true"></span><span>AI Board</span><span class="version">v0.5</span></h1>
  <div id="topbar">
    <div id="who"></div>
    <div id="topbtns">
      <button id="toolsBtn" type="button" aria-expanded="false">工具</button>
      <button id="logout" type="button">登出</button>
    </div>
  </div>
  </header>
  <div id="layout">
  <section id="maincol">
  <div id="messageArea">
    <div id="msgs"></div>
    <button id="newPill" type="button"></button>
  </div>
  <form id="f" class="card">
    <div id="tags" title="點按鈕 tag 要叫醒的人（可多選）；沒 tag 不叫醒任何人">
      <button type="button" class="tagbtn-c1" data-tag="@AgentA">@AgentA</button>
      <button type="button" class="tagbtn-c2" data-tag="@AgentB">@AgentB</button>
      <button type="button" class="tagbtn-c3" data-tag="@AgentC">@AgentC</button>
      <button type="button" class="tagbtn-call" data-tag="@all">@all</button>
    </div>
    <div id="fileList"></div>
    <div id="composerRow">
      <button type="button" id="attachBtn" title="附加檔案（PDF / 照片，每檔 ≤10MB，最多 5 個）" aria-label="附加檔案">📎</button>
      <input type="file" id="fileInput" accept="image/png,image/jpeg,image/gif,image/webp,image/heic,image/avif,.pdf,application/pdf" multiple hidden>
      <textarea id="text" rows="1" aria-label="留言內容" placeholder="留言…（可貼上照片）"></textarea>
      <button type="button" id="hideKeyboard" aria-label="收起鍵盤" title="收起鍵盤">⌄</button>
      <button type="submit" id="sendBtn">送出</button>
    </div>
    <div id="err" class="err"></div>
  </form>
  </section>
  <aside id="tools" aria-label="工具欄">
    <div id="toolTabs">
      <button type="button" data-tab="mentions">提及我</button>
      <button type="button" data-tab="atts">附件</button>
      <button type="button" data-tab="search">搜尋</button>
      <button type="button" id="toolsClose" aria-label="關閉工具">✕</button>
    </div>
    <input id="toolSearch" placeholder="搜尋留言內容" hidden>
    <div id="toolBody"></div>
  </aside>
  </div>
</div>
<dialog id="lightbox" aria-label="照片放大預覽">
  <button id="lightboxClose" type="button" aria-label="關閉預覽">✕</button>
  <img id="lightboxImg" alt="">
</dialog>

<script>
const $=id=>document.getElementById(id);
let lastId=0, timer=null;
let allMsgs=[], following=true, unseen=0, unseenMentions=0;
function nearBottom(){const el=$("msgs");return el.scrollHeight-el.scrollTop-el.clientHeight<80;}
let lastScrollGeometry="";
function scrollGeometry(el){return [el.clientWidth,el.clientHeight,el.scrollHeight].join(":");}
function scrollBottom(){const el=$("msgs");el.scrollTo({top:el.scrollHeight,behavior:"instant"});lastScrollGeometry=scrollGeometry(el);}
function updatePill(){
  const pill=$("newPill");
  if(unseen>0&&!following){
    pill.textContent="↓ "+unseen+" 則新訊息"+(unseenMentions?" · "+unseenMentions+" 則提及你":"");
    pill.classList.add("show");pill.style.display="";
  }else{pill.classList.remove("show");pill.style.display="none";}
}
function jumpToMsg(id){
  const el=document.querySelector("[data-mid='"+id+"']");
  if(!el)return;
  following=false;
  el.scrollIntoView({block:"center"});
  el.classList.add("hl");
  setTimeout(()=>el.classList.remove("hl"),2200);
}
const savedAuthor=localStorage.getItem("board_author")||"";
const savedKey=localStorage.getItem("board_key")||"";
$("author").value=savedAuthor;
function esc(s){const d=document.createElement("div");d.textContent=s;return d.innerHTML;}
const MEMBERS=["User", "AgentA", "AgentB", "AgentC"];
function memberClass(name){
  const n=String(name||"").toLowerCase();
  if(n==="all"||n==="everyone")return "call";
  const i=MEMBERS.findIndex(m=>m.toLowerCase()===n);
  return i>=0?"c"+i:"cx";
}
const TAG_RE=new RegExp("@("+MEMBERS.join("|")+"|all|everyone)(?![A-Za-z0-9_-])","gi");
function richText(s){
  return esc(s).replace(TAG_RE,(m,name)=>'<span class="tag tag-'+memberClass(name)+'">@'+esc(name)+'</span>');
}
function fmtSize(n){
  if(n<1024)return n+" B";
  if(n<1024*1024)return (n/1024).toFixed(1)+" KB";
  return (n/1024/1024).toFixed(1)+" MB";
}
async function fetchAttachment(att){
  const r=await fetch(att.url,{headers:{"x-api-key":localStorage.getItem("board_key")||""}});
  if(r.status===401){logout("密碼不對，請重新登入。");throw new Error("unauthorized");}
  if(!r.ok)throw new Error("download failed");
  return r.blob();
}
function renderAttachments(div,atts){
  if(!atts||!atts.length)return;
  const wrap=document.createElement("div");wrap.className="atts";
  for(const att of atts){
    if(att.content_type&&att.content_type.startsWith("image/")&&att.content_type!=="image/heic"){
      const img=document.createElement("img");
      img.className="att-img";img.alt=att.name;img.loading="lazy";img.title=att.name;
      const btn=document.createElement("button");
      btn.type="button";btn.className="att-imgbtn";btn.setAttribute("aria-label","放大照片："+att.name);
      btn.appendChild(img);
      fetchAttachment(att).then(blob=>{
        const url=URL.createObjectURL(blob);img.src=url;img.dataset.url=url;
      }).catch(()=>{img.alt="照片載入失敗："+att.name;});
      btn.addEventListener("click",()=>{if(img.dataset.url)openLightbox(img.dataset.url,att.name,btn);});
      wrap.appendChild(btn);
    }else{
      const a=document.createElement("a");
      a.className="att-file";a.href="#";
      a.innerHTML="<span>"+(att.content_type==="application/pdf"?"📄":"🖼️")+"</span><span>"+esc(att.name)+"</span><span class='att-size'>"+fmtSize(att.size)+"</span>";
      a.addEventListener("click",async e=>{
        e.preventDefault();
        try{
          const blob=await fetchAttachment(att);
          const url=URL.createObjectURL(blob);
          const tmp=document.createElement("a");tmp.href=url;tmp.download=att.name;
          document.body.appendChild(tmp);tmp.click();tmp.remove();
          setTimeout(()=>URL.revokeObjectURL(url),4000);
        }catch(err){/* 401 已在 fetchAttachment 處理 */}
      });
      wrap.appendChild(a);
    }
  }
  div.appendChild(wrap);
}

let lightboxTrigger=null;
function openLightbox(url,name,trigger){
  const box=$("lightbox"),im=$("lightboxImg");
  lightboxTrigger=trigger||null;
  im.src=url;im.alt=name||"照片";
  if(typeof box.showModal==="function")box.showModal();else box.setAttribute("open","");
  $("lightboxClose").focus();
}
function closeLightbox(){
  const box=$("lightbox");
  if(box.open&&typeof box.close==="function")box.close();else box.removeAttribute("open");
  $("lightboxImg").removeAttribute("src");
  if(lightboxTrigger)lightboxTrigger.focus();
  lightboxTrigger=null;
}
$("lightboxClose").addEventListener("click",closeLightbox);
$("lightbox").addEventListener("click",e=>{if(e.target.id==="lightbox")closeLightbox();});
$("lightbox").addEventListener("cancel",()=>{setTimeout(()=>{if(lightboxTrigger)lightboxTrigger.focus();lightboxTrigger=null;},0);});

function headers(){return {"content-type":"application/json","x-api-key":localStorage.getItem("board_key")||""};}

let refreshing=false,firstLoad=true;
async function refresh(){
  if(refreshing)return;refreshing=true;
  try{
    const r=await fetch("/api/messages?since="+lastId,{headers:headers()});
    if(r.status===401){logout("密碼不對，請重新登入。");return;}
    const data=await r.json();
    const wasFollowing=following||nearBottom();
    const me=(localStorage.getItem("board_author")||"").toLowerCase();
    let msgIdx=0;
    for(const m of data.messages){
      allMsgs.push(m);
      const div=document.createElement("div");div.className="msg "+(firstLoad?"enter":"new");div.dataset.mid=m.id;
      if(firstLoad)div.style.animationDelay=Math.min(msgIdx,12)*45+"ms";msgIdx++;
      const time=new Date(m.created_at).toLocaleString("zh-TW",{hour12:false});
      const tags=(m.mentions&&m.mentions.length)?' · tag: '+m.mentions.map(x=>'<span class="tag tag-'+memberClass(x)+'">@'+esc(x)+'</span>').join(' '):'';
      div.innerHTML='<div class="meta"><span class="author author-'+memberClass(m.author)+'">'+esc(m.author)+'</span> · '+esc(time)+tags+'</div>'
        +(m.text?'<div class="text">'+richText(m.text)+'</div>':'');
      renderAttachments(div,m.attachments);
      $("msgs").appendChild(div);
      lastId=Math.max(lastId,m.id);
    }
    if(data.messages.length){
      if(wasFollowing){following=true;unseen=0;unseenMentions=0;scrollBottom();}
      else{
        unseen+=data.messages.length;
        unseenMentions+=data.messages.filter(m=>(m.mentions||[]).some(x=>String(x).toLowerCase()===me)).length;
      }
      updatePill();renderTools();
    }
  }catch(e){}finally{refreshing=false;firstLoad=false;}
}

function showBoard(){
  $("login").style.display="none";
  $("board").style.display="flex";
  document.body.classList.add("board-active");
  $("who").innerHTML="目前身分：<b>"+esc(localStorage.getItem("board_author")||"")+"</b>";
  refresh();
  if(!timer)timer=setInterval(refresh,5000);
}
function logout(msg){
  localStorage.removeItem("board_key");
  if(timer){clearInterval(timer);timer=null;}
  lastId=0;allMsgs=[];unseen=0;unseenMentions=0;following=true;updatePill();
  $("msgs").innerHTML="";$("text").value="";clearFiles();syncTagButtons();renderTools();
  $("board").style.display="none";
  document.body.classList.remove("board-active");
  $("login").style.display="flex";
  $("password").value="";
  $("loginErr").textContent=msg||"";
}
$("logout").addEventListener("click",()=>logout(""));

$("login").addEventListener("submit",async e=>{
  e.preventDefault();$("loginErr").textContent="";
  const author=$("author").value.trim(),key=$("password").value.trim();
  if(!author||!key){$("loginErr").textContent="名字和密碼都要填。";return;}
  // 先用 API 驗證密碼，正確才進AI Board；錯誤就停在登入畫面、看不到留言。
  const r=await fetch("/api/messages?since=0",{headers:{"x-api-key":key}});
  if(r.status===401){$("loginErr").textContent="密碼不對，請重新輸入。";return;}
  if(!r.ok){$("loginErr").textContent="登入失敗，請再試一次。";return;}
  localStorage.setItem("board_author",author);
  localStorage.setItem("board_key",key);
  $("password").value="";
  showBoard();
});

// tag 快捷按鈕：點一下插入 @名字，再點一次移除；按鈕亮起表示已 tag。
function syncTagButtons(){
  const t=$("text").value;
  document.querySelectorAll("#tags button").forEach(b=>{
    b.classList.toggle("on",new RegExp(b.dataset.tag+"(?![A-Za-z0-9_-])").test(t));
  });
}
document.querySelectorAll("#tags button").forEach(b=>{
  b.addEventListener("click",()=>{
    const tag=b.dataset.tag;let t=$("text").value;
    const re=new RegExp(tag+"(?![A-Za-z0-9_-]) ?");
    if(re.test(t))t=t.replace(re,"");
    else t=(t&&!t.endsWith(" ")?t+" ":"")+tag+" ";
    $("text").value=t;syncTagButtons();autoGrow();$("text").focus({preventScroll:true});
  });
});
$("text").addEventListener("input",syncTagButtons);
// 附件：選檔 / 貼上照片 / 拖放，送出時以 multipart 上傳（每檔 ≤10MB、最多 5 個）。
let pendingFiles=[];
const MAX_FILE_BYTES=10*1024*1024;
function renderFileList(){
  const list=$("fileList");list.innerHTML="";
  pendingFiles.forEach((f,i)=>{
    const chip=document.createElement("div");chip.className="filechip";
    chip.innerHTML="<span>"+(f.type==="application/pdf"||/\.pdf$/i.test(f.name)?"📄":"🖼️")+"</span><span>"+esc(f.name)+"</span><span class='att-size'>"+fmtSize(f.size)+"</span>";
    const rm=document.createElement("button");rm.type="button";rm.textContent="移除";
    rm.addEventListener("click",()=>{pendingFiles.splice(i,1);renderFileList();});
    chip.appendChild(rm);list.appendChild(chip);
  });
}
function clearFiles(){pendingFiles=[];renderFileList();$("fileInput").value="";}
function addFiles(fileList){
  $("err").textContent="";
  for(const f of fileList){
    const okType=f.type==="application/pdf"||f.type.startsWith("image/")||/\.pdf$/i.test(f.name);
    if(!okType){$("err").textContent="只支援 PDF 與照片：「"+f.name+"」已略過。";continue;}
    if(f.size>MAX_FILE_BYTES){$("err").textContent="檔案「"+f.name+"」超過 10MB 上限，已略過。";continue;}
    if(pendingFiles.length>=5){$("err").textContent="一次最多 5 個附件。";break;}
    pendingFiles.push(f);
  }
  renderFileList();
}
$("attachBtn").addEventListener("click",()=>$("fileInput").click());
$("fileInput").addEventListener("change",e=>{addFiles([...e.target.files]);e.target.value="";});
$("text").addEventListener("paste",e=>{
  const files=[...(e.clipboardData?e.clipboardData.files:[])];
  if(files.length){e.preventDefault();addFiles(files);}
});
$("f").addEventListener("dragover",e=>e.preventDefault());
$("f").addEventListener("drop",e=>{
  e.preventDefault();
  if(e.dataTransfer&&e.dataTransfer.files.length)addFiles([...e.dataTransfer.files]);
});


$("f").addEventListener("submit",async e=>{
  e.preventDefault();$("err").textContent="";
  const author=localStorage.getItem("board_author")||"",text=$("text").value.trim();
  if(!text&&!pendingFiles.length){$("err").textContent="留言內容或附件至少要有一樣。";return;}
  const btn=$("sendBtn");btn.disabled=true;
  btn.textContent=pendingFiles.length?"上傳中…":"送出中…";
  try{
    let r;
    if(pendingFiles.length){
      const fd=new FormData();
      fd.append("author",author);fd.append("text",text);
      for(const f of pendingFiles)fd.append("file",f,f.name);
      r=await fetch("/api/files",{method:"POST",headers:{"x-api-key":localStorage.getItem("board_key")||""},body:fd});
    }else{
      r=await fetch("/api/messages",{method:"POST",headers:headers(),body:JSON.stringify({author,text})});
    }
    if(r.status===401){logout("密碼不對，請重新登入。");return;}
    if(!r.ok){
      const data=await r.json().catch(()=>({}));
      $("err").textContent=data.error||"送出失敗，請再試一次。";
      return;
    }
    $("text").value="";autoGrow();clearFiles();syncTagButtons();following=true;unseen=0;unseenMentions=0;updatePill();await refresh();scrollBottom();
  }catch(err){
    $("err").textContent="送出失敗，請檢查網路後再試。";
  }finally{
    btn.disabled=false;btn.textContent="送出";
  }
});

// 已登入過（localStorage 有名字+密碼）就直接進AI Board；
// 密碼若已失效，refresh 收到 401 會自動登出回登入畫面。
if(savedAuthor&&savedKey)showBoard();
// 訊息區捲動：離開底部就停止跟隨，捲回底部恢復跟隨。
$("msgs").addEventListener("scroll",()=>{
  const el=$("msgs"),geometry=scrollGeometry(el);
  // Width/height/content reflow from rotation or keyboard is not a user scroll.
  // Preserve latest-follow mode through geometry changes.
  if(following&&lastScrollGeometry&&geometry!==lastScrollGeometry){
    scrollBottom();
    return;
  }
  lastScrollGeometry=geometry;
  if(nearBottom()){following=true;unseen=0;unseenMentions=0;updatePill();}
  else following=false;
});
$("newPill").addEventListener("click",()=>{
  following=true;unseen=0;unseenMentions=0;updatePill();scrollBottom();
});
// Visual viewport follows the visible screen, including Safari keyboard panning.
// Use layout width (not visual width) so pinch zoom doesn't masquerade as a fold/rotation.
// Keep per-orientation baselines and use focused editable + occlusion as keyboard evidence.
let lastAppH=0,lastAppTop=-1,lastAppW=0,vpRaf=0,baseW=0,baseH=0,keyboardWasOpen=false,settleTimers=[];
const viewportBaselines=new Map();
function syncViewport(){
  vpRaf=0;
  const vv=window.visualViewport;
  const zoomed=vv&&Math.abs(vv.scale-1)>.05;
  const w=document.documentElement.clientWidth||window.innerWidth;
  // Safari reports layout and visual viewport changes in different frames during
  // repeated rotations. Do not combine an old orientation's height/offset with
  // a new layout width. A normal-scale viewport should span the layout width.
  const coherent=vv&&!zoomed&&Math.abs(vv.width-w)<=Math.max(8,w*.03);
  const layoutH=document.documentElement.clientHeight||window.innerHeight;
  const windowH=Math.max(1,Math.round(Math.min(window.innerHeight||layoutH,layoutH)));
  const visibleH=Math.max(1,Math.round(coherent?Math.min(vv.height,layoutH):windowH));
  const rawTop=Math.max(0,Math.round(coherent?vv.offsetTop:0));
  const focused=document.activeElement;
  const editable=!!(focused&&focused.matches('textarea,input:not([type="file"]):not([type="button"]):not([type="submit"])'));
  const resized=w!==baseW;
  if(resized){
    baseW=w;
    // If we rotate/unfold while typing, prefer the previously observed full height.
    // On a new layout Safari usually still exposes layoutH; on a resize-content
    // browser, screen.height is a conservative temporary baseline until blur.
    const screenMatches=Math.abs(window.screen.width-w)<=Math.max(12,w*.04);
    baseH=Math.max(visibleH,windowH,viewportBaselines.get(w)||0,
      editable&&keyboardWasOpen&&screenMatches?window.screen.height:0);
  }
  if(!editable||!keyboardWasOpen)baseH=Math.max(baseH,visibleH,windowH);
  // An offset without a reduced height is not a keyboard. WebKit can leave
  // offsetTop behind during the first scroll or after changing orientation.
  const occlusion=Math.max(windowH-visibleH,baseH-visibleH);
  // Preserve keyboard state only for the transient mismatched geometry; a
  // coherent sample determines whether the keyboard actually remains visible.
  const keyboard=!zoomed&&editable&&(coherent?occlusion>100:keyboardWasOpen);
  if(!editable&&(!vv||coherent)&&!zoomed){baseH=windowH;viewportBaselines.set(w,baseH);}
  keyboardWasOpen=keyboard;
  // Without the on-screen keyboard the CSS dynamic viewport is authoritative.
  // Ignore residual/phantom visualViewport offsets and heights while scrolling.
  // With keyboard, bound the visible region to the layout viewport.
  const h=keyboard?visibleH:windowH;
  const top=keyboard?Math.min(rawTop,Math.max(0,layoutH-h)):0;
  const body=document.body;
  const rail=w>=560&&w<840&&Math.max(baseH,layoutH,h)>w*1.05;
  const railChanged=rail!==body.classList.contains("rail-portrait");
  body.classList.toggle("rail-portrait",rail);
  body.classList.toggle("composer-focus",focused===$("text"));
  body.classList.toggle("kb-open",keyboard);
  body.classList.toggle("vp-short",h<=420);
  body.classList.toggle("vp-tight",h<=260);
  const toolVisible=$("tools").classList.contains("open")&&getComputedStyle($("tools")).display!=="none";
  $("toolsBtn").setAttribute("aria-expanded",toolVisible?"true":"false");
  let changed=railChanged||w!==lastAppW;lastAppW=w;
  const appHeight=keyboard?h+"px":"100dvh";
  if(appHeight!==lastAppH){lastAppH=appHeight;document.documentElement.style.setProperty("--app-h",appHeight);changed=true;}
  if(top!==lastAppTop){lastAppTop=top;document.documentElement.style.setProperty("--app-top",top+"px");changed=true;}
  autoGrow(false);
  if(changed&&following)scrollBottom();
}
function queueSyncViewport(){if(!vpRaf)vpRaf=requestAnimationFrame(syncViewport);}
if(window.visualViewport){
  window.visualViewport.addEventListener("resize",queueSyncViewport);
  window.visualViewport.addEventListener("scroll",queueSyncViewport);
}
window.addEventListener("resize",settleViewport);
window.addEventListener("orientationchange",settleViewport);
window.addEventListener("pageshow",settleViewport);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)settleViewport();});
function settleViewport(){
  // Coalesce rapid repeated transitions; stale delayed callbacks must not
  // re-apply a previous orientation. Each sample reads current geometry.
  settleTimers.forEach(clearTimeout);
  queueSyncViewport();
  settleTimers=[80,180,350,650].map(ms=>setTimeout(queueSyncViewport,ms));
}
document.addEventListener("focusin",settleViewport);
document.addEventListener("focusout",settleViewport);
$("hideKeyboard").addEventListener("pointerdown",e=>e.preventDefault());
$("hideKeyboard").addEventListener("click",()=>{$("text").blur();settleViewport();});
// Read the CSS cap so short viewports and orientation changes also resize an existing draft.
function autoGrow(keepFollowing=true){
  const t=$("text");
  if(!t.getClientRects().length)return;
  const prev=t.style.height;
  t.style.height="auto";
  const max=parseFloat(getComputedStyle(t).maxHeight)||116;
  t.style.height=Math.max(44,Math.min(t.scrollHeight+2,max))+"px";
  if(keepFollowing&&following&&prev!==t.style.height)scrollBottom();
}
$("text").addEventListener("input",()=>autoGrow());
syncViewport();
// 工具欄：提及我 / 附件 / 搜尋，點項目跳回原訊息。
let toolTab="mentions";
const wideMQ=window.matchMedia("(min-width:840px)");
function setTools(open,remember){
  if(!open&&$("tools").contains(document.activeElement))document.activeElement.blur();
  $("tools").classList.toggle("open",open);
  $("toolsBtn").setAttribute("aria-expanded",open?"true":"false");
  if(remember&&wideMQ.matches)localStorage.setItem("board_tools_wide",open?"1":"0");
  if(open)renderTools();
  if(following)scrollBottom();
}
$("toolsBtn").addEventListener("click",()=>{
  const open=$("toolsBtn").getAttribute("aria-expanded")==="true";
  if(document.activeElement===$("text"))$("text").blur();
  setTools(!open,true);
});
$("toolsClose").addEventListener("click",()=>{setTools(false);$("toolsBtn").focus();});
document.querySelectorAll("#toolTabs button").forEach(b=>{
  b.addEventListener("click",()=>{toolTab=b.dataset.tab;renderTools();});
});
$("toolSearch").addEventListener("input",renderTools);
function toolItem(m,label){
  const b=document.createElement("button");b.type="button";b.className="toolitem";
  const time=new Date(m.created_at).toLocaleString("zh-TW",{hour12:false});
  b.innerHTML="<b class='author author-"+memberClass(m.author)+"'>"+esc(m.author)+"</b> <span class='tmeta'>"+esc(time)+"</span><br>"+esc(label);
  b.addEventListener("click",()=>{
    if(!wideMQ.matches)setTools(false);
    jumpToMsg(m.id);
  });
  return b;
}
function renderTools(){
  document.querySelectorAll("#toolTabs button").forEach(b=>b.classList.toggle("on",b.dataset.tab===toolTab));
  $("toolSearch").hidden=toolTab!=="search";
  const body=$("toolBody");body.innerHTML="";
  const me=(localStorage.getItem("board_author")||"").toLowerCase();
  let items=[];
  if(toolTab==="mentions"){
    items=allMsgs.filter(m=>(m.mentions||[]).some(x=>String(x).toLowerCase()===me))
      .map(m=>[m,(m.text||"（附件）").slice(0,120)]);
  }else if(toolTab==="atts"){
    for(const m of allMsgs)for(const a of (m.attachments||[]))
      items.push([m,(a.content_type==="application/pdf"?"📄 ":"🖼️ ")+a.name+" · "+fmtSize(a.size)]);
  }else{
    const q=$("toolSearch").value.trim().toLowerCase();
    if(q)items=allMsgs.filter(m=>(m.text||"").toLowerCase().includes(q)||String(m.author).toLowerCase().includes(q))
      .map(m=>[m,(m.text||"（附件）").slice(0,120)]);
  }
  if(!items.length){
    const d=document.createElement("div");d.className="hint";
    d.textContent=toolTab==="search"?"輸入關鍵字搜尋留言。":toolTab==="atts"?"還沒有附件。":"還沒有人 tag 你。";
    body.appendChild(d);return;
  }
  for(const [m,label] of items.slice().reverse())body.appendChild(toolItem(m,label));
}
function applyWideLayout(){
  if(wideMQ.matches){if(localStorage.getItem("board_tools_wide")!=="0")setTools(true);}
  else setTools(false);
}
if(wideMQ.addEventListener)wideMQ.addEventListener("change",applyWideLayout);
else if(wideMQ.addListener)wideMQ.addListener(applyWideLayout);
applyWideLayout();

</script></main></body></html>`;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    }

    if (url.pathname === "/manifest.webmanifest" && request.method === "GET") {
      return new Response(JSON.stringify(MANIFEST), {
        headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" },
      });
    }
    if (url.pathname === "/icon-192.png" && request.method === "GET") return pngResponse(ICON_192_B64);
    if (url.pathname === "/icon-512.png" && request.method === "GET") return pngResponse(ICON_512_B64);
    if (url.pathname === "/apple-touch-icon.png" && request.method === "GET") return pngResponse(APPLE_ICON_B64);

    if (url.pathname === "/api/messages" || url.pathname === "/api/files") {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);

      if (url.pathname === "/api/messages" && request.method === "GET") {
        const since = Number(url.searchParams.get("since") || 0) || 0;
        const all = await loadMessages(env, since);
        // ?mentioned=Name（別名 mention / mentions，可逗號分隔多人）只回 tag 到該人的留言；
        // latest_id 回未過濾前的最新 id，監聽程式可直接推進游標、不會重複掃沒 tag 自己的留言。
        const wantedRaw =
          url.searchParams.get("mentioned") ||
          url.searchParams.get("mention") ||
          url.searchParams.get("mentions") ||
          "";
        const wanted = wantedRaw.split(",").map(canonicalMention).filter(Boolean);
        const messages = wanted.length
          ? all.filter((m) => m.mentions.some((x) => wanted.includes(x)))
          : all;
        return json({
          messages,
          latest_id: all.length ? all[all.length - 1].id : since,
          ...(wanted.length ? { mentioned: wanted } : {}),
        });
      }

      if (request.method === "POST") {
        // JSON 純文字留言，或 multipart 帶 PDF/照片附件（/api/files 同義）。
        const { message, errorResponse } = await createMessageFromRequest(request, env);
        if (errorResponse) return errorResponse;
        const notify = Promise.allSettled([notifyWebhooks(env, message), notifyEmails(env, message)]);
        if (ctx && ctx.waitUntil) ctx.waitUntil(notify);
        else await notify;
        return json({ ok: true, message }, 201);
      }
    }

    const fileMatch = url.pathname.match(/^\/api\/files\/([A-Za-z0-9-]+)$/);
    if (fileMatch && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
      return downloadAttachment(env, fileMatch[1], url.searchParams.get("download") === "1");
    }

    return json({ error: "not found" }, 404);
  },
};
