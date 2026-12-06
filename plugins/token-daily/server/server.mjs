#!/usr/bin/env node
// Local stdio MCP server. Reads ~/.codex/sessions, serves an in-Codex usage panel.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import { StringDecoder } from "node:string_decoder";

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const PLUGIN_ROOT = path.resolve(HERE, "..");
const URI = "ui://token-daily/panel.html";
const iconDataUrl = (name) =>
  "data:image/svg+xml;base64," +
  fs.readFileSync(path.join(PLUGIN_ROOT, "assets", name)).toString("base64");

const ICONS = [
  { src: iconDataUrl("logo.svg"), mimeType: "image/svg+xml", sizes: ["any"], theme: "light" },
  { src: iconDataUrl("logo-dark.svg"), mimeType: "image/svg+xml", sizes: ["any"], theme: "dark" },
];

const MIME = "text/html;profile=mcp-app";
const VERSION = "1.0.3";
const CHUNK = 8 * 1024 * 1024;
const MAX_LINE = 4 * 1024 * 1024;
const HOME = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
const SESSIONS = path.join(HOME, "sessions");
const TZ = process.env.TOKEN_DAILY_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const dfmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function dayOf(ms) {
  const p = dfmt.formatToParts(new Date(ms));
  const g = (k) => p.find((x) => x.type === k).value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}

// ---------- session scanning ----------
const files = new Map(); // abs path -> { off, carry, cum, byDay, sid, cwd, first, last }

function walk(dir, out) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

function blankEntry() {
  return { off: 0, carry: "", cum: { i: 0, c: 0, o: 0, r: 0, t: 0 }, byDay: new Map(), sid: null, cwd: null, title: null, first: null, last: null };
}

const CACHE_DIR = path.join(process.env.LOCALAPPDATA || os.homedir(), "CodexTokenDaily");
const CACHE_FILE = path.join(CACHE_DIR, "cache.json");
const CACHE_VERSION = 2;
let dirty = false;

function loadCache() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); } catch { return; }
  if (!raw || raw.version !== CACHE_VERSION || !raw.files) return;
  for (const [p, v] of Object.entries(raw.files)) {
    const e = blankEntry();
    e.off = v.off || 0;
    e.cum = v.cum || e.cum;
    e.sid = v.sid || null;
    e.cwd = v.cwd || null;
    e.title = v.title || null;
    e.first = v.first || null;
    e.last = v.last || null;
    for (const [d, a] of Object.entries(v.byDay || {})) e.byDay.set(d, a);
    files.set(p, e);
  }
}

function saveCache() {
  if (!dirty) return;
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const out = { version: CACHE_VERSION, files: {} };
    for (const [p, e] of files) {
      const byDay = {};
      for (const [d, a] of e.byDay) byDay[d] = a;
      out.files[p] = { off: e.off, cum: e.cum, sid: e.sid, cwd: e.cwd, title: e.title, first: e.first, last: e.last, byDay };
    }
    fs.writeFileSync(CACHE_FILE + ".tmp", JSON.stringify(out));
    fs.renameSync(CACHE_FILE + ".tmp", CACHE_FILE);
    dirty = false;
  } catch { /* cache is best effort */ }
}

function addUsage(e, date, d) {
  const a = e.byDay.get(date) || { i: 0, c: 0, o: 0, r: 0, t: 0, n: 0 };
  a.i += d.i; a.c += d.c; a.o += d.o; a.r += d.r; a.t += d.t; a.n += 1;
  e.byDay.set(date, a);
}

function titleFromUser(pl) {
  if (!pl || pl.type !== "message" || pl.role !== "user") return null;
  const meta = pl.internal_chat_message_metadata_passthrough;
  const provenance = meta && meta.content_item_metadata && meta.content_item_metadata[0] && meta.content_item_metadata[0].provenance;
  if (provenance && provenance.type && provenance.type !== "user") return null;
  for (const c of pl.content || []) {
    if (!c || typeof c.text !== "string") continue;
    let text = c.text.trim();
    const request = text.match(/##\s*My request:\s*([\s\S]+)/i);
    if (request) text = request[1].trim();
    text = text.replace(/\s+/g, " ");
    if (!text || text.startsWith("<environment_context") || text.startsWith("<app-context") ||
        text.startsWith("<codex_apps_client_time_context") || text.startsWith("# AGENTS.md instructions")) continue;
    return text.length > 80 ? text.slice(0, 80) + "…" : text;
  }
  return null;
}

function displayTitle(t) {
  if (!t) return null;
  return /^The following is the Codex agent history/i.test(t) ? "自动审查会话" : t;
}

function parseLine(e, line) {
  if (line.length < 16) return;
  const hasTotal = line.indexOf('"type":"token_count"') !== -1;
  const hasMeta = line.indexOf('"type":"session_meta"') !== -1;
  const hasUser = !e.title && line.indexOf('"role":"user"') !== -1;
  if (!hasTotal && !hasMeta && !hasUser) return;
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  const pl = ev.payload;
  if (!pl) return;
  if (hasMeta && !e.sid) {
    e.sid = pl.session_id || pl.id || null;
    e.cwd = pl.cwd || null;
    e.title = pl.title || e.title;
  }
  if (hasUser && !e.title) e.title = titleFromUser(pl);
  if (!hasTotal || pl.type !== "token_count") return;
  const info = pl.info;
  const tot = info && info.total_token_usage;
  if (!tot) return;
  const ms = Date.parse(ev.timestamp);
  if (!Number.isFinite(ms)) return;
  const c = e.cum;
  const d = {
    i: (tot.input_tokens || 0) - c.i,
    c: (tot.cached_input_tokens || 0) - c.c,
    o: (tot.output_tokens || 0) - c.o,
    r: (tot.reasoning_output_tokens || 0) - c.r,
    t: (tot.total_tokens || 0) - c.t,
  };
  c.i = tot.input_tokens || 0; c.c = tot.cached_input_tokens || 0;
  c.o = tot.output_tokens || 0; c.r = tot.reasoning_output_tokens || 0;
  c.t = tot.total_tokens || 0;
  if (!e.first || ms < e.first) e.first = ms;
  if (!e.last || ms > e.last) e.last = ms;
  if (d.t <= 0) return; // duplicate re-report or counter reset
  addUsage(e, dayOf(ms), d);
  dirty = true;
}

function updateIndex() {
  const paths = walk(SESSIONS, []);
  for (const p of paths) {
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    let e = files.get(p);
    if (!e) { e = blankEntry(); files.set(p, e); }
    if (st.size < e.off) { Object.assign(e, blankEntry()); dirty = true; }
    if (st.size === e.off) continue;
    let fd = null;
    try {
      fd = fs.openSync(p, "r");
      const decoder = new StringDecoder("utf8");
      const buf = Buffer.allocUnsafe(CHUNK);
      let pos = e.off;
      let pending = "";
      while (pos < st.size) {
        const got = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
        if (got <= 0) break;
        pos += got;
        const parts = (pending + decoder.write(buf.subarray(0, got))).split("\n");
        pending = parts.pop();
        if (pending.length > MAX_LINE) pending = "";
        for (const line of parts) parseLine(e, line);
      }
      e.off = pos;
    } catch { /* keep the old offset so the next call retries this file */ }
    finally { if (fd !== null) fs.closeSync(fd); }
  }
  return paths.length;
}

loadCache();

// ---------- aggregation ----------
const emptyBucket = () => ({ input: 0, cached: 0, output: 0, reasoning: 0, total: 0, requests: 0 });

function addInto(b, a) {
  b.input += a.i - a.c; b.cached += a.c; b.output += a.o; b.reasoning += a.r; b.total += a.t; b.requests += a.n;
}

function shiftDay(day, delta) {
  const [y, m, d] = day.split("-").map(Number);
  return dayOf(Date.UTC(y, m - 1, d) + delta * 86400000);
}

function addBucket(dst, src) {
  dst.input += src.input; dst.cached += src.cached; dst.output += src.output;
  dst.reasoning += src.reasoning; dst.total += src.total; dst.requests += src.requests;
}

function report() {
  const fileCount = updateIndex();
  saveCache();
  const byDay = new Map();
  const sessions = [];
  const today = dayOf(Date.now());
  const rangeStarts = { today, last7: shiftDay(today, -6), last30: shiftDay(today, -29), all: null };
  const rangesFor = (entry) => {
    const out = {};
    for (const [name, from] of Object.entries(rangeStarts)) {
      const b = emptyBucket();
      for (const [date, a] of entry.byDay) if (!from || date >= from) addInto(b, a);
      out[name] = b;
    }
    return out;
  };
  for (const [p, e] of files) {
    for (const [d, a] of e.byDay) {
      let b = byDay.get(d);
      if (!b) { b = emptyBucket(); byDay.set(d, b); }
      addInto(b, a);
    }
    const ranges = rangesFor(e);
    if (ranges.all.total > 0) {
      sessions.push({
        id: e.sid || path.basename(p, ".jsonl"),
        title: displayTitle(e.title),
        project: e.cwd ? path.basename(e.cwd) : null,
        cwd: e.cwd || null,
        startedAt: e.first ? new Date(e.first).toISOString() : null,
        lastActivity: e.last ? new Date(e.last).toISOString() : null,
        ranges,
      });
    }
  }
  const days = [];
  const keys = [...byDay.keys()].sort();
  const start = keys.length ? keys[0] : today;
  for (let d = start, guard = 0; guard < 400; guard++) {
    const b = byDay.get(d) || emptyBucket();
    days.push({ date: d, ...b });
    if (d === today) break;
    const next = shiftDay(d, 1);
    if (next > today) break;
    d = next;
  }
  const bucket = (from) => {
    const out = emptyBucket();
    for (const r of days) if (!from || r.date >= from) {
      out.input += r.input; out.cached += r.cached; out.output += r.output;
      out.reasoning += r.reasoning; out.total += r.total; out.requests += r.requests;
    }
    return out;
  };
  sessions.sort((a, b) => b.ranges.all.total - a.ranges.all.total);
  const projectMap = new Map();
  for (const session of sessions) {
    const key = session.cwd || "";
    let project = projectMap.get(key);
    if (!project) {
      project = {
        name: session.cwd ? path.basename(session.cwd) : "未知项目",
        path: session.cwd || null,
        ranges: { today: emptyBucket(), last7: emptyBucket(), last30: emptyBucket(), all: emptyBucket() },
        sessions: [],
      };
      projectMap.set(key, project);
    }
    project.sessions.push(session);
  }
  for (const project of projectMap.values()) {
    for (const name of Object.keys(project.ranges)) {
      for (const session of project.sessions) addBucket(project.ranges[name], session.ranges[name]);
    }
    project.sessions.sort((a, b) => b.ranges.all.total - a.ranges.all.total);
  }
  const projects = [...projectMap.values()].sort((a, b) => b.ranges.all.total - a.ranges.all.total);
  return {
    generatedAt: new Date().toISOString(),
    timezone: TZ,
    today: bucket(today),
    last7: bucket(shiftDay(today, -6)),
    last30: bucket(shiftDay(today, -29)),
    all: bucket(null),
    days,
    sessions: sessions.slice(0, 20),
    projects,
    coverage: { files: fileCount, firstDate: days.length ? days[0].date : null, lastDate: today },
  };
}

const nf = new Intl.NumberFormat("zh-CN");
const line = (label, b) =>
  `${label}：${nf.format(b.total)} tokens（未缓存输入 ${nf.format(b.input)}，缓存读 ${nf.format(b.cached)}，输出 ${nf.format(b.output)}，请求 ${nf.format(b.requests)} 次）`;

function summaryText(r) {
  return [
    "Codex 本地 token 用量（来源：~/.codex/sessions，含 API key 会话）",
    line("今日", r.today),
    line("近 7 天", r.last7),
    line("近 30 天", r.last30),
    line("全部", r.all),
    `统计区间 ${r.coverage.firstDate} → ${r.coverage.lastDate}，共 ${r.coverage.files} 个会话文件，时区 ${r.timezone}。`,
  ].join("\n");
}

// ---------- MCP ----------
const TOOLS = [
  {
    name: "show_usage_panel",
    title: "Token-daily 面板",
    description: "打开内嵌的 Codex token 用量面板：今日/7 天/30 天/全部合计，每日折线图、明细表，以及按项目和对话拆分的 token 用量。只读本地会话记录，网络与模型均不调用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: ANNOTATIONS,
    icons: ICONS,
    _meta: {
      ui: { resourceUri: URI },
      "openai/ui": { entrypoints: [{ type: "global" }, { type: "thread" }], preferredModelDisplayMode: "fullscreen" },
      "openai/toolInvocation/invoking": "读取本地 token 记录",
      "openai/toolInvocation/invoked": "Token 用量面板",
    },
  },
  {
    name: "get_usage",
    title: "读取 Token-daily 用量",
    description: "返回今日、近 7 天、近 30 天、全部合计，每日明细、项目用量和项目内对话用量。数据来自本机 ~/.codex/sessions 的 token_count 事件。",
    inputSchema: { type: "object", properties: { range: { type: "string", enum: ["today", "last7", "last30", "all"], default: "last7" } }, additionalProperties: false },
    annotations: ANNOTATIONS,
    icons: ICONS,
  },
];

function callTool(name) {
  const r = report();
  const text = summaryText(r);
  const result = { content: [{ type: "text", text }], structuredContent: r };
  if (name === "show_usage_panel") {
    result._meta = { ui: { resourceUri: URI }, "openai/outputTemplate": URI };
  }
  return result;
}

const dispatch = (method, params) => {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: (params.protocolVersion && ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(params.protocolVersion))
          ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {}, resources: {} },
        serverInfo: {
          name: "token-daily",
          title: "Token-daily",
          version: VERSION,
          icons: ICONS,
        },
        instructions: "Read-only local token statistics. show_usage_panel renders an in-Codex panel; get_usage returns numbers for the model. Never guess figures: they come from local session logs.",
      };
    case "ping": return {};
    case "tools/list": return { tools: TOOLS };
    case "tools/call": {
      const name = params.name;
      if (!TOOLS.some((t) => t.name === name)) throw { code: -32602, message: "Unknown tool" };
      return callTool(name);
    }
    case "resources/list":
      return { resources: [{ uri: URI, name: "token-daily-panel", title: "Token 用量面板", mimeType: MIME }] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read": {
      if (params.uri !== URI) throw { code: -32602, message: "Unknown resource" };
      const html = fs.readFileSync(path.join(PLUGIN_ROOT, "ui", "panel.html"), "utf8");
      return { contents: [{ uri: URI, mimeType: MIME, text: html, _meta: { ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } }, "openai/ui": { availableDisplayModes: ["fullscreen"], preferredDisplayMode: "fullscreen" }, "openai/widgetDescription": "Codex 本地 token 用量：今日、近 7 天、近 30 天、全部合计，每日折线图，以及按项目和项目内对话的 token 用量。" } }] };
    }
    default: throw { code: -32601, message: "Method not found" };
  }
};

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (raw) => {
  const text = raw.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return;
  if (msg.id === undefined || msg.id === null) return; // notification
  const out = { jsonrpc: "2.0", id: msg.id };
  try {
    out.result = dispatch(msg.method, msg.params && typeof msg.params === "object" ? msg.params : {});
  } catch (err) {
    out.error = { code: err && err.code ? err.code : -32603, message: err && err.message ? err.message : "internal error" };
  }
  process.stdout.write(JSON.stringify(out) + "\n");
});

