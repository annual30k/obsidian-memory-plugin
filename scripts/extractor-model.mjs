#!/usr/bin/env node
/**
 * `omem extractor`: which model reads finished sessions for the session digest, and which ones stand in when it
 * fails (lib/memory-router/digest-settings.js).
 *
 *   omem extractor                             show the setting
 *   omem extractor hermes                      the main model: codex, claude, openclaw or hermes, optionally with
 *                                              a model (claude:haiku); auto (default); off (keyword selection)
 *   omem extractor --backup codex,claude:haiku backups, tried in this order when the main model fails
 *   omem extractor --backup none               no backup
 *
 * Every run starts with the main model again. A backup also stands in for the screening model (omem screen).
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  digestSettingsFile, parseBackupList, parseExtractorSpec, readBackupSetting, readExtractorSetting, specText, writeDigestSettings
} from "../lib/memory-router/digest-settings.js";
import { resolveExtractor, AUTO_ORDER } from "../lib/memory-router/llm-extract.js";

const USAGE = `Usage: omem extractor [<cli>[:<model>] | auto | off] [--backup <cli>[:<model>][,…] | none]
  <cli>      ${AUTO_ORDER.join(", ")}
  auto       every CLI on this machine, moving on when one fails (default)
  --backup   used, in this order, only when the main model fails; each run tries the main model first
`;

export function parseArgs(argv) {
  const args = { main: null, backup: null, help: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--backup" || a.startsWith("--backup=")) {
      const values = a === "--backup" ? [] : [a.slice("--backup=".length)];
      // "--backup codex claude" and "--backup codex, claude" are lists too.
      while (a === "--backup" && argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) values.push(argv[++i]);
      args.backup = values.join(",");
      if (!args.backup.replace(/[\s,]/gu, "")) args.error = "--backup needs a CLI, or none";
    } else if (a.startsWith("-")) args.error = `Unknown option: ${a}`;
    else if (args.main !== null) args.error = `One main model only (${a}); backups go after --backup`;
    else args.main = a;
  }
  return args;
}

export function main(argv = process.argv.slice(2), { env = process.env, out = process.stdout, resolve = resolveExtractor } = {}) {
  const args = parseArgs(argv);
  if (args.help) { out.write(USAGE); return 0; }
  if (args.error) { out.write(`${args.error}\n${USAGE}`); return 1; }
  const installed = AUTO_ORDER.filter((name) => resolve({ preference: name, env }));
  const missing = (host) => `${host} is not installed or not set up on this machine; settings left as they were.\n`;

  const patch = {};
  if (args.main !== null) {
    const spec = parseExtractorSpec(args.main);
    if (!spec) { out.write(`Not a model for the digest: ${args.main}\n${USAGE}`); return 1; }
    if (AUTO_ORDER.includes(spec.preference) && !installed.includes(spec.preference)) { out.write(missing(spec.preference)); return 1; }
    patch.extractor = spec.model ? specText({ host: spec.preference, model: spec.model }) : spec.preference;
  }
  if (args.backup !== null) {
    const { list, invalid } = parseBackupList(args.backup);
    if (invalid.length) { out.write(`Not a model for the digest: ${invalid.join(", ")}\n${USAGE}`); return 1; }
    const absent = list.find((s) => !installed.includes(s.host));
    if (absent) { out.write(missing(absent.host)); return 1; }
    patch.backup = list.map(specText);
  }
  if (Object.keys(patch).length) out.write(`Saved to ${writeDigestSettings(patch, env)}.\n`);

  const current = readExtractorSetting(env);
  const backup = readBackupSetting(env);
  const from = (source, name) => ({ env: name, file: digestSettingsFile(env), default: "default" })[source];
  const names = backup.list.map(specText);
  out.write(`Main model: ${current.value} (${from(current.source, "OBSIDIAN_MEMORY_DIGEST_EXTRACTOR")})\n`);
  out.write(`Backup: ${names.join(", then ") || "none"} (${from(backup.source, "OBSIDIAN_MEMORY_DIGEST_BACKUP")})\n`);
  if (backup.invalid.length) out.write(`Ignored, not a model for the digest: ${backup.invalid.join(", ")}\n`);
  if (names.length && current.preference === "auto") out.write("With auto every CLI below already stands in for the others; the backup list applies once a main model is chosen.\n");
  if (names.length && current.preference === "off") out.write("The digest uses no model (off), so the backup is not used.\n");
  if (names.length && names.every((n) => n === current.value)) out.write("The backup is the main model itself, so nothing stands in when it fails.\n");
  if (patch.extractor && current.source === "env") out.write("OBSIDIAN_MEMORY_DIGEST_EXTRACTOR is set here and takes precedence over the saved main model.\n");
  if (patch.backup && backup.source === "env") out.write("OBSIDIAN_MEMORY_DIGEST_BACKUP is set here and takes precedence over the saved backup.\n");
  out.write(`CLIs found on this machine: ${installed.join(", ") || "none (the digest then selects by keywords)"}\n`);
  if (!argv.length) out.write("Change: omem extractor <cli>[:<model>] | auto | off, --backup <cli>[:<model>][,…] | none\n");
  return 0;
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) process.exit(main());
