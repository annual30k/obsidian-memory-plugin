// Isolation first: never touch the real ~/.laya, Vault or a real sync server, however this file is run.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { ignoredLocalPath, runWatch, serviceSpec, watchClientName } from "../lib/vault-sync/watch.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REMOTE = { name: "hub", url: "https://memory.example.test", vault: "memory" };

function fakeClient() {
  const push = new Set();
  const close = new Set();
  return {
    push, close,
    onPush: (h) => { push.add(h); return () => push.delete(h); },
    onClose: (h) => { close.add(h); return () => close.delete(h); },
    checkWs: async () => true,
    close() {},
    emit(action, msg) { for (const h of push) h({ action, msg }); },
    drop() { for (const h of close) h(); }
  };
}

function harness(overrides = {}) {
  const client = fakeClient();
  const syncs = [];
  let fsCallback = null;
  const w = runWatch({
    vaultPath: "/v", remote: REMOTE, token: "t", client,
    runSync: async (why) => { syncs.push(why); await sleep(5); return 0; },
    watchFs: (dir, cb) => { fsCallback = cb; return { close() {} }; },
    remoteDebounceMs: 20, localDebounceMs: 40, periodicMs: 60_000, reconnectMinMs: 10,
    ...overrides
  });
  return { w, client, syncs, touch: (name) => fsCallback("change", name) };
}

test("watch: syncs once on connect, then shortly after the hub pushes a change", async () => {
  const h = harness();
  await sleep(30);
  assert.deepEqual(h.syncs, ["connected"]);
  h.client.emit("NoteSyncModify", { vault: "memory", data: { path: "a.md", clientName: "omem@other-machine" } });
  h.client.emit("NoteSyncModify", { vault: "memory", data: { path: "b.md", clientName: "omem@other-machine" } });
  await sleep(60);
  assert.equal(h.syncs.length, 2, "two pushes in a row: one sync");
  assert.match(h.syncs[1], /hub changed/u);
  h.w.stop();
});

test("watch: ignores this machine's own writes, other vaults and unrelated messages", async () => {
  const h = harness();
  await sleep(30);
  h.client.emit("NoteSyncModify", { vault: "memory", data: { clientName: watchClientName() } });
  h.client.emit("NoteSyncModify", { vault: "another-vault", data: { clientName: "omem@x" } });
  h.client.emit("ClientInfo", { vault: "memory" });
  await sleep(60);
  assert.deepEqual(h.syncs, ["connected"]);
  h.w.stop();
});

test("watch: local edits sync after a quiet period; dot folders and parked copies do not count", async () => {
  const h = harness();
  await sleep(80);
  h.touch(".obsidian/workspace.json");
  h.touch("00-System/import-conflicts/x/a.md");
  h.touch("20-Projects/p/wiki/a.md.123.tmp");
  await sleep(80);
  assert.deepEqual(h.syncs, ["connected"]);
  h.touch("20-Projects/p/wiki/a.md");
  await sleep(20);
  h.touch("20-Projects/p/log.md");
  await sleep(80);
  assert.equal(h.syncs.length, 2);
  assert.match(h.syncs[1], /Vault changed here/u);
  h.w.stop();
});

test("watch: reconnects after the hub connection drops and catches up", async () => {
  const h = harness();
  await sleep(30);
  h.client.drop();
  await sleep(60);
  assert.equal(h.syncs.filter((s) => s === "connected").length, 2);
  h.w.stop();
});

test("ignoredLocalPath", () => {
  for (const p of [".obsidian/app.json", "x/.DS_Store", "00-System/template-backups/a.md", "a.md~", "", "a/b.md.42.tmp"]) assert.equal(ignoredLocalPath(p), true, p);
  for (const p of ["20-Projects/p/wiki/a.md", "10-Global/log.md", "00-System/projects.yaml"]) assert.equal(ignoredLocalPath(p), false, p);
});

test("login services: valid launchd plist, systemd unit, Task Scheduler command", () => {
  const args = { home: "/home/u", vaultPath: "/home/u/Vault & Notes", remote: REMOTE, logFile: "/home/u/.laya/logs/w.log", node: "/usr/bin/node" };
  const mac = serviceSpec({ ...args, platform: "darwin" });
  assert.equal(mac.file, "/home/u/Library/LaunchAgents/com.obsidian-memory.omem-sync-watch.plist");
  assert.match(mac.body, /<string>\/home\/u\/Vault &amp; Notes<\/string>/u, "XML-escaped");
  if (process.platform === "darwin") {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "plist-")), "a.plist");
    fs.writeFileSync(f, mac.body);
    execFileSync("plutil", ["-lint", f]);
  }
  const linux = serviceSpec({ ...args, platform: "linux" });
  assert.equal(linux.file, "/home/u/.config/systemd/user/omem-sync-watch.service");
  assert.match(linux.body, /ExecStart="\/usr\/bin\/node" ".*sync-vault\.mjs" "watch" "--vault" "\/home\/u\/Vault & Notes" "--remote" "hub"/u);
  const win = serviceSpec({ ...args, platform: "win32" });
  assert.equal(win.kind, "schtasks");
  assert.match(win.body, /"watch" "--vault"/u);
});

test("watch: an edit made while a sync is running is not lost; it gets its own sync afterwards", async () => {
  let release;
  const h = harness({ runSync: async (why) => { h.syncs.push(why); if (h.syncs.length === 2) await new Promise((r) => { release = r; }); return 0; } });
  h.syncs = [];
  await sleep(30);
  h.client.emit("NoteSyncModify", { vault: "memory", data: { clientName: "omem@other" } });
  await sleep(40);
  assert.equal(h.syncs.length, 2, "second sync running");
  h.touch("20-Projects/p/wiki/edited-meanwhile.md");
  release();
  await sleep(100);
  assert.equal(h.syncs.length, 3);
  assert.match(h.syncs[2], /changes during the last sync/u);
  h.w.stop();
});
