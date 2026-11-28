/**
 * Client for a self-hosted fast-note-sync-service (fns) vault: the backend `omem sync` talks to.
 * Protocol details are in docs/fns-protocol.md (verified against fns v3.6.1).
 *
 *   reads, attachments, deletions   REST (`/api/notes`, `/api/note`, `/api/files`, `/api/file`)
 *   note writes                     WebSocket `NoteModify` under `offlineSyncStrategy: "manualMerge"`, the
 *                                   only path on which fns refuses a write whose `baseHash` is stale
 *                                   (code 530) instead of overwriting the newer version
 *
 * Every backend `omem sync` uses has this shape (the tests use an in-memory one):
 *   listNotes()  -> [{ path, lastTime, version, clientType?, clientName? }] (who last wrote it)        getNote(path) -> { content, fnsHash, lastTime }
 *   listFiles()  -> [{ path, lastTime, fnsHash, size }]  getFile(path) -> Buffer
 *   putNote(path, content, baseHash) -> { ok: true, lastTime, fnsHash } | { conflict: true, serverHash }
 *   putFile(path, Buffer | { file }) -> { lastTime, fnsHash }   getFileTo?(path, dest, { maxBytes }) -> { size, sha256 }   fileInfo(path) -> { fnsHash, lastTime } | null
 *   listFolders() -> [path]   createFolder(path)   (folders, so empty ones such as inbox/assets travel too)
 *   deleteNote(path)   deleteFile(path)   close()
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { Readable } from "node:stream";

export const CLIENT_TYPE = "omem";
const PAGE_SIZE = 100;
const LIST_CONCURRENCY = 6;
const OK_CODES = new Set([1, 2, 6]);

/** fns's content/path hash: Java's String.hashCode over UTF-16 code units, as a decimal string. */
export function fnsHash32(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  return String(h);
}

export class FnsError extends Error {
  constructor(message, { code = null, details = null, status = null } = {}) {
    super(message);
    this.name = "FnsError";
    this.code = code;
    this.details = details;
    this.status = status;
  }
}

const FRIENDLY = {
  307: "not logged in (token missing)",
  308: "the token was refused (expired, revoked or rotated)",
  315: "the token is not allowed to do this (check its protocol, function and vault restrictions)",
  420: "the vault does not exist on the server (create it in the fns web interface first)",
  431: "the note already exists"
};

/** Base URL check: HTTPS, except on this machine or when explicitly allowed. */
export function checkServerUrl(raw, { allowHttp = false } = {}) {
  let url;
  try { url = new URL(raw); } catch { throw new Error(`not a URL: ${raw}`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`unsupported URL scheme: ${url.protocol}`);
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname) || url.hostname.endsWith(".localhost");
  if (url.protocol === "http:" && !local && !allowHttp) {
    throw new Error(`${url.origin} is not HTTPS; tokens and notes would cross the network unencrypted (pass --allow-http to accept that)`);
  }
  if (url.username || url.password) throw new Error("put no credentials in the server URL; use `omem remote login`");
  url.pathname = url.pathname.replace(/\/+$/u, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/u, "");
}

export function createFnsClient({ url, token, vault, clientName = CLIENT_TYPE, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = 30000 }) {
  if (!url || !token || !vault) throw new Error("fns client needs url, token and vault");
  const base = url.replace(/\/+$/u, "");

  async function request(method, p, { query = {}, json = null, form = null, raw = false, stream = null } = {}) {
    const u = new URL(base + p);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    const headers = { Authorization: `Bearer ${token}`, "X-Client": CLIENT_TYPE };
    let body;
    if (json) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
    else if (form) body = form;
    else if (stream) { Object.assign(headers, stream.headers); body = stream.body; }
    let res;
    try {
      // No redirects: the token would follow them to wherever the server (or a proxy) points.
      res = await fetchImpl(u, { method, headers, body, redirect: "error", ...(stream ? { duplex: "half" } : {}), signal: AbortSignal.timeout(stream ? Math.max(timeoutMs, 10 * 60 * 1000) : timeoutMs) });
    } catch (error) {
      throw new FnsError(`cannot reach ${base} (${error.cause?.code ?? error.name ?? error.message})`, { details: error.message });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const type = res.headers.get("content-type") ?? "";
    if (raw && !type.includes("json")) {
      if (!res.ok) throw new FnsError(`${method} ${p} failed with HTTP ${res.status}`, { status: res.status });
      return buf;
    }
    if (res.status === 413) {
      throw new FnsError(`${method} ${p}: the server or a proxy in front of it refuses a request this large (HTTP 413); raise nginx's client_max_body_size to 300m (docs/fns-deploy.md)`, { status: 413 });
    }
    let out;
    try { out = JSON.parse(buf.toString("utf8")); } catch {
      throw new FnsError(`${method} ${p}: unexpected reply (HTTP ${res.status}${type ? `, ${type}` : ""})`, { status: res.status });
    }
    if (!OK_CODES.has(out.code)) {
      const why = FRIENDLY[out.code] ?? out.details ?? out.message ?? "failed";
      throw new FnsError(`${method} ${p}: ${why} (code ${out.code})`, { code: out.code, details: out.details ?? null, status: res.status });
    }
    return out.data;
  }

  /**
   * The whole list, sorted by path (fns's default order, newest change first, makes items move between
   * pages while someone writes, so one could be missed and then look deleted). Pages after the first
   * are fetched in parallel; the listing is repeated when the total changed meanwhile.
   */
  async function paged(p, extra = {}) {
    const q = (page) => request("GET", p, { query: { vault, page, pageSize: PAGE_SIZE, sortBy: "path", sortOrder: "asc", ...extra } });
    for (let attempt = 1; ; attempt++) {
      const first = await q(1);
      const total = first?.pager?.totalRows ?? (first?.list ?? []).length;
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      if (pages > 100000) throw new FnsError(`${p}: too many pages`);
      const lists = [first?.list ?? []];
      for (let next = 2; next <= pages; next += LIST_CONCURRENCY) {
        const batch = [];
        for (let k = next; k < next + LIST_CONCURRENCY && k <= pages; k++) batch.push(q(k));
        for (const d of await Promise.all(batch)) lists.push(d?.list ?? []);
      }
      const byPath = new Map();
      for (const item of lists.flat()) if (item?.path) byPath.set(item.path, item);
      const again = await q(1);
      if (byPath.size === total && (again?.pager?.totalRows ?? total) === total) return [...byPath.values()];
      if (attempt >= 3) throw new FnsError(`${p}: the server's list kept changing while it was read; try again`);
    }
  }

  // One WebSocket session, opened on first write and reused; replies are matched by `context`.
  let ws = null;
  let wsReady = null;
  let seq = 0;
  const waiting = new Map();
  const pushHandlers = new Set();
  const closeHandlers = new Set();

  function openWs() {
    if (wsReady) return wsReady;
    if (typeof WebSocketImpl !== "function") return Promise.reject(new FnsError("this Node has no WebSocket (Node 22 or newer is required)"));
    const wsUrl = base.replace(/^http/u, "ws") + "/api/user/sync";
    wsReady = new Promise((resolve, reject) => {
      const sock = new WebSocketImpl(wsUrl);
      let stage = "auth";
      const fail = (msg) => { reject(new FnsError(msg)); try { sock.close(); } catch {} };
      const timer = setTimeout(() => fail(`WebSocket handshake with ${base} timed out`), timeoutMs);
      sock.onerror = () => { if (stage !== "open") { clearTimeout(timer); fail(`WebSocket connection to ${base} failed`); } };
      sock.onclose = () => {
        for (const [, w] of waiting) w.reject(new FnsError("WebSocket closed before the server replied"));
        waiting.clear();
        const wasOpen = ws === sock;
        ws = null;
        wsReady = null;
        if (wasOpen) for (const h of closeHandlers) { try { h(); } catch {} }
      };
      sock.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        const i = event.data.indexOf("|");
        const action = i > 0 ? event.data.slice(0, i) : "";
        let msg;
        try { msg = JSON.parse(i > 0 ? event.data.slice(i + 1) : event.data); } catch { return; }
        if (stage === "auth" && action === "Authorization") {
          if (msg.code !== 1) { clearTimeout(timer); fail(`WebSocket login refused: ${FRIENDLY[msg.code] ?? msg.message} (code ${msg.code})`); return; }
          stage = "info";
          sock.send(`ClientInfo|${JSON.stringify({ name: clientName, version: "1", type: CLIENT_TYPE, isDesktop: true, offlineSyncStrategy: "manualMerge" })}`);
          return;
        }
        if (stage === "info" && action === "ClientInfo") {
          clearTimeout(timer);
          stage = "open";
          ws = sock;
          resolve(sock);
          return;
        }
        const w = msg.context ? waiting.get(msg.context) : null;
        if (w) { waiting.delete(msg.context); w.resolve({ action, msg }); return; }
        // Unsolicited: another client changed something (NoteSyncModify, FileSyncDelete ...).
        for (const h of pushHandlers) { try { h({ action, msg }); } catch {} }
      };
      sock.onopen = () => sock.send(`Authorization|${token}`);
    });
    return wsReady;
  }

  async function wsCall(action, payload) {
    const sock = await openWs();
    const context = `omem-${process.pid}-${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(context); reject(new FnsError(`${action} timed out`)); }, timeoutMs);
      waiting.set(context, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); }
      });
      sock.send(`${action}|${JSON.stringify({ ...payload, context })}`);
    });
  }

  return {
    kind: "fns",
    url: base,
    vault,
    version: () => request("GET", "/api/version").then((d) => d?.version ?? null),
    listVaults: () => request("GET", "/api/vault").then((d) => (Array.isArray(d) ? d.map((v) => v.vault) : [])),
    async listNotes() {
      return (await paged("/api/notes")).map((n) => ({ path: n.path, lastTime: n.lastTime, version: n.version, clientType: n.clientType || null, clientName: n.clientName || null }));
    },
    async getNote(p) {
      const d = await request("GET", "/api/note", { query: { vault, path: p } });
      return { content: d?.content ?? "", fnsHash: d?.contentHash ?? fnsHash32(d?.content ?? ""), lastTime: d?.lastTime ?? null };
    },
    /** Whether a note exists on the server right now (null when that cannot be told). */
    async noteExists(p) {
      try { await request("GET", "/api/note", { query: { vault, path: p } }); return true; } catch (error) {
        if (error instanceof FnsError && error.code !== null && ![307, 308, 315, 420].includes(error.code)) return false;
        return null;
      }
    },
    async listFiles() {
      return (await paged("/api/files")).map((f) => ({ path: f.path, lastTime: f.lastTime, fnsHash: f.contentHash, size: f.size }));
    },
    async fileInfo(p) {
      try {
        const d = await request("GET", "/api/file/info", { query: { vault, path: p } });
        return d ? { fnsHash: d.contentHash, lastTime: d.lastTime } : null;
      } catch (error) {
        if (error instanceof FnsError && error.code !== null && error.code !== 307 && error.code !== 308 && error.code !== 315 && error.code !== 420) return null;
        throw error;
      }
    },
    getFile: (p) => request("GET", "/api/file", { query: { vault, path: p }, raw: true }),
    /** Download an attachment straight into `dest` (0600), hashed on the way; refuses past maxBytes. */
    async getFileTo(p, dest, { maxBytes = Infinity } = {}) {
      const u = new URL(base + "/api/file");
      u.searchParams.set("vault", vault);
      u.searchParams.set("path", p);
      let res;
      try {
        res = await fetchImpl(u, { headers: { Authorization: `Bearer ${token}`, "X-Client": CLIENT_TYPE }, redirect: "error", signal: AbortSignal.timeout(Math.max(timeoutMs, 10 * 60 * 1000)) });
      } catch (error) {
        throw new FnsError(`cannot reach ${base} (${error.cause?.code ?? error.name ?? error.message})`, { details: error.message });
      }
      if (!res.ok || (res.headers.get("content-type") ?? "").includes("json")) {
        let why = `HTTP ${res.status}`;
        try { const j = await res.json(); why = FRIENDLY[j.code] ?? j.details ?? j.message ?? why; } catch {}
        throw new FnsError(`GET /api/file ${p}: ${why}`, { status: res.status });
      }
      const h = crypto.createHash("sha256");
      const out = fs.createWriteStream(dest, { mode: 0o600 });
      let size = 0;
      try {
        for await (const chunk of Readable.fromWeb(res.body)) {
          size += chunk.length;
          if (size > maxBytes) throw Object.assign(new Error("too large"), { code: "ETOOBIG" });
          h.update(chunk);
          if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        }
      } finally {
        await new Promise((r) => out.end(r));
      }
      return { size, sha256: h.digest("hex") };
    },
    async putNote(p, content, baseHash) {
      const now = Date.now();
      const { action, msg } = await wsCall("NoteModify", {
        vault, path: p, pathHash: fnsHash32(p), content, contentHash: fnsHash32(content),
        baseHash: baseHash ?? "", mtime: now, ctime: now
      });
      if (msg.code === 530) return { conflict: true, serverHash: msg.data?.serverHash ?? null };
      if (!OK_CODES.has(msg.code)) throw new FnsError(`${action} ${p}: ${FRIENDLY[msg.code] ?? msg.details ?? msg.message} (code ${msg.code})`, { code: msg.code });
      return { ok: true, lastTime: msg.data?.lastTime ?? null, fnsHash: fnsHash32(content) };
    },
    async putFile(p, data) {
      // multipart/form-data written by hand so a file on disk ({ file }) streams into the request; the
      // built-in FormData reads the whole file into memory first.
      const boundary = `----omem${crypto.randomBytes(12).toString("hex")}`;
      const field = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
      const filename = (p.split("/").pop() || "file").replace(/["\\\r\n]/gu, "_");
      const head = Buffer.from(field("vault", vault) + field("path", p) + field("mtime", String(Date.now())) +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`, "utf8");
      const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
      const size = data?.file ? fs.statSync(data.file).size : data.length;
      async function* parts() {
        yield head;
        if (data?.file) { for await (const chunk of fs.createReadStream(data.file)) yield chunk; } else yield Buffer.from(data);
        yield tail;
      }
      const d = await request("POST", "/api/file", {
        stream: {
          headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": String(head.length + size + tail.length) },
          body: ReadableStream.from(parts())
        }
      });
      return { lastTime: d?.lastTime ?? null, fnsHash: d?.contentHash ?? null };
    },
    /** Every folder on the server, empty ones included (fns keeps them as their own records). */
    async listFolders() {
      const data = await request("GET", "/api/folder/tree", { query: { vault } });
      const out = [];
      const walk = (nodes) => { for (const n of nodes ?? []) { if (n?.path) out.push(n.path); walk(n.children); } };
      walk(data?.folders);
      return out;
    },
    createFolder: (p) => request("POST", "/api/folder", { json: { vault, path: p, pathHash: fnsHash32(p) } }),
    deleteNote: (p) => request("DELETE", "/api/note", { query: { vault, path: p } }),
    deleteFile: (p) => request("DELETE", "/api/file", { query: { vault, path: p } }),
    /** Opens the WebSocket session (login + manualMerge) without writing: checks the token's `ws` scope. */
    checkWs: () => openWs().then(() => true),
    /** Changes other clients make, as the server pushes them: handler({ action, msg }). Returns an unsubscribe. */
    onPush(handler) { pushHandlers.add(handler); return () => pushHandlers.delete(handler); },
    /** Called when an open WebSocket session drops. */
    onClose(handler) { closeHandlers.add(handler); return () => closeHandlers.delete(handler); },
    close() {
      try { ws?.close(); } catch {}
      ws = null;
      wsReady = null;
    }
  };
}
