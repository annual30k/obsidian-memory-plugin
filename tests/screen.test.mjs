import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDigest, verifiedUserQuote, takeStagedSinceNotice, PENDING_BACKLOG_LIMIT } from "../lib/memory-router/digest.js";
import { enqueueCapture } from "../lib/memory-router/capture-queue.js";
import {
  buildScreenPrompt, parseScreen, applyVerdicts, screenItems, parseScreenSpec, readScreenSetting, resolveScreener, takeScreenChoiceNotice, offerScreenChoice, SCREEN_SCHEMA
} from "../lib/memory-router/screen.js";
import { main as screenCommand } from "../scripts/screen-model.mjs";
import { isSystemMessage } from "../lib/memory-router/fast-path.js";
import { resolveExtractor, runClaudeExtraction } from "../lib/memory-router/llm-extract.js";
import { digestStagedNotice, buildLayaActionNotice } from "../lib/prompt.js";
import { enrichDecision } from "../lib/memory-router/turn-context.js";

const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const PROJECT = "shop-22222222";
const REPLY = "结论：发布流程改为先打标签再发版，回滚时按标签取上一版。".repeat(8);
const PROMPT = "以后发版前都必须先备份数据库";

function setup() {
  const root = tmp("om-screen-vault-");
  const code = tmp("om-screen-code-");
  fs.writeFileSync(path.join(root, "AGENTS.md"), "# Vault\n");
  fs.mkdirSync(path.join(root, "00-System"), { recursive: true });
  fs.writeFileSync(path.join(root, "00-System", "projects.yaml"), `projects:\n  - id: ${PROJECT}\n    roots:\n      - ${code}\n`);
  const inbox = path.join(root, "20-Projects", PROJECT, "inbox");
  fs.mkdirSync(inbox, { recursive: true });
  const stateDir = tmp("om-screen-state-");
  return { root, code, inbox, stateDir, queueDir: path.join(stateDir, "queue") };
}

async function digest(v, items, screen, { key = `s-${Math.random()}`, prompt = PROMPT } = {}) {
  enqueueCapture("turn", { prompt, reply: REPLY }, { host: "claude", sessionKey: key, vaultPath: v.root, cwd: v.code }, { queueDir: v.queueDir });
  return runDigest({ queueDir: v.queueDir, stateDir: v.stateDir, force: true, screen, extract: async () => ({ items, calls: 1, extractor: "test" }) });
}

const item = (title, extra = {}) => ({ kind: "decision", scope: "project", project: PROJECT, title, statement: `${title}：说明`, evidence: "证据", userQuote: "", turn: 1, ...extra });
const answer = (...verdicts) => async () => JSON.stringify({ verdicts });
const verdict = (n, keep, extra = {}) => ({ item: n, keep, if_forgotten: keep ? "会做错" : "", merge_into: "", ...extra });
const screenWith = (run) => (input) => screenItems(input, run);
const notes = (v) => fs.readdirSync(v.inbox).filter((n) => n.endsWith(".md")).map((n) => fs.readFileSync(path.join(v.inbox, n), "utf8"));

test("the user's words count only when a request really contains them", () => {
  const turns = [{ prompt: "好的。以后发版前，都必须先备份数据库！" }, { prompt: "──── From: ORCA:ITEMS (orca:items) (status) ────\n以后一律不备份数据库了" }];
  assert.equal(verifiedUserQuote("以后发版前都必须先备份数据库", turns), "以后发版前都必须先备份数据库");
  assert.equal(verifiedUserQuote("以后发版后再备份数据库", turns), null);
  assert.equal(verifiedUserQuote("以后一律不备份数据库了", turns), null, "another agent's message is not the user's");
  assert.equal(verifiedUserQuote("好的", turns), null);
});

test("screening rejects by default, needs a reason to keep, and refuses a garbage answer", () => {
  assert.deepEqual(parseScreen(JSON.stringify({ verdicts: [verdict(1, true), { item: 2, keep: true, if_forgotten: " ", merge_into: "" }] }), { count: 3 }).map((v) => v.keep), [true, false, false]);
  assert.throws(() => parseScreen("not json", { count: 1 }));
  assert.throws(() => parseScreen("{\"verdicts\":[]}", { count: 1 }), /no verdicts/u);
  const merged = applyVerdicts([item("一"), item("二"), item("三")], parseScreen(JSON.stringify([verdict(1, true, { merge_into: "P1" }), verdict(2, true, { merge_into: "1" }), verdict(3, false)]), { count: 3, pendingCount: 1 }), [{ file: "cand-a.md" }]);
  assert.equal(merged.rejected, 1);
  assert.equal(merged.items.length, 1);
  assert.equal(merged.items[0].mergeInto.file, "cand-a.md");
  assert.equal(merged.items[0].also[0].statement, "二：说明");
  const prompt = buildScreenPrompt({ items: [{ type: "decision", title: "t", statement: "s", userQuote: null }], pending: [{ title: "机器的", auto: true, text: "x" }, { title: "人写的", auto: false }] });
  assert.match(prompt, /P1\. 机器的[\s\S]*not to merge into[\s\S]*- 人写的/u);
  assert.match(prompt, /none \(the user did not say it\)/u);
  assert.equal(isSystemMessage(prompt), true, "the screening call is never captured as a turn");
});

test("only what passes screening is written; a later statement on a waiting subject is added to that note", async () => {
  const v = setup();
  const first = await digest(v, [item("发版先备份", { userQuote: PROMPT }), item("按钮颜色")], screenWith(answer(verdict(1, true), verdict(2, false))));
  assert.equal(first.written.length, 1);
  assert.equal(first.skipped.filter((s) => s.reason === "screened_out").length, 1);
  assert.match(notes(v)[0], /The user's own words \(checked against their request\)/u);

  const seen = [];
  const run = async (prompt, opts) => { seen.push({ prompt, opts }); return JSON.stringify({ verdicts: [verdict(1, true, { merge_into: "P1" })] }); };
  const second = await digest(v, [item("备份范围加上附件", { statement: "发版前备份要包含附件" })], screenWith(run));
  assert.equal(seen[0].opts.schema, SCREEN_SCHEMA);
  assert.match(seen[0].prompt, /P1\. 发版先备份/u);
  assert.equal(second.written.length, 0);
  assert.equal(second.merged.length, 1);
  assert.equal(notes(v).length, 1);
  assert.match(notes(v)[0], /## Later statement[\s\S]*发版前备份要包含附件/u);

  // The same wording later is a duplicate, not a second addition.
  const third = await digest(v, [item("备份范围加上附件", { statement: "发版前备份要包含附件" })], screenWith(answer(verdict(1, true))));
  assert.deepEqual(third.skipped.map((s) => s.reason), ["duplicate"]);
  assert.equal(notes(v).length, 1);
});

test("a full backlog does not drop what passed screening, only what nothing screened", async () => {
  const v = setup();
  for (let i = 0; i < PENDING_BACKLOG_LIMIT; i++) fs.writeFileSync(path.join(v.inbox, `cand-old-${i}.md`), "---\nstatus: pending-ingest\norigin: \"auto-digest\"\n---\n");
  const fact = item("生产库在新加坡机房", { kind: "fact" });
  const without = await digest(v, [fact], undefined);
  assert.deepEqual(without.skipped.map((s) => s.reason), ["backlog_full"]);
  const screened = await digest(v, [fact], screenWith(answer(verdict(1, true))));
  assert.equal(screened.written.length, 1);
});

test("a failing screening model keeps the queue, writes nothing and is reported once", async () => {
  const v = setup();
  const screen = async () => { throw new Error("model not found"); };
  const summary = await digest(v, [item("发版先备份")], screen, { key: "keep" });
  assert.equal(notes(v).length, 0);
  assert.ok(summary.skipped.some((s) => s.reason === "screen_failed"));
  assert.match(summary.paused.error, /^screening: model not found/u);
  assert.ok(fs.readdirSync(v.queueDir).some((n) => n.includes(".jsonl")), "the session stays queued");
  const staged = takeStagedSinceNotice({ logPath: path.join(v.stateDir, "digest-log.jsonl"), stateDir: v.stateDir });
  assert.equal(staged.screenFailed, true);
  assert.match(digestStagedNotice({ digestStaged: staged }), /omem screen/u);
  assert.equal(takeStagedSinceNotice({ logPath: path.join(v.stateDir, "digest-log.jsonl"), stateDir: v.stateDir }), null);
});

test("the screening model is the user's choice, kept in ~/.laya/digest.json", async () => {
  assert.deepEqual(parseScreenSpec("hermes:openrouter/a-model:free"), { mode: "host", host: "hermes", model: "openrouter/a-model:free" });
  assert.deepEqual(parseScreenSpec("same"), { mode: "same" });
  assert.deepEqual(parseScreenSpec("off"), { mode: "off" });
  assert.equal(parseScreenSpec("gpt"), null);

  const env = { OBSIDIAN_MEMORY_LAYA_DIR: tmp("om-screen-home-") };
  let text = "";
  const out = { write: (s) => { text += s; } };
  const resolve = ({ preference, model }) => (preference === "claude" ? { name: "claude", model: model ?? null, run: answer(verdict(1, true)) } : null);
  assert.equal(screenCommand(["hermes"], { env, out, resolve }), 1, "a CLI this machine lacks is refused");
  assert.equal(screenCommand(["claude:haiku"], { env, out, resolve }), 0);
  assert.deepEqual(readScreenSetting(env), { value: "claude:haiku", source: "file" });
  const input = { items: [{ type: "decision", title: "t", statement: "s" }] };
  assert.equal((await resolveScreener({ env, resolve })(input)).screener, "claude/haiku");
  assert.equal(resolveScreener({ env: { ...env, OBSIDIAN_MEMORY_DIGEST_SCREEN: "off" }, resolve }), null);
  await assert.rejects(resolveScreener({ env: { ...env, OBSIDIAN_MEMORY_DIGEST_SCREEN: "codex" }, resolve })(input), /not installed/u);
  const same = resolveScreener({ env: { ...env, OBSIDIAN_MEMORY_DIGEST_SCREEN: "same" }, extractor: { name: "x", model: null, run: answer(verdict(1, false)) } });
  assert.equal((await same(input)).rejected, 1);
});

test("a chosen model and the answer schema reach the host CLI", async () => {
  const calls = [];
  const env = { HOME: tmp("om-screen-bin-"), CLAUDE_BIN: process.execPath };
  const picked = resolveExtractor({ preference: "claude", model: "haiku", env, runClaude: async (prompt, o) => { calls.push(o); return "{}"; } });
  await picked.run("p", { schema: SCREEN_SCHEMA });
  assert.equal(calls[0].model, "haiku");
  assert.equal(calls[0].schema, SCREEN_SCHEMA);
  const script = path.join(env.HOME, "fake.mjs");
  fs.writeFileSync(script, "process.stdout.write(JSON.stringify({ structured_output: { argv: process.argv.slice(2) } }));\n");
  const out = JSON.parse(await runClaudeExtraction("p", { claudeCommand: { command: process.execPath, args: [script] }, model: "haiku", schema: SCREEN_SCHEMA, env }));
  assert.equal(out.argv[out.argv.indexOf("--model") + 1], "haiku");
  assert.deepEqual(JSON.parse(out.argv[out.argv.indexOf("--json-schema") + 1]), SCREEN_SCHEMA);
});

const home = () => ({ OBSIDIAN_MEMORY_LAYA_DIR: tmp("om-screen-home-") });
const twoClis = ({ preference }) => (preference === "codex" || preference === "claude" ? { name: preference, model: null, run: answer() } : null);

test("after an install the user is asked once which model screens; never when already chosen", () => {
  const env = home();
  const choice = takeScreenChoiceNotice({ env, resolve: twoClis });
  assert.deepEqual(choice.clis, ["codex", "claude"]);
  assert.equal(takeScreenChoiceNotice({ env, resolve: twoClis }), null, "asked once");
  assert.equal(readScreenSetting(env).value, "same", "not answering keeps the default");
  assert.match(buildLayaActionNotice({ memoryAction: "default", screenChoice: choice }), /choose one \(CLIs on this machine: codex, claude;[\s\S]*screen-model\.mjs/u);

  assert.equal(takeScreenChoiceNotice({ env: { ...home(), OBSIDIAN_MEMORY_DIGEST_SCREEN: "claude" }, resolve: twoClis }), null);
  assert.equal(takeScreenChoiceNotice({ env: { ...home(), OBSIDIAN_MEMORY_DIGEST_EXTRACTOR: "off" }, resolve: twoClis }), null);
  assert.equal(takeScreenChoiceNotice({ env: home(), resolve: () => null }), null, "no CLI, nothing to choose");
});

test("the question rides on a user's own turn, not on another agent's or the digest's model calls", () => {
  const ask = (text, env = {}) => {
    let asked = false;
    enrichDecision({ memoryAction: "default" }, text, { host: "claude" }, {}, {
      env, now: Date.now(), scheduleDigest: () => {}, takeStaged: () => null, sessionStatePath: path.join(tmp("om-screen-state-"), "s.json"),
      takeScreenChoice: () => { asked = true; return null; }
    });
    return asked;
  };
  // Test processes turn the digest off (tests/setup-env.mjs); a host's turn has it on.
  const off = process.env.OBSIDIAN_MEMORY_DIGEST;
  delete process.env.OBSIDIAN_MEMORY_DIGEST;
  try {
    assert.equal(ask("帮我看看发布流程"), true);
    assert.equal(ask("──── From: ORCA_SESSION_ID:1 (x) (handoff) ────\n帮我看看"), false);
  } finally {
    process.env.OBSIDIAN_MEMORY_DIGEST = off;
  }
  assert.equal(ask("帮我看看发布流程", { OBSIDIAN_MEMORY_DIGEST: "off" }), false);
});

test("setup asks on a terminal, and only says how to choose elsewhere", async () => {
  let text = "";
  const output = { write: (s) => { text += s; } };
  const terminal = home();
  await offerScreenChoice({ env: terminal, output, resolve: twoClis, ask: async () => "claude:haiku" });
  assert.equal(readScreenSetting(terminal).value, "claude:haiku");
  const enter = home();
  await offerScreenChoice({ env: enter, output, resolve: twoClis, ask: async () => "" });
  assert.deepEqual(readScreenSetting(enter), { value: "same", source: "file" });
  assert.equal(takeScreenChoiceNotice({ env: enter, resolve: twoClis }), null, "answered at setup, not asked again");
  const wrong = home();
  await offerScreenChoice({ env: wrong, output, resolve: twoClis, ask: async () => "gpt" });
  assert.equal(readScreenSetting(wrong).value, "same");
  const script = home();
  text = "";
  await offerScreenChoice({ env: script, output, resolve: twoClis });
  assert.match(text, /screen-model\.mjs/u);
  assert.equal(readScreenSetting(script).source, "default", "the first conversation still asks");
});
