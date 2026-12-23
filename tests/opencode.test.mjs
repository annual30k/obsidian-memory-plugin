import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createPlugin, HintStore, runHook } from "../opencode/plugin.js";
import { evaluate, modelMayRead, recallHint } from "../scripts/opencode-hook.mjs";
import { parseSettings } from "../lib/opencode-settings.js";
import { runSetup } from "../scripts/setup-opencode.mjs";
import { collect } from "../scripts/doctor.mjs";
import { resolveVaultPath } from "../lib/memory-router/vault-index.js";
import { enrichDecision } from "../lib/memory-router/turn-context.js";

const dir = (name = "oc-") => mkdtempSync(join(tmpdir(), name));
const user = (id, text) => ({ id, role: "user", content: [{ type: "text", text }] });
const sink = () => { const s = { text: "", write: (t) => { s.text += t; } }; return s; };

async function host(options = {}, session = {}) {
  const hooks = {}, calls = [];
  const plugin = createPlugin({ node: "node", script: "x", stateDir: options.stateDir ?? dir(), env: options.env ?? {},
    run: async (p) => { calls.push(p); return options.run ? options.run(p) : `[hint ${p.prompt}]`; } });
  await plugin.setup({ session: { hook: async (n, f) => { hooks[n] = f; return { dispose() {} }; }, get: async () => ({ id: "s", location: { directory: "/work" }, ...session }) } });
  const send = async (messages, extra = {}) => {
    const e = { sessionID: "s", messages, system: [], tools: { shell: {} }, model: { providerID: "p", id: "m" }, ...extra };
    await hooks.context?.(e);
    return e;
  };
  return { hooks, calls, send };
}
const texts = (e) => e.messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((c) => c.text).join("")));

test("the hint follows the user's message and stays byte-identical on later requests", async () => {
  const h = await host();
  const a = user("1", "甲");
  const first = await h.send([a]);
  assert.deepEqual(texts(first), ["甲\n\n[hint 甲]"]);
  assert.deepEqual(first.system, [], "the system prompt is left alone (prompt cache)");
  assert.deepEqual(a.content.length, 1, "the host's own message object is not modified");
  const step = await h.send([a, { id: "2", role: "assistant", content: [] }, { id: "3", role: "tool", content: [] }]);
  assert.equal(h.calls.length, 1, "one decision per user message, not per model step");
  const second = await h.send([a, { id: "2", role: "assistant", content: [] }, user("4", "乙")]);
  assert.deepEqual(second.messages[0], first.messages[0]);
  assert.deepEqual(step.messages[0], first.messages[0]);
  assert.equal(texts(second)[2], "乙\n\n[hint 乙]");
  assert.deepEqual(h.calls[0], { prompt: "甲", session_id: "s", cwd: "/work", model: "p/m" });
});

test("a restarted OpenCode sends the same earlier hints and does not judge them again", async () => {
  const stateDir = dir();
  const one = await (await host({ stateDir })).send([user("1", "甲")]);
  const h = await host({ stateDir, run: () => null });
  const two = await h.send([user("1", "甲"), user("2", "乙")]);
  assert.deepEqual(two.messages[0], one.messages[0]);
  assert.deepEqual(h.calls.map((c) => c.prompt), ["乙"]);
  assert.deepEqual(texts(two)[1], "乙");
});

test("nothing can break the conversation", async () => {
  for (const run of [() => { throw new Error("x"); }, () => Promise.reject(new Error("x")), () => null]) {
    const h = await host({ run });
    assert.deepEqual(texts(await h.send([user("1", "甲")])), ["甲"]);
  }
  const h = await host();
  for (const bad of [{ messages: null }, { messages: [null, {}] }, { sessionID: undefined }, { messages: [user("1", "")] }]) await h.send([user("9", "x")], bad);
  await assert.doesNotReject(async () => h.hooks.context(undefined));
  const unwritable = join(dir(), "file"); writeFileSync(unwritable, "");
  assert.deepEqual(texts(await (await host({ stateDir: unwritable })).send([user("1", "甲")])), ["甲\n\n[hint 甲]"]);
  await assert.doesNotReject(createPlugin({ stateDir: dir(), env: {} }).setup(undefined));
});

test("no hint for subagents, tool-less sessions, unknown sessions, or when switched off", async () => {
  const child = await host({}, { parentID: "p" });
  assert.deepEqual(texts(await child.send([user("1", "甲")])), ["甲"]);
  const plain = await host();
  assert.deepEqual(texts(await plain.send([user("1", "甲")], { tools: {} })), ["甲"]);
  assert.equal(child.calls.length + plain.calls.length, 0);
  assert.deepEqual((await host({ env: { OBSIDIAN_MEMORY_HINTS: "off" } })).hooks, {});
});

test("the hook process is bounded: slow, failing, missing or chatty scripts give no hint", async () => {
  const d = dir();
  const script = (name, code) => { const f = join(d, name); writeFileSync(f, code); return f; };
  const go = (file, timeoutMs = 5000) => runHook({ prompt: "x" }, { node: process.execPath, script: file, timeoutMs });
  assert.equal(await go(script("ok.mjs", 'console.log(JSON.stringify({hint:"h"}))')), "h");
  const t = Date.now();
  assert.equal(await go(script("slow.mjs", "setTimeout(()=>{},60000)"), 300), null);
  assert.ok(Date.now() - t < 3000);
  assert.equal(await go(script("fail.mjs", 'console.log(JSON.stringify({hint:"h"}));process.exitCode=1')), null);
  assert.equal(await go(script("junk.mjs", 'console.log("junk")')), null);
  assert.equal(await go(join(d, "missing.mjs")), null);
  assert.equal(await runHook({}, { node: join(d, "no-node"), script: "x" }), null);
});

test("damaged hint files are ignored", () => {
  const d = dir(), s = new HintStore(d);
  writeFileSync(s.file("s"), "{broken");
  assert.equal(s.load("s").size, 0);
  s.set("s", "1", "h");
  assert.equal(new HintStore(d).load("s").get("1"), "h");
  assert.ok(readdirSync(d).every((n) => !n.endsWith(".tmp")));
});

const recall = (extra = {}) => ({ recallRecommended: true, scope: "project", vault: { projectId: "home-1" }, ...extra });

test("the hint names the project of the matched notes and gives one command", () => {
  const hint = recallHint(recall({ relatedNotes: ["20-Projects/app-2/wiki/a.md", "20-Projects/home-1/wiki/b.md"] }), { command: "/bin/omem" });
  assert.match(hint, /\/bin\/omem search "<keywords>" --project "app-2" --limit 3/u);
  assert.match(hint, /pending/u);
  assert.ok(hint.length < 650, String(hint.length));
  assert.doesNotMatch(hint, /another project/u);
  assert.match(recallHint(recall()), /--project "home-1".*omem projects/u);
  assert.match(recallHint(recall({ scope: "global" })), /--scope global/u);
  assert.equal(recallHint(recall({ vault: { projectId: null } })), null);
  assert.equal(recallHint(recall({ vault: { projectId: 'x"; rm -rf ~ #' } })), null, "an id that is not shell-safe is not put in a command");
  for (const d of [null, { recallRecommended: false }, recall({ blocked: true }), recall({ maintenanceRecommended: true }), { captureRecommended: true }]) assert.equal(recallHint(d), null);
});

test("a project limited to some models is not offered to others", () => {
  const settings = parseSettings({ projectModels: { "limited-1": ["deepseek", "Qwen"], broken: "deepseek" } });
  assert.ok(modelMayRead("limited-1", "opencode-go/deepseek-v4.1-flash", settings.projectModels));
  assert.ok(modelMayRead("limited-1", "opencode-go/qwen3.8-flash", settings.projectModels));
  assert.ok(modelMayRead("other", "google/gemini", settings.projectModels));
  for (const m of ["google/gemini", "deepseek/gemini", null, ""]) assert.ok(!modelMayRead("limited-1", m, settings.projectModels), String(m));
  assert.ok(!modelMayRead("broken", "x/deepseek", settings.projectModels), "an unreadable rule allows nothing");
  const notes = ["20-Projects/limited-1/wiki/a.md"];
  assert.equal(recallHint(recall({ relatedNotes: notes }), { model: "g/gemini", settings }), null);
  assert.equal(recallHint(recall({ vault: { projectId: "limited-1" } }), { model: "g/gemini", settings }), null);
  assert.match(recallHint(recall({ relatedNotes: notes }), { model: "o/deepseek-v4", settings }), /limited-1/u);
  const mixed = recallHint(recall({ relatedNotes: [...notes, "20-Projects/app-2/wiki/b.md"] }), { model: "g/gemini", settings });
  assert.match(mixed, /app-2/u); assert.doesNotMatch(mixed, /limited-1/u);
});

function vault() {
  const v = dir("oc-vault-");
  mkdirSync(join(v, "00-System"), { recursive: true });
  mkdirSync(join(v, "20-Projects/app-1/wiki/knowledge"), { recursive: true });
  writeFileSync(join(v, "00-System/projects.yaml"), `projects:\n  - id: app-1\n    roots:\n      - ${v}/code\n`);
  writeFileSync(join(v, "20-Projects/app-1/wiki/knowledge/deploy.md"), "---\ntitle: 部署流程\nstatus: active\n---\n# 部署流程\n\n部署用 docker。\n");
  return v;
}

test("evaluate: only the owner's words are judged; nothing is captured and the Vault is untouched", async () => {
  const seen = [];
  const createRouter = (config) => ({ evaluateRecall: async (t, _c, turn) => { seen.push({ t, turn, config }); return recall(); }, dispose() {} });
  const v = vault(), env = { OBSIDIAN_MEMORY_VAULT: v }, settings = parseSettings(null);
  const go = (prompt) => evaluate({ prompt, session_id: "s", cwd: "/w", model: "p/m" }, { env, settings, createRouter });
  assert.ok(await go("上次部署怎么弄的"));
  assert.equal(seen[0].config.autoCapture, "off");
  assert.equal(seen[0].turn.recallOnly, true);
  for (const p of ["", "──── From: TEAM (team) (handoff) ────\nSubject: 上次的部署", "[Conversation context carried over from an earlier agent in this chat.]\n上次怎么部署的"]) assert.equal(await go(p), null);
  assert.equal(seen.length, 1);
});

test("the real script: a recall question gets a hint, a greeting none, a damaged settings file none", () => {
  const v = vault(), cfg = dir();
  const env = { ...process.env, OBSIDIAN_MEMORY_VAULT: v, XDG_CONFIG_HOME: cfg };
  const go = (input) => spawnSync(process.execPath, ["scripts/opencode-hook.mjs"], { input, env, encoding: "utf8" });
  const ask = (prompt) => JSON.parse(go(JSON.stringify({ prompt, session_id: "s", cwd: join(v, "code"), model: "p/m" })).stdout).hint;
  assert.match(ask("之前的部署流程是怎么处理的？查一下记忆"), /omem search .*--project "app-1"/u);
  assert.equal(ask("你好"), null);
  assert.deepEqual(JSON.parse(go("not json").stdout), { hint: null });
  mkdirSync(join(cfg, "opencode")); writeFileSync(join(cfg, "opencode/obsidian-memory.json"), "{");
  assert.equal(ask("之前的部署流程是怎么处理的？查一下记忆"), null);
  assert.ok(!existsSync(join(v, "20-Projects/app-1/inbox")));
});

test("recallOnly leaves sync and one-time notices to the other hosts, and does not carry recall over", () => {
  const calls = [];
  const options = { sessionStatePath: join(dir(), "s.json"), scheduleSync: () => calls.push("sync"), takeSyncNotice: () => { calls.push("notice"); return { error: "x" }; } };
  const turn = { host: "opencode", sessionKey: "s", vaultPath: "/v", recallOnly: true };
  const config = { autoCapture: "off", vaultHints: false };
  enrichDecision({ memoryAction: "recall", recallRecommended: true }, "a", turn, config, options);
  const next = enrichDecision({ memoryAction: "default" }, "继续改这个按钮的颜色", turn, config, options);
  assert.deepEqual(calls, []);
  assert.equal(next.memoryAction, "default");
  enrichDecision({ memoryAction: "default" }, "a", { ...turn, recallOnly: false }, config, options);
  assert.deepEqual(calls, ["sync", "notice"]);
});

test("setup installs a copy, keeps project rules, reports in doctor, and uninstalls", async () => {
  const cfg = dir(), v = vault(), home = dir();
  const env = { ...process.env, XDG_CONFIG_HOME: cfg, OBSIDIAN_MEMORY_BIN_DIR: join(home, "bin") };
  const oc = join(cfg, "opencode"), output = sink();
  mkdirSync(join(oc, "plugins"), { recursive: true }); writeFileSync(join(oc, "plugins/other.js"), "other");
  await runSetup(["--vault", v, "--yes", "--dry-run"], { env, output });
  assert.ok(!existsSync(join(oc, "obsidian-memory-plugin")));
  await runSetup(["--vault", v, "--yes", "--project-models", "limited-1=deepseek, qwen"], { env, output });
  await runSetup(["--vault", v, "--yes"], { env, output });
  const settings = JSON.parse(readFileSync(join(oc, "obsidian-memory.json"), "utf8"));
  assert.deepEqual(settings, { vaultPath: v, command: join(home, "bin", process.platform === "win32" ? "omem.cmd" : "omem"), projectModels: { "limited-1": ["deepseek", "qwen"] } });
  assert.ok(!existsSync(join(oc, "obsidian-memory-plugin/tests")));
  assert.deepEqual(readdirSync(oc).filter((n) => /\.(?:new|old)-/u.test(n)), []);
  const report = () => collect({ home, env: { XDG_CONFIG_HOME: cfg, OBSIDIAN_MEMORY_LAYA_DIR: home } });
  const h = report().hosts.find((x) => x.host === "OpenCode");
  assert.ok(h.enabled && h.install.installed && h.vaults[0].path === v && !h.nodeMissing);
  // The installed files work on their own, end to end.
  let handler;
  const plugin = (await import(pathToFileURL(join(oc, "plugins/obsidian-memory.js")).href)).default;
  process.env.XDG_CONFIG_HOME = cfg; const savedVault = process.env.OBSIDIAN_MEMORY_VAULT; process.env.OBSIDIAN_MEMORY_VAULT = v;
  try {
    await plugin.setup({ session: { hook: async (_n, f) => { handler = f; }, get: async () => ({ location: { directory: join(v, "code") } }) } });
    const e = { sessionID: "z", messages: [user("1", "之前的部署流程是怎么处理的？查一下记忆")], tools: { shell: {} }, model: { providerID: "p", id: "m" } };
    await handler(e);
    assert.match(texts(e)[0], /--project "app-1"/u);
  } finally { delete process.env.XDG_CONFIG_HOME; process.env.OBSIDIAN_MEMORY_VAULT = savedVault; }
  await runSetup(["--uninstall", "--yes"], { env, output });
  assert.deepEqual(readdirSync(join(oc, "plugins")), ["other.js"]);
  assert.ok(!existsSync(join(oc, "obsidian-memory-plugin")) && existsSync(join(oc, "obsidian-memory.json")));
});

test("setup never replaces files that are not its own, or settings it cannot read", async () => {
  const v = vault();
  const make = () => { const cfg = dir(); mkdirSync(join(cfg, "opencode/plugins"), { recursive: true }); return { cfg, env: { ...process.env, XDG_CONFIG_HOME: cfg, OBSIDIAN_MEMORY_BIN_DIR: dir() } }; };
  const run = (env) => runSetup(["--vault", v, "--yes"], { env, output: sink() });
  const a = make(); writeFileSync(join(a.cfg, "opencode/plugins/obsidian-memory.js"), "mine");
  await assert.rejects(run(a.env), /not this plugin/u);
  const b = make(); symlinkSync(v, join(b.cfg, "opencode/obsidian-memory-plugin"));
  await assert.rejects(run(b.env), /not this plugin/u);
  const c = make(); writeFileSync(join(c.cfg, "opencode/obsidian-memory.json"), "{");
  await assert.rejects(run(c.env));
  assert.equal(readFileSync(join(c.cfg, "opencode/obsidian-memory.json"), "utf8"), "{");
});

test("the omem command finds the Vault when only OpenCode is set up", () => {
  const home = dir(); mkdirSync(join(home, ".config/opencode"), { recursive: true });
  assert.equal(resolveVaultPath({ env: {}, home }), null);
  writeFileSync(join(home, ".config/opencode/obsidian-memory.json"), JSON.stringify({ vaultPath: "/v" }));
  assert.equal(resolveVaultPath({ env: {}, home }), "/v");
});
