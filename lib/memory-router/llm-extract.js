/**
 * LLM extraction for the session digest (experimental, 0.9): instead of picking turns by conclusion words
 * and Laya scores, give a model the whole finished session and ask what is still worth knowing in a later
 * session. The model runs through the host's own CLI (the user's existing login), with this plugin's hooks
 * off so the call is never captured itself.
 *
 * The model only proposes; the digest's hard rules (Vault initialized, scope, opt-out, no credentials,
 * template, cand-<uuid>) still apply to whatever it returns.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { containsSensitiveContent, isAgentMessage, isResumeNotice } from "./fast-path.js";
import { commandFor, findCommand } from "../find-command.js";

export const EXTRACT_KINDS = ["decision", "convention", "preference", "pitfall", "fact"];
// Items per session grow with its length: the 2026-10 replay found the old flat cap of 3 binding in 10 of 84
// sessions, all long ones, while short sessions rarely had more than one thing worth keeping.
export const MAX_EXTRACTED_ITEMS = 5;
export function maxItemsFor(turnCount) {
  return turnCount >= 20 ? 5 : turnCount >= 8 ? 4 : 3;
}
const PROMPT_MAX_CHARS = 1500;
const REPLY_MAX_CHARS = 3000;
// A longer session is extracted in parts of about this size and the parts' items merged in one more call:
// one pass over 30k+ characters skimmed the middle of the session.
export const PART_MAX_CHARS = 30000;

// Strict structured-output schema (every property required, no extras), accepted by `codex exec --output-schema`.
export const EXTRACTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items"],
  properties: {
    items: {
      type: "array",
      maxItems: MAX_EXTRACTED_ITEMS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind", "scope", "project", "title", "statement", "evidence", "user_quote", "turn", "contradicts"],
        properties: {
          kind: { type: "string", enum: EXTRACT_KINDS },
          scope: { type: "string", enum: ["project", "global"] },
          project: { type: "string" },
          title: { type: "string" },
          statement: { type: "string" },
          evidence: { type: "string" },
          user_quote: { type: "string" },
          turn: { type: "integer" },
          contradicts: { type: "string" }
        }
      }
    }
  }
};

// What belongs in long-term memory, shared by the extraction, its merge and the screening (screen.js). It has to
// hold for any user and any kind of work: when a session is judged wrongly, make the line it slipped through
// clearer; do not add the case itself (a topic, a product, a file name). Worded as "must pass all of these tests"
// it lost a quarter of the user's decisions, so what is worth keeping is said first.
export const MEMORY_RULES = `The memory is for LATER sessions, whatever the work is: software, writing, research, operations, study, everyday matters. The measure for every item: what would a later session do wrong, or have to ask the user again, if it did not know this?

Worth keeping, in order of value:
- decision: a choice the user made or agreed to that later work has to keep to, with its reason: what to do, what NOT to do, a limit, a trade-off. It is still worth keeping when it has already been carried out: the work shows how things are, not that they have to stay so.
- convention: how the user wants the work done from now on, also when they say it in passing, as a correction or as a complaint.
- preference: something the user says about themselves that holds across all their work.
- fact: something about the user's circumstances or environment that a later session has to act on and cannot find in the work itself (its files, documents, data, history).
- pitfall: a problem likely to come back in later work that the work itself does not show, with its cause and what to do.

Not worth keeping:
- what was done, made or changed, how far the work is, and what the result looks like;
- what concerns only the task at hand: a request, a question, a go-ahead for this once, a detail of the result, a problem that is now solved;
- the current value of something that keeps changing (a rule behind it, or where the current value is kept, can be worth keeping);
- what a later session finds in the work itself, or knows anyway;
- what the user did not say or agree to and the session did not establish: the agent's own choice, anything revised later in the session, a guess. What one request seems to tell about the user (their habits, tastes, family, job) is a guess.`;

const RULES = `${MEMORY_RULES}

A preference has scope "global".

Leave out what is already waiting in the inbox or covered by a knowledge page (both listed below the session header when there are any), even reworded. When the session changes or contradicts a knowledge page, that IS worth keeping: put the page's exact title in "contradicts".

Never include credentials, tokens or personal identifiers.

Only what the user wrote and what the session itself concluded counts. Two things look like the user's words and are not:
- a request marked "message from another agent": keep a rule or decision from it only when it says the user made it.
- text a program put into a message, even when it reads like rules: an agent's persona or standing instructions, notes about its files, lists of chats or tasks, scheduled or setup prompts.`;

const ITEM_FORMAT = `For each item:
- statement: 1-3 sentences, self-contained: someone reading it months later without this session must understand it. Name the concrete things it is about. Write it in the language the user writes in.
- title: a short noun phrase (<= 60 characters), same language.
- evidence: a short verbatim quote (<= 200 characters) from the session that supports it.
- user_quote: the user's own words that state or approve this, copied exactly from a User block (<= 200 characters). An empty string when the user did not say it: the agent concluded it, or another agent sent it.
- turn: the number of the turn the evidence comes from.
- contradicts: the exact title of an active page under "Already in the knowledge base" that this item explicitly revises, supersedes or contradicts; otherwise "".
- scope: "project" unless it is about the user personally across all work.
- project: the id of the registered project the item is about (as the session header explains), or "unknown".

Answer with JSON only, matching the given schema.`;

// The opening words are how the router knows this prompt as the plugin's own (SYSTEM_MESSAGE in fast-path.js).
const instructions = (limit) => `You review a finished chat session between a user and an AI coding/assistant agent and decide what, if anything, belongs in the user's long-term memory (an Obsidian Vault that later agent sessions read before they start working).

${RULES}

Most sessions contain little worth keeping: an empty list is a normal answer. Return at most ${limit} items, the most valuable first, and merge items about the same thing.

${ITEM_FORMAT}`;

function cut(text, max) {
  const t = String(text ?? "").trim();
  return t.length > max ? `${t.slice(0, max)} …[truncated]` : t;
}

function turnBlock(t, n) {
  const continued = t.continued || isResumeNotice(t.prompt);
  const request = continued ? "(no new message: the agent continued the previous request)" : cut(t.prompt, PROMPT_MAX_CHARS) || "(not recorded)";
  const who = !continued && isAgentMessage(t.prompt) ? "Message from another agent (not the user)" : "User";
  return `### Turn ${n} (${t.ts ?? "?"})\n${who}:\n${request}\n\nAgent (final reply):\n${cut(t.reply, REPLY_MAX_CHARS)}\n`;
}

/**
 * Split a session into parts of at most `maxChars` of turn text (a single longer turn is a part of its own).
 * Returns [{ first: 1-based number of the part's first turn, blocks: [text] }].
 */
export function splitSession(turns, maxChars = PART_MAX_CHARS) {
  const parts = [];
  let cur = null;
  turns.forEach((t, i) => {
    const block = turnBlock(t, i + 1);
    if (!cur || (cur.size + block.length > maxChars && cur.blocks.length)) parts.push(cur = { first: i + 1, blocks: [], size: 0 });
    cur.blocks.push(block);
    cur.size += block.length;
  });
  return parts.map(({ first, blocks }) => ({ first, blocks }));
}

const ROSTER_MAX = 40;
const PENDING_MAX = 40;
const KNOWN_MAX = 80;

function rosterLines(roster) {
  return (roster ?? []).slice(0, ROSTER_MAX).map((p) => {
    const names = (p.names ?? []).filter((n) => n && n !== p.id.toLowerCase());
    return `- ${p.id}${names.length ? ` (${names.join(", ")})` : ""}${p.description ? `: ${p.description}` : ""}`;
  });
}

/**
 * The session header: where it ran, which project its findings belong to by default, the registered projects
 * an item may be about instead, and what already waits in the inbox or the knowledge base. session: { host,
 * projectId, hub (the home project id when the session ran in a multi-project hub), roster, pending and known
 * ([{ projectId, title }]: inbox candidates and wiki pages), agentOnly (the user wrote no turn), turns }.
 */
function sessionLine({ host = "host", projectId = null, hub = null, roster = [], pending = [], known = [], agentOnly = false, turns = [] }) {
  const lines = [];
  if (hub) {
    lines.push(`Session: ${host} session in a multi-project hub (an agent team's workspace), ${turns.length} turns. Its home project "${hub}" is only for items about the team or hub itself (its agents, roles, configuration, tools, workflow). An item about the work the session did on another project (its code, servers, deployment, rules) belongs to that project. Set "project" to the id of the project the item is about, or "unknown" when no registered project fits.`);
  } else if (projectId) {
    lines.push(`Session: ${host} session, project "${projectId}", ${turns.length} turns. Set "project" to "${projectId}" unless the item is clearly about another registered project (the session worked on that project's code, servers or deployment, or names it); then its id. Use "unknown" only when it fits no project at all.`);
  } else {
    lines.push(`Session: ${host} session, no project bound, ${turns.length} turns. Set "project" to the id of the registered project the item is about, or "unknown".`);
  }
  if (agentOnly) lines.push("", "The user wrote none of these turns: every request is a message from another agent. Decisions, conventions and facts here were made, and kept, where the user said them, so do not propose them; keep at most one pitfall that will bite future work again, or nothing.");
  const listed = rosterLines(roster);
  if (listed.length) lines.push("", "Registered projects (id (code folders and repositories): description):", ...listed);
  const waiting = (pending ?? []).slice(0, PENDING_MAX).filter((p) => p?.title);
  if (waiting.length) lines.push("", "Already waiting in the inbox (do not propose these again):", ...waiting.map((p) => `- [${p.projectId}] ${p.title}`));
  const pages = (known ?? []).slice(0, KNOWN_MAX).filter((p) => p?.title);
  if (pages.length) lines.push("", "Already in the knowledge base (do not propose what these pages cover):", ...pages.map((p) => `- [${p.projectId}] ${p.title}`));
  return lines.join("\n");
}

/**
 * The extraction prompt for one session (or one part of it): { host, projectId, turns: [{ ts, prompt, reply,
 * continued? }] }. `part` = { index, count, first, blocks } from splitSession; without it the whole session.
 */
export function buildExtractionPrompt(session = {}, { limit = maxItemsFor(session.turns?.length ?? 0), part = null } = {}) {
  const turns = session.turns ?? [];
  const blocks = part ? part.blocks : turns.map((t, i) => turnBlock(t, i + 1));
  const where = part && part.count > 1
    ? [`This is part ${part.index} of ${part.count} of the session (turns ${part.first}-${part.first + part.blocks.length - 1}). Later parts may revise what this part concludes; still report what this part establishes.`, ""]
    : [];
  return [instructions(limit), "", sessionLine(session), ...where, "", "<session>", ...blocks, "</session>"].join("\n");
}

/**
 * The merge prompt for a session extracted in parts: the parts' items (with their turn numbers) are merged,
 * duplicates combined, items a later turn revised dropped, and at most `limit` kept.
 */
export function buildMergePrompt(session = {}, items = [], { limit = maxItemsFor(session.turns?.length ?? 0) } = {}) {
  const list = items.map((it, i) => `${i + 1}. [${it.kind}, ${it.scope}, project ${it.project ?? "unknown"}, turn ${it.turn ?? "?"}${it.contradicts ? `, contradicts "${it.contradicts}"` : ""}] ${it.title}\n   ${it.statement}\n   Evidence: "${it.evidence}"\n   User's words: "${it.userQuote ?? ""}"`);
  return [
    "A long chat session was reviewed in parts for the user's long-term memory (an Obsidian Vault that future agent sessions read). These are the items proposed from each part, in session order.",
    "",
    RULES,
    "",
    `Produce the final list for the whole session: merge items about the same thing into one (keep the most specific wording and the latest evidence), drop an item when a later item revises or contradicts it, drop items that fail the rules above, and keep at most ${limit} items, the most valuable first. Do not invent anything that is not in these items.`,
    "",
    ITEM_FORMAT,
    "",
    sessionLine(session),
    "",
    "<items>", ...list, "</items>"
  ].join("\n");
}

/**
 * Extract one session with `run(prompt) -> model text` (a host runner bound to its options). A session that
 * fits one part takes one call; a longer one takes one call per part plus a merge call. Resolves to
 * { items, dropped, calls }; throws when a call fails or answers garbage (the digest retries later).
 */
export async function extractSession(session, run, { maxChars = PART_MAX_CHARS } = {}) {
  const turnCount = session.turns?.length ?? 0;
  const limit = session.agentOnly ? 1 : maxItemsFor(turnCount);
  const parts = splitSession(session.turns ?? [], maxChars);
  if (parts.length <= 1) {
    const out = parseExtraction(await run(buildExtractionPrompt(session, { limit })), { turnCount, limit });
    return { ...out, calls: 1 };
  }
  const found = [];
  const dropped = [];
  for (const [i, part] of parts.entries()) {
    const out = parseExtraction(await run(buildExtractionPrompt(session, { limit: 3, part: { ...part, index: i + 1, count: parts.length } })), { turnCount, limit: 3 });
    found.push(...out.items);
    dropped.push(...out.dropped);
  }
  if (found.length === 0) return { items: [], dropped, calls: parts.length };
  const merged = parseExtraction(await run(buildMergePrompt(session, found, { limit })), { turnCount, limit });
  return { items: merged.items, dropped: [...dropped, ...merged.dropped], calls: parts.length + 1 };
}

/**
 * Validate a model answer. Returns { items, dropped } where items are well-formed, non-empty, credential
 * free and at most `limit`; anything else is dropped with a reason. Throws on unparsable JSON.
 */
export function parseExtraction(text, { turnCount = Infinity, limit = MAX_EXTRACTED_ITEMS } = {}) {
  const raw = String(text ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/gu, "");
  const data = JSON.parse(raw);
  // A host without an output schema sometimes answers with the bare list.
  const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  const items = [];
  const dropped = [];
  for (const it of list) {
    const statement = typeof it?.statement === "string" ? it.statement.trim() : "";
    if (!statement || !EXTRACT_KINDS.includes(it.kind)) { dropped.push("malformed"); continue; }
    const item = {
      kind: it.kind,
      scope: it.scope === "global" ? "global" : "project",
      project: typeof it.project === "string" && /^[\p{L}\p{N}_.-]{1,128}$/u.test(it.project.trim()) && it.project.trim().toLowerCase() !== "unknown" ? it.project.trim() : null,
      title: (typeof it.title === "string" && it.title.trim() ? it.title.trim() : statement).slice(0, 80),
      statement: statement.slice(0, 1200),
      evidence: typeof it.evidence === "string" ? it.evidence.trim().slice(0, 400) : "",
      userQuote: typeof it.user_quote === "string" ? it.user_quote.trim().slice(0, 300) : "",
      turn: Number.isInteger(it.turn) && it.turn >= 1 && it.turn <= turnCount ? it.turn : null,
      contradicts: typeof it.contradicts === "string" ? it.contradicts.trim().slice(0, 120) : ""
    };
    if (containsSensitiveContent(`${item.title}\n${item.statement}\n${item.evidence}\n${item.userQuote}`)) { dropped.push("sensitive_content"); continue; }
    if (items.length >= limit) { dropped.push("over_limit"); continue; }
    items.push(item);
  }
  return { items, dropped };
}

// ---------------------------------------------------------------- host runners

/**
 * Codex CLI as { command, args, file }, or null. CODEX_BIN first; on macOS the desktop app's bundled binary
 * (the npm one on PATH is often broken there, so PATH is not tried); elsewhere the `codex` on PATH, an npm
 * `codex.cmd` shim on Windows included (started through Node, see lib/find-command.js).
 */
export function resolveCodexCommand(env = process.env, { platform = process.platform } = {}) {
  if (env.CODEX_BIN) {
    const cmd = commandFor(env.CODEX_BIN, { platform });
    if (cmd) return { ...cmd, file: env.CODEX_BIN };
  }
  if (platform === "darwin") {
    for (const file of [
      "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "/Applications/ChatGPT.app/Contents/Resources/codex",
      "/Applications/Codex.app/Contents/Resources/codex"
    ]) {
      const cmd = commandFor(file, { platform });
      if (cmd) return { ...cmd, file };
    }
    return null;
  }
  return findCommand("codex", { env, platform });
}

/** Path of the Codex CLI, or "codex" when none was found (kept for callers that only need a name). */
export function resolveCodexBin(env = process.env) {
  return resolveCodexCommand(env)?.file ?? "codex";
}

/** The user's configured Codex model and effort (top-level keys of $CODEX_HOME/config.toml), if any. */
export function codexUserModel(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex")) {
  let text = "";
  try { text = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"); } catch { return {}; }
  const top = text.split(/^\[/mu)[0];
  const value = (key) => new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "mu").exec(top)?.[1] ?? null;
  return { model: value("model"), effort: value("model_reasoning_effort") };
}

/** Format a failed CLI extraction/screening call with timeout and signal details. */
export function formatCliFailure(label, code, { signal = null, timedOut = false, timeoutMs = 0, why = "" } = {}) {
  const detail = why ? `: ${why}` : "";
  if (timedOut) return `${label} timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s${signal ? ` (${signal})` : ""}${detail}`;
  if (signal) return `${label} killed by ${signal}${detail}`;
  return `${label} exited ${code}${detail}`;
}

/**
 * One extraction through `codex exec`: ephemeral (no session file), read-only sandbox in an empty folder,
 * without the user's config (no MCP servers, no plugins), hooks off, and this plugin's router off in case a
 * hook still runs. Resolves to the model's final message text.
 */
export function runCodexExtraction(prompt, { codexBin = null, codexCommand = null, model = null, effort = null, schema = EXTRACTION_SCHEMA, timeoutMs = 240000, env = process.env } = {}) {
  const run = codexCommand ?? (codexBin ? commandFor(codexBin) : null) ?? resolveCodexCommand(env) ?? { command: "codex", args: [] };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "om-extract-"));
  const schemaFile = path.join(work, "schema.json");
  const outFile = path.join(work, "out.txt");
  fs.writeFileSync(schemaFile, JSON.stringify(schema));
  const args = ["exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules",
    "-s", "read-only", "--disable", "hooks", "--disable", "plugins", "-C", work,
    "--output-schema", schemaFile, "-o", outFile, "--color", "never",
    ...(model ? ["-m", model] : []), ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []), "-"];
  return new Promise((resolve, reject) => {
    const child = spawn(run.command, [...run.args, ...args], {
      cwd: work, stdio: ["pipe", "ignore", "pipe"], windowsHide: true,
      env: { ...env, OBSIDIAN_MEMORY_JUDGE_MODE: "off", OBSIDIAN_MEMORY_DIGEST: "off", OBSIDIAN_MEMORY_AUTO_CAPTURE: "off" }
    });
    let stderr = "";
    let timedOut = false;
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    child.on("error", (err) => { clearTimeout(timer); fs.rmSync(work, { recursive: true, force: true }); reject(err); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      let out = "";
      try { out = fs.readFileSync(outFile, "utf8"); } catch {}
      fs.rmSync(work, { recursive: true, force: true });
      if (code === 0 && out.trim()) resolve(out);
      else reject(new Error(formatCliFailure("codex exec", code, { signal, timedOut, timeoutMs, why: stderr.trim().split("\n").slice(-3).join(" | ") })));
    });
    child.stdin.end(prompt);
  });
}

/** Hermes CLI as { command, args, file } (HERMES_BIN, PATH, or ~/.local/bin), or null. */
export function resolveHermesCommand(env = process.env, { platform = process.platform } = {}) {
  if (env.HERMES_BIN) {
    const cmd = commandFor(env.HERMES_BIN, { platform });
    if (cmd) return { ...cmd, file: env.HERMES_BIN };
  }
  const dirs = [...String(env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean), path.join(env.HOME || env.USERPROFILE || os.homedir(), ".local", "bin")];
  return findCommand("hermes", { env, platform, dirs });
}

/** Path of the Hermes CLI, or null. */
export function resolveHermesBin(env = process.env) {
  return resolveHermesCommand(env)?.file ?? null;
}

/**
 * One extraction through `hermes -z` (one-shot: prints only the final answer), project rules ignored and this
 * plugin's router off. Hermes has no output schema; parseExtraction validates the JSON it returns.
 */
export function runHermesExtraction(prompt, { hermesBin = null, hermesCommand = null, model = null, schema = EXTRACTION_SCHEMA, timeoutMs = 240000, env = process.env } = {}) {
  const run = hermesCommand ?? (hermesBin ? commandFor(hermesBin) : null) ?? resolveHermesCommand(env) ?? { command: "hermes", args: [] };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "om-extract-"));
  return new Promise((resolve, reject) => {
    const child = spawn(run.command, [...run.args, "-z", withSchemaInstructions(prompt, schema), "--ignore-rules", ...(model ? ["-m", model] : [])], {
      cwd: work, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      env: { ...env, OBSIDIAN_MEMORY_JUDGE_MODE: "off", OBSIDIAN_MEMORY_DIGEST: "off", OBSIDIAN_MEMORY_AUTO_CAPTURE: "off" }
    });
    let out = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    child.on("error", (err) => { clearTimeout(timer); fs.rmSync(work, { recursive: true, force: true }); reject(err); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      fs.rmSync(work, { recursive: true, force: true });
      // Keep the JSON object even if the CLI printed something around it.
      const json = /\{[\s\S]*\}/u.exec(out)?.[0];
      if (code === 0 && json) resolve(json);
      else reject(new Error(formatCliFailure("hermes -z", code, { signal, timedOut, timeoutMs, why: stderr.trim().split("\n").slice(-3).join(" | ") })));
    });
  });
}

/** A host CLI found on PATH or ~/.local/bin (or the path in `envVar`), as { command, args, file }. */
function resolveHostCommand(name, envVar, env = process.env, { platform = process.platform } = {}) {
  if (env[envVar]) {
    const cmd = commandFor(env[envVar], { platform });
    if (cmd) return { ...cmd, file: env[envVar] };
  }
  const dirs = [...String(env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean), path.join(env.HOME || env.USERPROFILE || os.homedir(), ".local", "bin")];
  return findCommand(name, { env, platform, dirs });
}

/** For hosts that cannot enforce an output schema: the exact reply shape, spelled out at the end. */
export function withSchemaInstructions(prompt, schema = EXTRACTION_SCHEMA) {
  return `${prompt}\n\nReply with only one JSON object, no prose or code fence, matching this JSON Schema${schema === EXTRACTION_SCHEMA ? ' (every item needs "kind")' : ""}:\n${JSON.stringify(schema)}`;
}

const QUIET_ENV = { OBSIDIAN_MEMORY_JUDGE_MODE: "off", OBSIDIAN_MEMORY_DIGEST: "off", OBSIDIAN_MEMORY_AUTO_CAPTURE: "off" };

function runCli(label, run, args, { stdin = null, timeoutMs, env, parse }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "om-extract-"));
  return new Promise((resolve, reject) => {
    const child = spawn(run.command, [...run.args, ...args], { cwd: work, stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true, env: { ...env, ...QUIET_ENV } });
    let out = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, timeoutMs);
    child.on("error", (err) => { clearTimeout(timer); fs.rmSync(work, { recursive: true, force: true }); reject(err); });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      fs.rmSync(work, { recursive: true, force: true });
      let result = null;
      let why = stderr.trim().split("\n").slice(-3).join(" | ");
      try { result = parse(out, code); } catch (err) { why = String(err?.message ?? err).slice(0, 200); }
      if (result) resolve(result);
      else reject(new Error(formatCliFailure(label, code, { signal, timedOut, timeoutMs, why })));
    });
    if (stdin !== null) { child.stdin.on("error", () => {}); child.stdin.end(stdin); }
  });
}

/**
 * One extraction through Claude Code (`claude -p`, prompt on stdin, structured output): no tools, MCP
 * servers, slash commands or saved session, and only project settings, which the empty work folder has,
 * so no plugin (this one included) or user hook loads.
 */
export function runClaudeExtraction(prompt, { claudeCommand = null, model = null, schema = EXTRACTION_SCHEMA, timeoutMs = 240000, env = process.env } = {}) {
  const run = claudeCommand ?? resolveHostCommand("claude", "CLAUDE_BIN", env) ?? { command: "claude", args: [] };
  return runCli("claude -p", run, ["-p", "--setting-sources", "project", "--strict-mcp-config", "--tools", "", "--disable-slash-commands",
    "--no-session-persistence", "--output-format", "json", "--json-schema", JSON.stringify(schema), ...(model ? ["--model", model] : [])], {
    stdin: prompt, timeoutMs, env,
    parse: (out) => {
      const j = JSON.parse(/\{[\s\S]*\}/u.exec(out)?.[0] ?? "null");
      if (!j) return null;
      if (j.is_error) throw new Error(String(j.result ?? "error"));
      if (j.structured_output) return JSON.stringify(j.structured_output);
      return /\{[\s\S]*\}/u.exec(String(j.result ?? ""))?.[0] ?? null;
    }
  });
}

// Print mode has tools, and a session can contain text that asks for them ("run this command"): without these
// rules it did run one. They also hold for its subagents. Web search cannot be turned off this way.
const ANTIGRAVITY_SETTINGS = JSON.stringify({ permissions: { deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "mcp(*)"] } });

/**
 * One extraction through the Antigravity CLI (`agy -p`, structured output), in an empty folder and without
 * commands, file access or MCP. --no-server keeps it out of the shared CLI server, whose hooks would not see
 * QUIET_ENV and could queue this very call for the digest. Antigravity saves every conversation, so the one
 * this call made is deleted afterwards, by its id.
 */
export async function runAntigravityExtraction(prompt, { antigravityCommand = null, model = null, schema = EXTRACTION_SCHEMA, timeoutMs = 240000, env = process.env } = {}) {
  const run = antigravityCommand ?? resolveHostCommand("agy", "AGY_BIN", env) ?? { command: "agy", args: [] };
  let conversation = null;
  try {
    return await runCli("agy -p", run, ["-p", `${prompt}\n\nAnswer directly from the text above. Do not use tools.`,
      "--no-server", "--sandbox", "--disable-slash-commands", "--settings", ANTIGRAVITY_SETTINGS,
      "--output-format", "json", "--json-schema", JSON.stringify(schema), ...(model ? ["--model", model] : [])], {
      timeoutMs, env,
      parse: (out) => {
        const j = JSON.parse(/\{[\s\S]*\}/u.exec(out)?.[0] ?? "null");
        if (!j) return null;
        conversation = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.exec(String(j.conversation_id ?? ""))?.[0] ?? null;
        if (j.status !== "SUCCESS") throw new Error(String(j.error ?? j.status ?? "error"));
        return j.structured_output ? JSON.stringify(j.structured_output) : null;
      }
    });
  } finally {
    if (conversation) {
      // Flags go before the id: after it, agy reads them as further ids and deletes nothing.
      await new Promise((resolve) => {
        execFile(run.command, [...run.args, "conversations", "clean", "--yes", conversation], { env: { ...env, ...QUIET_ENV }, timeout: 20000, windowsHide: true }, () => resolve()).stdin?.end();
      });
    }
  }
}

/** One extraction through OpenClaw's one-shot model inference (`openclaw infer model run`, no agent turn). */
export function runOpenClawExtraction(prompt, { openclawCommand = null, model = null, schema = EXTRACTION_SCHEMA, timeoutMs = 240000, env = process.env } = {}) {
  const run = openclawCommand ?? resolveHostCommand("openclaw", "OPENCLAW_BIN", env) ?? { command: "openclaw", args: [] };
  return runCli("openclaw infer", run, ["infer", "model", "run", "--json", ...(model ? ["--model", model] : []), "--prompt", withSchemaInstructions(prompt, schema)], {
    timeoutMs, env,
    parse: (out, code) => {
      if (code !== 0) return null;
      const j = JSON.parse(/\{[\s\S]*\}/u.exec(out)?.[0] ?? "null");
      const text = (j?.outputs ?? []).map((o) => o?.text ?? "").join("\n");
      return /[[{][\s\S]*[\]}]/u.exec(text)?.[0] ?? null;
    }
  });
}

/** The order "auto" tries the installed hosts in. */
export const AUTO_ORDER = ["codex", "claude", "openclaw", "hermes"];
/**
 * Every CLI the user can name as main, backup or screening model. Antigravity is not in "auto": each call adds
 * some 20k tokens of its own context, and its quota is often shared with the user's agents.
 */
export const HOST_CLIS = [...AUTO_ORDER, "antigravity"];

/** An error saying the chosen model cannot be used here (as opposed to a network or quota problem). */
export const MODEL_UNUSABLE = /not supported when using codex|model metadata for .* not found|model .* (?:is not supported|does not exist|not found)|unknown model|invalid model/iu;

/**
 * Models the Codex CLI offers for this login, from its own cache ($CODEX_HOME/models_cache.json), in the
 * order Codex lists them; review-only and reserve entries left out. The desktop app may use models the CLI
 * does not (a ChatGPT login refuses some in `codex exec`).
 */
export function codexCliModels(codexHome) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(codexHome, "models_cache.json"), "utf8"));
    const list = Array.isArray(j) ? j : (j.models ?? j.data ?? Object.values(j));
    return list.map((m) => (typeof m === "string" ? m : m?.slug ?? m?.id ?? m?.model ?? null))
      .filter((m) => typeof m === "string" && /^[A-Za-z0-9._:-]{1,80}$/u.test(m) && !/review|reserve/iu.test(m));
  } catch {
    return [];
  }
}

function modelMemoryFile(env) {
  const home = env.OBSIDIAN_MEMORY_LAYA_DIR?.trim() || path.join(env.LAYA_HOME?.trim() || os.homedir(), ".laya");
  return path.join(home, "state", "digest-model.json");
}

/**
 * Codex extraction with a model that works: OBSIDIAN_MEMORY_DIGEST_MODEL if set, else the model that
 * worked last time for this configured model, else the configured one. When Codex says that model cannot
 * be used from the CLI, each model the CLI offers is tried once and the first that works is remembered.
 */
function codexRunner({ codexCommand, codexHome, model, effort, env, override = null, run = runCodexExtraction }) {
  const memFile = modelMemoryFile(env);
  const pinned = override || env.OBSIDIAN_MEMORY_DIGEST_MODEL?.trim() || null;
  const remembered = (() => {
    try { const m = JSON.parse(fs.readFileSync(memFile, "utf8")); return m.configModel === (model ?? null) ? m.working : null; } catch { return null; }
  })();
  const first = pinned ?? remembered ?? model ?? null;
  const remember = (working) => {
    try {
      fs.mkdirSync(path.dirname(memFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(memFile, JSON.stringify({ configModel: model ?? null, working, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
    } catch {}
  };
  const state = { model: first };
  const call = async (prompt, { schema } = {}) => {
    try {
      return await run(prompt, { codexCommand, model: state.model, effort, env, schema });
    } catch (error) {
      if (pinned || !MODEL_UNUSABLE.test(String(error?.message ?? ""))) throw error;
      let last = error;
      for (const candidate of codexCliModels(codexHome).filter((m) => m !== state.model)) {
        try {
          const out = await run(prompt, { codexCommand, model: candidate, effort, env, schema });
          state.model = candidate;
          remember(candidate);
          return out;
        } catch (e) {
          last = e;
          if (!MODEL_UNUSABLE.test(String(e?.message ?? ""))) throw e;
        }
      }
      throw last;
    }
  };
  return { state, call };
}

/**
 * The extractor for every host's sessions. `preference` names one host CLI, or "auto": every installed one
 * in AUTO_ORDER (Codex logged in, Claude Code, OpenClaw configured, Hermes), failing over from one to the
 * next (see extractorChain). `backup` ([{ host, model }], the user's choice) stands in for a named host when it
 * fails (see backupChain); "auto" already tries every host. Returns { name, model, run(prompt) } or null ("off",
 * or nothing installed: the digest then uses its keyword selection).
 */
export function resolveExtractor({ preference = "auto", model: mainModel = null, backup = [], down = new Map(), env = process.env, codexHome = env.CODEX_HOME || path.join(os.homedir(), ".codex"), ...options } = {}) {
  if (preference === "off") return null;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const make = {
    codex: (override) => {
      const codexCommand = resolveCodexCommand(env);
      if (!codexCommand || !fs.existsSync(path.join(codexHome, "auth.json"))) return null;
      const { model, effort } = codexUserModel(codexHome);
      const runner = codexRunner({ codexCommand, codexHome, model, effort, env, override, run: options.runCodex ?? runCodexExtraction });
      return { name: "codex", get model() { return runner.state.model; }, configModel: model ?? null, run: runner.call };
    },
    claude: (override) => {
      const claudeCommand = resolveHostCommand("claude", "CLAUDE_BIN", env);
      const run = options.runClaude ?? runClaudeExtraction;
      return claudeCommand ? { name: "claude", model: override, run: (prompt, { schema } = {}) => run(prompt, { claudeCommand, env, model: override, schema }) } : null;
    },
    openclaw: (override) => {
      const openclawCommand = resolveHostCommand("openclaw", "OPENCLAW_BIN", env);
      if (!openclawCommand || !fs.existsSync(path.join(env.OPENCLAW_HOME || path.join(home, ".openclaw"), "openclaw.json"))) return null;
      const run = options.runOpenClaw ?? runOpenClawExtraction;
      return { name: "openclaw", model: override, run: (prompt, { schema } = {}) => run(prompt, { openclawCommand, env, model: override, schema }) };
    },
    antigravity: (override) => {
      const antigravityCommand = resolveHostCommand("agy", "AGY_BIN", env);
      const run = options.runAntigravity ?? runAntigravityExtraction;
      return antigravityCommand ? { name: "antigravity", model: override, run: (prompt, { schema } = {}) => run(prompt, { antigravityCommand, env, model: override, schema }) } : null;
    },
    hermes: (override) => {
      const hermesCommand = resolveHermesCommand(env);
      const run = options.runHermes ?? runHermesExtraction;
      return hermesCommand ? { name: "hermes", model: override, run: (prompt, { schema } = {}) => run(prompt, { hermesCommand, env, model: override, schema }) } : null;
    }
  };
  if (make[preference]) {
    const specs = [{ host: preference, model: mainModel }, ...backup.filter((b) => make[b.host] && !(b.host === preference && (b.model ?? null) === mainModel))];
    const links = specs.map((s) => ({ key: s.model ? `${s.host}:${s.model}` : s.host, link: make[s.host](s.model ?? null) })).filter((l) => l.link);
    // A main CLI that is gone from this machine is stood in for as well.
    return links.length > 1 ? backupChain(links, down) : links[0]?.link ?? null;
  }
  const links = AUTO_ORDER.map((name) => make[name](mainModel)).filter(Boolean);
  if (!links.length) return null;
  if (links.length === 1) return links[0];
  return extractorChain(links, env);
}

function extractorMemoryFile(env) {
  return path.join(path.dirname(modelMemoryFile(env)), "digest-extractor.json");
}

/**
 * The main model and the backups the user chose, in that order. Unlike extractorChain nothing is remembered
 * between runs: each run asks the main model first. Within a run, one that failed is not asked again (a used-up
 * quota can take minutes to fail, for every session waiting); `down` (key -> error) is shared with the
 * screening step for that. `fallback` says what a backup stood in for, once one has.
 */
function backupChain(links, down) {
  const state = { current: links[0] };
  return {
    get name() { return state.current.link.name; },
    get model() { return state.current.link.model; },
    get fallback() { return state.current === links[0] ? null : `${links[0].key}: ${down.get(links[0].key) ?? "failed"}`; },
    configModel: links.find((l) => l.link.name === "codex")?.link.configModel ?? null,
    chain: links.map((l) => l.key),
    run: async (prompt, opts) => {
      const errors = [];
      const up = links.filter((l) => !down.has(l.key));
      for (const entry of up.length ? up : links) {
        try {
          const out = await entry.link.run(prompt, opts);
          down.delete(entry.key);
          state.current = entry;
          return out;
        } catch (err) {
          const why = String(err?.message ?? err).slice(0, 160);
          down.set(entry.key, why);
          errors.push(`${entry.key}: ${why}`);
        }
      }
      throw new Error(`main model and backup failed: ${errors.join(" || ")}`);
    }
  };
}

/**
 * Several installed hosts: the one that worked last goes first; when a call fails (after Codex's own model
 * fallback), the next host is tried with the same prompt, and the one that answers is remembered.
 */
function extractorChain(links, env) {
  const memFile = extractorMemoryFile(env);
  let preferred = null;
  try { preferred = JSON.parse(fs.readFileSync(memFile, "utf8")).working ?? null; } catch {}
  const state = { current: links.find((l) => l.name === preferred) ?? links[0] };
  const ordered = () => [state.current, ...links.filter((l) => l !== state.current)];
  return {
    get name() { return state.current.name; },
    get model() { return state.current.model; },
    configModel: links.find((l) => l.name === "codex")?.configModel ?? null,
    chain: links.map((l) => l.name),
    run: async (prompt, opts) => {
      const errors = [];
      for (const link of ordered()) {
        try {
          const out = await link.run(prompt, opts);
          if (link !== state.current || preferred !== link.name) {
            state.current = link;
            preferred = link.name;
            try {
              fs.mkdirSync(path.dirname(memFile), { recursive: true, mode: 0o700 });
              fs.writeFileSync(memFile, JSON.stringify({ working: link.name, at: new Date().toISOString() }) + "\n", { mode: 0o600 });
            } catch {}
          }
          return out;
        } catch (err) {
          errors.push(`${link.name}: ${String(err?.message ?? err).slice(0, 160)}`);
        }
      }
      throw new Error(`every extractor failed: ${errors.join(" || ")}`);
    }
  };
}
