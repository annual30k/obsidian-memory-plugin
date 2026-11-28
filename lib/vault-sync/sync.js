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
import path from "node:path";
import { layaHome } from "../memory-router/paths.js";
import { BUNDLE_FORMAT, MACHINE_LOCAL_DIRS, TEXT_EXT, collectVaultFiles, scanSecrets } from "../vault-transfer/export.js";
import { CONFLICTS_DIR, applyImport, mergeLines, mergeLog, mergeProjects, planImport } from "../vault-transfer/import.js";
import { filterLayaLabels } from "../vault-transfer/laya-filter.js";
import { readSynced, recordSynced, syncHash, syncStatePath } from "../vault-transfer/sync-base.js";
import { sha256 } from "../vault-transfer/archive.js";
import { INDEX_PATH, LEDGER_REL } from "../vault-transfer/reconcile.js";
import { PROJECTS_FILE, filterProjectsYaml, localOnlyProjects, parseProjectsYaml } from "../vault-transfer/projects.js";
import { backfillRemotesText } from "../vault-transfer/project-ops.js";
import { peerOf } from "./remotes.js";

export const PROJECTS_REL = PROJECTS_FILE.split(path.sep).join("/");
/** Laya label files travel beside the Vault, outside it: one shared, line-merged copy per file name. */
export const LAYA_REMOTE_DIR = ".omem/laya";
const LAYA_LABEL_FILE = /^labels[^/]*\.jsonl$/u;
const MASS_DELETE_MIN = 20;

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

/** One sync per Vault at a time on this machine. Returns a release function. */
export function lockSync(vaultPath, remote, { layaDir = layaHome() } = {}) {
  const file = stateFile(vaultPath, remote, "lock", layaDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const take = () => { const fd = fs.openSync(file, "wx", 0o600); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); };
  try {
    take();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(fs.readFileSync(file, "utf8"));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; }
    if (alive && pid !== process.pid) throw Object.assign(new Error(`another omem sync (pid ${pid}) is running for this Vault`), { code: "ELOCKED" });
    fs.rmSync(file, { force: true });
    take();
  }
  return () => fs.rmSync(file, { force: true });
}

// ---------------------------------------------------------------- scope

export function syncScope(vaultPath, { onlyProjects = null, withGlobal = undefined } = {}) {
  let registry = "";
  try { registry = fs.readFileSync(path.join(vaultPath, PROJECTS_FILE), "utf8"); } catch {}
  const localOnly = new Set(localOnlyProjects(parseProjectsYaml(registry)));
  const only = Array.isArray(onlyProjects) && onlyProjects.length ? [...new Set(onlyProjects)] : null;
  const includeGlobal = withGlobal ?? !only;
  const inScope = (rel) => {
    const parts = rel.split("/");
    if (!parts[0] || parts[0].startsWith(".")) return false;
    if (parts.some((p) => p === ".." || p === ".")) return false;
    if (parts[0] === "00-System" && MACHINE_LOCAL_DIRS.has(parts[1])) return false;
    if (parts[0] === "10-Global") return includeGlobal;
    if (parts[0] === "20-Projects") {
      if (!parts[1] || localOnly.has(parts[1])) return false;
      return !only || only.includes(parts[1]);
    }
    return !only || rel === PROJECTS_REL || rel === LEDGER_REL;
  };
  return { inScope, localOnly: [...localOnly], onlyProjects: only, includeGlobal };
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
  allowMassDelete = false, withLaya = true, layaDir = layaHome(), now = new Date()
}) {
  if (!path.isAbsolute(vaultPath ?? "")) throw new Error("the Vault path must be absolute");
  const peer = peerOf(remote);
  const scope = syncScope(vaultPath, { onlyProjects, withGlobal });
  const cache = readRemoteState(vaultPath, remote, { layaDir });
  const record0 = readSynced(vaultPath, { layaDir, peer });
  const localAbs = (rel) => path.join(vaultPath, ...rel.split("/"));
  const readLocal = (rel) => { try { return fs.readFileSync(localAbs(rel)); } catch { return null; } };
  const report = { peer, remote: remote.name, vault: remote.vault, direction, warnings: [], skippedRemote: [] };

  // 1. The remote now. Content is fetched only for what changed since last time, or where this side
  //    no longer holds the version last seen (needed for the three-way comparison).
  const remoteNow = new Map();
  const fetched = { notes: 0, files: 0 };
  const remoteLaya = new Map();
  for (const n of await backend.listNotes()) {
    if (n.path.startsWith(`${LAYA_REMOTE_DIR}/`)) {
      const name = n.path.slice(LAYA_REMOTE_DIR.length + 1);
      if (withLaya && LAYA_LABEL_FILE.test(name)) remoteLaya.set(name, n);
      report.skippedRemote.push(n.path);
      continue;
    }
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
  for (const f of await backend.listFiles()) {
    if (!scope.inScope(f.path)) { report.skippedRemote.push(f.path); continue; }
    if (remoteNow.has(f.path)) { report.warnings.push(`${f.path} exists on the server both as a note and as a file; the note is used`); continue; }
    const seen = cache.files[f.path];
    if (seen && seen.lastTime === f.lastTime && seen.fnsHash === f.fnsHash) {
      const mine = readLocal(f.path);
      if (mine && hashOf(f.path, mine) === seen.syncHash) {
        remoteNow.set(f.path, { kind: "file", data: mine, syncHash: seen.syncHash, fnsHash: f.fnsHash, lastTime: f.lastTime });
        continue;
      }
    }
    const data = await backend.getFile(f.path);
    fetched.files++;
    remoteNow.set(f.path, { kind: "file", data, syncHash: hashOf(f.path, data), fnsHash: f.fnsHash, lastTime: f.lastTime });
  }
  report.fetched = fetched;
  const remoteFolders = new Set((backend.listFolders ? await backend.listFolders() : []).filter((d) => scope.inScope(d)));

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
    for (const [rel, r] of remoteNow) entries.push({ path: `vault/${rel}`, size: r.data.length, sha256: sha256(r.data), data: r.data });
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
      onlyProjects: scope.onlyProjects, base, now
    });
  }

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
  const record = { ...(base ?? record0), ...(plan?.sync.set ?? {}) };
  for (const rel of plan?.sync.drop ?? []) delete record[rel];

  const localRels = new Set();
  const { files: onDisk, dirs: localDirs } = collectVaultFiles(vaultPath, { exclude: scope.localOnly, withGlobal: scope.includeGlobal, projects: scope.onlyProjects });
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
  const parkedNow = new Map();
  for (const c of plan?.vault.conflicts ?? []) parkedNow.set(c.rel, c.copy);
  for (const c of plan?.vault.alreadyParked ?? []) parkedNow.set(c.rel, c.copy);
  const indexMerged = new Set((plan?.ingest.indexLines ?? []).map((x) => x.rel));
  const deleteConflicts = new Set((plan?.vault.deleteConflicts ?? []).map((d) => d.rel));
  if (direction !== "pull") {
    for (const rel of [...localRels].sort()) {
      let data = afterPull(rel);
      if (data === null) continue;
      if (rel === PROJECTS_REL) data = Buffer.from(outgoingProjects(data.toString("utf8"), scope.localOnly), "utf8");
      const r = remoteNow.get(rel) ?? null;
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
    .filter((d) => scope.inScope(d) && !remoteFolders.has(d))
    .sort((x, y) => x.split("/").length - y.split("/").length || (x < y ? -1 : 1));

  // 6. Deleted here since the last agreed version, still unchanged on the remote: recycled there.
  const deletes = [];
  if (direction !== "pull") {
    for (const [rel, r] of remoteNow) {
      if (localRels.has(rel) || afterPull(rel) !== null) continue;
      if (record[rel] === r.syncHash) deletes.push({ rel, kind: r.kind });
    }
    const inScopeRemote = remoteNow.size;
    if (!allowMassDelete && deletes.length >= MASS_DELETE_MIN && deletes.length > inScopeRemote / 2) {
      report.warnings.push(`${deletes.length} of ${inScopeRemote} remote files would be deleted; nothing is deleted (if that is really intended, run again with --allow-mass-delete)`);
      deletes.length = 0;
    }
  }

  // Laya labels: the union of every machine's rows. Rows of projects that stay here never go up.
  const laya = { pull: [], push: [] };
  if (withLaya) {
    const names = new Set([...remoteLaya.keys()]);
    try { for (const n of fs.readdirSync(layaDir)) if (LAYA_LABEL_FILE.test(n)) names.add(n); } catch {}
    for (const name of [...names].sort()) {
      const localAbs2 = path.join(layaDir, name);
      let local = "";
      try { local = fs.readFileSync(localAbs2, "utf8"); } catch {}
      const r = remoteLaya.get(name);
      const remoteText = r ? (await backend.getNote(`${LAYA_REMOTE_DIR}/${name}`)) : null;
      if (remoteText && direction !== "push") {
        const m = mergeLines(local, remoteText.content);
        if (m.added) laya.pull.push({ name, abs: localAbs2, text: m.text, added: m.added });
      }
      if (direction !== "pull") {
        const mine = filterLayaLabels(local, { excludeProjects: new Set(scope.localOnly) }).text;
        if (!mine.trim()) continue;
        const u = mergeLines(remoteText?.content ?? "", mine);
        if (u.added) laya.push.push({ name, rel: `${LAYA_REMOTE_DIR}/${name}`, text: u.text, added: u.added, baseHash: remoteText?.fnsHash ?? "" });
      }
    }
  }

  // 7. Conflicts that will wait for the agent after this sync.
  const nextPending = { ...pending };
  for (const [rel, copy] of parkedNow) {
    const r = remoteNow.get(rel);
    if (r) nextPending[rel] = { remoteSync: r.syncHash, copy };
  }

  return {
    ...report, vaultPath, remoteSpec: remote, layaDir, plan, remoteNow, cache, resolved,
    push, folders, laya, agree, deletes, blocked, waiting, keptLocal, nextPending,
    scope: { localOnly: scope.localOnly, onlyProjects: scope.onlyProjects, includeGlobal: scope.includeGlobal }
  };
}

// ---------------------------------------------------------------- apply

/** Carry out a planned sync: pull into the Vault, then push and delete on the remote. */
export async function applySync(sp, { backend, now = new Date() } = {}) {
  const { vaultPath, remoteSpec: remote, layaDir, peer } = sp;
  const result = { pulled: 0, snapshot: null, pushed: [], folders: [], deleted: [], conflicts: [], failed: [], laya: { pulled: [], pushed: [] } };
  if (sp.plan) {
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
          const res = await backend.putFile(p.rel, p.data);
          cache.files[p.rel] = { lastTime: res.lastTime, fnsHash: res.fnsHash, syncHash: p.hash };
        }
        set[p.rel] = p.hash;
        result.pushed.push(p.rel);
      } catch (error) {
        result.failed.push({ rel: p.rel, error: error.message });
      }
    }
    for (const l of sp.laya?.pull ?? []) {
      try {
        fs.mkdirSync(path.dirname(l.abs), { recursive: true, mode: 0o700 });
        const tmp = `${l.abs}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, l.text, { mode: 0o600 });
        fs.renameSync(tmp, l.abs);
        result.laya.pulled.push(l.name);
      } catch (error) { result.failed.push({ rel: `laya/${l.name}`, error: error.message }); }
    }
    for (const l of sp.laya?.push ?? []) {
      try {
        const res = await backend.putNote(l.rel, l.text, l.baseHash);
        if (res.conflict) result.conflicts.push(l.rel); else result.laya.pushed.push(l.name);
      } catch (error) { result.failed.push({ rel: l.rel, error: error.message }); }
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
    laya: { pull: (sp.laya?.pull ?? []).map((l) => ({ name: l.name, added: l.added })), push: (sp.laya?.push ?? []).map((l) => ({ name: l.name, added: l.added })) },
    delete: sp.deletes.map((d) => d.rel),
    blocked: sp.blocked,
    waiting: sp.waiting,
    keptLocal: sp.keptLocal,
    resolved: Object.keys(sp.resolved),
    scope: sp.scope,
    warnings: [...sp.warnings, ...(sp.plan?.warnings ?? [])]
  };
}

export { CONFLICTS_DIR };
