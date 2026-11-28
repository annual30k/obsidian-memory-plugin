#!/usr/bin/env node
/**
 * `omem sync`: keep this machine's Vault and a sync remote (self-hosted fast-note-sync-service) in step.
 *
 *   omem sync [--remote <name>] [--vault <path>] [--yes] [--pull-only | --push-only]
 *             [--only-project <id>]... [--no-global] [--no-index] [--allow-mass-delete] [--json]
 *   omem sync status [--remote <name>] [--vault <path>] [--json]      what a sync would do (never writes)
 *   omem sync rollback [snapshot-id] [--yes] ...                       undo what a sync wrote here (= omem import rollback)
 *
 * Without --yes nothing is written, here or on the server. The merge rules are those of `omem import`
 * (lib/vault-sync/sync.js says how each case is pushed); every pull that changes the Vault leaves a
 * snapshot for rollback. Deletions on the server only go to its recycle bin.
 */
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolveVaultPath } from "../lib/memory-router/vault-index.js";
import { createFnsClient } from "../lib/vault-sync/fns.js";
import { hasToken, peerOf, pickRemote, resolveToken } from "../lib/vault-sync/remotes.js";
import { readSynced } from "../lib/vault-transfer/sync-base.js";
import { applySync, forgetHub, lockSync, planSync, summarize } from "../lib/vault-sync/sync.js";
import { markAutoFinished, writeSyncStatus } from "../lib/vault-sync/auto.js";
import { main as importMain } from "./import-vault.mjs";
import { refreshVaultIndex } from "./index-vault.mjs";
import { exitAfterFlush } from "../lib/exit-after-flush.js";

const USAGE = `Usage:
  omem sync [--remote <name>] [--vault <path>] [options]     dry run: what would be pulled and pushed
  omem sync --yes                                             do it
  omem sync status [--remote <name>] [--json]                 the same report, never writes
  omem sync rollback [snapshot-id] [--list] [--yes]           undo what a sync wrote into this Vault

Options:
  --yes                    apply: write the Vault, then push to and delete on the server
  --reseed                 the hub lost its data or was replaced: forget what this Vault agreed with it and sync as
                           the first time (uploads this Vault, deletes nothing anywhere); needs --yes
  --first                  this machine joins the hub for the first time (refused if it has synced with it before):
                           files are added both ways, notes that differ are parked, nothing is deleted anywhere
  --pull-only / --push-only  one direction only
  --only-project <id>      sync only this project (repeatable); 10-Global is then left out unless --with-global
  --with-global / --no-global  include / leave out 10-Global
  --no-index               do not refresh the Laya vector index after pulling
  --allow-mass-delete      allow deleting more than half of the remote's files in one sync
  --json                   print the result as JSON

Set up a remote first: omem remote add <name> <url>, then omem remote login <name>.
`;

export function parseArgs(argv = []) {
  const opts = { command: "sync", remote: null, vaultPath: null, yes: false, direction: "both", onlyProjects: [], withGlobal: undefined, noIndex: false, allowMassDelete: false, json: false, help: false, auto: false, first: false, reseed: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (i === 0 && (a === "status" || a === "rollback")) opts.command = a;
    else if (a === "--remote" && argv[i + 1]) opts.remote = argv[++i];
    else if (a === "--vault" && argv[i + 1]) opts.vaultPath = argv[++i];
    else if (a === "--yes" || a === "-y") opts.yes = true;
    else if (a === "--pull-only") opts.direction = opts.direction === "push" ? "invalid" : "pull";
    else if (a === "--push-only") opts.direction = opts.direction === "pull" ? "invalid" : "push";
    else if (a === "--only-project" && argv[i + 1]) opts.onlyProjects.push(argv[++i]);
    else if (a === "--no-global") opts.withGlobal = false;
    else if (a === "--with-global") opts.withGlobal = true;
    else if (a === "--no-index") opts.noIndex = true;
    else if (a === "--first") opts.first = true;
    else if (a === "--reseed") opts.reseed = true;
    else if (a === "--auto") { opts.auto = true; opts.yes = true; }
    else if (a === "--allow-mass-delete") opts.allowMassDelete = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (opts.direction === "invalid") throw new Error("--pull-only and --push-only cannot be used together");
  return opts;
}

function line(out, label, items, max = 20) {
  if (!items?.length) return;
  out.write(`  ${label} (${items.length}):\n`);
  for (const x of items.slice(0, max)) out.write(`    ${x}\n`);
  if (items.length > max) out.write(`    … and ${items.length - max} more\n`);
}

function printReport(s, out, { applied, result }) {
  out.write(`${applied ? "Synced" : "Dry run"}: ${s.remote} (vault ${s.vault}), ${s.direction === "both" ? "pull and push" : `${s.direction} only`}.\n`);
  if (s.fetched) out.write(`  Read from the server: ${s.fetched.notes} note(s), ${s.fetched.files} file(s) changed since last time.\n`);
  if (s.pull) {
    const p = s.pull;
    out.write(`Pull${applied ? "" : " (would)"}:\n`);
    line(out, "new here", p.add);
    line(out, "updated here (changed only on the server)", p.fastForward);
    line(out, "merged (log, projects)", p.merged);
    line(out, "renamed", p.renamed.map((r) => `${r.from} -> ${r.to}`));
    line(out, "removed here (deleted on the server)", p.deletedThere);
    line(out, "conflicts (both sides changed; server copy parked)", p.conflicts.map((c) => `${c.rel} <- ${c.copy}`));
    line(out, "deleted on the server but edited here (kept)", p.deleteConflicts);
    line(out, "folders created here", p.dirs);
    if (!p.add.length && !p.fastForward.length && !p.merged.length && !p.renamed.length && !p.deletedThere.length && !p.conflicts.length && !p.dirs.length) out.write("  nothing to pull\n");
  }
  if (s.direction !== "pull") {
    out.write(`Push${applied ? "" : " (would)"}:\n`);
    line(out, "create", s.push.filter((p) => p.op === "create").map((p) => p.rel));
    line(out, "update", s.push.filter((p) => p.op === "update").map((p) => `${p.rel}${p.union ? " (union of both sides)" : ""}`));
    line(out, "folders to create", s.folders);
    line(out, "move to the server's recycle bin", s.delete);
    if (!s.push.length && !s.delete.length && !s.folders.length) out.write("  nothing to push\n");
  }
  line(out, "NOT pushed: credential-looking lines (values not shown)", s.blocked.map((b) => `${b.rel}: line ${b.lines.join(", ")} (${b.kinds.join(", ")})`));
  line(out, "waiting for a merge (delete the parked copy once merged; the next sync pushes the result)", s.waiting.map((w) => `${w.rel}${w.copy ? ` <- ${w.copy}` : ""}${w.reason ? ` (${w.reason})` : ""}`));
  line(out, "kept as they are here (differ from the server by design, e.g. edited templates or index notes)", s.keptLocal, 10);
  line(out, "merged conflicts now pushed", s.resolved);
  if (s.pull?.conflictsDir) out.write(`Conflict copies are in ${s.pull.conflictsDir}/ (README.md there explains them).\n`);
  for (const w of s.warnings) out.write(`Warning: ${w}\n`);
  if (result) {
    if (result.snapshot) out.write(`Undo what this sync wrote here: omem sync rollback ${result.snapshot}\n`);
    if (result.rounds > 1) out.write(`Another machine wrote in between; merged and pushed again (${result.rounds} rounds).\n`);
    line(out, "changed on the server meanwhile; run omem sync again", result.conflicts);
    line(out, "failed", result.failed.map((f) => `${f.rel}: ${f.error}`));
  }
  if (!applied) out.write("Dry run: nothing was written. Pass --yes to sync.\n");
}

export async function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr, deps = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (error) { err.write(`Error: ${error.message}\n${USAGE}`); return 1; }
  if (opts.help) { out.write(USAGE); return 0; }
  if (opts.command === "rollback") return importMain(["rollback", ...argv.slice(1)], out, err, deps);

  const vaultPath = opts.vaultPath ? path.resolve(opts.vaultPath) : (deps.vaultPath ?? resolveVaultPath());
  if (!vaultPath) { err.write("Error: no Vault configured; pass --vault <path>\n"); return 1; }
  const where = deps.layaDir ? { layaDir: deps.layaDir } : {};
  let remote;
  try { remote = pickRemote(opts.remote, where); } catch (error) { err.write(`Error: ${error.message}\n`); return 1; }
  const token = deps.backend ? null : resolveToken(remote);
  if (!token && !deps.backend) {
    err.write(hasToken(remote)
      ? `Error: the token for ${remote.name} could not be read from ${remote.tokenStore} (log in again: omem remote login ${remote.name})\n`
      : `Error: not logged in to ${remote.name} (omem remote login ${remote.name})\n`);
    return 1;
  }
  const backend = deps.backend ?? createFnsClient({ url: remote.url, token, vault: remote.vault });
  const apply = opts.yes && opts.command !== "status";
  let release = null;
  try {
    if (opts.first && Object.keys(readSynced(vaultPath, { peer: peerOf(remote), ...where })).length) {
      throw new Error(`this Vault has synced with ${remote.name} before; run omem sync without --first`);
    }
    if (opts.reseed && !apply) throw new Error("--reseed changes this Vault's sync record; run it with --yes (local writes can be undone with omem sync rollback)");
    if (apply) release = lockSync(vaultPath, remote, where);
    if (opts.reseed) forgetHub(vaultPath, remote, where);
    const plan = () => planSync({
      vaultPath, remote, backend, direction: opts.direction, onlyProjects: opts.onlyProjects,
      withGlobal: opts.withGlobal, allowMassDelete: opts.allowMassDelete, ...where, ...(deps.now ? { now: deps.now } : {})
    });
    const sp = await plan();
    const s = summarize(sp);
    let result = null;
    let indexResult = null;
    if (apply) {
      result = await applySync(sp, { backend, ...(deps.now ? { now: deps.now } : {}) });
      // Another machine wrote some of the same notes in between (the hub answered 530): pull and merge
      // those, then push again, up to three rounds in all. What still collides is reported.
      result.rounds = 1;
      let last = s;
      while (result.conflicts.length && result.rounds < 3) {
        const again = await plan();
        const r = await applySync(again, { backend, ...(deps.now ? { now: deps.now } : {}) });
        last = summarize(again);
        for (const k of ["pushed", "folders", "deleted", "failed"]) result[k].push(...r[k]);
        result.pulled += r.pulled;
        result.snapshot ??= r.snapshot;
        result.conflicts = r.conflicts;
        result.rounds++;
      }
      s.waiting = last.waiting;
      s.blocked = last.blocked;
      writeSyncStatus(vaultPath, remote, {
        auto: opts.auto, waiting: s.waiting, blocked: s.blocked, failed: result.failed, raced: result.conflicts,
        pushed: result.pushed.length, pulled: result.pulled
      }, where);
      if (result.pulled > 0 && !opts.noIndex) {
        try { indexResult = await (deps.refreshIndex ?? refreshVaultIndex)({ vaultPath, ...where }); } catch (error) { indexResult = { ok: false, message: error.message }; }
      }
    }
    if (opts.auto) {
      // Background run: no one reads stdout; the status file carries what matters.
    } else if (opts.json) {
      out.write(JSON.stringify({ applied: apply, ...s, result, index: indexResult }, null, 2) + "\n");
    } else {
      printReport(s, out, { applied: apply, result });
      if (indexResult && !indexResult.ok) out.write(`Index not refreshed (${indexResult.message}); run \`omem index\` later.\n`);
    }
    const trouble = result && (result.failed.length || result.conflicts.length);
    return trouble ? 2 : 0;
  } catch (error) {
    // A sync already running, or the Vault edited mid-sync, is not a failure: the next run picks it up.
    if (apply && error.code !== "ELOCKED" && error.code !== "ECHANGED") writeSyncStatus(vaultPath, remote, { auto: opts.auto, error: error.message }, where);
    err.write(`Error: ${error.message}\n`);
    return 1;
  } finally {
    backend.close?.();
    release?.();
    if (opts.auto) markAutoFinished(vaultPath, remote, where);
  }
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) main().then((code) => exitAfterFlush(code));
