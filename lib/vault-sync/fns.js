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
 *   listNotes()  -> [{ path, lastTime, version }]        getNote(path) -> { content, fnsHash, lastTime }
 *   listFiles()  -> [{ path, lastTime, fnsHash, size }]  getFile(path) -> Buffer
 *   putNote(path, content, baseHash) -> { ok: true, lastTime, fnsHash } | { conflict: true, serverHash }
 *   putFile(path, data) -> { lastTime, fnsHash }   fileInfo(path) -> { fnsHash, lastTime } | null
 *   listFolders() -> [path]   createFolder(path)   (folders, so empty ones such as inbox/assets travel too)
 *   deleteNote(path)   deleteFile(path)   close()
 */

export const CLIENT_TYPE = "omem";
const PAGE_SIZE = 100;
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

export function createFnsClient({ url, token, vault, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, timeoutMs = 30000 }) {
  if (!url || !token || !vault) throw new Error("fns client needs url, token and vault");
  const base = url.replace(/\/+$/u, "");

  async function request(method, p, { query = {}, json = null, form = null, raw = false } = {}) {
    const u = new URL(base + p);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    const headers = { Authorization: `Bearer ${token}`, "X-Client": CLIENT_TYPE };
    let body;
    if (json) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
    else if (form) body = form;
    let res;
    try {
      // No redirects: the token would follow them to wherever the server (or a proxy) points.
      res = await fetchImpl(u, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new FnsError(`cannot reach ${base} (${error.cause?.code ?? error.name ?? error.message})`, { details: error.message });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const type = res.headers.get("content-type") ?? "";
    if (raw && !type.includes("json")) {
      if (!res.ok) throw new FnsError(`${method} ${p} failed with HTTP ${res.status}`, { status: res.status });
      return buf;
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

  async function paged(p, extra = {}) {
    const out = [];
    for (let page = 1; ; page++) {
      const data = await request("GET", p, { query: { vault, page, pageSize: PAGE_SIZE, ...extra } });
      const list = data?.list ?? [];
      out.push(...list);
      const total = data?.pager?.totalRows ?? out.length;
      if (!list.length || out.length >= total) break;
      if (page > 100000) throw new FnsError(`${p}: too many pages`);
    }
    return out;
  }

  // One WebSocket session, opened on first write and reused; replies are matched by `context`.
  let ws = null;
  let wsReady = null;
  let seq = 0;
  const waiting = new Map();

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
        ws = null;
        wsReady = null;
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
          sock.send(`ClientInfo|${JSON.stringify({ name: "omem", version: "1", type: CLIENT_TYPE, isDesktop: true, offlineSyncStrategy: "manualMerge" })}`);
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
        if (w) { waiting.delete(msg.context); w.resolve({ action, msg }); }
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
      return (await paged("/api/notes")).map((n) => ({ path: n.path, lastTime: n.lastTime, version: n.version }));
    },
    async getNote(p) {
      const d = await request("GET", "/api/note", { query: { vault, path: p } });
      return { content: d?.content ?? "", fnsHash: d?.contentHash ?? fnsHash32(d?.content ?? ""), lastTime: d?.lastTime ?? null };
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
      const form = new FormData();
      form.set("vault", vault);
      form.set("path", p);
      form.set("mtime", String(Date.now()));
      form.set("file", new Blob([data]), p.split("/").pop());
      const d = await request("POST", "/api/file", { form });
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
    close() {
      try { ws?.close(); } catch {}
      ws = null;
      wsReady = null;
    }
  };
}
