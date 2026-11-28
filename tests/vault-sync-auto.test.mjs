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
  setRemoteToken("hub", "tok-abcdefgh", { layaDir });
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
  setRemoteToken("hub", "tok-abcdefgh", { layaDir });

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

test("Laya training data stays local during sync; server .omem/ entries are ignored", async () => {
  const remoteLabelContent = JSON.stringify({ text: "from-other-machine", project_id: "alpha-1", label: "recall" }) + "\n";
  const notes = new Map([
    [".omem/laya/labels.jsonl", { content: remoteLabelContent, fnsHash: fnsHash32(remoteLabelContent), lastTime: 1 }]
  ]);
  const deletedNotes = [];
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
    putFile: async () => ({}), createFolder: async () => {},
    deleteNote: async (p) => { deletedNotes.push(p); notes.delete(p); },
    deleteFile: async () => {}, close() {}
  };
  const remote = { name: "hub", url: "https://memory.example.test", vault: "memory" };
  const root = tmp("laya-local-");
  const vault = path.join(root, "vault");
  const layaDir = path.join(root, "laya");
  write(path.join(vault, "00-System", "projects.yaml"), "projects:\n  - id: alpha-1\n    roots:\n      - \"/w/a\"\n");
  write(path.join(vault, "10-Global", "log.md"), "# Log\n");

  const localLabels = JSON.stringify({ text: "local-prompt", project_id: "alpha-1", label: "recall" }) + "\n";
  write(path.join(layaDir, "labels.jsonl"), localLabels);
  write(path.join(layaDir, "labels-bootstrap.jsonl"), JSON.stringify({ text: "boot", label: "none" }) + "\n");
  write(path.join(layaDir, "recall-head.json"), "{\"head\":1}\n");
  write(path.join(layaDir, "durable-head.json"), "{\"head\":2}\n");
  write(path.join(layaDir, "decisions.jsonl"), JSON.stringify({ text: "dec", action: "skip" }) + "\n");

  const sp = await planSync({ vaultPath: vault, remote, backend, layaDir });
  const summary = summarize(sp);
  const result = await applySync(sp, { backend });

  assert.equal(summary.laya, undefined);
  assert.equal(result.laya, undefined);
  assert.ok(notes.has("00-System/projects.yaml"), "Vault registry pushed");
  assert.ok(notes.has("10-Global/log.md"), "Vault log pushed");
  assert.deepEqual([...notes.keys()].sort(), [".omem/laya/labels.jsonl", "00-System/projects.yaml", "10-Global/log.md"]);
  assert.equal(notes.get(".omem/laya/labels.jsonl").content, remoteLabelContent, "pre-existing server .omem/ note left untouched");
  assert.deepEqual(deletedNotes, [], "pre-existing server .omem/ note not deleted");
  assert.equal(fs.readFileSync(path.join(layaDir, "labels.jsonl"), "utf8"), localLabels, "local labels unchanged");
  assert.equal(fs.existsSync(path.join(vault, ".omem/laya/labels.jsonl")), false, "server .omem/ not pulled into local Vault");
});
