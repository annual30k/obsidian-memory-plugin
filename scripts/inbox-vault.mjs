#!/usr/bin/env node
/**
 * `omem inbox`: maintain Inbox candidates (`prune` removes `status: discarded` candidates and
 * their `inbox/assets/<id>/` directories, recording `source_hash` so auto-digest will not
 * re-extract them). Dry-run by default; pass `--yes` to apply.
 */

import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveVaultPath } from "../lib/memory-router/vault-index.js";
import { pruneInbox } from "../lib/vault-inbox.js";
import { maybeAutoSync } from "../lib/vault-sync/auto.js";
import { exitAfterFlush } from "../lib/exit-after-flush.js";

const USAGE = `Usage:
  omem inbox prune [--vault <path>] [--project <id>] [--global] [--include-archive] [--yes] [--json] [--help]

Prunes Inbox candidates with status: discarded (and their inbox/assets/<id>/ folders).
Default is a dry run; pass --yes to delete files.
`;

export function parseArgs(argv = []) {
  const opts = {
    command: null,
    vaultPath: null,
    projectId: null,
    global: false,
    includeArchive: false,
    yes: false,
    json: false,
    help: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--vault") {
      if (!argv[i + 1]) throw new Error("--vault requires a path");
      opts.vaultPath = argv[++i];
    } else if (a === "--project") {
      if (!argv[i + 1]) throw new Error("--project requires a project id");
      opts.projectId = argv[++i];
    } else if (a === "--global") opts.global = true;
    else if (a === "--include-archive") opts.includeArchive = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else if (!opts.command) opts.command = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  return opts;
}

export function formatPruneReport(res) {
  const lines = [];
  const verb = res.applied ? "Deleted" : "Would delete";
  lines.push(`Vault: ${res.vaultPath}`);
  if (res.deleted.length === 0) {
    lines.push("No discarded candidates found to prune.");
  } else {
    for (const item of res.deleted) {
      const att = item.assetsRel ? ` (+ assets: ${item.assetsRel})` : "";
      lines.push(`${verb}: ${item.rel}${att}`);
    }
  }
  if (res.removedEmptyDirs.length > 0) {
    lines.push(`Removed ${res.removedEmptyDirs.length} empty archive directory(ies): ${res.removedEmptyDirs.join(", ")}`);
  }
  if (res.skipped.length > 0) {
    lines.push("Skipped:");
    for (const s of res.skipped) {
      lines.push(`  - ${s.rel}: ${s.reason}`);
    }
  }
  lines.push(
    `Summary: scanned=${res.summary.scannedFiles}, ${res.applied ? "deleted" : "to_delete"}=${res.summary.deletedCount}, assets=${res.summary.deletedAssetsCount}, skipped=${res.summary.skippedCount}${res.applied && res.recordedHashes ? `, recorded_hashes=${res.recordedHashes}` : ""}`
  );
  if (!res.applied && res.deleted.length > 0) {
    lines.push("Dry run: pass --yes to delete.");
  }
  return lines.join("\n") + "\n";
}

export function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr, deps = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    err.write(`Error: ${error.message}\n${USAGE}`);
    return 1;
  }
  if (opts.help) {
    out.write(USAGE);
    return 0;
  }
  if (opts.command !== "prune") {
    err.write(USAGE);
    return 1;
  }
  if (opts.global && opts.projectId) {
    err.write("Error: Cannot combine --global and --project.\n");
    return 1;
  }

  const vaultPath = opts.vaultPath ? path.resolve(opts.vaultPath) : (deps.resolveVaultPath ?? resolveVaultPath)();
  if (!vaultPath) {
    err.write("Error: Could not detect the Obsidian Vault. Pass --vault <absolute-path>.\n");
    return 1;
  }

  let res;
  try {
    res = pruneInbox(vaultPath, {
      projectId: opts.projectId,
      global: opts.global,
      includeArchive: opts.includeArchive,
      apply: opts.yes,
      stateDir: deps.stateDir
    });
  } catch (error) {
    err.write(`Error: ${error.message}\n`);
    return 1;
  }

  if (opts.yes && res.deleted.length > 0) {
    (deps.autoSync ?? maybeAutoSync)({ vaultPath: res.vaultPath, force: true });
  }

  if (opts.json) {
    out.write(JSON.stringify(res, null, 2) + "\n");
  } else {
    out.write(formatPruneReport(res));
  }
  return 0;
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) exitAfterFlush(main());
