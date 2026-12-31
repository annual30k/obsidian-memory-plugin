#!/usr/bin/env node
/**
 * `omem capture-rule`: what this user wants the session digest to keep (00-System/capture.yaml in their Vault).
 */
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveVaultPath } from "../lib/memory-router/vault-index.js";
import { clearCaptureRule, readCaptureRule, writeCaptureRule } from "../lib/memory-router/capture-rule.js";
import { parseScreenSpec, readScreenSetting } from "../lib/memory-router/screen.js";
import { maybeAutoSync } from "../lib/vault-sync/auto.js";
import { exitAfterFlush } from "../lib/exit-after-flush.js";

const USAGE = `Usage:
  omem capture-rule [show] [--vault <path>]
  omem capture-rule set "<what to keep and what not>" [--vault <path>]
  omem capture-rule clear [--vault <path>]

The screening pass of the session digest follows it where it differs from the shared rules. What you explicitly
ask to remember is always kept. A rule works best when it says how to tell the two kinds apart, for example:
"Keep how I want work done. Do not keep what one product or machine is like now."
`;

export function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr, deps = {}) {
  try {
    const env = deps.env ?? process.env;
    let vault = null;
    const words = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--vault") {
        if (argv[i + 1] === undefined) throw new Error("--vault requires a value");
        vault = argv[++i];
      } else if (argv[i] === "--help" || argv[i] === "-h") { out.write(USAGE); return 0; }
      else if (argv[i].startsWith("--")) throw new Error(`unknown option ${argv[i]}`);
      else words.push(argv[i]);
    }
    const command = words.shift() ?? "show";
    const vaultPath = vault ? path.resolve(vault) : (deps.resolveVaultPath ?? resolveVaultPath)();
    if (!vaultPath) throw new Error("No Vault configured; pass --vault <path>.");
    const sync = () => { try { (deps.autoSync ?? maybeAutoSync)({ vaultPath, force: true }); } catch {} };
    const unused = () => {
      if (parseScreenSpec(readScreenSetting(env).value)?.mode === "off") out.write("Screening is off (omem screen), so the rule has no effect now.\n");
    };
    if (command === "show" && !words.length) {
      const rule = readCaptureRule(vaultPath);
      out.write(rule ? `${rule}\n` : "No rule of your own; the shared rules apply.\n");
      if (rule) unused();
      return 0;
    }
    if (command === "set" && words.length === 1) {
      const { rule, previous } = writeCaptureRule(vaultPath, words[0]);
      out.write(`Recorded: ${rule}\n${previous && previous !== rule ? `Was: ${previous}\n` : ""}`);
      unused();
      sync();
      return 0;
    }
    if (command === "clear" && !words.length) {
      const removed = clearCaptureRule(vaultPath);
      out.write(removed === null ? "There was no rule of your own.\n" : `Removed${removed ? `: ${removed}` : ""}\nThe shared rules apply.\n`);
      if (removed !== null) sync();
      return 0;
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
