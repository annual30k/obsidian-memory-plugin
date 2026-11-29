/**
 * Background sync, started from the per-turn hooks of every host (turn-context.js) and after
 * `omem ingest complete`: at most one `omem sync --yes --auto` every few minutes, detached, never
 * blocking a turn. Each applied sync leaves a status file; what needs the user (notes waiting for a
 * merge, files held back for credential-looking lines, a failed run) is told once, in the next hint.
 *
 * Off when no remote is logged in, when the remote's `auto` is false (`omem remote auto <name> off`), or
 * with OBSIDIAN_MEMORY_SYNC=off. OBSIDIAN_MEMORY_SYNC_INTERVAL_MIN changes the interval (default 10).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as spawnProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { layaHome } from "../memory-router/paths.js";
import { syncStatePath } from "../vault-transfer/sync-base.js";
import { hasToken, listRemotes } from "./remotes.js";

const SYNC_SCRIPT = fileURLToPath(new URL("../../scripts/sync-vault.mjs", import.meta.url));
const DEFAULT_INTERVAL_MIN = 10;
const RUN_STALE_MS = 15 * 60 * 1000;

function sideFile(vaultPath, remote, suffix, layaDir) {
  const record = syncStatePath(vaultPath, { layaDir });
  return path.join(path.dirname(record), `${path.basename(record, ".json")}.${suffix}-${remote.name}.json`);
}

function readJson(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } }
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const off = (v) => typeof v === "string" && ["0", "off", "false", "no"].includes(v.trim().toLowerCase());

export function autoSyncDisabled(env = process.env) {
  return off(env.OBSIDIAN_MEMORY_SYNC) || off(process.env.OBSIDIAN_MEMORY_SYNC);
}

/** The remote background sync uses: the only logged-in remote whose `auto` is not false. */
export function autoRemote({ layaDir = layaHome() } = {}) {
  const ready = listRemotes({ layaDir }).filter(hasToken);
  if (ready.length !== 1) return null;
  return ready[0].auto === false ? null : ready[0];
}

/**
 * Start a background sync when one is due. `force` skips the interval (after an ingest), never the
 * running check. Cheap when nothing is due (a directory listing and a stat); never throws.
 * Returns "started", or why not.
 */
export function maybeAutoSync({ vaultPath, env = process.env, now = Date.now(), force = false, layaDir = layaHome(), spawn = null } = {}) {
  try {
    if (!vaultPath || !path.isAbsolute(vaultPath)) return "no-vault";
    if (autoSyncDisabled(env)) return "disabled";
    const remote = autoRemote({ layaDir });
    if (!remote) return "no-remote";
    const marker = sideFile(vaultPath, remote, "auto", layaDir);
    const last = readJson(marker);
    const minutes = Number(env.OBSIDIAN_MEMORY_SYNC_INTERVAL_MIN);
    const intervalMs = (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_INTERVAL_MIN) * 60 * 1000;
    if (last?.startedAt && now - last.startedAt < RUN_STALE_MS && !last.finishedAt) return "running";
    if (!force && last?.startedAt && now - last.startedAt < intervalMs) return "recent";
    writeJson(marker, { startedAt: now });
    const args = [SYNC_SCRIPT, "--yes", "--auto", "--vault", vaultPath, "--remote", remote.name];
    (spawn ?? defaultSpawn)(process.execPath, args, { ...env, ...(layaDir !== layaHome() ? { OBSIDIAN_MEMORY_LAYA_DIR: layaDir } : {}) });
    return "started";
  } catch {
    return "error";
  }
}

function defaultSpawn(command, args, env) {
  // cwd outside the plugin: on Windows a running process pins its working directory against updates.
  const child = spawnProcess(command, args, { detached: true, stdio: "ignore", env, windowsHide: true, cwd: os.homedir() });
  child.on("error", () => {});
  child.unref();
}

/** Called by `omem sync --auto` when it ends, so the next one is timed from now. */
export function markAutoFinished(vaultPath, remote, { layaDir = layaHome(), now = Date.now() } = {}) {
  try {
    const marker = sideFile(vaultPath, remote, "auto", layaDir);
    writeJson(marker, { ...(readJson(marker) ?? { startedAt: now }), finishedAt: now });
  } catch {}
}

/**
 * Record the outcome of an applied sync: { at, ok, auto, waiting, blocked, failed, raced, error }.
 * Paths only (Vault-relative), never content.
 */
export function writeSyncStatus(vaultPath, remote, status, { layaDir = layaHome() } = {}) {
  try {
    const file = sideFile(vaultPath, remote, "status", layaDir);
    const prev = readJson(file);
    const body = {
      at: status.at ?? new Date().toISOString(), ok: !status.error && !(status.failed?.length),
      auto: Boolean(status.auto), waiting: status.waiting ?? [], blocked: status.blocked ?? [],
      failed: status.failed ?? [], raced: status.raced ?? [], error: status.error ?? null,
      pushed: status.pushed ?? 0, pulled: status.pulled ?? 0,
      foreign: status.foreign ? { count: status.foreign.count, clients: status.foreign.clients } : null,
      duplicates: Array.isArray(status.duplicates) ? status.duplicates.slice(0, 10) : []
    };
    body.notifiedKey = prev?.notifiedKey ?? null;
    writeJson(file, body);
  } catch {}
}

export function readSyncStatus(vaultPath, { layaDir = layaHome(), remote: name = null } = {}) {
  const remote = listRemotes({ layaDir }).find((r) => (name ? r.name === name : hasToken(r)));
  if (!remote) return null;
  return { remote: remote.name, ...(readJson(sideFile(vaultPath, remote, "status", layaDir)) ?? {}) };
}

/**
 * What the user should hear about the last sync, once per distinct situation:
 * { waiting: [rel], blocked: [rel], failed: n, error } or null.
 */
export function takeSyncNotice({ vaultPath, layaDir = layaHome() } = {}) {
  try {
    if (!vaultPath) return null;
    const remote = listRemotes({ layaDir }).find(hasToken);
    if (!remote) return null;
    const file = sideFile(vaultPath, remote, "status", layaDir);
    const s = readJson(file);
    if (!s) return null;
    const waiting = (s.waiting ?? []).map((w) => (typeof w === "string" ? w : w?.rel)).filter(Boolean);
    const blocked = (s.blocked ?? []).map((b) => (typeof b === "string" ? b : b?.rel)).filter(Boolean);
    const failed = (s.failed ?? []).length + (s.raced ?? []).length;
    const foreign = s.foreign?.count ? { count: s.foreign.count, clients: (s.foreign.clients ?? []).filter((c) => /^[A-Za-z0-9 ._-]{1,40}$/u.test(c)).slice(0, 3) } : null;
    const idOk = (id) => typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/u.test(id);
    const duplicates = (s.duplicates ?? []).filter((p) => Array.isArray(p) && p.length === 2 && p.every(idOk)).slice(0, 3);
    if (!waiting.length && !blocked.length && !failed && !s.error && !foreign && !duplicates.length) return null;
    const key = crypto.createHash("sha256").update(JSON.stringify([waiting, blocked, failed, s.error, foreign?.clients ?? null, duplicates])).digest("hex").slice(0, 16);
    if (s.notifiedKey === key) return null;
    writeJson(file, { ...s, notifiedKey: key });
    return { remote: remote.name, waiting, blocked, failed, error: s.error ? String(s.error).slice(0, 200) : null, foreign, duplicates };
  } catch {
    return null;
  }
}
