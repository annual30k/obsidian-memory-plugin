// Isolation first: never touch the real ~/.laya, Vault or a real sync server, however this file is run.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applySync, planSync, summarize } from "../lib/vault-sync/sync.js";
import { checkServerUrl, createFnsClient, fnsHash32 } from "../lib/vault-sync/fns.js";
import { addRemote, describeRemote, peerOf, readRemote, remotesDir, setRemoteToken } from "../lib/vault-sync/remotes.js";
import { main as syncMain } from "../scripts/sync-vault.mjs";
import { main as remoteMain } from "../scripts/remote-vault.mjs";
import { pruneInbox } from "../lib/vault-inbox.js";

const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file) => fs.readFileSync(file, "utf8");
const sink = () => { let s = ""; return { write: (x) => { s += x; }, get text() { return s; } }; };

/** An in-memory fns vault with the behaviour docs/fns-protocol.md records. */
function mockServer() {
  let clock = 1000;
  const notes = new Map();
  const files = new Map();
  const recycle = [];
  const folders = new Set();
  const calls = { putNote: 0, putFile: 0, getNote: 0, getFile: 0, deleteNote: 0, deleteFile: 0 };
  return {
    notes, files, recycle, folders, calls,
    /** Another client writing straight to the server (no base check), as REST does. */
    poke(p, content) { notes.set(p, { content, fnsHash: fnsHash32(content), lastTime: ++clock }); },
    client() {
      return {
        kind: "mock",
        listNotes: async () => [...notes].map(([p, n]) => ({ path: p, lastTime: n.lastTime, version: 0, clientType: n.clientType ?? "omem", clientName: n.clientName ?? "omem" })),
        getNote: async (p) => { calls.getNote++; const n = notes.get(p); return { content: n.content, fnsHash: n.fnsHash, lastTime: n.lastTime }; },
        listFiles: async () => [...files].map(([p, f]) => ({ path: p, lastTime: f.lastTime, fnsHash: f.fnsHash, size: f.size ?? f.data.length })),
        getFile: async (p) => { calls.getFile++; return Buffer.from(files.get(p).data); },
        fileInfo: async (p) => (files.has(p) ? { fnsHash: files.get(p).fnsHash, lastTime: files.get(p).lastTime } : null),
        noteExists: async (p) => notes.has(p),
        async putNote(p, content, baseHash) {
          calls.putNote++;
          const cur = notes.get(p);
          if (cur && cur.fnsHash === fnsHash32(content)) return { ok: true, lastTime: cur.lastTime, fnsHash: cur.fnsHash };
          if (cur && cur.fnsHash !== baseHash) return { conflict: true, serverHash: cur.fnsHash };
          const n = { content, fnsHash: fnsHash32(content), lastTime: ++clock };
          notes.set(p, n);
          return { ok: true, lastTime: n.lastTime, fnsHash: n.fnsHash };
        },
        async putFile(p, data) {
          calls.putFile++;
          if (data?.file) data = fs.readFileSync(data.file);
          const f = { data: Buffer.from(data), fnsHash: `f${data.length}-${data[0] ?? 0}-${data.at(-1) ?? 0}`, lastTime: ++clock };
          files.set(p, f);
          return { lastTime: f.lastTime, fnsHash: f.fnsHash };
        },
        async listFolders() {
          const all = new Set(folders);
          for (const p of [...notes.keys(), ...files.keys()]) { const parts = p.split("/"); for (let i = 1; i < parts.length; i++) all.add(parts.slice(0, i).join("/")); }
          return [...all];
        },
        async createFolder(p) { folders.add(p); },
        async deleteNote(p) { calls.deleteNote++; recycle.push(p); notes.delete(p); },
        async deleteFile(p) { calls.deleteFile++; recycle.push(p); files.delete(p); },
        close() {}
      };
    }
  };
}

const REMOTE = { name: "hub", kind: "fns", url: "https://memory.example.test", vault: "memory" };

function makeVault(root, { localOnly = null } = {}) {
  const ids = ["alpha-11111111", ...(localOnly ? [localOnly] : [])];
  const lines = ["projects:"];
  for (const id of ids) {
    lines.push(`  - id: ${id}`, "    roots:", `      - "/work/${id}"`, "    scope: private");
    if (id === localOnly) lines.push("    transfer: local");
  }
  write(path.join(root, "00-System", "projects.yaml"), lines.join("\n") + "\n");
  write(path.join(root, "AGENTS.md"), "# Vault\n");
  write(path.join(root, "10-Global", "preferences.md"), "---\ntitle: Preferences\n---\n\n- reply in Chinese\n");
  write(path.join(root, "10-Global", "log.md"), "# Global Log\n\n## [2026-09-01] ingest | first\n\n- a\n");
  for (const id of ids) {
    write(path.join(root, "20-Projects", id, "AGENTS.md"), `# ${id}\n`);
    write(path.join(root, "20-Projects", id, "log.md"), "# Log\n\n## [2026-09-02] ingest | one\n\n- Relation: new concept\n");
    write(path.join(root, "20-Projects", id, "wiki", "knowledge", "note.md"), "---\ntitle: Note\n---\n\nbody\n");
  }
  return root;
}

/** One machine: its Vault and its own ~/.laya. */
function machine(prefix, { vault = null } = {}) {
  const root = tmp(prefix);
  return { vault: vault ?? path.join(root, "vault"), layaDir: path.join(root, "laya") };
}

async function sync(m, server, opts = {}) {
  const backend = server.client();
  const sp = await planSync({ vaultPath: m.vault, remote: REMOTE, backend, layaDir: m.layaDir, ...opts });
  const summary = summarize(sp);
  const result = opts.dryRun ? null : await applySync(sp, { backend });
  return { sp, summary, result };
}

const P = (m, rel) => path.join(m.vault, ...rel.split("/"));
const NOTE = "20-Projects/alpha-11111111/wiki/knowledge/note.md";

test("first sync seeds the server; transfer:local projects, parked copies and credentials never leave", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault, { localOnly: "secret-22222222" });
  write(P(a, "00-System/import-conflicts/20261101-000000/x.md"), "parked\n");
  write(P(a, "20-Projects/alpha-11111111/raw/creds.md"), "api_key = abcdefghijklmnop1234\n");
  write(P(a, ".obsidian/app.json"), "{}\n");
  const { summary, result } = await sync(a, server);
  assert.ok(result.pushed.includes(NOTE));
  assert.ok(server.notes.has("10-Global/preferences.md"));
  for (const p of server.notes.keys()) {
    assert.ok(!p.includes("secret-22222222"), `local-only project leaked: ${p}`);
    assert.ok(!p.startsWith("00-System/import-conflicts"), p);
    assert.ok(!p.startsWith(".obsidian"), p);
  }
  assert.ok(!server.notes.get("00-System/projects.yaml").content.includes("secret-22222222"), "projects.yaml filtered");
  assert.deepEqual(summary.blocked.map((b) => b.rel), ["20-Projects/alpha-11111111/raw/creds.md"]);
  assert.ok(!server.notes.has("20-Projects/alpha-11111111/raw/creds.md"));
});

test("a second machine gets the Vault, and a sync with nothing new reads and writes nothing", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  const b = machine("sync-b-");
  const first = await sync(b, server);
  assert.ok(first.result.pulled > 0);
  assert.equal(read(P(b, NOTE)), read(P(a, NOTE)));
  assert.equal(first.result.pushed.length, 0, `B pushed ${first.result.pushed}`);

  const reads = server.calls.getNote;
  for (const m of [a, b]) {
    const again = await sync(m, server);
    assert.equal(again.summary.push.length, 0, JSON.stringify(again.summary.push));
    assert.equal(again.summary.pull.add.length + again.summary.pull.fastForward.length, 0);
  }
  assert.equal(server.calls.getNote, reads, "unchanged notes are not fetched again");
});

test("edits on two machines converge; logs keep both entries", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);

  write(P(a, NOTE), "---\ntitle: Note\n---\n\nbody edited on A\n");
  write(P(b, "20-Projects/alpha-11111111/wiki/knowledge/new.md"), "new on B\n");
  fs.appendFileSync(P(a, "10-Global/log.md"), "\n## [2026-11-29] ingest | from A\n\n- a2\n");
  fs.appendFileSync(P(b, "10-Global/log.md"), "\n## [2026-11-29] ingest | from B\n\n- b2\n");

  await sync(a, server);
  const rb = await sync(b, server);
  assert.deepEqual(rb.summary.pull.conflicts, []);
  await sync(a, server);

  for (const m of [a, b]) {
    assert.match(read(P(m, NOTE)), /edited on A/u);
    assert.equal(read(P(m, "20-Projects/alpha-11111111/wiki/knowledge/new.md")), "new on B\n");
    const log = read(P(m, "10-Global/log.md"));
    assert.match(log, /from A/u);
    assert.match(log, /from B/u);
  }
  // Settled: another round moves nothing either way.
  for (const m of [a, b]) {
    const s = (await sync(m, server)).summary;
    assert.deepEqual(s.push, [], `${m.vault} still pushes ${JSON.stringify(s.push)}`);
  }
});

test("a note changed on both sides is parked, not pushed, until the merged copy is deleted", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);

  write(P(a, NOTE), "body from A\n");
  write(P(b, NOTE), "body from B\n");
  await sync(a, server);
  const rb = await sync(b, server);
  assert.equal(rb.summary.pull.conflicts.length, 1);
  const copy = rb.summary.pull.conflicts[0].copy;
  assert.equal(read(P(b, copy)), "body from A\n");
  assert.equal(read(P(b, NOTE)), "body from B\n", "local kept");
  assert.equal(server.notes.get(NOTE).content, "body from A\n", "not pushed while waiting");
  assert.deepEqual(rb.summary.waiting.map((w) => w.rel), [NOTE]);

  // Still waiting while the copy is there.
  assert.deepEqual((await sync(b, server)).summary.push, []);

  // The agent merges and deletes the copy: the next sync pushes the merged note.
  write(P(b, NOTE), "body from A and B\n");
  fs.rmSync(P(b, copy));
  const resolved = await sync(b, server);
  assert.deepEqual(resolved.summary.resolved, [NOTE]);
  assert.equal(server.notes.get(NOTE).content, "body from A and B\n");
  await sync(a, server);
  assert.equal(read(P(a, NOTE)), "body from A and B\n");
});

test("a write that lost the race is refused by the server and reported, not forced", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  write(P(a, NOTE), "A's newer body\n");
  const backend = server.client();
  const sp = await planSync({ vaultPath: a.vault, remote: REMOTE, backend, layaDir: a.layaDir });
  server.poke(NOTE, "someone else wrote first\n");
  const result = await applySync(sp, { backend });
  assert.deepEqual(result.conflicts, [NOTE]);
  assert.equal(server.notes.get(NOTE).content, "someone else wrote first\n");
  // The next sync sees both changed and parks the server's version instead.
  const again = await sync(a, server);
  assert.equal(again.summary.pull.conflicts[0].rel, NOTE);
  assert.equal(read(P(a, NOTE)), "A's newer body\n");
});

test("deletions travel through the server's recycle bin; attachments round-trip byte for byte", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255]);
  fs.mkdirSync(P(a, "20-Projects/alpha-11111111/inbox/assets/c1"), { recursive: true });
  fs.writeFileSync(P(a, "20-Projects/alpha-11111111/inbox/assets/c1/dot.png"), png);
  write(P(a, "20-Projects/alpha-11111111/wiki/knowledge/old.md"), "old\n");
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  assert.ok(fs.readFileSync(P(b, "20-Projects/alpha-11111111/inbox/assets/c1/dot.png")).equals(png));

  fs.rmSync(P(a, "20-Projects/alpha-11111111/wiki/knowledge/old.md"));
  const ra = await sync(a, server);
  assert.deepEqual(ra.result.deleted, ["20-Projects/alpha-11111111/wiki/knowledge/old.md"]);
  assert.ok(server.recycle.includes("20-Projects/alpha-11111111/wiki/knowledge/old.md"));
  const rb = await sync(b, server);
  assert.deepEqual(rb.summary.pull.deletedThere, ["20-Projects/alpha-11111111/wiki/knowledge/old.md"]);
  assert.ok(!fs.existsSync(P(b, "20-Projects/alpha-11111111/wiki/knowledge/old.md")));
  assert.ok(rb.result.snapshot, "a pull that changes the Vault leaves a rollback snapshot");
});

test("a pruned discarded candidate is deleted on the hub and the other machine; other missing candidates still come back", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  const inbox = "20-Projects/alpha-11111111/inbox";
  const cand = (id, status) => `---\nid: "${id}"\ntype: memory-candidate\nstatus: ${status}\n---\n\n# ${id}\n`;
  write(P(a, `${inbox}/cand-d1.md`), cand("cand-d1", "discarded"));
  write(P(a, `${inbox}/cand-p1.md`), cand("cand-p1", "pending-ingest"));
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  assert.ok(fs.existsSync(P(b, `${inbox}/cand-d1.md`)));

  // omem inbox prune on A removes the discarded one; a pending one that merely vanished is not a deletion.
  fs.rmSync(P(a, `${inbox}/cand-d1.md`));
  fs.rmSync(P(a, `${inbox}/cand-p1.md`));
  const ra = await sync(a, server);
  assert.ok(fs.existsSync(P(a, `${inbox}/cand-p1.md`)), "a missing pending candidate is pulled back");
  assert.ok(!fs.existsSync(P(a, `${inbox}/cand-d1.md`)), "the pruned discarded candidate stays gone");
  assert.deepEqual(ra.result.deleted, [`${inbox}/cand-d1.md`]);
  assert.ok(server.recycle.includes(`${inbox}/cand-d1.md`));

  const rb = await sync(b, server);
  assert.deepEqual(rb.summary.pull.deletedThere, [`${inbox}/cand-d1.md`]);
  assert.ok(!fs.existsSync(P(b, `${inbox}/cand-d1.md`)));
  assert.ok(fs.existsSync(P(b, `${inbox}/cand-p1.md`)));
});

// 2026-12-11: discarded and pruned before any sync uploaded the discarded status; the hub still had the
// pending copy and the next pull brought it back as pending.
test("a candidate discarded and pruned before the hub saw the discarded status stays deleted", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  const inbox = "20-Projects/alpha-11111111/inbox";
  const cand = (id, status) => `---\nid: "${id}"\ntype: memory-candidate\nstatus: ${status}\n---\n\n# ${id}\n`;
  write(P(a, `${inbox}/cand-z1.md`), cand("cand-z1", "pending-ingest"));
  write(P(a, `${inbox}/cand-p2.md`), cand("cand-p2", "pending-ingest"));
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);

  write(P(a, `${inbox}/cand-z1.md`), cand("cand-z1", "discarded"));
  const pruned = pruneInbox(a.vault, { apply: true, stateDir: path.join(a.layaDir, "state") });
  assert.deepEqual(pruned.deleted.map((d) => d.id), ["cand-z1"]);
  fs.rmSync(P(a, `${inbox}/cand-p2.md`));
  const ra = await sync(a, server);
  assert.ok(!fs.existsSync(P(a, `${inbox}/cand-z1.md`)), "the pruned candidate is not pulled back as pending");
  assert.ok(fs.existsSync(P(a, `${inbox}/cand-p2.md`)), "a pending candidate that merely vanished still comes back");
  assert.deepEqual(ra.result.deleted, [`${inbox}/cand-z1.md`]);

  const rb = await sync(b, server);
  assert.deepEqual(rb.summary.pull.deletedThere, [`${inbox}/cand-z1.md`]);
  assert.ok(!fs.existsSync(P(b, `${inbox}/cand-z1.md`)));
});

test("projects.yaml: roots of both machines are united, the local-only project stays home, no ping-pong", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault, { localOnly: "secret-22222222" });
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  // B binds the same project at its own path.
  const yb = read(P(b, "00-System/projects.yaml")).replace('      - "/work/alpha-11111111"', '      - "/work/alpha-11111111"\n      - "/home/b/alpha"');
  write(P(b, "00-System/projects.yaml"), yb);
  await sync(b, server);
  await sync(a, server);
  const ya = read(P(a, "00-System/projects.yaml"));
  assert.match(ya, /\/home\/b\/alpha/u);
  assert.match(ya, /secret-22222222/u, "A keeps its local-only project");
  assert.ok(!server.notes.get("00-System/projects.yaml").content.includes("secret-22222222"));
  for (let i = 0; i < 2; i++) for (const m of [a, b]) assert.deepEqual((await sync(m, server)).summary.push, []);
});

test("pull-only never writes to the server; push-only never writes here", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  const r1 = await sync(a, server, { direction: "pull" });
  assert.equal(server.notes.size, 0);
  assert.equal(r1.result.pushed.length, 0);
  await sync(a, server);
  const b = machine("sync-b-");
  makeVault(b.vault);
  write(P(b, "10-Global/b-only.md"), "b\n");
  server.poke("10-Global/server-only.md", "s\n");
  const r2 = await sync(b, server, { direction: "push" });
  assert.equal(r2.result.pulled, 0);
  assert.ok(!fs.existsSync(P(b, "10-Global/server-only.md")));
  assert.ok(server.notes.has("10-Global/b-only.md"));
});

test("refuses to delete most of the remote in one go", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  for (let i = 0; i < 30; i++) write(P(a, `10-Global/n${i}.md`), `n${i}\n`);
  await sync(a, server);
  for (let i = 0; i < 30; i++) fs.rmSync(P(a, `10-Global/n${i}.md`));
  // Push only: the guard itself.
  const r = await sync(a, server, { direction: "push", dryRun: true });
  assert.equal(r.summary.delete.length, 0);
  assert.ok(r.summary.warnings.some((w) => /would be deleted/u.test(w)), JSON.stringify(r.summary.warnings));
  assert.equal(server.recycle.length, 0);
  // A two-way sync is safer still: the import treats a record whose files are mostly gone as stale and
  // brings them back rather than deleting them anywhere.
  const both = await sync(a, server, { dryRun: true });
  assert.equal(both.summary.delete.length, 0);
  assert.ok(both.summary.warnings.some((w) => /looks stale/u.test(w)), JSON.stringify(both.summary.warnings));
  const forced = await sync(a, server, { direction: "push", allowMassDelete: true });
  assert.equal(forced.result.deleted.length, 30);
});

test("remotes: HTTPS required off this machine, token stored 0600 and never shown", async () => {
  assert.throws(() => checkServerUrl("http://nas.lan:9000"), /not HTTPS/u);
  assert.equal(checkServerUrl("http://127.0.0.1:19000/"), "http://127.0.0.1:19000");
  assert.equal(checkServerUrl("http://nas.lan:9000", { allowHttp: true }), "http://nas.lan:9000");
  assert.throws(() => checkServerUrl("https://u:p@x.test"), /credentials/u);
  const layaDir = tmp("sync-laya-");
  addRemote("hub", "https://memory.example.test", { layaDir });
  setRemoteToken("hub", "tok-12345678", { layaDir });
  const file = path.join(remotesDir({ layaDir }), "hub.json");
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(readRemote("hub", { layaDir }).token, "tok-12345678");
  assert.ok(!JSON.stringify(describeRemote(readRemote("hub", { layaDir }))).includes("tok-12345678"));
  assert.equal(peerOf(readRemote("hub", { layaDir })), "fns:memory.example.test/memory");
  const out = sink();
  await remoteMain(["list"], out, sink(), { layaDir });
  assert.ok(!out.text.includes("tok-12345678"));
  assert.match(out.text, /logged in/u);
});

test("omem sync: dry run by default, --yes applies, --json reports", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  addRemote("hub", "https://memory.example.test", { layaDir: a.layaDir });
  const deps = { layaDir: a.layaDir, backend: server.client(), refreshIndex: async () => ({ ok: true, notes: 0, embedded: 0 }) };
  const dry = sink();
  assert.equal(await syncMain(["--vault", a.vault], dry, sink(), deps), 0);
  assert.match(dry.text, /Dry run: nothing was written/u);
  assert.equal(server.notes.size, 0);
  const done = sink();
  assert.equal(await syncMain(["--vault", a.vault, "--yes", "--json"], done, sink(), { ...deps, backend: server.client() }), 0);
  const j = JSON.parse(done.text);
  assert.equal(j.applied, true);
  assert.ok(j.result.pushed.length > 0);
  assert.ok(server.notes.has(NOTE));
});

test("empty folders (inbox/assets, checkpoints) reach the other machine", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  fs.mkdirSync(P(a, "20-Projects/alpha-11111111/inbox/assets"), { recursive: true });
  fs.mkdirSync(P(a, "20-Projects/alpha-11111111/checkpoints"), { recursive: true });
  const ra = await sync(a, server);
  assert.ok(server.folders.has("20-Projects/alpha-11111111/checkpoints"));
  assert.ok(ra.summary.folders.includes("20-Projects/alpha-11111111/inbox/assets"));
  const b = machine("sync-b-");
  await sync(b, server);
  assert.ok(fs.statSync(P(b, "20-Projects/alpha-11111111/checkpoints")).isDirectory());
  assert.ok(fs.statSync(P(b, "20-Projects/alpha-11111111/inbox/assets")).isDirectory());
  for (const m of [a, b]) assert.deepEqual((await sync(m, server)).summary.folders, []);
});

test("omem sync: a write refused because another machine wrote first is merged in a second round", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  addRemote("hub", "https://memory.example.test", { layaDir: a.layaDir });
  write(P(a, NOTE), "A's edit\n");
  const inner = server.client();
  let raced = false;
  const backend = { ...inner, async putNote(p, content, base) {
    if (p === NOTE && !raced) { raced = true; server.poke(NOTE, "written meanwhile elsewhere\n"); }
    return inner.putNote(p, content, base);
  } };
  const out = sink();
  const code = await syncMain(["--vault", a.vault, "--yes", "--json", "--no-index"], out, sink(), { layaDir: a.layaDir, backend });
  const j = JSON.parse(out.text);
  assert.equal(j.result.rounds, 2);
  assert.deepEqual(j.result.conflicts, []);
  assert.equal(code, 0);
  assert.deepEqual(j.waiting.map((w) => w.rel), [NOTE], "both changed: parked for a merge, not forced");
  assert.equal(server.notes.get(NOTE).content, "written meanwhile elsewhere\n");
  assert.equal(read(P(a, NOTE)), "A's edit\n");
});

test("omem sync --first is refused once this Vault has synced with the hub", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  addRemote("hub", "https://memory.example.test", { layaDir: a.layaDir });
  const deps = () => ({ layaDir: a.layaDir, backend: server.client(), refreshIndex: async () => ({ ok: true }) });
  assert.equal(await syncMain(["--vault", a.vault, "--first", "--yes"], sink(), sink(), deps()), 0);
  const err = sink();
  assert.equal(await syncMain(["--vault", a.vault, "--first"], sink(), err, deps()), 1);
  assert.match(err.text, /synced with hub before/u);
});

test("omem remote login keeps a token only when it works; status shows the last sync", async () => {
  const layaDir = tmp("sync-laya-");
  const vault = tmp("sync-vault-");
  addRemote("hub", "https://memory.example.test", { layaDir });
  const client = (vaults) => ({ version: async () => "3.6.1", listVaults: async () => vaults, checkWs: async () => true, close() {} });
  const out = sink();
  assert.equal(await remoteMain(["login", "hub"], out, sink(), { layaDir, client: client(["other"]), prompt: async () => "tok-bad" }), 1);
  assert.match(out.text, /NOT saved/u);
  assert.equal(readRemote("hub", { layaDir }).token, undefined);
  assert.equal(await remoteMain(["login", "hub"], sink(), sink(), { layaDir, client: client(["memory"]), prompt: async () => "tok-good" }), 0);
  assert.equal(readRemote("hub", { layaDir }).token, "tok-good");

  const before = sink();
  await remoteMain(["status"], before, sink(), { layaDir, vaultPath: vault, client: client(["memory"]) });
  assert.match(before.text, /never synced from this Vault/u);
  const { writeSyncStatus } = await import("../lib/vault-sync/auto.js");
  writeSyncStatus(vault, { name: "hub" }, { pushed: 3, pulled: 1, waiting: [{ rel: "a.md" }] }, { layaDir });
  const after = sink();
  await remoteMain(["status"], after, sink(), { layaDir, vaultPath: vault, client: client(["memory"]) });
  assert.match(after.text, /last sync .*3 up, 1 written here, 1 waiting for a merge/u);
});

test("server paths are untrusted: unsafe names, letter-case twins and huge files are never written here", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  server.poke("10-Global/evil\\..\\..\\x.md", "bad\n");
  server.poke("10-Global/CON.md", "bad\n");
  server.poke("10-Global/a:b.md", "bad\n");
  server.poke("10-Global/Twin.md", "upper\n");
  server.poke("10-Global/twin.md", "lower\n");
  server.files.set("10-Global/huge.bin", { data: Buffer.from([1]), size: 300 * 1024 * 1024, fnsHash: "h", lastTime: 9 });
  const b = machine("sync-b-");
  const r = await sync(b, server);
  for (const bad of ["CON.md", "a:b.md", "huge.bin"]) assert.ok(!fs.existsSync(P(b, `10-Global/${bad}`)), bad);
  assert.ok(!fs.readdirSync(P(b, "10-Global")).some((n) => n.includes("evil")));
  const twins = fs.readdirSync(P(b, "10-Global")).filter((n) => n.toLowerCase() === "twin.md");
  assert.equal(twins.length, 1);
  assert.equal(read(P(b, `10-Global/${twins[0]}`)), "upper\n", "the first in sort order is kept");
  assert.ok(r.summary.warnings.filter((w) => /unsafe name|letter case|limit/u.test(w)).length >= 5, JSON.stringify(r.summary.warnings));
  // And nothing here is pushed over the twin that was left alone.
  const again = await sync(b, server);
  assert.equal(server.notes.get("10-Global/twin.md").content, "lower\n");
  assert.ok(!again.summary.push.some((p) => p.rel.toLowerCase() === "10-global/twin.md"));
});

test("a note edited while a sync runs is not overwritten: the pull is abandoned and nothing is written", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  write(P(a, NOTE), "newer on A\n");
  await sync(a, server);
  const backend = server.client();
  const sp = await planSync({ vaultPath: b.vault, remote: REMOTE, backend, layaDir: b.layaDir });
  assert.ok(summarize(sp).pull.fastForward.includes(NOTE));
  write(P(b, NOTE), "the agent just wrote this\n");
  await assert.rejects(applySync(sp, { backend }), (e) => e.code === "ECHANGED");
  assert.equal(read(P(b, NOTE)), "the agent just wrote this\n");
  const next = await sync(b, server);
  assert.equal(next.summary.pull.conflicts[0]?.rel, NOTE, "the next run sees both changed and parks a copy");
});

test("the fns client never follows redirects (the token would go with them)", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push(init.redirect); return new Response(JSON.stringify({ code: 1, data: { version: "3.6.1" } }), { headers: { "content-type": "application/json" } }); };
  const c = createFnsClient({ url: "https://memory.example.test", token: "t", vault: "memory", fetchImpl });
  await c.version();
  assert.deepEqual(seen, ["error"]);
});

test("a hub that lost its data does not empty this Vault; --reseed uploads it again", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  for (let i = 0; i < 30; i++) write(P(a, `10-Global/n${i}.md`), `n${i}\n`);
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  server.notes.clear();
  server.files.clear();
  const rb = await sync(b, server);
  assert.ok(fs.existsSync(P(b, "10-Global/n0.md")), "nothing deleted here");
  assert.ok(fs.existsSync(P(b, NOTE)));
  assert.ok(rb.summary.warnings.some((w) => /gone from it; nothing is deleted here/u.test(w)), JSON.stringify(rb.summary.warnings));
  assert.equal(server.notes.size, 0, "and nothing is pushed over it either until asked");

  addRemote("hub", "https://memory.example.test", { layaDir: a.layaDir });
  const deps = { layaDir: a.layaDir, backend: server.client(), refreshIndex: async () => ({ ok: true }) };
  const err = sink();
  assert.equal(await syncMain(["--vault", a.vault, "--reseed"], sink(), err, deps), 1, "reseed needs --yes");
  assert.equal(await syncMain(["--vault", a.vault, "--reseed", "--yes", "--no-index"], sink(), sink(), { ...deps, backend: server.client() }), 0);
  assert.ok(server.notes.has("10-Global/n29.md") && server.notes.has(NOTE), "uploaded again");
  const after = await sync(b, server);
  assert.deepEqual(after.summary.pull.deletedThere, []);
  assert.ok(fs.existsSync(P(b, "10-Global/n0.md")));
});

test("nothing is written through a symbolic link that leads outside the Vault", async (t) => {
  if (process.platform === "win32") return t.skip("symlinks need privileges on Windows");
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  const b = machine("sync-b-");
  makeVault(b.vault);
  const outsideDir = tmp("sync-outside-");
  fs.symlinkSync(outsideDir, P(b, "10-Global/linked"));
  server.poke("10-Global/linked/evil.md", "planted\n");
  const r = await sync(b, server);
  assert.equal(fs.readdirSync(outsideDir).length, 0, "nothing landed outside");
  assert.ok(r.summary.warnings.some((w) => /symbolic link/u.test(w)), JSON.stringify(r.summary.warnings));
});

test("another program writing to the hub is reported: in the sync output, the status and the next hint", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  server.notes.set("10-Global/log.md", { content: "# Log\n\nrewritten by a plugin\n", fnsHash: "x1", lastTime: 99999, clientType: "obsidianPlugin", clientName: "Obsidian" });
  addRemote("hub", "https://memory.example.test", { layaDir: a.layaDir });
  const out = sink();
  await syncMain(["--vault", a.vault, "--yes", "--no-index"], out, sink(), { layaDir: a.layaDir, backend: server.client() });
  assert.match(out.text, /last written by another program \(Obsidian\)/u);
  const { takeSyncNotice } = await import("../lib/vault-sync/auto.js");
  setRemoteToken("hub", "tok-12345678", { layaDir: a.layaDir });
  const n = takeSyncNotice({ vaultPath: a.vault, layaDir: a.layaDir });
  assert.equal(n.foreign.count, 1);
  const { syncNotice } = await import("../lib/prompt.js");
  assert.match(syncNotice({ syncNotice: n }), /another program \(Obsidian\) also writes to the memory hub/u);
});

test("a note the hub's list happened to miss is not deleted here: the hub is asked again first", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  const inner = server.client();
  const flaky = { ...inner, listNotes: async () => (await inner.listNotes()).filter((n) => n.path !== NOTE) };
  const sp = await planSync({ vaultPath: b.vault, remote: REMOTE, backend: flaky, layaDir: b.layaDir });
  const s = summarize(sp);
  assert.deepEqual(s.pull.deletedThere, []);
  assert.ok(s.warnings.some((w) => /still exist there/u.test(w)), JSON.stringify(s.warnings));
  await applySync(sp, { backend: flaky });
  assert.ok(fs.existsSync(P(b, NOTE)), "kept");
  // A real deletion on the hub still goes through.
  server.notes.delete(NOTE);
  const real = await sync(b, server);
  assert.deepEqual(real.summary.pull.deletedThere, [NOTE]);
});

test("ignore: a project this machine does not want is neither pulled back after deletion nor deleted on the hub", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  const BETA = "20-Projects/beta-22222222/wiki/knowledge/b.md";
  write(P(a, BETA), "beta on A\n");
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  assert.ok(fs.existsSync(P(b, BETA)));

  fs.rmSync(P(b, "20-Projects/beta-22222222"), { recursive: true });
  const r1 = await sync(b, server, { ignore: ["beta-22222222"] });
  assert.ok(!fs.existsSync(P(b, "20-Projects/beta-22222222")), "not brought back");
  assert.ok(server.notes.has(BETA), "the hub keeps it");
  assert.deepEqual(r1.summary.delete, []);
  assert.deepEqual(r1.summary.pull.add, []);

  write(P(a, BETA), "beta edited on A\n");
  await sync(a, server);
  await sync(b, server, { ignore: ["beta-22222222"] });
  assert.ok(!fs.existsSync(P(b, BETA)), "later changes are not pulled either");

  await sync(b, server);                       // included again
  assert.equal(read(P(b, BETA)), "beta edited on A\n");
});

test("readonly: pulled here, never pushed from here (edits and deletions stay local)", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  const OTHER = "20-Projects/alpha-11111111/wiki/knowledge/other.md";
  write(P(a, OTHER), "other v1\n");
  await sync(a, server);
  const b = machine("sync-b-");
  await sync(b, server);
  const ro = { readonly: ["alpha-11111111"] };

  write(P(b, NOTE), "edited on the read-only machine\n");
  fs.rmSync(P(b, OTHER));
  write(P(b, "20-Projects/alpha-11111111/wiki/knowledge/new-on-b.md"), "new\n");
  const r = await sync(b, server, ro);
  assert.ok(r.summary.readonlyHeld.includes(NOTE));
  assert.equal(server.notes.get(NOTE).content, "---\ntitle: Note\n---\n\nbody\n", "not pushed");
  assert.ok(server.notes.has(OTHER), "not deleted on the hub");
  assert.ok(!server.notes.has("20-Projects/alpha-11111111/wiki/knowledge/new-on-b.md"), "not created on the hub");

  write(P(a, "20-Projects/alpha-11111111/wiki/knowledge/from-a.md"), "from A\n");
  await sync(a, server);
  await sync(b, server, ro);
  assert.equal(read(P(b, "20-Projects/alpha-11111111/wiki/knowledge/from-a.md")), "from A\n", "still pulled");
});

test("global can be ignored too; omem sync ignore / readonly / include / scope keep the lists in this machine's remote config", async () => {
  const server = mockServer();
  const a = machine("sync-a-");
  makeVault(a.vault);
  await sync(a, server);
  const b = machine("sync-b-");
  const rg = await sync(b, server, { ignore: ["global"] });
  assert.ok(!fs.existsSync(P(b, "10-Global/preferences.md")));
  assert.ok(fs.existsSync(P(b, NOTE)));

  addRemote("hub", "https://memory.example.test", { layaDir: b.layaDir });
  const out = sink();
  assert.equal(await syncMain(["ignore", "beta-22222222", "global"], out, sink(), { layaDir: b.layaDir }), 0);
  assert.equal(await syncMain(["readonly", "alpha-11111111"], sink(), sink(), { layaDir: b.layaDir }), 0);
  const scope = sink();
  await syncMain(["scope", "--json"], scope, sink(), { layaDir: b.layaDir });
  assert.deepEqual(JSON.parse(scope.text), { remote: "hub", ignore: ["beta-22222222", "global"], readonly: ["alpha-11111111"] });
  await syncMain(["include", "global"], sink(), sink(), { layaDir: b.layaDir });
  assert.deepEqual(readRemote("hub", { layaDir: b.layaDir }).projects, { ignore: ["beta-22222222"], readonly: ["alpha-11111111"] });
  // A sync picks the lists up from the remote config by itself.
  write(P(b, NOTE), "b edit\n");
  const j = sink();
  await syncMain(["--vault", b.vault, "--yes", "--json", "--no-index"], j, sink(), { layaDir: b.layaDir, backend: server.client() });
  assert.ok(JSON.parse(j.text).readonlyHeld.includes(NOTE));
  const err = sink();
  assert.equal(await syncMain(["ignore", "../evil"], sink(), err, { layaDir: b.layaDir }), 1);
});

test("the same code under two ids (same name, different hash) is flagged in the sync output, the status and the next hint", async () => {
  const server = mockServer();
  const yaml = (id, root) => `projects:\n  - id: ${id}\n    roots:\n      - "${root}"\n    remotes:\n      - github.com/someone/pocket\n    scope: private\n`;
  const a = machine("sync-a-");
  write(P(a, "00-System/projects.yaml"), yaml("pocket-1111aaaa", "/Users/a/code/pocket"));
  write(P(a, "10-Global/log.md"), "# Log\n");
  write(P(a, "20-Projects/pocket-1111aaaa/AGENTS.md"), "# pocket\n");
  await sync(a, server);
  const b = machine("sync-b-");
  write(P(b, "00-System/projects.yaml"), yaml("pocket-2222bbbb", "D:/work/pocket"));
  write(P(b, "10-Global/log.md"), "# Log\n");
  write(P(b, "20-Projects/pocket-2222bbbb/AGENTS.md"), "# pocket\n");
  addRemote("hub", "https://memory.example.test", { layaDir: b.layaDir });
  setRemoteToken("hub", "tok-12345678", { layaDir: b.layaDir });
  const out = sink();
  await syncMain(["--vault", b.vault, "--yes", "--no-index"], out, sink(), { layaDir: b.layaDir, backend: server.client() });
  assert.match(out.text, /look like the same code under two ids/u);
  assert.match(out.text, /pocket-1111aaaa \/ pocket-2222bbbb|pocket-2222bbbb \/ pocket-1111aaaa/u);
  assert.match(out.text, /omem projects merge/u);
  const { takeSyncNotice } = await import("../lib/vault-sync/auto.js");
  const n = takeSyncNotice({ vaultPath: b.vault, layaDir: b.layaDir });
  assert.equal(n.duplicates.length, 1);
  const { syncNotice } = await import("../lib/prompt.js");
  assert.match(syncNotice({ syncNotice: n }), /registered under two ids/u);
  assert.equal(takeSyncNotice({ vaultPath: b.vault, layaDir: b.layaDir }), null, "told once");
});
