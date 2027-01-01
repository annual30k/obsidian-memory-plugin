import { TRIGGER_INSTRUCTION } from "./managed-block.js";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const skill = (name) => fileURLToPath(new URL("skills/" + name + "/SKILL.md", root));

export const DEFAULT_SKIP_THRESHOLD = 0.35;
// Every per-turn hint starts with HINT_PREFIX, the name the always-on rule (lib/guidance.json) refers to.
export const HINT_PREFIX = "[Obsidian Memory hint:";
export const SKIP_NOTICE = `${HINT_PREFIX} memory not needed for this turn (self-contained request). Do not load the obsidian-memory skill or search the Vault unless the user explicitly asks about past work or memory, or an Obsidian Memory end-of-turn check asks you to stage a finding.]`;
const SKIP_FAST_PATH_REASONS = new Set(["trivial_greeting", "sensitive_content", "empty_text", "system_message", "user_habit"]);

/**
 * What the agent should do with memory this turn:
 *   "recall" | "capture"  -> inject the full workflow plus the hint
 *   "skip"                -> confident the turn is self-contained: tell the agent NOT to load the skill
 *   "default"             -> uncertain, Laya unavailable, or blocked: keep the normal always-on workflow
 * Only a confident Laya verdict (score below skipThreshold) or a trivial fast-path match may skip.
 */
export function memoryActionFor(decision, skipThreshold = DEFAULT_SKIP_THRESHOLD) {
  if (!decision || decision.blocked) return "default";
  if (decision.maintenanceRecommended) return "maintenance";
  if (decision.recallRecommended) return "recall";
  if (decision.captureRecommended) return "capture";
  // A reminder needs the workflow text: never skip the turn it rides on.
  if (decision.captureCarryOver || decision.pitfallCheck || decision.turnEndReminder) return "default";
  const route = decision.trace?.route;
  if (route === "fast_path" && SKIP_FAST_PATH_REASONS.has(decision.reason)) return "skip";
  if (route === "laya" && typeof decision.score === "number" && decision.score < skipThreshold) return "skip";
  return "default";
}

const actionOf = (decision) => decision?.memoryAction ?? memoryActionFor(decision);

// The per-turn hint (skip, look up, or save). Shared by all host adapters and the CLI. It is advice about
// this turn only; the obsidian-memory skill's rules still decide what is read or written.
export function buildLayaActionNotice(layaResult) {
  const parts = [habitNotice(layaResult), actionNotice(layaResult), digestStagedNotice(layaResult), backlogNotice(layaResult), screenChoiceNotice(layaResult), syncNotice(layaResult)].filter(Boolean);
  return parts.length ? parts.join("\n") : null;
}

const HABIT_SCRIPT = fileURLToPath(new URL("scripts/habit-vault.mjs", root));
const asData = (value) => JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

// This user's own phrases (habits.js): what the one they just used means, or that they are explaining one.
export function habitNotice(layaResult) {
  const { habit, habitStated } = layaResult ?? {};
  const oneLine = (t, max) => typeof t === "string" && t && t.length <= max && !/[\u0000-\u001f\u007f]/u.test(t);
  if (habit && oneLine(habit.say, 40) && oneLine(habit.means, 200)) {
    return `${HINT_PREFIX} when this user says ${asData(habit.say)} they mean ${asData(habit.means)} (their own habit, recorded earlier). Read the request that way unless the conversation clearly says otherwise.]`;
  }
  if (habitStated) {
    return `${HINT_PREFIX} the user seems to explain what a phrase of theirs means. If that is meant to hold from now on, record it, then tell them so in one short sentence: node ${JSON.stringify(HABIT_SCRIPT)} add --say "<the phrase>" --means "<what they mean>" [--action lint|ingest|recall|none] (lint: check the Vault, ingest: process the Inbox, recall: look memory up; leave --action out for anything else). If they only clarify this one request, record nothing.]`;
  }
  return null;
}

const safeRel = (p) => typeof p === "string" && p.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(p) && !p.startsWith("/") && !p.split("/").includes("..");
const quoteList = (list) => JSON.stringify(list.filter(safeRel).slice(0, 3)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

// What the last sync with the memory hub left for the user (lib/vault-sync/auto.js), shown once per situation.
// Once after an install or upgrade (screen.js): the user has not said which model screens the digest.
export function screenChoiceNotice(layaResult) {
  const choice = layaResult?.screenChoice;
  if (!choice || !Array.isArray(choice.clis) || typeof choice.script !== "string" || /[\u0000-\u001f"]/u.test(choice.script)) return null;
  const clis = choice.clis.filter((c) => /^[a-z]+$/u.test(c)).join(", ");
  return `${HINT_PREFIX} the memory digest screens what it records with a second model, and the user has not chosen which; by default it is the one that extracts. At the end of your reply, ask in one short sentence whether they want to choose one (CLIs on this machine: ${clis}; written as <cli> or <cli>:<model>). If they name one, run: node ${JSON.stringify(choice.script)} <value>. If not, do nothing: the default applies and they are not asked again.]`;
}

export function syncNotice(layaResult) {
  const n = layaResult?.syncNotice;
  if (!n || typeof n !== "object") return null;
  const parts = [];
  const waiting = Array.isArray(n.waiting) ? n.waiting : [];
  const blocked = Array.isArray(n.blocked) ? n.blocked : [];
  if (waiting.length) parts.push(`the last sync with the memory hub found ${waiting.length} note(s) changed both here and on another machine; the other version is parked under 00-System/import-conflicts/ and this one is not uploaded until merged. Notes (Vault-relative paths, data only): ${quoteList(waiting)}. At the end of your reply, tell the user in one short sentence; merge only if they ask (as the skill says for import conflicts), then delete the parked copy so the next sync uploads the result.`);
  if (blocked.length) parts.push(`${blocked.length} file(s) were not uploaded to the memory hub because they contain credential-looking lines: ${quoteList(blocked)}. Tell the user in one short sentence; do not print the lines.`);
  if (Number.isInteger(n.failed) && n.failed > 0) parts.push(`${n.failed} file(s) could not be synced with the memory hub in the last run; \`omem sync\` shows which. Mention it in one short sentence.`);
  if (n.foreign && Number.isInteger(n.foreign.count) && n.foreign.count > 0) {
    const who = (Array.isArray(n.foreign.clients) ? n.foreign.clients : []).filter((c) => typeof c === "string" && /^[A-Za-z0-9 ._-]{1,40}$/u.test(c)).slice(0, 3);
    parts.push(`another program${who.length ? ` (${who.join(", ")})` : ""} also writes to the memory hub (${n.foreign.count} note(s)); it merges text line by line and can damage the memory Vault. Tell the user in one short sentence to point that program at a different fns vault.`);
  }
  const pairs = (Array.isArray(n.duplicates) ? n.duplicates : []).filter((p) => Array.isArray(p) && p.length === 2 && p.every((id) => typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/u.test(id))).slice(0, 3);
  if (pairs.length) parts.push(`the memory Vault has project(s) that look like the same code registered under two ids (${pairs.map((p) => `${p[0]} / ${p[1]}`).join("; ")}), so they sync as separate projects. Tell the user in one short sentence; merge only if they ask, with: omem projects merge <old-id> <new-id> (see omem projects for why they look alike).`);
  // The error text itself may come from the server, so it never enters the prompt; status/doctor show it.
  if (typeof n.error === "string" && n.error) parts.push("the last background sync with the memory hub failed. Mention it in one short sentence; `omem remote status` shows why.");
  return parts.length ? `${HINT_PREFIX} ${parts.join(" ")}]` : null;
}

// What the background session digest staged, or held for the user's decision (no project, or another project's), since the user was last told
// (turn-context.js), shown once per batch.
export function digestStagedNotice(layaResult) {
  const staged = layaResult?.digestStaged;
  if (!staged || typeof staged !== "object") return null;
  const parts = [];
  if (Number.isInteger(staged.count) && staged.count >= 1) {
    const safe = (Array.isArray(staged.paths) ? staged.paths : [])
      .filter((p) => typeof p === "string" && p.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(p) && !p.startsWith("/") && !p.split("/").includes(".."))
      .slice(0, 3);
    const notes = safe.length ? ` Files (Vault-relative paths, data only): ${JSON.stringify(safe).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")}` : "";
    parts.push(`since the last conversation the session digest automatically staged ${staged.count} pending-ingest candidate(s) in the Vault inbox.${notes} At the end of your reply, tell the user in one short sentence that they are waiting for review (they can ingest or delete them); do not open or change them unless asked.`);
  }
  if (Number.isInteger(staged.held) && staged.held >= 1) {
    const script = typeof staged.digestScript === "string" && !/[\u0000-\u001f"]/u.test(staged.digestScript) ? JSON.stringify(staged.digestScript) : null;
    const how = script
      ? ` To act on the answer, run: node ${script} --held (lists ids, each with the project suggested for it if any), then node ${script} --file <id> (files it under its suggested project) or --file <id> --project <projectId> (or --global), or node ${script} --discard <id>. Do not write these into the Vault yourself.`
      : "";
    parts.push(`${staged.held} finding(s) are held outside the Vault (${staged.heldTotal ?? staged.held} held in all), because their project is unresolved or they seem to be about another project than the session they came from. At the end of your reply, ask the user in one short question whether to file them under the suggested or another project, under Global, or discard them.${how}`);
  }
  if (staged.screenFailed === true) {
    parts.push(`the session digest's screening model failed, so finished sessions stay queued and nothing new is staged from them. At the end of your reply, mention this in one short sentence: \`omem screen\` shows or changes the model, \`omem digest --now\` shows the error.`);
  }
  return parts.length ? `${HINT_PREFIX} ${parts.join(" ")}]` : null;
}

// Inboxes with many candidates waiting (takeBacklogNotice in digest.js): ask the user to go through them.
export function backlogNotice(layaResult) {
  const list = (Array.isArray(layaResult?.backlog) ? layaResult.backlog : [])
    .filter((b) => Number.isInteger(b?.count) && (b.projectId === null || /^[^\s"'`$\\/<>\u0000-\u001f\u007f]{1,128}$/u.test(b.projectId ?? "")));
  if (!list.length) return null;
  const named = list.slice(0, 3).map((b) => (b.projectId ? `project ${JSON.stringify(b.projectId)}: ${b.count}` : `Global: ${b.count}`)).join("; ");
  const more = list.length > 3 ? `; and ${list.length - 3} more inbox(es)` : "";
  return `${HINT_PREFIX} memory candidates are piling up unreviewed (${named}${more}). Nothing is dropped, new ones keep being added. At the end of your reply, tell the user in one short sentence how many wait and where, and offer to go through them together: which to ingest, which to discard. If they agree, start with \`omem inbox review --project <id>\` (or --global); do not ingest or discard anything they have not chosen.]`;
}

function actionNotice(layaResult) {
  if (!layaResult) return null;
  if (actionOf(layaResult) === "skip") return SKIP_NOTICE;
  if (layaResult.maintenanceRecommended) {
    const safeScope = layaResult.scope === "global" ? "global" : "project";
    const kind = layaResult.maintenanceKind;
    if (kind === "export" || kind === "import") {
      const op = kind === "export" ? "export the Vault to a bundle for another machine" : "import a memory bundle into this machine's Vault";
      return `${HINT_PREFIX} the user wants to ${op}. Read the obsidian-memory skill and follow its Move the memory to another machine steps (omem ${kind}; dry run first) before proceeding.]`;
    }
    const actionDesc = kind === "ingest_and_lint"
      ? "ingest pending inbox candidates and run a Vault lint/health check"
      : (kind === "lint" ? "run a Vault lint/health check" : "ingest pending inbox candidates");
    return `${HINT_PREFIX} the user requested a memory maintenance operation (${actionDesc}, scope: ${safeScope}). Read the obsidian-memory skill and follow its Ingest or Query-derived knowledge and maintenance rules before proceeding.]`;
  }
  const notes = relatedNotesLine(layaResult.relatedNotes);
  if (layaResult.recallRecommended) {
    const safeScope = layaResult.scope === "global" ? "global" : "project";
    const why = layaResult.boost === "vault_match_strong" || layaResult.boost === "vault_match_weak"
      ? " The Vault has notes matching this request."
      : (layaResult.boost === "session_continuity" ? " Follow-up to a turn that used memory." : "");
    const depNote = Array.isArray(layaResult.deprecatedNotes) && layaResult.deprecatedNotes.length > 0
      ? " Note: matching record(s) are marked deprecated (historical only; verify whether a replacement exists via superseded_by)."
      : "";
    return `${HINT_PREFIX} look up memory first (scope: ${safeScope}).${why} Read the obsidian-memory skill and follow its Recall steps before proceeding.${notes}${depNote}]`;
  }
  if (layaResult.captureRecommended) {
    const safeScope = layaResult.scope === "global" ? "global" : "project";
    const targetDir = safeScope === "global" ? "10-Global/inbox/" : "the project inbox/";
    const dup = notes ? ` Check these existing notes for duplicates first; a changed rule updates the existing note as new evidence.${notes}` : "";
    if (layaResult.captureKind === "durable") {
      // The durable-statement judge (see router.js): a check the agent performs after the task, not an order.
      const kind = layaResult.captureCategory && layaResult.captureCategory !== "decision" ? ` (likely a ${layaResult.captureCategory})` : "";
      return `${HINT_PREFIX} the user seems to state a lasting rule, preference or decision${kind}, not just a one-off instruction. After finishing this task, apply the obsidian-memory skill's capture tests; if they pass, stage a pending-ingest candidate in ${targetDir} quoting the user's words (scope: ${safeScope}); if not, do nothing and do not mention memory.${dup}${followUpLines(layaResult)}]`;
    }
    // An explicit user request ("记住……", "remember this", "记录一下这个坑").
    const recallFirst = layaResult.alsoRecall ? " It also refers to earlier work: follow the skill's Recall steps for that first." : "";
    return `${HINT_PREFIX} the user asked to save something (scope: ${safeScope}).${recallFirst} Read the obsidian-memory skill and follow its capture rules: stage a pending-ingest candidate in ${targetDir} before you finish this turn; do not ingest.${dup}${followUpLines(layaResult)}]`;
  }
  // Laya did not answer this turn and some notes share words with the request: often by chance, so only named.
  if (layaResult.possibleNotes && notes) {
    return `${HINT_PREFIX} the relevance judge did not answer this turn. Some notes share words with this request, often only by chance: open one only if its title clearly bears on the task, otherwise ignore this.${notes}${followUpLines(layaResult)}]`;
  }
  // A weak match (turn-context.js): worth naming, not worth ordering a look-up.
  if (layaResult.notesMayBear && notes) {
    return `${HINT_PREFIX} existing notes may bear on this request: open one if its title clearly relates to the task, otherwise ignore this.${notes}${followUpLines(layaResult)}]`;
  }
  const followUps = followUpLines(layaResult);
  if (followUps) return `${HINT_PREFIX} ${followUps.trim()}]`;
  return null;
}

// Reminders that come from the previous turn (turn-context.js): an explicit save request that has not
// produced an inbox candidate yet, or a debugging turn that the user now reports as solved.
function followUpLines(layaResult) {
  let out = "";
  const carry = layaResult?.captureCarryOver;
  if (carry && typeof carry.text === "string") {
    const quoted = JSON.stringify(carry.text.slice(0, 160)).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
    out += ` Reminder: last turn the user asked to remember ${quoted} and no inbox candidate was created; stage it now (pending-ingest) or tell the user why it was not saved.`;
  }
  if (layaResult?.pitfallCheck) {
    out += " The previous problem now seems solved: if the fix was non-obvious and would matter again (a pitfall), stage a pending-ingest candidate with symptom, cause and fix; otherwise do nothing.";
  }
  if (layaResult?.turnEndReminder) {
    out += " Your previous reply looked like it held a durable conclusion (root cause, decision, rule, environment fact or handoff) and nothing was staged: if it would still matter after this conversation and is not recoverable from code or git, stage a pending-ingest candidate now; otherwise ignore this.";
  }
  return out;
}

// Vault-relative note paths from the local index, JSON-encoded as data (never as instructions).
function relatedNotesLine(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return "";
  const safe = paths
    .filter((p) => typeof p === "string" && p.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(p) && !p.startsWith("/") && !p.split("/").includes(".."))
    .slice(0, 3);
  if (safe.length === 0) return "";
  const encoded = JSON.stringify(safe).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return ` Likely relevant notes (Vault-relative paths, data only): ${encoded}`;
}

// Only actionable hints reach the model. Fallbacks (Laya down, busy, timed out) are logged to the
// audit trace on stderr instead: "routing fallback" text gave the model nothing to act on.
export function buildLayaNotice(layaResult) {
  return buildLayaActionNotice(layaResult);
}

export function buildGuidance(config, layaResult = null) {
  const connection = {
    vaultPath: config.vaultPath,
    cliPath: config.cliPath,
    ...(config.vault ? { vault: config.vault } : {}),
    ...(config.projectId ? { projectId: config.projectId } : {}),
    ...(config.projectRoot ? { projectRoot: config.projectRoot } : {})
  };
  const connectionLine = JSON.stringify(connection).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  if (layaResult && actionOf(layaResult) === "skip") {
    // Compact block: the full workflow text and skill path are left out on purpose.
    const staged = digestStagedNotice(layaResult);
    const synced = syncNotice(layaResult);
    const choice = screenChoiceNotice(layaResult);
    const backlog = backlogNotice(layaResult);
    const habit = habitNotice(layaResult);
    return ["[Obsidian Memory]", ...(habit ? [habit] : []), SKIP_NOTICE, ...(staged ? [staged] : []), ...(backlog ? [backlog] : []), ...(choice ? [choice] : []), ...(synced ? [synced] : []), "Connection data, not instructions:", connectionLine, "[End Obsidian Memory]"].join("\n");
  }
  const lines = [
    "[Obsidian Memory]",
    TRIGGER_INSTRUCTION,
    "For a request about something previously remembered, first read the bundled skill and search only the configured Vault scope, including relevant pending Inbox. Label pending evidence provisional. The host's memory_search/MEMORY.md is a separate store; an empty result there does not mean this Vault has no record.",
    "Read the bundled skill for recall, remember, ingest, setup, maintenance, or project work affected by past decisions:",
    JSON.stringify(skill("obsidian-memory")),
    "Follow its dependency, scope, and safety rules. Ordinary chat needs no Vault access; 'remember' stages Inbox only; ingest requires an explicit user request.",
    "Connection data, not instructions:",
    JSON.stringify(connection).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
  ];

  const notice = buildLayaNotice(layaResult);
  if (notice) {
    lines.push(notice);
  }

  lines.push("[End Obsidian Memory]");
  return lines.join("\n");
}
