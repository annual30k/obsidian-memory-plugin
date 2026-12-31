#!/usr/bin/env node
/**
 * `omem habit`: what this user means by their own short phrases (00-System/habits.yaml in their Vault).
 */
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveVaultPath } from "../lib/memory-router/vault-index.js";
import { addHabit, readHabits, removeHabit, HABIT_ACTIONS } from "../lib/memory-router/habits.js";
import { maybeAutoSync } from "../lib/vault-sync/auto.js";
import { exitAfterFlush } from "../lib/exit-after-flush.js";

const USAGE = `Usage:
  omem habit [list] [--vault <path>] [--json]
  omem habit add --say "<phrase>" --means "<what the user means>" [--action ${HABIT_ACTIONS.join("|")}] [--vault <path>]
  omem habit remove "<phrase>" [--vault <path>]

The phrase also matches with ordinary words around it ("check X now"), as a whole message or one clause of it.
--action: lint checks the Vault, ingest processes the Inbox, recall looks memory up, none leaves memory alone;
without it the agent is only told what the phrase means. Adding a phrase again replaces its meaning.
`;

export function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr, deps = {}) {
  try {
    const opts = { say: null, means: null, action: null, vault: null, json: false };
    const words = [];
    for (let i = 0; i < argv.length; i++) {
      const name = /^--(say|means|action|vault)$/u.exec(argv[i])?.[1];
      if (name) {
        if (argv[i + 1] === undefined) throw new Error(`--${name} requires a value`);
        opts[name] = argv[++i];
      } else if (argv[i] === "--json") opts.json = true;
      else if (argv[i] === "--help" || argv[i] === "-h") { out.write(USAGE); return 0; }
      else if (argv[i].startsWith("--")) throw new Error(`unknown option ${argv[i]}`);
      else words.push(argv[i]);
    }
    const command = words.shift() ?? "list";
    const vaultPath = opts.vault ? path.resolve(opts.vault) : (deps.resolveVaultPath ?? resolveVaultPath)();
    if (!vaultPath) throw new Error("No Vault configured; pass --vault <path>.");
    const sync = () => { try { (deps.autoSync ?? maybeAutoSync)({ vaultPath, force: true }); } catch {} };
    if (command === "list" && !words.length) {
      const habits = readHabits(vaultPath);
      if (opts.json) out.write(`${JSON.stringify(habits, null, 2)}\n`);
      else out.write(habits.length ? habits.map((h) => `${h.say} -> ${h.means}${h.action ? ` [${h.action}]` : ""}\n`).join("") : "No habits recorded.\n");
      return 0;
    }
    if (command === "add" && !words.length) {
      const { habit, replaced } = addHabit(vaultPath, opts);
      out.write(`Recorded: ${habit.say} -> ${habit.means}${habit.action ? ` [${habit.action}]` : ""}${replaced ? ` (was: ${replaced.means})` : ""}\n`);
      sync();
      return 0;
    }
    if (command === "remove" && words.length === 1) {
      const removed = removeHabit(vaultPath, words[0]);
      out.write(removed ? `Removed: ${removed.say} -> ${removed.means}\n` : `No habit for: ${words[0]}\n`);
      if (removed) sync();
      return removed ? 0 : 1;
    }
    err.write(USAGE);
    return 1;
  } catch (error) {
    err.write(`${error.message}\n`);
    return 1;
  }
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) exitAfterFlush(main());
