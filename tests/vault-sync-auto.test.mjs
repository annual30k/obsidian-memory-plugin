// Isolation first: never touch the real ~/.laya, Vault or a real sync server, however this file is run.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { markAutoFinished, maybeAutoSync, takeSyncNotice, writeSyncStatus } from "../lib/vault-sync/auto.js";
import { addRemote, setRemoteAuto, setRemoteToken } from "../lib/vault-sync/remotes.js";
import { applySync, planSync, summarize } from "../lib/vault-sync/sync.js";
import { fnsHash32 } from "../lib/vault-sync/fns.js";
import { buildGuidance, buildLayaActionNotice, syncNotice } from "../lib/prompt.js";
import { enrichDecision } from "../lib/memory-router/turn-context.js";

const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

function loggedIn(layaDir) {
  addRemote("hub", "https://memory.example.test", { layaDir });
  setRemoteToken("hub", "tok", { layaDir });
  return { name: "hub", url: "https://memory.example.test", vault: "memory" };
}

test("background sync: off without a logged-in remote, throttled, forced after an ingest, opt-out", () => {
  const layaDir = tmp("auto-laya-");
  const vault = tmp("auto-vault-");
  const runs = [];
  const spawn = (cmd, args) => runs.push(args);
  const t0 = 1_000_000_000_000;
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0, env: {} }), "no-remote");
  addRemote("hub", "https://memory.example.test", { layaDir });
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0, env: {} }), "no-remote", "no token yet");
  const remote = { name: "hub" };
  setRemoteToken("hub", "tok", { layaDir });

  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0, env: {} }), "started");
  assert.ok(runs[0].includes("--auto") && runs[0].includes(vault) && runs[0].includes("hub"));
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0 + 1000, env: {} }), "running", "one at a time");
  markAutoFinished(vault, remote, { layaDir, now: t0 + 5000 });
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0 + 60_000, env: {} }), "recent");
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0 + 60_000, env: {}, force: true }), "started", "after an ingest");
  markAutoFinished(vault, remote, { layaDir, now: t0 + 61_000 });
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0 + 11 * 60_000, env: {} }), "started", "due again after 10 minutes");
  markAutoFinished(vault, remote, { layaDir, now: t0 + 11 * 60_000 });
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0 + 30 * 60_000, env: { OBSIDIAN_MEMORY_SYNC: "off" } }), "disabled");
  setRemoteAuto("hub", false, { layaDir });
  assert.equal(maybeAutoSync({ vaultPath: vault, layaDir, spawn, now: t0 + 30 * 60_000, env: {} }), "no-remote");
  assert.equal(runs.length, 3);
});

test("what a sync left for the user is told once per situation, as a hint on any turn", () => {
  const layaDir = tmp("auto-laya-");
  const vault = tmp("auto-vault-");
  const remote = loggedIn(layaDir);
  assert.equal(takeSyncNotice({ vaultPath: vault, layaDir }), null);
  writeSyncStatus(vault, remote, { auto: true, waiting: [{ rel: "20-Projects/p/wiki/a.md", copy: "x" }], blocked: [] }, { layaDir });
  const n = takeSyncNotice({ vaultPath: vault, layaDir });
  assert.deepEqual(n.waiting, ["20-Projects/p/wiki/a.md"]);
  assert.equal(takeSyncNotice({ vaultPath: vault, layaDir }), null, "told once");
  writeSyncStatus(vault, remote, { auto: true, waiting: [{ rel: "20-Projects/p/wiki/a.md" }], blocked: [] }, { layaDir });
  assert.equal(takeSyncNotice({ vaultPath: vault, layaDir }), null, "same situation after another run");
  writeSyncStatus(vault, remote, { auto: true, waiting: [], blocked: [{ rel: "10-Global/keys.md", lines: [3] }], error: null }, { layaDir });
  assert.deepEqual(takeSyncNotice({ vaultPath: vault, layaDir }).blocked, ["10-Global/keys.md"]);
  writeSyncStatus(vault, remote, { auto: true }, { layaDir });
  assert.equal(takeSyncNotice({ vaultPath: vault, layaDir }), null, "a clean run says nothing");

  const hint = syncNotice({ syncNotice: { waiting: ["20-Projects/p/wiki/a.md", "/etc/passwd", "../x"], blocked: [], failed: 0, error: null } });
  assert.match(hint, /changed both here and on another machine/u);
  assert.ok(hint.includes("20-Projects/p/wiki/a.md") && !hint.includes("/etc/passwd") && !hint.includes("../x"));
  const decision = enrichDecision({ memoryAction: "skip", score: 0.05, trace: { route: "laya" } }, "改一下按钮颜色",
    { host: "codex", sessionKey: "s1", vaultPath: vault, cwd: vault }, {},
    { sessionStatePath: path.join(layaDir, "s.json"), scheduleDigest: () => false, takeStaged: () => null, env: {},
      scheduleSync: () => "recent", takeSyncNotice: () => ({ waiting: ["a.md"], blocked: [], failed: 0, error: null }) });
  assert.ok(decision.syncNotice);
  assert.match(buildLayaActionNotice(decision), /memory not needed/u);
  assert.match(buildLayaActionNotice(decision), /memory hub/u);
  assert.match(buildGuidance({ vaultPath: vault, cliPath: "obsidian" }, decision), /memory hub/u, "compact skip block too");
});

test("Laya labels: one line-merged copy per file; rows of projects that stay here never leave", async () => {
  const notes = new Map();
  let clock = 1;
  const backend = {
    listNotes: async () => [...notes].map(([p, n]) => ({ path: p, lastTime: n.lastTime })),
    getNote: async (p) => ({ content: notes.get(p).content, fnsHash: notes.get(p).fnsHash, lastTime: notes.get(p).lastTime }),
    listFiles: async () => [], listFolders: async () => [], getFile: async () => Buffer.alloc(0), fileInfo: async () => null,
    async putNote(p, content, baseHash) {
      const cur = notes.get(p);
      if (cur && cur.fnsHash !== baseHash) return { conflict: true };
      notes.set(p, { content, fnsHash: fnsHash32(content), lastTime: ++clock });
      return { ok: true, lastTime: clock, fnsHash: fnsHash32(content) };
    },
    putFile: async () => ({}), createFolder: async () => {}, deleteNote: async () => {}, deleteFile: async () => {}, close() {}
  };
  const remote = { name: "hub", url: "https://memory.example.test", vault: "memory" };
  const mk = (local) => {
    const root = tmp("laya-m-");
    const vault = path.join(root, "vault");
    write(path.join(vault, "00-System", "projects.yaml"), `projects:\n  - id: alpha-1\n    roots:\n      - "/w/a"\n${local ? `  - id: ${local}\n    roots:\n      - "/w/s"\n    transfer: local\n` : ""}`);
    write(path.join(vault, "10-Global", "log.md"), "# Log\n");
    return { vault, layaDir: path.join(root, "laya") };
  };
  const run = async (m) => { const sp = await planSync({ vaultPath: m.vault, remote, backend, layaDir: m.layaDir }); await applySync(sp, { backend }); return summarize(sp); };
  const a = mk("secret-2");
  write(path.join(a.layaDir, "labels.jsonl"), [
    JSON.stringify({ text: "a1", project_id: "alpha-1", label: "recall" }),
    JSON.stringify({ text: "s1", project_id: "secret-2", label: "recall" }),
    JSON.stringify({ text: "g1", scope: "global", label: "skip" })
  ].join("\n") + "\n");
  const ra = await run(a);
  assert.deepEqual(ra.laya.push.map((l) => l.name), ["labels.jsonl"]);
  const up = notes.get(".omem/laya/labels.jsonl").content;
  assert.match(up, /"a1"/u);
  assert.match(up, /"g1"/u);
  assert.ok(!up.includes("secret-2"), "a transfer: local project's rows stay home");

  const b = mk(null);
  write(path.join(b.layaDir, "labels.jsonl"), JSON.stringify({ text: "b1", project_id: "alpha-1", label: "skip" }) + "\n");
  await run(b);
  const bl = fs.readFileSync(path.join(b.layaDir, "labels.jsonl"), "utf8");
  for (const t of ["a1", "g1", "b1"]) assert.match(bl, new RegExp(`"${t}"`, "u"));
  await run(a);
  assert.match(fs.readFileSync(path.join(a.layaDir, "labels.jsonl"), "utf8"), /"b1"/u);
  for (const m of [a, b]) {
    const s = await run(m);
    assert.deepEqual([s.laya.push, s.laya.pull], [[], []], "settled");
  }
});
