/**
 * OpenCode 2 adapter: per-turn memory hints (look up, save, maintain) and, when a turn ends, its request and
 * final reply for the background session digest. The plugin itself never writes to the Vault.
 *
 * Runs inside OpenCode (Bun), so it stays small: the decision is made by scripts/opencode-hook.mjs in a
 * separate Node process with a hard timeout. Two properties matter here:
 *   - OpenCode fails the whole turn when a session hook throws, so nothing may escape the handler.
 *   - The hint is appended to the user message it belongs to, and is added again, unchanged, on every later
 *     request. The start of each request then stays identical, which keeps the provider's prompt cache.
 *     (A hint in the system prompt would invalidate the cached conversation every time it changes.)
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const HOOK_TIMEOUT_MS = 4000;
const MAX_REPLY = 64 * 1024;
const MAX_OUTPUT = 16 * 1024;
const MAX_SESSIONS = 100;
const MAX_HINTS = 500;
const HINT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Ask the hook script for a hint. Resolves to a string or null; never rejects, never waits past the timeout. */
export function runHook(payload, { node, script, env = process.env, timeoutMs = HOOK_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let done = false, out = "", child = null, timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(node, [script], { stdio: ["pipe", "pipe", "ignore"], env, windowsHide: true });
      timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish(null); }, timeoutMs);
      child.on("error", () => finish(null));
      child.stdin.on("error", () => {});
      child.stdout.on("data", (d) => { if (out.length < MAX_OUTPUT) out += d; });
      child.on("close", (code) => {
        try {
          const hint = code === 0 ? JSON.parse(out).hint : null;
          finish(typeof hint === "string" && hint ? hint : null);
        } catch { finish(null); }
      });
      child.stdin.end(JSON.stringify(payload));
    } catch { finish(null); }
  });
}

/**
 * Hand a finished turn to the hook script without waiting. `opencode run` exits (and ends its child processes) right
 * after the last event, so the script runs detached and reads a file that is already complete: a pipe could still be
 * empty by then. The file is unlinked as soon as the script holds it open; nothing of the chat stays on disk.
 */
export function sendTurnEnd(payload, { node, script, stateDir, env = process.env }) {
  const file = join(stateDir, `turn-${randomBytes(12).toString("hex")}.tmp`);
  let fd = null;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(payload), { mode: 0o600, flag: "wx" });
    fd = openSync(file, "r");
    const child = spawn(node, [script], { stdio: [fd, "ignore", "ignore"], env, detached: true, windowsHide: true });
    child.on("error", () => {});
    child.unref();
  } catch {} finally {
    if (fd !== null) try { closeSync(fd); } catch {}
    try { unlinkSync(file); } catch {}
  }
}

/** The user's text in a message: content is a string or a list of parts. */
export function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

function withHint(message, hint) {
  const part = { type: "text", text: `\n\n${hint}` };
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  return { ...message, content: [...content, part] };
}

/** Hints per session, kept on disk so a resumed chat sends the same bytes again. */
export class HintStore {
  constructor(dir) {
    this.dir = dir;
    this.sessions = new Map();
  }
  file(sessionID) {
    return join(this.dir, `${createHash("sha256").update(sessionID).digest("hex").slice(0, 24)}.json`);
  }
  load(sessionID) {
    let hints = this.sessions.get(sessionID);
    if (hints) return hints;
    hints = new Map();
    try {
      const saved = JSON.parse(readFileSync(this.file(sessionID), "utf8"));
      for (const [id, hint] of Object.entries(saved)) if (typeof hint === "string") hints.set(id, hint);
    } catch {}
    if (this.sessions.size >= MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value);
    this.sessions.set(sessionID, hints);
    return hints;
  }
  /** `hint` is "" for a message that was judged and got none, so it is not judged again. */
  set(sessionID, messageID, hint) {
    const hints = this.load(sessionID);
    hints.set(messageID, hint);
    while (hints.size > MAX_HINTS) hints.delete(hints.keys().next().value);
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const file = this.file(sessionID), tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(hints)), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {}
  }
  prune(now = Date.now()) {
    try {
      for (const name of readdirSync(this.dir)) {
        const file = join(this.dir, name);
        if (/^(?:[0-9a-f]{24}\.json(?:\.\d+\.tmp)?|turn-[0-9a-f]{24}\.tmp)$/u.test(name) && now - statSync(file).mtimeMs > HINT_TTL_MS) unlinkSync(file);
      }
    } catch {}
  }
}

// User-role messages OpenCode (or Orca) writes itself while a request is being worked on: a compaction summary, a
// finished background command, a restart. They continue the user's request; they are not a new one.
const CONTINUATION = /^\s*(?:<conversation-checkpoint>|<background-result\b|The server restarted while you were working\. Continue from|Orca restarted\. Resume the original unfinished user task\b)/u;

const hintsOff = (env) => /^(?:off|0|false)$/iu.test(env.OBSIDIAN_MEMORY_HINTS?.trim() ?? "");

/**
 * options: { node, script, stateDir, env, timeoutMs }
 * OBSIDIAN_MEMORY_HINTS=off turns it off for one process, capture included (scripted runs that bring their own
 * context); OBSIDIAN_MEMORY_AUTO_CAPTURE=off only the automatic capture, as on the other hosts.
 */
export function createPlugin({ node, script, stateDir, env = process.env, timeoutMs = HOOK_TIMEOUT_MS, run = runHook, send = sendTurnEnd }) {
  return {
    id: "obsidian-memory",
    setup: async (ctx) => {
      if (hintsOff(env) || typeof ctx?.session?.hook !== "function") return;
      const store = new HintStore(stateDir);
      store.prune();
      const pending = new Map();
      const sessions = new Map();

      const sessionInfo = async (sessionID) => {
        if (!sessions.has(sessionID)) {
          const info = await Promise.race([
            Promise.resolve(ctx.session.get({ sessionID })).catch(() => null),
            new Promise((r) => { setTimeout(r, 1000, null).unref?.(); })
          ]);
          if (!info) return null;
          if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
          sessions.set(sessionID, { child: Boolean(info.parentID), cwd: info.location?.directory ?? info.directory ?? null });
        }
        return sessions.get(sessionID);
      };

      // The request each session is working on, and the reply so far: { prompt, cwd, messageID, replyID, reply }.
      const turns = new Map();

      /** The user's request in this message, or null when it is not one the plugin acts on. */
      const requestOf = async (event, message) => {
        const prompt = messageText(message).trim();
        // Without tools the agent cannot search, so a hint would only cost tokens.
        if (!prompt || CONTINUATION.test(prompt) || !event.tools || Object.keys(event.tools).length === 0) return null;
        const info = await sessionInfo(event.sessionID);
        // A subagent's prompt was written by the main agent, not the user.
        return info && !info.child ? { prompt, cwd: info.cwd } : null;
      };

      const judge = async (event, { prompt, cwd }) => {
        const model = event.model?.providerID && event.model?.id ? `${event.model.providerID}/${event.model.id}` : null;
        return (await run({ prompt, session_id: event.sessionID, cwd, model }, { node, script, env, timeoutMs })) ?? "";
      };

      const onEvent = (type, data) => {
        const turn = turns.get(data?.sessionID);
        if (!turn) return;
        if (type === "session.text.ended" && typeof data.text === "string") {
          // A model step may answer in several text blocks; only the last step's text is the final reply.
          turn.reply = (turn.replyID === data.assistantMessageID ? `${turn.reply}\n` : "") + data.text;
          turn.replyID = data.assistantMessageID;
        } else if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
          const reply = turn.reply.trim();
          turn.reply = ""; turn.replyID = null;
          if (type !== "session.execution.succeeded" || !reply) return;
          send({ event: "turn_end", prompt: turn.prompt, reply: reply.slice(0, MAX_REPLY), session_id: data.sessionID, cwd: turn.cwd }, { node, script, stateDir, env });
        }
      };

      const registration = await ctx.session.hook("context", async (event) => {
        try {
          const { sessionID, messages } = event;
          if (typeof sessionID !== "string" || !Array.isArray(messages)) return;
          const hints = store.load(sessionID);
          const last = messages.findLast((m) => m?.role === "user" && typeof m.id === "string");
          const request = last && (!hints.has(last.id) || turns.get(sessionID)?.messageID !== last.id) ? await requestOf(event, last) : null;
          if (request && turns.get(sessionID)?.messageID !== last.id) {
            turns.delete(sessionID);
            if (turns.size >= MAX_SESSIONS) turns.delete(turns.keys().next().value);
            turns.set(sessionID, { ...request, messageID: last.id, replyID: null, reply: "" });
          } else if (last && !request && turns.get(sessionID)?.messageID !== last.id && !CONTINUATION.test(messageText(last))) {
            turns.delete(sessionID); // the next reply does not answer the earlier request
          }
          if (last && !hints.has(last.id)) {
            if (!pending.has(last.id)) {
              pending.set(last.id, (request ? judge(event, request) : Promise.resolve("")).catch(() => "").then((hint) => store.set(sessionID, last.id, hint)).finally(() => pending.delete(last.id)));
            }
            await pending.get(last.id);
          }
          if (messages.some((m) => hints.get(m?.id))) event.messages = messages.map((m) => (hints.get(m?.id) ? withHint(m, hints.get(m.id)) : m));
        } catch {
          // Memory hints must never break a conversation.
        }
      });
      const controller = new AbortController();
      if (typeof ctx.event?.subscribe === "function") {
        (async () => {
          for await (const input of ctx.event.subscribe({ signal: controller.signal })) {
            if (controller.signal.aborted) break;
            try { onEvent(input?.type, input?.data); } catch {}
          }
        })().catch(() => {});
      }
      return async () => {
        controller.abort();
        try { await registration?.dispose?.(); } catch {}
      };
    }
  };
}
