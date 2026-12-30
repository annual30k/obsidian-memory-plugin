/**
 * The second pass of the session digest: what the extractor proposed is screened by a model that rejects by
 * default, so only what a later session would get wrong without reaches the Inbox. It also says which kept
 * item is about the same subject as a note already waiting for review, so that subject stays one note.
 *
 * Which model screens is the user's choice (`omem screen`, or OBSIDIAN_MEMORY_DIGEST_SCREEN):
 *   same (default)      the model that extracted
 *   <cli>[:<model>]     codex, claude, openclaw or hermes, optionally with a model
 *   off                 no screening
 * The call goes through that host's own CLI and login; the plugin stores no key. A chosen CLI that cannot
 * be used is an error (the digest keeps the queue and says so), never a silent switch to another model.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { layaHome } from "./paths.js";
import { resolveExtractor, AUTO_ORDER } from "./llm-extract.js";

export const SCREEN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdicts"],
  properties: {
    verdicts: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["item", "keep", "if_forgotten", "merge_into"],
        properties: { item: { type: "integer" }, keep: { type: "boolean" }, if_forgotten: { type: "string" }, merge_into: { type: "string" } }
      }
    }
  }
};

const PENDING_MAX = 40;
const KNOWN_MAX = 80;
const PROMPT_MAX = 400;

const SCREEN_RULES = `You screen findings proposed for a user's long-term memory (an Obsidian Vault that future agent sessions read before working). Another pass proposed them from a finished chat session, and it proposes too much. Reject by default: keep an item only when you can say concretely what a later session would do wrong if it did not know it.

Keep:
- a rule, limit or trade-off the user set that later changes must keep following, even if the code implements it today (code shows what happens, not that it has to stay so);
- a correction that revises, supersedes or contradicts an existing Knowledge page below (highest priority: prevents stale memory);
- something decided NOT to do, with its reason;
- a fact that cannot be read from the code, docs or git history;
- how the user wants work done from now on, or a preference about the user;
- a pitfall likely to happen again that the code does not show.

Reject:
- a description of what was built or changed, or how a screen or feature now looks or behaves: the code shows it;
- volatile numbers, rosters, prices, schedules or draft quotes that belong in repo docs/configs rather than long-term memory (unless pointing to the authoritative source or locking a standing rule);
- interface detail (layout, color, wording, order, what is shown by default);
- one-off debugging, progress, a request or a question;
- a permission or instruction given for the task at hand ("go ahead and deploy it yourself") turned into a standing rule: keep it only when the user said it holds from now on;
- a choice the agent made on its own that the user neither asked for nor approved;
- what a knowledge page or a waiting note below already says, with nothing new.

Same subject: a kept item that adds to, or changes, the subject of a note waiting for review (P1, P2, …) gets that id in "merge_into": it is added there as the newer statement instead of becoming another note. When two proposed items are about one subject, keep both and give the later one the earlier one's number in "merge_into". Otherwise "merge_into" is "".

Answer for every item with: item (its number), keep, if_forgotten (one sentence saying what goes wrong; "" when rejected) and merge_into. JSON only, matching the given schema.`;

const cut = (text, max) => {
  const t = String(text ?? "").replace(/\s+/gu, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};

/** items: [{ type, title, statement, userQuote, prompt }]; pending: [{ title, text, auto }]; known: [{ title }]. */
export function buildScreenPrompt({ items = [], pending = [], known = [] } = {}) {
  const lines = [SCREEN_RULES];
  const mergeable = pending.filter((p) => p.auto).slice(0, PENDING_MAX);
  const other = pending.filter((p) => !p.auto).slice(0, PENDING_MAX);
  if (mergeable.length) lines.push("", "Notes waiting for review:", ...mergeable.map((p, i) => `P${i + 1}. ${p.title}${p.text ? ` — ${cut(p.text, 160)}` : ""}`));
  if (other.length) lines.push("", "Also waiting (the user's own, not to merge into):", ...other.map((p) => `- ${p.title}`));
  if (known.length) lines.push("", "Knowledge pages:", ...known.slice(0, KNOWN_MAX).map((p) => `- ${p.title}`));
  lines.push("", "<proposed>", ...items.map((it, i) => [
    `${i + 1}. [${it.type}${it.contradicts ? `, contradicts "${cut(it.contradicts, 80)}"` : ""}] ${it.title}`,
    `   ${cut(it.statement, 1200)}`,
    `   The user's words: ${it.userQuote ? `"${cut(it.userQuote, 300)}"` : "none (the user did not say it)"}`,
    ...(it.prompt ? [`   The request in that turn: ${cut(it.prompt, PROMPT_MAX)}`] : [])
  ].join("\n")), "</proposed>");
  return lines.join("\n");
}

/** One verdict per item, in order: { keep, why, mergeInto: { pending: i } | { item: i } | null }. Throws on garbage. */
export function parseScreen(text, { count, pendingCount = 0 }) {
  const data = JSON.parse(String(text ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/gu, ""));
  const list = Array.isArray(data) ? data : Array.isArray(data?.verdicts) ? data.verdicts : [];
  const verdicts = Array.from({ length: count }, () => null);
  for (const v of list) {
    const n = Number(v?.item);
    if (!Number.isInteger(n) || n < 1 || n > count || verdicts[n - 1]) continue;
    const why = typeof v.if_forgotten === "string" ? v.if_forgotten.trim().slice(0, 300) : "";
    // Keeping needs a reason.
    const keep = v.keep === true && why !== "";
    let mergeInto = null;
    const m = /^\s*(P?)(\d+)\s*$/iu.exec(String(v.merge_into ?? ""));
    if (keep && m) {
      const k = Number(m[2]) - 1;
      if (m[1]) { if (k >= 0 && k < pendingCount) mergeInto = { pending: k }; }
      else if (k >= 0 && k < count && k !== n - 1) mergeInto = { item: k };
    }
    verdicts[n - 1] = { keep, why, mergeInto };
  }
  if (count && verdicts.every((v) => v === null)) throw new Error("no verdicts in the screening answer");
  return verdicts.map((v) => v ?? { keep: false, why: "", mergeInto: null });
}

/**
 * The kept items. One merged into another kept item is listed in that item's `also`; one that belongs to a
 * waiting note carries it as `mergeInto`.
 */
export function applyVerdicts(items, verdicts, mergeable = []) {
  const root = (i) => {
    const seen = new Set([i]);
    for (let next = verdicts[i].mergeInto?.item; next !== undefined && verdicts[next]?.keep && !seen.has(next); next = verdicts[next].mergeInto?.item) {
      seen.add(next);
      i = next;
    }
    return i;
  };
  const out = new Map();
  items.forEach((item, i) => {
    if (!verdicts[i].keep || root(i) !== i) return;
    out.set(i, { ...item, ifForgotten: verdicts[i].why, ...(verdicts[i].mergeInto?.pending !== undefined ? { mergeInto: mergeable[verdicts[i].mergeInto.pending] } : {}) });
  });
  items.forEach((item, i) => {
    if (!verdicts[i].keep || root(i) === i) return;
    const into = out.get(root(i));
    if (into) (into.also ??= []).push({ type: item.type, statement: item.statement, userQuote: item.userQuote ?? null, turn: item.turn ?? null });
    else out.set(i, { ...item, ifForgotten: verdicts[i].why });
  });
  return { items: [...out.values()], rejected: verdicts.filter((v) => !v.keep).length };
}

/** Screen one session's proposals with `run(prompt, { schema }) -> model text`. */
export async function screenItems({ items = [], pending = [], known = [] } = {}, run) {
  if (!items.length) return { items: [], rejected: 0 };
  const mergeable = pending.filter((p) => p.auto).slice(0, PENDING_MAX);
  const answer = await run(buildScreenPrompt({ items, pending, known }), { schema: SCREEN_SCHEMA });
  return applyVerdicts(items, parseScreen(answer, { count: items.length, pendingCount: mergeable.length }), mergeable);
}

// ---------------------------------------------------------------- which model screens

export function screenSettingFile(env = process.env) {
  return path.join(layaHome({ env }), "digest.json");
}

/** { value, source: "env" | "file" | "default" } */
export function readScreenSetting(env = process.env) {
  const fromEnv = env.OBSIDIAN_MEMORY_DIGEST_SCREEN?.trim();
  if (fromEnv) return { value: fromEnv, source: "env" };
  try {
    const value = String(JSON.parse(fs.readFileSync(screenSettingFile(env), "utf8")).screen ?? "").trim();
    if (value) return { value, source: "file" };
  } catch {}
  return { value: "same", source: "default" };
}

/** { mode: "same" | "off" | "host", host?, model? }, or null when the value means nothing. */
export function parseScreenSpec(value) {
  const text = String(value ?? "").trim();
  if (!text || /^(?:same|auto)$/iu.test(text)) return { mode: "same" };
  if (/^(?:off|none|0|false)$/iu.test(text)) return { mode: "off" };
  // Split at the first colon only: model names may contain one.
  const colon = text.indexOf(":");
  const host = (colon < 0 ? text : text.slice(0, colon)).toLowerCase();
  const model = colon < 0 ? null : text.slice(colon + 1).trim() || null;
  if (!AUTO_ORDER.includes(host) || (model && !/^[\p{L}\p{N}_./:@-]{1,120}$/u.test(model))) return null;
  return { mode: "host", host, model };
}

function readData(env) {
  try { return JSON.parse(fs.readFileSync(screenSettingFile(env), "utf8")) ?? {}; } catch { return {}; }
}

function writeData(patch, env) {
  const file = screenSettingFile(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ ...readData(env), ...patch }, null, 2) + "\n", { mode: 0o600 });
  return file;
}

export const writeScreenSetting = (value, env = process.env) => writeData({ screen: value }, env);

// ---------------------------------------------------------------- asking the user once, at install

export const SCREEN_SCRIPT = fileURLToPath(new URL("../../scripts/screen-model.mjs", import.meta.url));

const installedClis = (env, resolve) => AUTO_ORDER.filter((name) => resolve({ preference: name, env }));

/** The choice is still open: nothing is set, the digest uses a model, and a CLI could screen. Else []. */
function openChoice(env, resolve) {
  if (readScreenSetting(env).source !== "default") return [];
  if (/^\s*off\s*$/iu.test(env.OBSIDIAN_MEMORY_DIGEST_EXTRACTOR ?? "")) return [];
  return installedClis(env, resolve);
}

/**
 * For the first conversation after an install or upgrade (plugin-marketplace installs run no setup script):
 * { clis, script } once per machine, then null.
 */
export function takeScreenChoiceNotice({ env = process.env, resolve = resolveExtractor, now = Date.now() } = {}) {
  try {
    if (readData(env).screenAsked) return null;
    const clis = openChoice(env, resolve);
    if (!clis.length) return null;
    // Marked first: a folder that cannot be written means no question rather than one every turn.
    writeData({ screenAsked: new Date(now).toISOString() }, env);
    return { clis, script: SCREEN_SCRIPT };
  } catch {
    return null;
  }
}

/**
 * For the setup scripts: ask on a terminal (`ask(question) -> answer`; Enter keeps the default), else say how
 * to choose and leave the question to the first conversation. Nothing when already chosen.
 */
export async function offerScreenChoice({ ask = null, output, env = process.env, resolve = resolveExtractor }) {
  const clis = openChoice(env, resolve);
  if (!clis.length) return;
  const later = `node ${JSON.stringify(SCREEN_SCRIPT)} <cli>[:<model>]`;
  if (!ask) {
    output.write(`The memory digest screens what it records with a model (default: the one that extracts). Choose one (${clis.join(", ")}): ${later}\n`);
    return;
  }
  const answer = String(await ask(`Model that screens what the memory digest records [${clis.join("/")}, optionally :model; Enter = the one that extracts]: `)).trim();
  const spec = parseScreenSpec(answer);
  const usable = spec && (spec.mode !== "host" || clis.includes(spec.host));
  writeScreenSetting(usable && answer ? answer : "same", env);
  output.write(!usable ? `Not a usable choice; using the default. Change it with: ${later}\n` : `Screening model: ${answer || "same (the one that extracts)"}. Change it with: ${later}\n`);
}

const label = (e) => (e.model ? `${e.name}/${e.model}` : e.name);

/**
 * The screening step for runDigest, or null (off, or "same" with no extraction model). `extractor` is the
 * resolved extraction runner ({ name, model, run }).
 */
export function resolveScreener({ env = process.env, extractor = null, resolve = resolveExtractor } = {}) {
  const { value } = readScreenSetting(env);
  const spec = parseScreenSpec(value);
  if (spec?.mode === "off") return null;
  let picked = extractor;
  let problem = null;
  if (!spec) problem = `unknown screening model "${value.slice(0, 80)}" (see: omem screen)`;
  else if (spec.mode === "host") {
    picked = resolve({ preference: spec.host, model: spec.model, env });
    if (!picked) problem = `the screening CLI "${spec.host}" is not installed or not set up`;
  }
  if (!picked && !problem) return null;
  const screen = async (input) => {
    if (problem) throw new Error(problem);
    return { ...(await screenItems(input, picked.run)), screener: label(picked) };
  };
  screen.key = value;
  return screen;
}
