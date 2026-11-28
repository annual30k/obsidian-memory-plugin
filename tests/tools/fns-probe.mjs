#!/usr/bin/env node
/**
 * P0 protocol probe: checks, against a TEST fast-note-sync-service, every protocol behaviour `omem sync`
 * relies on (docs/fns-protocol.md). Run it before moving to a new fns version.
 *
 *   OMEM_FNS_TEST_URL=http://127.0.0.1:19000 OMEM_FNS_TEST_WEB_TOKEN=<WebGUI login token> node tests/tools/fns-probe.mjs
 *
 * It creates its own vault (omem-probe-<time>) and a token limited to it, as a user would in the WebGUI,
 * and writes only there. Exit code 0 when every check holds. Never point it at a production account.
 */
import { createFnsClient, fnsHash32 } from "../../lib/vault-sync/fns.js";

const URL_ = process.env.OMEM_FNS_TEST_URL;
const WEB = process.env.OMEM_FNS_TEST_WEB_TOKEN;
if (!URL_ || !WEB) {
  process.stderr.write("Set OMEM_FNS_TEST_URL and OMEM_FNS_TEST_WEB_TOKEN (a WebGUI login token of a throwaway account).\n");
  process.exit(2);
}

const results = [];
const check = (name, ok, observed = "") => { results.push(ok); process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name}${observed ? `  (${observed})` : ""}\n`); };

async function call(method, p, { token, client, json, form, query } = {}) {
  const u = new URL(URL_ + p);
  for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, String(v));
  const headers = { Authorization: `Bearer ${token}` };
  if (client) headers["X-Client"] = client;
  let body;
  if (json) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(u, { method, headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  return (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(buf.toString("utf8")) : { bytes: buf };
}

const vault = `omem-probe-${Date.now()}`;
const made = await call("POST", "/api/vault", { token: WEB, client: "WebGui", json: { vault } });
check("WebGUI can create a vault", made.code === 1 || made.code === 2, `code ${made.code}`);
const minted = await call("POST", "/api/token", { token: WEB, client: "WebGui", json: { clientType: "omem", protocol: "rest,ws", function: "note_rw,file_rw", expiredDays: 1, vaults: vault } });
const T = minted.data?.token;
check("WebGUI can mint a token limited to one vault", Boolean(T), `code ${minted.code}`);
if (!T) process.exit(1);
const api = (m, p, o = {}) => call(m, p, { token: T, ...o });

const version = (await api("GET", "/api/version")).data?.version;
check("server version readable", Boolean(version), version);

const missing = await api("GET", "/api/notes", { query: { vault: `${vault}-missing` } });
check("a vault is never created by a write; unknown vault -> 420 (or 315 when the token is limited)", missing.code === 420 || missing.code === 315, `code ${missing.code}`);

const created = await api("POST", "/api/note", { json: { vault, path: "wiki/a.md", content: "v1\n" } });
check("REST note write", created.code === 1, `code ${created.code}`);
check("contentHash is Java String.hashCode over UTF-16", created.data?.contentHash === fnsHash32("v1\n"), `${created.data?.contentHash} vs ${fnsHash32("v1\n")}`);
check("timestamps are milliseconds", created.data?.mtime > 1e12 && created.data?.lastTime > 1e12, String(created.data?.mtime));

const list = await api("GET", "/api/notes", { query: { vault, page: 1, pageSize: 100 } });
const item = list.data?.list?.[0] ?? {};
check("note list has path, lastTime, version", "path" in item && "lastTime" in item && "version" in item);
check("note list has no contentHash (content must be fetched to compare)", !("contentHash" in item));
const big = await api("GET", "/api/notes", { query: { vault, page: 1, pageSize: 500 } });
check("page size capped at 100", big.data?.pager?.pageSize === 100, String(big.data?.pager?.pageSize));

const stale = await api("POST", "/api/note", { json: { vault, path: "wiki/a.md", content: "v2 over REST\n", baseHash: "12345" } });
check("REST write ignores baseHash (so omem writes notes over the WebSocket)", stale.code === 1);

const dup = await api("POST", "/api/note", { json: { vault, path: "wiki/a.md", content: "x", createOnly: true } });
check("createOnly on an existing note -> 431", dup.code === 431, `code ${dup.code}`);

const client = createFnsClient({ url: URL_, token: T, vault, timeoutMs: 15000 });
try {
  const refused = await client.putNote("wiki/a.md", "blind\n", fnsHash32("v1\n"));
  check("WS manualMerge refuses a stale baseHash with 530", refused.conflict === true);
  const after = await client.getNote("wiki/a.md");
  check("a refused write leaves the server unchanged", after.content === "v2 over REST\n");
  const ok = await client.putNote("wiki/a.md", "v3\n", after.fnsHash);
  check("WS write with the current hash succeeds", ok.ok === true);
  const fresh = await client.putNote("wiki/new.md", "new\n", "");
  check("WS creates a new note with an empty baseHash", fresh.ok === true);

  const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
  await client.putFile("inbox/assets/c1/dot.png", png);
  const back = await client.getFile("inbox/assets/c1/dot.png");
  check("REST multipart attachment round-trips byte for byte", Buffer.compare(back, png) === 0);
  const files = await client.listFiles();
  check("file list carries contentHash", files.some((f) => f.fnsHash));

  await client.createFolder("20-Projects/p/checkpoints");
  const folders = await client.listFolders();
  check("empty folders are kept and listed", folders.includes("20-Projects/p/checkpoints"));

  for (const p of ["wiki/中文 笔记.md", "00-System/reconciliation.jsonl", "00-System/projects.yaml"]) {
    const r = await client.putNote(p, `x ${p}\n`, "");
    check(`path accepted: ${p}`, r.ok === true);
  }
  const rest = await client.listNotes();
  await client.putNote("Wiki/A.md", "case\n", "");
  check("paths are case-sensitive on the server", (await client.listNotes()).length === rest.length + 1);

  await client.deleteNote("wiki/new.md");
  const recycled = await api("GET", "/api/notes", { query: { vault, isRecycle: true } });
  check("a delete goes to the recycle bin", (recycled.data?.list ?? []).some((n) => n.path === "wiki/new.md"));
} finally {
  client.close();
}

const other = await api("POST", "/api/note", { json: { vault: "some-other-vault", path: "x.md", content: "x" } });
check("the vault-limited token cannot write elsewhere (315)", other.code === 315, `code ${other.code}`);

const failed = results.filter((r) => !r).length;
process.stdout.write(`\n${results.length - failed}/${results.length} checks hold on fns ${version ?? "?"} (probe vault ${vault}).\n`);
process.exit(failed ? 1 : 0);
