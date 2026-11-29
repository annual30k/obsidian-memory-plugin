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
import { hasToken, peerOf, pickRemote, resolveToken, setRemoteProjects } from "../lib/vault-sync/remotes.js";
import { readSynced } from "../lib/vault-transfer/sync-base.js";
import { applySync, forgetHub, lockSync, planSync, summarize } from "../lib/vault-sync/sync.js";
import { markAutoFinished, writeSyncStatus } from "../lib/vault-sync/auto.js";
import { runWatch, serviceSpec, watchClientName } from "../lib/vault-sync/watch.js";
import { layaHome } from "../lib/memory-router/paths.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { main as importMain } from "./import-vault.mjs";
import { refreshVaultIndex } from "./index-vault.mjs";
import { exitAfterFlush } from "../lib/exit-after-flush.js";

const USAGE = `Usage:
  omem sync [--remote <name>] [--vault <path>] [options]     dry run: what would be pulled and pushed
  omem sync --yes                                             do it
  omem sync status [--remote <name>] [--json]                 the same report, never writes
  omem sync rollback [snapshot-id] [--list] [--yes]           undo what a sync wrote into this Vault
  omem sync ignore <project>...                               this machine neither pulls nor pushes these (delete them here freely)
  omem sync readonly <project>...                             this machine pulls these but never pushes them
  omem sync include <project>...                              back to normal two-way sync
  omem sync scope                                             what this machine ignores or keeps read-only
                                                              (<project> is a project id, or "global" for 10-Global)
  omem sync watch [--vault <path>] [--remote <name>]          stay running: sync within seconds of a change
                  [--install | --uninstall] [--dry-run]       ... or run it at login (launchd, systemd --user, Task Scheduler)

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
  const opts = { command: "sync", remote: null, vaultPath: null, yes: false, direction: "both", onlyProjects: [], withGlobal: undefined, noIndex: false, allowMassDelete: false, json: false, help: false, auto: false, first: false, reseed: false, install: false, uninstall: false, dryRun: false, ids: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (i === 0 && (a === "status" || a === "rollback" || a === "watch" || a === "ignore" || a === "readonly" || a === "include" || a === "scope")) opts.command = a;
    else if (["ignore", "readonly", "include"].includes(opts.command) && !a.startsWith("-")) opts.ids.push(a);
    else if (a === "--install") opts.install = true;
    else if (a === "--uninstall") opts.uninstall = true;
    else if (a === "--dry-run") opts.dryRun = true;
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
  line(out, "changed here but read-only on this machine (not pushed)", s.readonlyHeld, 10);
  line(out, "projects that look like the same code under two ids (merge with: omem projects merge <old-id> <new-id>)", (s.duplicateProjects ?? []).map((d) => `${d.a} / ${d.b} (${d.reasons.join("; ")})`));
  if (s.scope?.ignored?.length) out.write(`Ignored on this machine: ${s.scope.ignored.join(", ")}\n`);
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

  if (["ignore", "readonly", "include", "scope"].includes(opts.command)) return scopeCommand(opts, out, err, deps);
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
  if (opts.command === "watch") return watchCommand({ opts, vaultPath, remote, token, out, err, deps, where });
  const backend = deps.backend ?? createFnsClient({ url: remote.url, token, vault: remote.vault, clientName: watchClientName() });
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
        auto: opts.auto, waiting: s.waiting, blocked: s.blocked, failed: result.failed, raced: result.conflicts, foreign: s.foreignWriters, duplicates: (s.duplicateProjects ?? []).map((d) => [d.a, d.b]),
        pushed: result.pushed.length, pulled: result.pulled
      }, where);
      if (result.pulled > 0 && !opts.noIndex) {
        try { indexResult = await (deps.refreshIndex ?? refreshVaultIndex)({ vaultPath, ...where }); } catch (error) { indexResult = { ok: false, message: error.message }; }
      }
    }
    if (!apply) sp.cleanup?.();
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

/** `omem sync ignore | readonly | include | scope`: this machine's per-project choices for the remote. */
function scopeCommand(opts, out, err, deps) {
  const where = deps.layaDir ? { layaDir: deps.layaDir } : {};
  let remote;
  try { remote = pickRemote(opts.remote, where); } catch (error) { err.write(`Error: ${error.message}\n`); return 1; }
  let lists = { ignore: remote.projects?.ignore ?? [], readonly: remote.projects?.readonly ?? [] };
  if (opts.command !== "scope") {
    if (!opts.ids.length) { err.write(`Error: name the project(s): omem sync ${opts.command} <project-id>... ("global" for 10-Global)\n`); return 1; }
    try { lists = setRemoteProjects(remote.name, opts.ids, opts.command, where); } catch (error) { err.write(`Error: ${error.message}\n`); return 1; }
  }
  if (opts.json) { out.write(JSON.stringify({ remote: remote.name, ...lists }, null, 2) + "\n"); return 0; }
  out.write(`${remote.name} on this machine:\n`);
  out.write(`  ignored (neither pulled nor pushed): ${lists.ignore.length ? lists.ignore.join(", ") : "none"}\n`);
  out.write(`  read-only (pulled, never pushed):    ${lists.readonly.length ? lists.readonly.join(", ") : "none"}\n`);
  if (opts.command === "ignore") out.write("Their folders here can be deleted; the next sync neither brings them back nor deletes them on the hub.\n");
  if (opts.command === "include") out.write("The next sync pulls and pushes them again (a deleted folder comes back from the hub).\n");
  return 0;
}

/** `omem sync watch`: run in the foreground, or install / remove the login service that runs it. */
async function watchCommand({ opts, vaultPath, remote, token, out, err, deps, where }) {
  const laya = deps.layaDir ?? layaHome();
  const logFile = path.join(laya, "logs", "omem-sync-watch.log");
  const run = deps.run ?? ((cmd, args) => spawnSync(cmd, args, { encoding: "utf8", windowsHide: true }));
  if (opts.install || opts.uninstall) {
    const spec = serviceSpec({ home: deps.home ?? os.homedir(), vaultPath, remote, logFile, platform: deps.platform ?? process.platform });
    if (!spec) { err.write(`Error: no login service support on ${process.platform}; run omem sync watch in a terminal instead\n`); return 1; }
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const steps = [];
    if (opts.install) {
      if (spec.kind === "launchd") steps.push(["launchctl", ["bootout", `gui/${uid}/${spec.label}`], true], ["launchctl", ["bootstrap", `gui/${uid}`, spec.file]]);
      if (spec.kind === "systemd") steps.push(["systemctl", ["--user", "daemon-reload"]], ["systemctl", ["--user", "enable", "--now", spec.label]]);
      if (spec.kind === "schtasks") steps.push(["schtasks", ["/Create", "/F", "/SC", "ONLOGON", "/TN", spec.label, "/TR", spec.body]], ["schtasks", ["/Run", "/TN", spec.label]]);
    } else {
      if (spec.kind === "launchd") steps.push(["launchctl", ["bootout", `gui/${uid}/${spec.label}`], true]);
      if (spec.kind === "systemd") steps.push(["systemctl", ["--user", "disable", "--now", spec.label], true]);
      if (spec.kind === "schtasks") steps.push(["schtasks", ["/End", "/TN", spec.label], true], ["schtasks", ["/Delete", "/F", "/TN", spec.label], true]);
    }
    if (opts.dryRun) {
      out.write(`${opts.install ? "Would install" : "Would remove"} ${spec.kind} service ${spec.label}${spec.file ? ` (${spec.file})` : ""}.\n`);
      if (opts.install && spec.file) out.write(`\n${spec.body}\n`);
      for (const [cmd, args] of steps) out.write(`$ ${cmd} ${args.join(" ")}\n`);
      return 0;
    }
    if (opts.install) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
      if (spec.file) { fs.mkdirSync(path.dirname(spec.file), { recursive: true }); fs.writeFileSync(spec.file, spec.body, { mode: 0o644 }); }
    }
    for (const [cmd, args, mayFail] of steps) {
      const r = run(cmd, args);
      if ((r.error || r.status !== 0) && !mayFail) { err.write(`Error: ${cmd} ${args[0]} failed: ${(r.stderr || r.error?.message || "").trim()}\n`); return 1; }
    }
    if (opts.uninstall && spec.file) fs.rmSync(spec.file, { force: true });
    out.write(opts.install
      ? `Installed: omem sync watch now runs at login for ${vaultPath} (${spec.kind} ${spec.label}). Log: ${logFile}\nRemove with: omem sync watch --uninstall\n`
      : `Removed the ${spec.kind} service ${spec.label}.\n`);
    return 0;
  }
  // One watcher per Vault: a second one would only race the first for the sync lock.
  let releaseWatch;
  try { releaseWatch = lockSync(vaultPath, remote, { ...where, kind: "watch", what: "omem sync watch" }); } catch (error) { err.write(`Error: ${error.message}\n`); return 1; }
  const stamp = () => new Date().toISOString().replace("T", " ").slice(0, 19);
  const log = deps.log ?? ((line) => out.write(`[${stamp()}] ${line}\n`));
  log(`omem sync watch: ${vaultPath} <-> ${remote.name} (${remote.url}, vault ${remote.vault}); Ctrl-C to stop`);
  const w = (deps.runWatch ?? runWatch)({ vaultPath, remote, token, log, env: { ...process.env, ...(deps.layaDir ? { OBSIDIAN_MEMORY_LAYA_DIR: deps.layaDir } : {}) } });
  try {
    if (deps.stopAfterMs) { await new Promise((r) => setTimeout(r, deps.stopAfterMs)); w.stop(); return 0; }
    await new Promise((resolve) => {
      const stop = () => { w.stop(); log("stopped"); resolve(); };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      process.once("SIGHUP", stop);
    });
    return 0;
  } finally {
    releaseWatch();
  }
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) main().then((code) => exitAfterFlush(code));
