/**
 * What this user means by their own short phrases ("健康度" = check the knowledge base; for someone else a
 * server, or their body). The routing rules in fast-path.js are the same for everybody and hold no such
 * phrase; a user's own ones live in their Vault, 00-System/habits.yaml, so every host reads them and they
 * travel with the Vault. Written by `omem habit`; the file can also be edited by hand:
 *
 *   habits:
 *     - say: "健康度"
 *       means: "检查知识库的健康度"
 *       action: lint
 *
 * `action` is optional: without it the model is only told what the phrase means.
 */

import fs from "node:fs";
import path from "node:path";
import { containsSensitiveContent, evaluateFastPath, isAgentMessage } from "./fast-path.js";

export const HABITS_REL = "00-System/habits.yaml";
export const HABIT_ACTIONS = Object.freeze(["lint", "ingest", "recall", "none"]);
const MAX_HABITS = 200;
const MAX_FILE = 256 * 1024;
const MAX_SAY = 40;
const MAX_MEANS = 200;
const MAX_MESSAGE = 200;

// Words around a phrase that do not change what is asked: "现在再检查一下健康度" and "健康度查询" both say "健康度".
const FILLER = "(?:现在|今天|请|麻烦|帮我|帮忙|给我|我要|我想|再|重新|顺便|然后|接着|最后|进行|执行|做|跑|查询|查看|检查|看看|查|看|测|一下|一次|一遍|下|吧|呢|吗|啊|了|的|如何|怎么样|怎样|情况|(?:please|now|can you|could you|check|show me|show|run|do|the|my|a|again|then|and)(?![a-z]))";
const LEADING = new RegExp(`^${FILLER}`, "u");
const TRAILING = new RegExp(`(?:现在|一下|一次|一遍|下|吧|呢|吗|啊|了|的|如何|怎么样|怎样|情况|查询|查看|检查|(?<![a-z])(?:please|now|again|check))$`, "u");
const CLAUSES = /[，,、。；;！!？?\n~]+|\.(?=\s|$)|(?:然后|接着|并且|\band then\b|\bthen\b)/iu;

const plain = (text) => String(text ?? "").normalize("NFKC").toLowerCase().replace(/["'“”‘’「」『』]/gu, "").replace(/\s+/gu, " ").trim();

/** The phrase without the words around it; the phrase itself when nothing else is in it. */
export function phraseKey(text) {
  const whole = plain(text);
  let rest = whole;
  for (let before = null; before !== rest;) {
    before = rest;
    rest = rest.replace(LEADING, "").trim().replace(TRAILING, "").trim();
  }
  return (rest || whole).replace(/\s+/gu, "");
}

const line = (value, max) => (typeof value === "string" && value.trim() && value.trim().length <= max && !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value.trim()) ? value.trim() : null);

/** A valid { say, means, action } or null. */
export function normalizeHabit({ say, means, action = null } = {}) {
  const s = line(say, MAX_SAY), m = line(means, MAX_MEANS);
  if (!s || !m || !phraseKey(s) || containsSensitiveContent(s) || containsSensitiveContent(m)) return null;
  if (action && !HABIT_ACTIONS.includes(action)) return null;
  return { say: s, means: m, action: action || null };
}

/** One YAML scalar: quoted either way, or plain with an optional comment. */
export function scalar(raw) {
  const value = raw.trim();
  if (value.startsWith('"')) {
    const quoted = /^"(?:[^"\\]|\\.)*"/u.exec(value)?.[0];
    try { return quoted ? JSON.parse(quoted) : ""; } catch { return ""; }
  }
  if (value.startsWith("'")) return (/^'((?:[^']|'')*)'/u.exec(value)?.[1] ?? "").replaceAll("''", "'");
  return value.replace(/\s+#.*$/u, "").trim();
}

/** Entries of habits.yaml; a malformed one is left out, a later one for the same phrase wins. */
export function parseHabits(text) {
  const entries = [];
  let cur = null;
  for (const row of String(text ?? "").split(/\r?\n/u)) {
    const m = /^\s*(-\s+)?(say|means|action):\s*(.*)$/u.exec(row);
    if (!m) continue;
    if (m[1] || !cur) entries.push(cur = {});
    cur[m[2]] = scalar(m[3]);
  }
  const byKey = new Map();
  for (const entry of entries) {
    const habit = normalizeHabit(entry);
    if (habit) { byKey.delete(phraseKey(habit.say)); byKey.set(phraseKey(habit.say), habit); }
  }
  return [...byKey.values()].slice(0, MAX_HABITS);
}

export function formatHabits(habits) {
  return ["# What this user means by their own phrases (`omem habit`). action, optional: " + HABIT_ACTIONS.join(" | "),
    habits.length ? "habits:" : "habits: []",
    ...habits.flatMap((h) => [`  - say: ${JSON.stringify(h.say)}`, `    means: ${JSON.stringify(h.means)}`, ...(h.action ? [`    action: ${h.action}`] : [])]), ""].join("\n");
}

/** The Vault's habits; [] when there are none or the file cannot be read. */
export function readHabits(vaultPath) {
  try {
    if (typeof vaultPath !== "string" || !vaultPath) return [];
    const file = path.join(vaultPath, HABITS_REL);
    const stat = fs.lstatSync(file);
    return stat.isFile() && stat.size <= MAX_FILE ? parseHabits(fs.readFileSync(file, "utf8")) : [];
  } catch { return []; }
}

function writeHabits(vaultPath, change) {
  const root = fs.realpathSync(vaultPath);
  const dir = path.join(root, "00-System");
  if (!fs.existsSync(path.join(root, "AGENTS.md")) || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not an initialized memory Vault: ${vaultPath}`);
  const file = path.join(root, HABITS_REL);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.size > MAX_FILE)) throw new Error(`${HABITS_REL} is not a regular file of a sensible size; left as it is.`);
  const next = change(stat ? parseHabits(fs.readFileSync(file, "utf8")) : []);
  if (next) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, formatHabits(next), { flag: "wx" });
    fs.renameSync(tmp, file);
  }
  return file;
}

/** Record what a phrase means; an earlier meaning of the same phrase is replaced and returned. */
export function addHabit(vaultPath, entry) {
  const habit = normalizeHabit(entry);
  if (!habit) throw new Error(`A habit needs --say (at most ${MAX_SAY} characters) and --means (at most ${MAX_MEANS}), one line each and without credentials; --action is one of ${HABIT_ACTIONS.join(", ")}.`);
  let replaced = null;
  const file = writeHabits(vaultPath, (habits) => {
    replaced = habits.find((h) => phraseKey(h.say) === phraseKey(habit.say)) ?? null;
    if (!replaced && habits.length >= MAX_HABITS) throw new Error(`There are already ${MAX_HABITS} habits; remove one first.`);
    return [...habits.filter((h) => h !== replaced), habit];
  });
  return { file, habit, replaced };
}

/** Forget a phrase. Returns the removed habit, or null when there was none. */
export function removeHabit(vaultPath, say) {
  let removed = null;
  writeHabits(vaultPath, (habits) => {
    removed = habits.find((h) => phraseKey(h.say) === phraseKey(say)) ?? null;
    return removed ? habits.filter((h) => h !== removed) : null;
  });
  return removed;
}

/** The habit a message uses: { habit, whole } when all of it, or one of its clauses, is the phrase. */
export function matchHabit(text, habits) {
  if (!habits?.length || typeof text !== "string" || !text.trim() || text.length > MAX_MESSAGE) return null;
  const byKey = new Map(habits.map((h) => [phraseKey(h.say), h]));
  const all = byKey.get(phraseKey(text.replace(/[\s。.!！?？~]+$/u, "")));
  if (all) return { habit: all, whole: true };
  for (const clause of text.split(CLAUSES)) {
    const habit = clause.trim() ? byKey.get(phraseKey(clause)) : null;
    if (habit) return { habit, whole: false };
  }
  return null;
}

// "以后我说健康度就是查知识库", "我说的老地方是指 …", "when I say ship it, I mean …": the user explains a phrase.
// Not "我说的是深色模式", which corrects one request.
const EXPLAINS_PHRASE = [
  /我(?:以后|平时|一般)?(?:说|提到|讲|问)(?!的?就?是)的?[^，,。！？?!\n]{1,40}?[，,]?\s*(?:就是指?|指的(?:就)?是|是指|(?:的)?意思(?:就)?是|就?代表|就?等于)/u,
  /\b(?:when(?:ever)? I (?:say|ask for|mention)|by) .{1,60}?,? I mean\b/iu
];

export function explainsPhrase(text) {
  return typeof text === "string" && text.length <= 600 && EXPLAINS_PHRASE.some((p) => p.test(text));
}

const HANDS_OFF = new Set(["empty_text", "system_message", "sensitive_content"]);

/** The fast path for one user: the shared rules, then what their own phrases mean. */
export function evaluateTurn(text, habits = []) {
  const fast = evaluateFastPath(text);
  if (HANDS_OFF.has(fast.reason) || isAgentMessage(text)) return fast;
  if (explainsPhrase(text)) return { ...fast, habitStated: true };
  const match = matchHabit(text, habits);
  if (!match) return fast;
  const { say, means, action } = match.habit;
  const habit = { say, means };
  const base = { habit, recallRecommended: false, captureRecommended: false, captureCategory: null, reason: "user_habit", score: 1.0, scope: "project" };
  if (fast.action === "force_maintenance") {
    const kinds = new Set([fast.maintenanceKind, action]);
    return { ...fast, habit, ...(kinds.has("lint") && kinds.has("ingest") ? { maintenanceKind: "ingest_and_lint" } : {}) };
  }
  // An explicit "remember" or "do you remember" in the same message decides what to do.
  if (fast.action === "force_capture" || fast.action === "force_recall") return { ...fast, habit };
  if (action === "lint" || action === "ingest") return { ...base, action: "force_maintenance", maintenanceRecommended: true, maintenanceKind: action };
  if (action === "recall") return { ...base, action: "force_recall", recallRecommended: true };
  if (action === "none" && match.whole) return { ...base, action: "skip", score: null, scope: null };
  return { action: "consult_laya", reason: "needs_judgment", habit };
}
