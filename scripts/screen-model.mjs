#!/usr/bin/env node
/**
 * `omem screen`: which model screens what the session digest proposes (lib/memory-router/screen.js).
 *
 *   omem screen                     show the setting
 *   omem screen claude:haiku        a host CLI (codex, claude, openclaw, hermes), optionally with a model
 *   omem screen same | off          the model that extracted (default) | no screening
 *
 * Written to ~/.laya/digest.json, which every host's digest reads; OBSIDIAN_MEMORY_DIGEST_SCREEN overrides it.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readScreenSetting, parseScreenSpec, writeScreenSetting, screenSettingFile } from "../lib/memory-router/screen.js";
import { resolveExtractor, AUTO_ORDER } from "../lib/memory-router/llm-extract.js";

export function main(argv = process.argv.slice(2), { env = process.env, out = process.stdout, resolve = resolveExtractor } = {}) {
  const installed = () => AUTO_ORDER.filter((name) => resolve({ preference: name, env }));
  const [value] = argv;
  if (!value || value === "--help" || value === "-h") {
    const current = readScreenSetting(env);
    const from = { env: "OBSIDIAN_MEMORY_DIGEST_SCREEN", file: screenSettingFile(env), default: "default" }[current.source];
    out.write(`Screening model: ${current.value} (${from})\n`);
    out.write(`CLIs found on this machine: ${installed().join(", ") || "none (the digest then selects by keywords, without screening)"}\n`);
    out.write("Change: omem screen <codex|claude|openclaw|hermes>[:<model>] | same | off\n");
    return 0;
  }
  const spec = parseScreenSpec(value);
  if (!spec) {
    out.write(`Not a screening model: ${value}\nUse <codex|claude|openclaw|hermes>[:<model>], same or off.\n`);
    return 1;
  }
  if (spec.mode === "host" && !installed().includes(spec.host)) {
    out.write(`${spec.host} is not installed or not set up on this machine; setting left as it was.\n`);
    return 1;
  }
  const file = writeScreenSetting(value.trim(), env);
  out.write(`Screening model set to ${value.trim()} (${file}).\n`);
  if (env.OBSIDIAN_MEMORY_DIGEST_SCREEN?.trim()) out.write("OBSIDIAN_MEMORY_DIGEST_SCREEN is set here and takes precedence.\n");
  return 0;
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) process.exit(main());
