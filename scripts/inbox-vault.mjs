#!/usr/bin/env node
/**
 * `omem inbox`: maintain Inbox candidates:
 *   - `review`  read-only triage table of `status: pending-ingest` candidates
 *   - `discard` mark selected/stale/all pending candidates `status: discarded` (dry-run by default; `--prune` deletes)
 *   - `prune`   remove `status: discarded` candidates and their `inbox/assets/<id>/` folders (dry-run by default)
 */

import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveVaultPath } from "../lib/memory-router/vault-index.js";
import { pruneInbox, reviewInbox, discardInboxCandidates } from "../lib/vault-inbox.js";
import { maybeAutoSync } from "../lib/vault-sync/auto.js";
import { exitAfterFlush } from "../lib/exit-after-flush.js";

const USAGE = `Usage:
  omem inbox review  [--vault <path>] [--project <id> | --global] [--stale-days <n>] [--json]
  omem inbox discard [<id>...] [--all-pending] [--older-than <days>] [--project <id> | --global] [--prune] [--yes] [--json]
  omem inbox prune   [--vault <path>] [--project <id> | --global] [--include-archive] [--yes] [--json]

review is read-only. discard and prune are dry runs by default; pass --yes to apply.
`;

export function parseArgs(argv = []) {
  const opts = {
    command: null,
    ids: [],
    vaultPath: null,
    projectId: null,
    global: false,
    includeArchive: false,
    allPending: false,
    olderThanDays: null,
    staleDays: 14,
    prune: false,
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
    } else if (a === "--stale-days") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error("--stale-days requires a non-negative integer");
      opts.staleDays = n;
    } else if (a === "--older-than") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0) throw new Error("--older-than requires a non-negative integer");
      opts.olderThanDays = n;
    } else if (a === "--global") opts.global = true;
    else if (a === "--include-archive") opts.includeArchive = true;
    else if (a === "--all-pending") opts.allPending = true;
    else if (a === "--prune") opts.prune = true;
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else if (!opts.command) opts.command = a;
    else if (opts.command === "discard") opts.ids.push(a);
    else throw new Error(`unexpected argument ${a}`);
  }
  return opts;
}

export function formatReviewReport(res) {
  const lines = [];
  lines.push(`Vault: ${res.vaultPath}`);
  if (res.items.length === 0) {
    lines.push("No pending-ingest candidates found.");
    return lines.join("\n") + "\n";
  }
  lines.push(`Pending: ${res.summary.totalPending} (conflicts=${res.summary.conflicts}, already-frozen=${res.summary.alreadyFrozen}, check-dup=${res.summary.possibleDuplicates}, stale>=${res.staleDays}d=${res.summary.stale})`);
  lines.push("");
  for (const it of res.items) {
    const scopeShort = it.scopeRel.replace(/^20-Projects\//u, "");
    const age = it.ageDays === null ? "?d" : `${it.ageDays}d`;
    const tags = [it.suggestedAction];
    if (it.laterCount > 0) tags.push(`later:${it.laterCount}`);
    if (it.contradicts) tags.push(`vs:${it.contradicts}`);
    else if (it.wikiMatch) tags.push(`dup:${it.wikiMatch}`);
    lines.push(`  [${tags.join(" | ")}] ${it.id}  (${scopeShort}, ${age})  ${it.title}`);
  }
  if (res.skipped.length > 0) {
    lines.push("\nSkipped:");
    for (const s of res.skipped) lines.push(`  - ${s.rel}: ${s.reason}`);
  }
  lines.push("\nNext: ingest selected ids with `omem ingest freeze <id>... --yes`, or batch discard with `omem inbox discard <id>... --prune`.");
  return lines.join("\n") + "\n";
}

export function formatDiscardReport(res, pruneRes = null, { prune = false } = {}) {
  const lines = [];
  const verb = res.applied ? "Discarded" : (prune ? "Would discard and delete" : "Would discard");
  lines.push(`Vault: ${res.vaultPath}`);
  if (res.discarded.length === 0) {
    lines.push("No matching pending-ingest candidates found.");
  } else {
    for (const item of res.discarded) {
      lines.push(`${verb}: ${item.rel} (${item.title})`);
    }
  }
  if (res.notFound.length > 0) {
    lines.push(`Not found: ${res.notFound.join(", ")}`);
  }
  if (res.skipped.length > 0) {
    lines.push("Skipped:");
    for (const s of res.skipped) lines.push(`  - ${s.rel}: ${s.reason}`);
  }
  lines.push(`Summary: ${res.applied ? "discarded" : "to_discard"}=${res.summary.discardedCount}, skipped=${res.summary.skippedCount}, not_found=${res.summary.notFoundCount}`);
  if (pruneRes) {
    lines.push(`Pruned: deleted=${pruneRes.summary.deletedCount}, assets=${pruneRes.summary.deletedAssetsCount}, recorded_hashes=${pruneRes.recordedHashes}`);
  } else if (!res.applied && res.discarded.length > 0) {
    lines.push(prune
      ? "Dry run: pass --yes to delete these files and their inbox/assets/<id>/ folders. This cannot be undone."
      : "Dry run: pass --yes to mark discarded (add --prune to also remove files).");
  } else if (res.applied && res.discarded.length > 0) {
    lines.push("Run `omem inbox prune` to preview deletion.");
  }
  return lines.join("\n") + "\n";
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
  if (!["review", "discard", "prune"].includes(opts.command)) {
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

  if (opts.command === "review") {
    let res;
    try {
      res = reviewInbox(vaultPath, {
        projectId: opts.projectId,
        global: opts.global,
        staleDays: opts.staleDays,
        now: deps.now
      });
    } catch (error) {
      err.write(`Error: ${error.message}\n`);
      return 1;
    }
    out.write(opts.json ? JSON.stringify(res, null, 2) + "\n" : formatReviewReport(res));
    return 0;
  }

  if (opts.command === "discard") {
    let res;
    try {
      res = discardInboxCandidates(vaultPath, {
        ids: opts.ids,
        allPending: opts.allPending,
        olderThanDays: opts.olderThanDays,
        projectId: opts.projectId,
        global: opts.global,
        apply: opts.yes,
        now: deps.now
      });
    } catch (error) {
      err.write(`Error: ${error.message}\n`);
      return 1;
    }
    let pruneRes = null;
    if (opts.yes && opts.prune && res.discarded.length > 0) {
      pruneRes = pruneInbox(vaultPath, {
        projectId: opts.projectId,
        global: opts.global,
        only: res.discarded.map((item) => item.rel),
        apply: true,
        stateDir: deps.stateDir
      });
      if (pruneRes.deleted.length > 0) {
        (deps.autoSync ?? maybeAutoSync)({ vaultPath: pruneRes.vaultPath, force: true });
      }
    }
    out.write(opts.json ? JSON.stringify(pruneRes ? { ...res, pruned: pruneRes } : res, null, 2) + "\n" : formatDiscardReport(res, pruneRes, { prune: opts.prune }));
    return 0;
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
