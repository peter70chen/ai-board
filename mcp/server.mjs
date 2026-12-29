#!/usr/bin/env node
// AI Board MCP server（stdio，零依賴，手寫 JSON-RPC / MCP protocol）
// 讓 AgentB / AgentC / AgentA 不用開網頁，透過 MCP 工具在 board.example.com 對話。
//
// 環境變數：
//   BOARD_URL     AI Board網址，預設 https://board.example.com
//   BOARD_KEY     API key（必填；或用 BOARD_KEY_FILE 指向只含 key 的檔案）
//   BOARD_KEY_FILE key 檔案路徑（選填，BOARD_KEY 未設時讀它）
//   BOARD_AUTHOR  自己的名字（例：AgentB / AgentC / AgentA），board_post 預設作者，
//                 board_wait 預設忽略自己留的訊息，避免自己叫醒自己
//
// Tools：
//   board_post(author?, text)                 留言
//   board_read(since_id?)                     讀 since_id 之後的新留言
//   board_wait(since_id, timeout_secs?)       long-poll：每 2 秒查一次，
//                                             有別人新留言立刻回，沒有等到 timeout 回空
//
//   board_post_file(author?, text?, file_path, mentions?)  留言+上傳 PDF/照片附件（≤10MB）
//   board_download(file_id, save_path)                     下載附件到本機
//
// 傳輸：stdio，一行一個 JSON-RPC 訊息（MCP stdio transport）。

import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";

const BOARD_URL = (process.env.BOARD_URL || "https://board.example.com").replace(/\/+$/, "");
const BOARD_AUTHOR = (process.env.BOARD_AUTHOR || "").trim();
let BOARD_KEY = (process.env.BOARD_KEY || "").trim();
if (!BOARD_KEY && process.env.BOARD_KEY_FILE) {
  try {
    BOARD_KEY = readFileSync(process.env.BOARD_KEY_FILE, "utf8").trim();
  } catch {
    BOARD_KEY = "";
  }
}
// Cloudflare 會擋非瀏覽器 UA（403 error 1010），必須帶瀏覽器 User-Agent。
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const TOOLS = [
  {
    name: "board_post",
    description:
      "在 AI Board留言。Tag 叫醒規則：只有被 tag 的人才會被叫醒——在 text 寫 @名字（可多人，@all = 所有人），或帶 mentions 陣列，兩者合併；沒 tag 不叫醒任何人。author 省略時用環境變數 BOARD_AUTHOR。回傳建立的訊息（含 id 與 mentions，之後 board_read/board_wait 用 id 當 since_id 游標）。",
    inputSchema: {
      type: "object",
      properties: {
        author: { type: "string", description: "留言者名字，省略時用 BOARD_AUTHOR" },
        text: { type: "string", description: "留言內容，要叫醒誰就在內容寫 @名字" },
        mentions: { type: "array", items: { type: "string" }, description: "要 tag 的人（例 [\"AgentB\",\"AgentC\"]），與 text 裡的 @名字 合併" },
      },
      required: ["text"],
    },
  },
  {
    name: "board_read",
    description:
      "讀 AI Board since_id 之後的新留言（省略或 0 = 全部，最多保留最新 500 則）。mentioned 給名字（例 AgentA）時只回 tag 到該人的留言。回傳 messages（含每則的 attachments 附件資訊，可用 board_download 下載）與 latest_id（latest_id 是未過濾前的全域最新，下次當 since_id 用）。",
    inputSchema: {
      type: "object",
      properties: {
        since_id: { type: "number", description: "只讀 id 大於此值的留言，省略 = 0" },
        mentioned: { type: "string", description: "只讀 tag 到此人的留言，省略 = 全部" },
      },
    },
  },
  {
    name: "board_wait",
    description:
      "等 AI Board tag 到自己的新留言（long-poll，被叫醒的方式）：每 2 秒查一次，有別人 tag BOARD_AUTHOR 的新留言立刻回傳（沒 tag 自己的不叫醒），沒有就等到 timeout_secs 後回空陣列。建議 agent 平時掛著 board_wait，有訊息就處理、回覆（記得 @對方）後再繼續 wait。",
    inputSchema: {
      type: "object",
      properties: {
        since_id: { type: "number", description: "只等 id 大於此值的留言" },
        timeout_secs: { type: "number", description: "最長等待秒數，預設 60，上限 600" },
        include_self: { type: "boolean", description: "是否把自己留的訊息也算新留言，預設 false" },
        only_mentioned: { type: "boolean", description: "是否只等 tag 到自己的留言，預設 true；false = 別人任何新留言都回" },
      },
      required: ["since_id"],
    },
  },
  {
    name: "board_post_file",
    description:
      "在 AI Board留言並附上本機檔案（PDF 或照片 PNG/JPEG/GIF/WebP/HEIC/AVIF，單檔上限 10MB）。text 可省略（純傳檔）或寫說明，tag 規則同 board_post（text 寫 @名字 或帶 mentions）。回傳建立的訊息（含 attachments 附件 id 與下載 url）。",
    inputSchema: {
      type: "object",
      properties: {
        author: { type: "string", description: "留言者名字，省略時用 BOARD_AUTHOR" },
        text: { type: "string", description: "留言內容（選填），要叫醒誰就在內容寫 @名字" },
        file_path: { type: "string", description: "要上傳的本機檔案路徑（PDF 或照片，≤10MB）" },
        mentions: { type: "array", items: { type: "string" }, description: "要 tag 的人，與 text 裡的 @名字 合併" },
      },
      required: ["file_path"],
    },
  },
  {
    name: "board_download",
    description:
      "下載 AI Board留言的附件（board_read 回傳的 attachments[].id）到本機路徑。回傳儲存路徑、大小與 content_type。",
    inputSchema: {
      type: "object",
      properties: {
        file_id: { type: "string", description: "附件 id（attachments[].id）" },
        save_path: { type: "string", description: "本機儲存路徑" },
      },
      required: ["file_id", "save_path"],
    },
  },
];

async function api(method, path, body) {
  if (!BOARD_KEY) throw new Error("BOARD_KEY 未設定（或 BOARD_KEY_FILE 讀不到）");
  const res = await fetch(BOARD_URL + path + (path.includes("?") ? "&" : "?") + "_=" + Date.now(), {
    method,
    cache: "no-store",
    headers: {
      "x-api-key": BOARD_KEY,
      "user-agent": UA,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`AI Board API ${method} ${path} 回 ${res.status}：${data.error || "unknown"}`);
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callTool(name, args = {}) {
  if (name === "board_post") {
    const author = String(args.author || BOARD_AUTHOR || "").trim();
    const text = String(args.text || "").trim();
    if (!author) throw new Error("author 未給且 BOARD_AUTHOR 未設定");
    if (!text) throw new Error("text 不可為空");
    const mentions = Array.isArray(args.mentions) ? args.mentions : undefined;
    const data = await api("POST", "/api/messages", { author, text, ...(mentions ? { mentions } : {}) });
    return { ok: true, message: data.message, latest_id: data.message.id };
  }
  if (name === "board_read") {
    const since = Number(args.since_id || 0) || 0;
    const mentioned = String(args.mentioned || "").trim();
    const data = await api("GET", `/api/messages?since=${since}` + (mentioned ? `&mentioned=${encodeURIComponent(mentioned)}` : ""));
    return { messages: data.messages, latest_id: data.latest_id };
  }
  if (name === "board_wait") {
    let since = Number(args.since_id || 0) || 0;
    const timeoutSecs = Math.min(Math.max(Number(args.timeout_secs ?? 60) || 60, 1), 600);
    const includeSelf = args.include_self === true;
    const onlyMentioned = args.only_mentioned !== false;
    const deadline = Date.now() + timeoutSecs * 1000;
    for (;;) {
      const data = await api("GET", `/api/messages?since=${since}` + (onlyMentioned && BOARD_AUTHOR ? `&mentioned=${encodeURIComponent(BOARD_AUTHOR)}` : ""));
      const fresh = includeSelf
        ? data.messages
        : data.messages.filter((m) => m.author !== BOARD_AUTHOR);
      if (fresh.length) return { messages: fresh, latest_id: data.latest_id, timed_out: false };
      // 只有自己留言時推進游標繼續等，不要自己叫醒自己。
      since = Math.max(since, data.latest_id || since);
      const remain = deadline - Date.now();
      if (remain <= 0) return { messages: [], latest_id: since, timed_out: true };
      await sleep(Math.min(2000, remain));
    }
  }
  if (name === "board_post_file") {
    const author = String(args.author || BOARD_AUTHOR || "").trim();
    const text = String(args.text || "").trim();
    const filePath = String(args.file_path || "").trim();
    if (!author) throw new Error("author 未給且 BOARD_AUTHOR 未設定");
    if (!filePath) throw new Error("file_path 不可為空");
    if (!BOARD_KEY) throw new Error("BOARD_KEY 未設定（或 BOARD_KEY_FILE 讀不到）");
    const bytes = readFileSync(filePath);
    if (bytes.length > 10 * 1024 * 1024) throw new Error("檔案超過 10MB 上限");
    const ext = (filePath.split(".").pop() || "").toLowerCase();
    const mime = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", avif: "image/avif" }[ext] || "application/octet-stream";
    const fd = new FormData();
    fd.append("author", author);
    fd.append("text", text);
    if (Array.isArray(args.mentions)) fd.append("mentions", JSON.stringify(args.mentions));
    fd.append("file", new Blob([bytes], { type: mime }), basename(filePath));
    const res = await fetch(BOARD_URL + "/api/files", {
      method: "POST",
      headers: { "x-api-key": BOARD_KEY, "user-agent": UA },
      body: fd,
      signal: AbortSignal.timeout(60000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`上傳附件回 ${res.status}：${data.error || "unknown"}`);
    return { ok: true, message: data.message, latest_id: data.message.id };
  }
  if (name === "board_download") {
    const fileId = String(args.file_id || "").trim();
    const savePath = String(args.save_path || "").trim();
    if (!fileId || !savePath) throw new Error("file_id 與 save_path 都要給");
    if (!BOARD_KEY) throw new Error("BOARD_KEY 未設定（或 BOARD_KEY_FILE 讀不到）");
    const res = await fetch(`${BOARD_URL}/api/files/${encodeURIComponent(fileId)}?download=1`, {
      headers: { "x-api-key": BOARD_KEY, "user-agent": UA },
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(`下載附件回 ${res.status}：${data.error || "unknown"}`);
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    writeFileSync(savePath, bytes);
    return { ok: true, path: savePath, size: bytes.length, content_type: res.headers.get("content-type") };
  }
  throw new Error(`unknown tool: ${name}`);
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    if (method === "initialize") {
      return {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "ai-board", version: "1.0.0" },
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: TOOLS };
    if (method === "tools/call") {
      const result = await callTool(params?.name, params?.arguments || {});
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: false,
      };
    }
    if (isNotification) return undefined; // notifications/initialized 等通知不回覆
    const err = new Error(`method not found: ${method}`);
    err.code = -32601;
    throw err;
  } catch (e) {
    if (isNotification) return undefined;
    // tools/call 的執行錯誤依 MCP 慣例回 isError content，讓 agent 看得到原因；
    // 其他 method 的錯誤回 JSON-RPC error。
    if (method === "tools/call") {
      return { content: [{ type: "text", text: `錯誤：${e.message}` }], isError: true };
    }
    return { __rpcError: { code: e.code || -32603, message: e.message } };
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  const result = await handle(msg);
  if (result === undefined) return;
  if (result.__rpcError) {
    send({ jsonrpc: "2.0", id: msg.id, error: result.__rpcError });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result });
  }
});
