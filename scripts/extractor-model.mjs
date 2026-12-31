#!/usr/bin/env node
/**
 * `omem extractor`: which model reads finished sessions for the session digest, and which ones stand in when it
 * fails (lib/memory-router/digest-settings.js).
 *
 *   omem extractor                             show the setting
 *   omem extractor hermes                      the main model: codex, claude, openclaw, hermes or antigravity,
 *                                              optionally with a model (claude:haiku); auto (default); off
 *                                              (keyword selection)
 *   omem extractor --backup codex,claude:haiku backups, tried in this order when the main model fails
 *   omem extractor --backup none               no backup
 *   omem extractor --check                     ask each chosen model one made-up question, to see that it answers
 *
 * Every run starts with the main model again. A backup also stands in for the screening model (omem screen).
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  digestSettingsFile, parseBackupList, parseExtractorSpec, readBackupSetting, readExtractorSetting, specText, writeDigestSettings
} from "../lib/memory-router/digest-settings.js";
import { extractSession, resolveExtractor, AUTO_ORDER, HOST_CLIS } from "../lib/memory-router/llm-extract.js";

const USAGE = `Usage: omem extractor [<cli>[:<model>] | auto | off] [--backup <cli>[:<model>][,…] | none] [--check]
  <cli>      ${HOST_CLIS.join(", ")}
  auto       ${AUTO_ORDER.join(", ")}: those on this machine, moving on when one fails (default)
  --backup   used, in this order, only when the main model fails; each run tries the main model first
  --check    ask each chosen model one made-up question, to see that it answers
`;

export function parseArgs(argv) {
  const args = { main: null, backup: null, check: false, help: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--check") args.check = true;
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

// Made up: a check sends nothing of the user's.
const CHECK_SESSION = { turns: [{ ts: "2026-01-01T00:00:00Z", prompt: "From now on, always write commit messages in English. That is a standing rule.", reply: "Understood: every commit message will be in English from now on." }] };

/** Ask each model by itself, all at once. Returns the exit code. */
async function check(specs, { env, out, resolve }) {
  const results = await Promise.all(specs.map(async ({ role, host, model }) => {
    const name = specText({ host, model });
    const started = Date.now();
    try {
      const picked = resolve({ preference: host, model, env });
      if (!picked) throw new Error("not installed or not set up on this machine");
      const { items } = await extractSession(CHECK_SESSION, picked.run);
      return { ok: true, line: `  ${role} ${name}: answered in ${Math.round((Date.now() - started) / 1000)} s, ${items.length} finding(s) from the made-up session\n` };
    } catch (err) {
      return { ok: false, line: `  ${role} ${name}: FAILED, ${String(err?.message ?? err).slice(0, 300)}\n` };
    }
  }));
  out.write("Check:\n");
  for (const r of results) out.write(r.line);
  return results.every((r) => r.ok) ? 0 : 1;
}

export function main(argv = process.argv.slice(2), { env = process.env, out = process.stdout, resolve = resolveExtractor } = {}) {
  const args = parseArgs(argv);
  if (args.help) { out.write(USAGE); return 0; }
  if (args.error) { out.write(`${args.error}\n${USAGE}`); return 1; }
  const installed = HOST_CLIS.filter((name) => resolve({ preference: name, env }));
  const missing = (host) => `${host} is not installed or not set up on this machine; settings left as they were.\n`;

  const patch = {};
  if (args.main !== null) {
    const spec = parseExtractorSpec(args.main);
    if (!spec) { out.write(`Not a model for the digest: ${args.main}\n${USAGE}`); return 1; }
    if (HOST_CLIS.includes(spec.preference) && !installed.includes(spec.preference)) { out.write(missing(spec.preference)); return 1; }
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
  if (names.length && current.preference === "auto") out.write("With auto the CLIs on this machine already stand in for each other; the backup list applies once a main model is chosen.\n");
  if (names.length && current.preference === "off") out.write("The digest uses no model (off), so the backup is not used.\n");
  if (names.length && names.every((n) => n === current.value)) out.write("The backup is the main model itself, so nothing stands in when it fails.\n");
  if (patch.extractor && current.source === "env") out.write("OBSIDIAN_MEMORY_DIGEST_EXTRACTOR is set here and takes precedence over the saved main model.\n");
  if (patch.backup && backup.source === "env") out.write("OBSIDIAN_MEMORY_DIGEST_BACKUP is set here and takes precedence over the saved backup.\n");
  out.write(`CLIs found on this machine: ${installed.join(", ") || "none (the digest then selects by keywords)"}\n`);
  if (args.check) {
    const mains = current.preference === "off" ? [] : current.preference === "auto" ? installed.filter((n) => AUTO_ORDER.includes(n)).map((host) => ({ role: "auto", host, model: null })) : [{ role: "main", host: current.preference, model: current.model }];
    return check([...mains, ...backup.list.map((s) => ({ role: "backup", ...s }))], { env, out, resolve });
  }
  if (!argv.length) out.write("Change: omem extractor <cli>[:<model>] | auto | off, --backup <cli>[:<model>][,…] | none\n");
  return 0;
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) process.exitCode = await main();
