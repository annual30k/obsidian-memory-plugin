/**
 * `omem sync`: keep this machine's Vault and a sync remote (an fns vault) in step.
 *
 * The remote is one more peer of the three-way merge `omem import` already does: pulling turns the
 * remote's current state into an in-memory full bundle and hands it to planImport/applyImport, so every
 * merge rule (projects.yaml, log.md, candidates, Raw, templates, deletions and renames proven by the sync
 * record, conflict copies) is the same as for bundles. Pushing writes what changed here since the last
 * agreed version, and only where the remote still holds that version:
 *
 *   local == remote                       nothing (recorded as agreed)
 *   only here changed (remote == record)  pushed, with the remote's hash as baseHash (fns refuses it with
 *                                         530 if another machine wrote in between: run sync again)
 *   both changed                          the remote copy is parked by the pull for the agent to merge;
 *                                         once that copy is deleted, the next sync pushes the merged note
 *   log.md / projects.yaml / fold ledger  pushed as the union of both sides, only when this side adds to it
 *   new here                              created
 *   deleted here (remote == record)       moved to the server's recycle bin
 *
 * Never pushed: projects marked `transfer: local`, 00-System/import-conflicts and template-backups, dot
 * folders (.obsidian, .omem, .trash), out-of-scope projects, and any file with a credential-looking line.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { layaHome } from "../memory-router/paths.js";
import { BUNDLE_FORMAT, MACHINE_LOCAL_DIRS, TEXT_EXT, collectVaultFiles, scanSecrets } from "../vault-transfer/export.js";
import { CONFLICTS_DIR, applyImport, mergeLines, mergeLog, mergeProjects, planImport } from "../vault-transfer/import.js";
import { readSynced, recordSynced, syncHash, syncStatePath } from "../vault-transfer/sync-base.js";
import { sha256, unsafeEntryReason } from "../vault-transfer/archive.js";
import { hashFileSync } from "../vault-transfer/stream.js";
import { INDEX_PATH, LEDGER_REL } from "../vault-transfer/reconcile.js";
import { PROJECTS_FILE, filterProjectsYaml, likelyDuplicates, localOnlyProjects, parseProjectsYaml } from "../vault-transfer/projects.js";
import { backfillRemotesText } from "../vault-transfer/project-ops.js";
import { peerOf } from "./remotes.js";
import { CLIENT_TYPE } from "./fns.js";

export const PROJECTS_REL = PROJECTS_FILE.split(path.sep).join("/");
const MASS_DELETE_MIN = 20;
/** Attachments larger than this stay on the server (reported); nothing in a memory Vault should be. */
export const MAX_REMOTE_FILE_BYTES = 256 * 1024 * 1024;

// ---------------------------------------------------------------- state beside the sync record

function stateFile(vaultPath, remote, suffix, layaDir) {
  const record = syncStatePath(vaultPath, { layaDir });
  return path.join(path.dirname(record), `${path.basename(record, ".json")}.${suffix}-${remote.name}.json`);
}

/** What this machine last saw on the remote: { notes|files: { rel: { lastTime, fnsHash, syncHash } }, pending: { rel: { remoteSync, copy } } }. */
export function readRemoteState(vaultPath, remote, { layaDir = layaHome() } = {}) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(vaultPath, remote, "fns", layaDir), "utf8"));
    return { notes: s.notes ?? {}, files: s.files ?? {}, pending: s.pending ?? {}, lastSync: s.lastSync ?? null };
  } catch {
    return { notes: {}, files: {}, pending: {}, lastSync: null };
  }
}

function writeRemoteState(vaultPath, remote, state, layaDir) {
  const file = stateFile(vaultPath, remote, "fns", layaDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Forget everything this Vault agreed with a hub (its sync record and what it last saw there), so the
 * next sync treats it as the first: files are added both ways, notes that differ are parked, nothing is
 * deleted on either side. For a hub that lost its data or was replaced (`omem sync --reseed`).
 */
export function forgetHub(vaultPath, remote, { layaDir = layaHome() } = {}) {
  const peer = peerOf(remote);
  recordSynced(vaultPath, {}, Object.keys(readSynced(vaultPath, { layaDir, peer })), { layaDir, peer });
  fs.rmSync(stateFile(vaultPath, remote, "fns", layaDir), { force: true });
}

/** One sync per Vault at a time on this machine. Returns a release function. */
export function lockSync(vaultPath, remote, { layaDir = layaHome(), kind = "lock", what = "omem sync" } = {}) {
  const file = stateFile(vaultPath, remote, kind, layaDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const take = () => { const fd = fs.openSync(file, "wx", 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); };
  try {
    take();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(fs.readFileSync(file, "utf8"));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; }
    if (alive && pid !== process.pid) throw Object.assign(new Error(`another ${what} (pid ${pid}) is running for this Vault`), { code: "ELOCKED" });
    fs.rmSync(file, { force: true });
    take();
  }
  return () => fs.rmSync(file, { force: true });
}

// ---------------------------------------------------------------- scope

/** "global" names 10-Global in the per-machine ignore / readonly lists. */
export const GLOBAL_SCOPE = "global";

/**
 * What one sync covers on this machine. Besides --only-project / --no-global and `transfer: local`,
 * each machine keeps two lists of its own (in its remote config, never in the Vault):
 *   ignore    neither pulled nor pushed: the project may be absent or deleted here, it is not brought
 *             back, and the hub's copy is never deleted because of this machine
 *   readonly  pulled but never pushed: a mirror of what the other machines write
 */
export function syncScope(vaultPath, { onlyProjects = null, withGlobal = undefined, ignore = [], readonly = [] } = {}) {
  let registry = "";
  try { registry = fs.readFileSync(path.join(vaultPath, PROJECTS_FILE), "utf8"); } catch {}
  const localOnly = new Set(localOnlyProjects(parseProjectsYaml(registry)));
  const ignored = new Set(ignore ?? []);
  const readOnly = new Set((readonly ?? []).filter((id) => !ignored.has(id)));
  const only0 = Array.isArray(onlyProjects) && onlyProjects.length ? [...new Set(onlyProjects)] : null;
  const only = only0 ? only0.filter((id) => !ignored.has(id)) : null;
  const includeGlobal = (withGlobal ?? !only0) && !ignored.has(GLOBAL_SCOPE);
  const inScope = (rel) => {
    const parts = rel.split("/");
    if (!parts[0] || parts[0].startsWith(".")) return false;
    if (parts.some((p) => p === ".." || p === ".")) return false;
    if (parts[0] === "00-System" && MACHINE_LOCAL_DIRS.has(parts[1])) return false;
    if (parts[0] === "10-Global") return includeGlobal;
    if (parts[0] === "20-Projects") {
      if (!parts[1] || localOnly.has(parts[1]) || ignored.has(parts[1])) return false;
      return !only || only.includes(parts[1]);
    }
    return !only || rel === PROJECTS_REL || rel === LEDGER_REL;
  };
  const isReadonly = (rel) => {
    const parts = rel.split("/");
    if (parts[0] === "10-Global") return readOnly.has(GLOBAL_SCOPE);
    return parts[0] === "20-Projects" && readOnly.has(parts[1]);
  };
  const ignoredProjects = [...ignored].filter((id) => id !== GLOBAL_SCOPE);
  return { inScope, isReadonly, localOnly: [...localOnly], ignored: [...ignored], ignoredProjects, readonly: [...readOnly], onlyProjects: only, includeGlobal };
}

const hashOf = (rel, data) => (TEXT_EXT.test(rel) ? syncHash(rel, data) : sha256(data));

/** What leaves this machine for projects.yaml: remotes recorded, projects that stay here removed. */
function outgoingProjects(text, localOnly) {
  let out = backfillRemotesText(text).text;
  if (localOnly.length) out = filterProjectsYaml(out, parseProjectsYaml(out).map((p) => p.id).filter((id) => !localOnly.includes(id)));
  return out;
}

/** For union-merged files: the text to push (remote + what only this side has), or null when this side adds nothing. */
function unionToPush(rel, remoteText, localText) {
  if (remoteText === null) return localText;
  if (rel === PROJECTS_REL) {
    const m = mergeProjects(remoteText, localText);
    return (m.added?.length || m.extended?.length) ? m.text : null;
  }
  if (rel === LEDGER_REL) {
    const m = mergeLines(remoteText, localText);
    return m.added ? m.text : null;
  }
  const m = mergeLog(remoteText, localText);
  return m.added ? m.text : null;
}
const isUnionFile = (rel) => rel === PROJECTS_REL || rel === LEDGER_REL || path.posix.basename(rel) === "log.md";

// ---------------------------------------------------------------- plan

/**
 * Plan one sync; nothing is written anywhere. `backend` is a client shaped as in fns.js.
 * direction: "both" | "pull" | "push".
 */
export async function planSync({
  vaultPath, remote, backend, direction = "both", onlyProjects = null, withGlobal = undefined,
  allowMassDelete = false, ignore = undefined, readonly = undefined, layaDir = layaHome(), now = new Date()
}) {
  if (!path.isAbsolute(vaultPath ?? "")) throw new Error("the Vault path must be absolute");
  const peer = peerOf(remote);
  // This machine's lists live in its remote config (omem sync ignore / readonly); a caller may override.
  const scope = syncScope(vaultPath, { onlyProjects, withGlobal, ignore: ignore ?? remote.projects?.ignore ?? [], readonly: readonly ?? remote.projects?.readonly ?? [] });
  const cache = readRemoteState(vaultPath, remote, { layaDir });
  const record0 = readSynced(vaultPath, { layaDir, peer });
  const localAbs = (rel) => path.join(vaultPath, ...rel.split("/"));
  const readLocal = (rel) => { try { return fs.readFileSync(localAbs(rel)); } catch { return null; } };
  const report = { peer, remote: remote.name, vault: remote.vault, direction, warnings: [], skippedRemote: [] };
  let stagingDir = null;
  const staging = () => (stagingDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "omem-sync-")));
  const cleanup = () => { if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true }); stagingDir = null; };
  try {

  // 1. The remote now. Content is fetched only for what changed since last time, or where this side
  //    no longer holds the version last seen (needed for the three-way comparison).
  const remoteNow = new Map();
  const fetched = { notes: 0, files: 0 };
  // Server paths are untrusted: unsafe names (backslash, reserved or Windows-invalid names, "..") are
  // never written here, and of two paths that differ only in letter case (one file on macOS/Windows)
  // only the first is synced, so neither keeps overwriting the other.
  const keptByLower = new Map();
  const heldBack = new Set();
  const acceptRemote = (p, kind) => {
    const why = unsafeEntryReason(`vault/${p}`);
    if (why) { heldBack.add(p); report.warnings.push(`${kind} ${JSON.stringify(p)} on the server has an unsafe name (${why}); not synced`); return false; }
    const lower = p.toLowerCase();
    const kept = keptByLower.get(lower);
    if (kept && kept !== p) { heldBack.add(p); report.warnings.push(`${kind} ${JSON.stringify(p)} on the server differs from ${JSON.stringify(kept)} only in letter case; only the latter is synced (rename one on the server)`); return false; }
    keptByLower.set(lower, p);
    return true;
  };
  const notes = (await backend.listNotes()).sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  // Only omem should write to the hub: another client (the fns Obsidian plugin, FastNodeSync-CLI ...)
  // merges text line by line and can damage log.md, projects.yaml and the other merged files.
  const foreign = notes.filter((n) => n.clientType && n.clientType !== CLIENT_TYPE);
  if (foreign.length) {
    const clients = [...new Set(foreign.map((n) => String(n.clientName || n.clientType)))].slice(0, 5);
    report.foreignWriters = { count: foreign.length, clients, sample: foreign.slice(0, 5).map((n) => n.path) };
    report.warnings.push(`${foreign.length} note(s) on the hub were last written by another program (${clients.join(", ")}), not omem; only omem should write to this vault (point the fns Obsidian plugin or other clients at a different vault)`);
  }
  for (const n of notes) {
    if (!acceptRemote(n.path, "note")) { report.skippedRemote.push(n.path); continue; }
    if (!scope.inScope(n.path)) { report.skippedRemote.push(n.path); continue; }
    if (!TEXT_EXT.test(n.path)) { report.warnings.push(`${n.path} is stored as a note on the server but is not a text file here; skipped`); continue; }
    const seen = cache.notes[n.path];
    if (seen && seen.lastTime === n.lastTime) {
      const mine = readLocal(n.path);
      if (mine && syncHash(n.path, mine) === seen.syncHash) {
        remoteNow.set(n.path, { kind: "note", data: mine, syncHash: seen.syncHash, fnsHash: seen.fnsHash, lastTime: n.lastTime });
        continue;
      }
    }
    const got = await backend.getNote(n.path);
    fetched.notes++;
    const data = Buffer.from(got.content, "utf8");
    remoteNow.set(n.path, { kind: "note", data, syncHash: syncHash(n.path, data), fnsHash: got.fnsHash, lastTime: got.lastTime ?? n.lastTime });
  }
  const files = (await backend.listFiles()).sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
  for (const f of files) {
    if (remoteNow.has(f.path)) { report.warnings.push(`${f.path} exists on the server both as a note and as a file; the note is used`); continue; }
    if (!acceptRemote(f.path, "file")) { report.skippedRemote.push(f.path); continue; }
    if (!scope.inScope(f.path)) { report.skippedRemote.push(f.path); continue; }
    if (Number(f.size) > MAX_REMOTE_FILE_BYTES) { report.warnings.push(`${f.path} on the server is ${Math.round(f.size / 1048576)} MB, over the ${MAX_REMOTE_FILE_BYTES / 1048576} MB limit; not synced`); heldBack.add(f.path); report.skippedRemote.push(f.path); continue; }
    const seen = cache.files[f.path];
    const binary = !TEXT_EXT.test(f.path);
    if (seen && seen.lastTime === f.lastTime && seen.fnsHash === f.fnsHash) {
      // Unchanged since last time and still the same here: the local file stands in for the remote one,
      // by path (attachments are never loaded into memory).
      if (binary) {
        let mine = null;
        try { mine = hashFileSync(localAbs(f.path)); } catch {}
        if (mine === seen.syncHash) {
          remoteNow.set(f.path, { kind: "file", file: localAbs(f.path), size: fs.statSync(localAbs(f.path)).size, syncHash: mine, fnsHash: f.fnsHash, lastTime: f.lastTime });
          continue;
        }
      } else {
        const mine = readLocal(f.path);
        if (mine && hashOf(f.path, mine) === seen.syncHash) {
          remoteNow.set(f.path, { kind: "file", data: mine, syncHash: seen.syncHash, fnsHash: f.fnsHash, lastTime: f.lastTime });
          continue;
        }
      }
    }
    // Downloads go straight to a staging file (hashed on the way, capped), never whole into memory.
    const dest = path.join(staging(), `f${fetched.files}`);
    let got;
    try {
      got = backend.getFileTo
        ? await backend.getFileTo(f.path, dest, { maxBytes: MAX_REMOTE_FILE_BYTES })
        : await (async () => { const d = await backend.getFile(f.path); if (d.length > MAX_REMOTE_FILE_BYTES) throw Object.assign(new Error("too large"), { code: "ETOOBIG" }); fs.writeFileSync(dest, d, { mode: 0o600 }); return { size: d.length, sha256: sha256(d) }; })();
    } catch (error) {
      if (error.code !== "ETOOBIG") throw error;
      fs.rmSync(dest, { force: true });
      report.warnings.push(`${f.path} on the server is larger than it was listed (over ${MAX_REMOTE_FILE_BYTES / 1048576} MB); not synced`);
      heldBack.add(f.path); report.skippedRemote.push(f.path);
      continue;
    }
    fetched.files++;
    if (binary) remoteNow.set(f.path, { kind: "file", file: dest, size: got.size, syncHash: got.sha256, fnsHash: f.fnsHash, lastTime: f.lastTime });
    else { const data = fs.readFileSync(dest); remoteNow.set(f.path, { kind: "file", data, syncHash: hashOf(f.path, data), fnsHash: f.fnsHash, lastTime: f.lastTime }); }
  }
  report.fetched = fetched;
  const remoteFolders = new Set((backend.listFolders ? await backend.listFolders() : [])
    .filter((d) => !unsafeEntryReason(`vault/${d}`) && scope.inScope(d)));

  // 2. Conflicts parked by an earlier sync whose copy has been merged and deleted since: the remote
  //    version is now the agreed one, so the merged local note goes up as "changed here only".
  const resolved = {};
  const pending = {};
  for (const [rel, p] of Object.entries(cache.pending)) {
    const r = remoteNow.get(rel);
    const copyLeft = p.copy && fs.existsSync(localAbs(p.copy));
    if (r && r.syncHash === p.remoteSync && !copyLeft) resolved[rel] = p.remoteSync;
    else if (r && r.syncHash === p.remoteSync) pending[rel] = p;
  }
  // Passed as the ancestors only when needed: without it the import keeps its stale-record safeguard.
  const base = Object.keys(resolved).length ? { ...record0, ...resolved } : null;

  // 3. Pull: the remote as a full bundle, through the import's three-way merge.
  let plan = null;
  if (direction !== "push") {
    const entries = [];
    for (const [rel, r] of remoteNow) {
      if (r.file) entries.push({ path: `vault/${rel}`, size: r.size, sha256: r.syncHash, file: r.file, get data() { return fs.readFileSync(this.file); } });
      else entries.push({ path: `vault/${rel}`, size: r.data.length, sha256: sha256(r.data), data: r.data });
    }
    const projectsEntry = remoteNow.get(PROJECTS_REL);
    const manifest = {
      format: BUNDLE_FORMAT, formatVersion: 1, createdAt: now.toISOString(),
      source: { device: peer, platform: `sync remote ${remote.name}`, vaultName: remote.vault },
      files: entries.map((e) => ({ path: e.path, size: e.size, sha256: e.sha256 })),
      projects: projectsEntry ? parseProjectsYaml(projectsEntry.data.toString("utf8")) : [],
      scope: { obsidianConfig: false, global: scope.includeGlobal, projects: scope.onlyProjects }
    };
    plan = planImport({ manifest, entries, unchanged: [], dirs: [...remoteFolders].sort(), rejected: [], encrypted: false }, {
      targetVault: vaultPath, layaDir, includeLaya: false, withGlobal: scope.includeGlobal,
      onlyProjects: scope.onlyProjects, skipProjects: scope.onlyProjects ? [] : scope.ignoredProjects, base, now
    });
  }

  // A hub that lost most of what this Vault agreed with it (emptied, replaced by a new vault of the same
  // name, restored from an old backup) must not empty this Vault too: those deletions are held back.
  if (plan && !allowMassDelete) {
    const gone = plan.vault.deletedThere;
    const recorded = Object.keys(base ?? record0).filter((rel) => scope.inScope(rel)).length;
    if (gone.length >= MASS_DELETE_MIN && gone.length > recorded / 2) {
      const doomed = new Set(gone.map((rel) => localAbs(rel)));
      const keep = new Set(gone);
      plan.removes = plan.removes.filter((abs) => !doomed.has(abs));
      plan.sync.drop = plan.sync.drop.filter((rel) => !keep.has(rel));
      report.warnings.push(`${gone.length} of the ${recorded} files this Vault last agreed with the hub are gone from it; nothing is deleted here. If the hub lost its data or was replaced, upload this Vault again with: omem sync --reseed --yes. If they were deleted on purpose, run again with --allow-mass-delete.`);
      report.heldDeletions = gone.length;
      plan.vault.deletedThere = [];
    }
  }

  // Before anything here is deleted because the hub no longer lists it, ask the hub once more for each
  // such file: a listing read while someone else was writing must never cost a local file.
  if (plan && plan.vault.deletedThere.length) {
    const kept = [];
    for (const rel of plan.vault.deletedThere) {
      const known = record0[rel] !== undefined;
      const isNote = TEXT_EXT.test(rel);
      let there = null;
      try { there = isNote ? (backend.noteExists ? await backend.noteExists(rel) : false) : Boolean(await backend.fileInfo?.(rel)); } catch { there = null; }
      if (there !== false && known) kept.push(rel);
    }
    if (kept.length) {
      const keepAbs = new Set(kept.map((rel) => localAbs(rel)));
      const keepRel = new Set(kept);
      plan.removes = plan.removes.filter((abs) => !keepAbs.has(abs));
      plan.sync.drop = plan.sync.drop.filter((rel) => !keepRel.has(rel));
      plan.vault.deletedThere = plan.vault.deletedThere.filter((rel) => !keepRel.has(rel));
      report.warnings.push(`${kept.length} file(s) missing from the hub's list still exist there (or could not be checked); not deleted here`);
    }
  }

  // Writes and removals that would land outside the Vault through a symbolic link inside it (export
  // never reads through links either) are dropped.
  if (plan && fs.existsSync(vaultPath)) {
    const vaultReal = fs.realpathSync(vaultPath);
    const inside = (abs) => {
      let dir = path.dirname(abs);
      while (!fs.existsSync(dir)) dir = path.dirname(dir);
      const real = fs.realpathSync(dir);
      return real === vaultReal || real.startsWith(vaultReal + path.sep);
    };
    const outside = (abs) => { try { return !inside(abs); } catch { return true; } };
    const relOf = (abs) => path.relative(vaultPath, abs).split(path.sep).join("/");
    for (const w of plan.writes.filter((x) => outside(x.abs))) {
      report.warnings.push(`${relOf(w.abs)} would be written through a symbolic link to outside the Vault; skipped`);
      delete plan.sync.set[relOf(w.abs)];
    }
    plan.writes = plan.writes.filter((x) => !outside(x.abs));
    for (const abs of plan.removes.filter(outside)) report.warnings.push(`${relOf(abs)} is reached through a symbolic link to outside the Vault; not deleted`);
    plan.removes = plan.removes.filter((abs) => !outside(abs));
  }

  // What each file the pull will write or remove holds now: checked again just before writing, so a
  // note the agent edits while a (background) sync is running is never overwritten by a stale plan.
  const preimage = new Map();
  const fingerprint = (abs) => { try { return fs.statSync(abs).isFile() ? hashFileSync(abs) : "dir"; } catch { return null; } };
  for (const w of plan?.writes ?? []) preimage.set(w.abs, fingerprint(w.abs));
  for (const abs of plan?.removes ?? []) preimage.set(abs, fingerprint(abs));

  // 4. This Vault as it will be once the pull is applied (planned writes over what is on disk).
  const overlay = new Map();
  const removedAbs = new Set(plan?.removes ?? []);
  for (const w of plan?.writes ?? []) overlay.set(w.abs, w);
  const afterPull = (rel) => {
    const abs = localAbs(rel);
    const w = overlay.get(abs);
    if (w) return w.from ? fs.readFileSync(w.from) : w.data;
    if (removedAbs.has(abs)) return null;
    return readLocal(rel);
  };
  // For an attachment: where its content will be once the pull is applied, without reading it.
  const sourceAfterPull = (rel) => {
    const abs = localAbs(rel);
    const w = overlay.get(abs);
    if (w) return w.from ? { file: w.from } : { data: w.data };
    if (removedAbs.has(abs)) return null;
    try { return fs.statSync(abs).isFile() ? { file: abs } : null; } catch { return null; }
  };
  const existsAfterPull = (rel) => sourceAfterPull(rel) !== null;
  // The same code onboarded on two machines under two ids (different paths, no shared Git remote) is
  // two projects to sync: say so, so the user can merge them (omem projects merge).
  try {
    const registry = afterPull(PROJECTS_REL);
    if (registry) {
      const pairs = likelyDuplicates(parseProjectsYaml(registry.toString("utf8")));
      if (pairs.length) report.duplicateProjects = pairs.map((d) => ({ a: d.a, b: d.b, reasons: d.reasons }));
    }
  } catch {}
  const record = { ...(base ?? record0), ...(plan?.sync.set ?? {}) };
  for (const rel of plan?.sync.drop ?? []) delete record[rel];

  const localRels = new Set();
  const { files: onDisk, dirs: localDirs } = collectVaultFiles(vaultPath, { exclude: [...scope.localOnly, ...scope.ignoredProjects], withGlobal: scope.includeGlobal, projects: scope.onlyProjects });
  for (const f of onDisk) if (scope.inScope(f.rel)) localRels.add(f.rel);
  for (const w of plan?.writes ?? []) {
    const rel = path.relative(vaultPath, w.abs).split(path.sep).join("/");
    if (!rel.startsWith("..") && scope.inScope(rel)) localRels.add(rel);
  }

  // 5. Push.
  const push = [];
  const agree = {};
  const blocked = [];
  const waiting = [];
  const keptLocal = [];
  const readonlyHeld = [];
  const parkedNow = new Map();
  for (const c of plan?.vault.conflicts ?? []) parkedNow.set(c.rel, c.copy);
  for (const c of plan?.vault.alreadyParked ?? []) parkedNow.set(c.rel, c.copy);
  const indexMerged = new Set((plan?.ingest.indexLines ?? []).map((x) => x.rel));
  const deleteConflicts = new Set((plan?.vault.deleteConflicts ?? []).map((d) => d.rel));
  if (direction !== "pull") {
    for (const rel of [...localRels].sort()) {
      // Read-only here: whatever changed locally stays local.
      if (scope.isReadonly(rel)) { readonlyHeld.push(rel); continue; }
      // Never written over a server path this sync left alone (unsafe, too large, or a letter-case twin).
      const twin = keptByLower.get(rel.toLowerCase());
      if (heldBack.has(rel) || (twin && twin !== rel)) { keptLocal.push(rel); continue; }
      const r = remoteNow.get(rel) ?? null;
      if (!TEXT_EXT.test(rel)) {
        // Attachments: hashed and uploaded straight from disk.
        const src = sourceAfterPull(rel);
        if (!src) continue;
        const hb = src.file ? hashFileSync(src.file) : sha256(src.data);
        if (r && r.syncHash === hb) { if (record[rel] !== hb) agree[rel] = hb; continue; }
        if (!r) {
          if (record[rel] || deleteConflicts.has(rel)) { if (deleteConflicts.has(rel)) waiting.push({ rel, copy: null, reason: "deleted on the remote, edited here" }); continue; }
          push.push({ rel, kind: "file", op: "create", ...src, hash: hb, baseHash: "", remoteFns: null });
        } else if (record[rel] === r.syncHash) {
          push.push({ rel, kind: "file", op: "update", ...src, hash: hb, baseHash: r.fnsHash, remoteFns: r.fnsHash });
        } else if (parkedNow.has(rel) || pending[rel]) waiting.push({ rel, copy: parkedNow.get(rel) ?? pending[rel].copy });
        else if (direction === "push") waiting.push({ rel, copy: null, reason: "changed on the remote; pull first" });
        else keptLocal.push(rel);
        continue;
      }
      let data = afterPull(rel);
      if (data === null) continue;
      if (rel === PROJECTS_REL) data = Buffer.from(outgoingProjects(data.toString("utf8"), scope.localOnly), "utf8");
      const h = hashOf(rel, data);
      if (r && r.syncHash === h) { if (record[rel] !== h) agree[rel] = h; continue; }
      const hits = scanSecrets(rel, data);
      if (hits.length) { blocked.push({ rel, lines: hits.map((x) => x.line), kinds: [...new Set(hits.map((x) => x.kind))] }); continue; }
      const kind = TEXT_EXT.test(rel) ? "note" : "file";
      if (isUnionFile(rel)) {
        const text = unionToPush(rel, r ? r.data.toString("utf8") : null, data.toString("utf8"));
        if (text === null) continue;
        const out = Buffer.from(text, "utf8");
        push.push({ rel, kind, op: r ? "update" : "create", data: out, hash: hashOf(rel, out), baseHash: r?.fnsHash ?? "", remoteFns: r?.fnsHash ?? null, union: true });
        continue;
      }
      if (!r) {
        // Deleted on the remote after the last agreed version: the pull removed it here, or kept an edited
        // copy and reported it (a delete/modify conflict); either way it is not recreated there.
        if (record[rel] || deleteConflicts.has(rel)) { if (deleteConflicts.has(rel)) waiting.push({ rel, copy: null, reason: "deleted on the remote, edited here" }); continue; }
        push.push({ rel, kind, op: "create", data, hash: h, baseHash: "", remoteFns: null });
        continue;
      }
      if (record[rel] === r.syncHash || (INDEX_PATH.test(rel) && indexMerged.has(rel))) {
        push.push({ rel, kind, op: "update", data, hash: h, baseHash: r.fnsHash, remoteFns: r.fnsHash });
        continue;
      }
      if (parkedNow.has(rel) || pending[rel]) waiting.push({ rel, copy: parkedNow.get(rel) ?? pending[rel].copy });
      else if (direction === "push" && record[rel] !== r.syncHash) waiting.push({ rel, copy: null, reason: "changed on the remote; pull first" });
      else keptLocal.push(rel);
    }
  }

  // Folders (empty ones such as inbox/assets, checkpoints or a new wiki category) the remote lacks.
  const folders = direction === "pull" ? [] : localDirs
    .filter((d) => scope.inScope(d) && !scope.isReadonly(d) && !remoteFolders.has(d))
    .sort((x, y) => x.split("/").length - y.split("/").length || (x < y ? -1 : 1));

  // 6. Deleted here since the last agreed version, still unchanged on the remote: recycled there.
  const deletes = [];
  if (direction !== "pull") {
    for (const [rel, r] of remoteNow) {
      if (localRels.has(rel) || existsAfterPull(rel) || scope.isReadonly(rel)) continue;
      if (record[rel] === r.syncHash) deletes.push({ rel, kind: r.kind });
    }
    const inScopeRemote = remoteNow.size;
    if (!allowMassDelete && deletes.length >= MASS_DELETE_MIN && deletes.length > inScopeRemote / 2) {
      report.warnings.push(`${deletes.length} of ${inScopeRemote} remote files would be deleted; nothing is deleted (if that is really intended, run again with --allow-mass-delete)`);
      deletes.length = 0;
    }
  }

  // The hub looks emptied or replaced: nothing goes up either until the user decides (--reseed).
  if (report.heldDeletions) {
    if (push.length || folders.length || deletes.length) report.warnings.push(`uploads are paused too (${push.length} file(s)) until the hub is re-seeded or the deletions are accepted`);
    push.length = 0;
    folders.length = 0;
    deletes.length = 0;
  }

  // 7. Conflicts that will wait for the agent after this sync.
  const nextPending = { ...pending };
  for (const [rel, copy] of parkedNow) {
    const r = remoteNow.get(rel);
    if (r) nextPending[rel] = { remoteSync: r.syncHash, copy };
  }

  return {
    ...report, vaultPath, remoteSpec: remote, layaDir, plan, preimage, remoteNow, cache, resolved,
    push, folders, agree, deletes, blocked, waiting, keptLocal, readonlyHeld, nextPending, cleanup,
    scope: { localOnly: scope.localOnly, ignored: scope.ignored, readonly: scope.readonly, onlyProjects: scope.onlyProjects, includeGlobal: scope.includeGlobal }
  };
  } catch (error) {
    cleanup();
    throw error;
  }
}

// ---------------------------------------------------------------- apply

/** Carry out a planned sync: pull into the Vault, then push and delete on the remote. */
export async function applySync(sp, { backend, now = new Date() } = {}) {
  const { vaultPath, remoteSpec: remote, layaDir, peer } = sp;
  const result = { pulled: 0, snapshot: null, pushed: [], folders: [], deleted: [], conflicts: [], failed: [] };
  if (sp.plan) {
    for (const [abs, before] of sp.preimage ?? []) {
      let current = null;
      try { current = fs.statSync(abs).isFile() ? hashFileSync(abs) : "dir"; } catch {}
      if (current !== before) {
        throw Object.assign(new Error(`the Vault changed while syncing (${path.relative(vaultPath, abs)}); nothing was written, run the sync again`), { code: "ECHANGED" });
      }
    }
    result.pulled = applyImport(sp.plan, { bundleName: `sync ${remote.name}`, now });
    result.snapshot = sp.plan.snapshot?.id ?? null;
  }
  const set = { ...sp.agree };
  const drop = [];
  const cache = { notes: { ...sp.cache.notes }, files: { ...sp.cache.files }, pending: sp.nextPending, lastSync: now.toISOString() };
  for (const [rel, r] of sp.remoteNow) {
    const entry = { lastTime: r.lastTime, fnsHash: r.fnsHash, syncHash: r.syncHash };
    if (r.kind === "note") { cache.notes[rel] = entry; delete cache.files[rel]; } else { cache.files[rel] = entry; delete cache.notes[rel]; }
  }
  for (const rel of Object.keys(cache.notes)) if (!sp.remoteNow.has(rel) && !sp.skippedRemote.includes(rel)) delete cache.notes[rel];
  for (const rel of Object.keys(cache.files)) if (!sp.remoteNow.has(rel) && !sp.skippedRemote.includes(rel)) delete cache.files[rel];

  try {
    for (const p of sp.push) {
      try {
        if (p.kind === "note") {
          const res = await backend.putNote(p.rel, p.data.toString("utf8"), p.baseHash);
          if (res.conflict) { result.conflicts.push(p.rel); continue; }
          cache.notes[p.rel] = { lastTime: res.lastTime, fnsHash: res.fnsHash, syncHash: p.hash };
        } else {
          const info = await backend.fileInfo(p.rel);
          if ((info?.fnsHash ?? null) !== p.remoteFns) { result.conflicts.push(p.rel); continue; }
          const res = await backend.putFile(p.rel, p.file ? { file: p.file } : p.data);
          cache.files[p.rel] = { lastTime: res.lastTime, fnsHash: res.fnsHash, syncHash: p.hash };
        }
        set[p.rel] = p.hash;
        result.pushed.push(p.rel);
      } catch (error) {
        result.failed.push({ rel: p.rel, error: error.message });
      }
    }
    for (const d of sp.folders ?? []) {
      try { await backend.createFolder(d); result.folders.push(d); } catch (error) { result.failed.push({ rel: `${d}/`, error: error.message }); }
    }
    for (const d of sp.deletes) {
      try {
        if (d.kind === "note") await backend.deleteNote(d.rel); else await backend.deleteFile(d.rel);
        drop.push(d.rel);
        delete cache.notes[d.rel];
        delete cache.files[d.rel];
        result.deleted.push(d.rel);
      } catch (error) {
        result.failed.push({ rel: d.rel, error: error.message });
      }
    }
  } finally {
    recordSynced(vaultPath, set, drop, { layaDir, peer });
    writeRemoteState(vaultPath, remote, cache, layaDir);
    sp.cleanup?.();
  }
  return result;
}

/** A plain summary of a planned sync (counts and short lists), for output and --json. */
export function summarize(sp) {
  const v = sp.plan?.vault;
  const list = (a) => a.map((x) => (typeof x === "string" ? x : x.rel ?? x.to ?? x));
  return {
    remote: sp.remote, vault: sp.vault, peer: sp.peer, direction: sp.direction, fetched: sp.fetched,
    pull: sp.plan ? {
      add: list(v.add), fastForward: list(v.fastForward), merged: list(v.merged), renamed: v.renamed,
      deletedThere: list(v.deletedThere), conflicts: v.conflicts.map((c) => ({ rel: c.rel, copy: c.copy })),
      deleteConflicts: list(v.deleteConflicts), dirs: v.dirs, conflictsDir: sp.plan.conflictsDir, writes: sp.plan.writes.length,
      removes: sp.plan.removes.length
    } : null,
    push: sp.push.map((p) => ({ rel: p.rel, op: p.op, kind: p.kind, union: Boolean(p.union) })),
    folders: sp.folders ?? [],
    delete: sp.deletes.map((d) => d.rel),
    blocked: sp.blocked,
    waiting: sp.waiting,
    foreignWriters: sp.foreignWriters ?? null,
    duplicateProjects: sp.duplicateProjects ?? [],
    keptLocal: sp.keptLocal,
    readonlyHeld: sp.readonlyHeld ?? [],
    resolved: Object.keys(sp.resolved),
    scope: sp.scope,
    warnings: [...sp.warnings, ...(sp.plan?.warnings ?? [])]
  };
}

export { CONFLICTS_DIR };
