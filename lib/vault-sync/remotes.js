/**
 * Sync remotes this machine knows: ~/.laya/state/remotes/<name>.json (0600), never inside the Vault.
 * A remote is { name, kind: "fns", url, vault, addedAt, token? }. The token is written only by
 * `omem remote login` and is never printed; `describeRemote` is what output shows instead.
 */

import fs from "node:fs";
import path from "node:path";
import { layaHome } from "../memory-router/paths.js";
import { checkServerUrl } from "./fns.js";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

export function remotesDir({ layaDir = layaHome() } = {}) {
  return path.join(layaDir, "state", "remotes");
}

function fileOf(name, options) {
  if (!NAME.test(name ?? "")) throw new Error(`remote name must be letters, digits, '.', '_' or '-' (got ${JSON.stringify(name)})`);
  return path.join(remotesDir(options), `${name}.json`);
}

function writeSecret(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

export function listRemotes(options = {}) {
  let names;
  try { names = fs.readdirSync(remotesDir(options)); } catch { return []; }
  return names.filter((n) => n.endsWith(".json")).sort().map((n) => readRemote(n.slice(0, -5), options)).filter(Boolean);
}

export function readRemote(name, options = {}) {
  try { return JSON.parse(fs.readFileSync(fileOf(name, options), "utf8")); } catch { return null; }
}

export function addRemote(name, url, { vault = "memory", allowHttp = false, ...options } = {}) {
  const file = fileOf(name, options);
  if (fs.existsSync(file)) throw new Error(`remote ${name} already exists (omem remote remove ${name} first)`);
  if (!vault || /[/\\]/u.test(vault)) throw new Error(`invalid vault name: ${JSON.stringify(vault)}`);
  const remote = { name, kind: "fns", url: checkServerUrl(url, { allowHttp }), vault, allowHttp: Boolean(allowHttp), addedAt: new Date().toISOString() };
  writeSecret(file, remote);
  return remote;
}

export function setRemoteToken(name, token, options = {}) {
  const remote = readRemote(name, options);
  if (!remote) throw new Error(`no remote named ${name} (omem remote add ${name} <url>)`);
  const clean = String(token ?? "").trim();
  if (!clean || /\s/u.test(clean)) throw new Error("the token is empty or contains spaces");
  writeSecret(fileOf(name, options), { ...remote, token: clean, tokenSetAt: new Date().toISOString() });
}

/** Background sync from the hooks on (default) or off for this remote. */
export function setRemoteAuto(name, on, options = {}) {
  const remote = readRemote(name, options);
  if (!remote) throw new Error(`no remote named ${name}`);
  writeSecret(fileOf(name, options), { ...remote, auto: Boolean(on) });
}

export function removeRemote(name, options = {}) {
  const file = fileOf(name, options);
  if (!fs.existsSync(file)) return false;
  fs.rmSync(file);
  return true;
}

/** The one remote to use: the named one, or the only one there is. */
export function pickRemote(name, options = {}) {
  if (name) {
    const r = readRemote(name, options);
    if (!r) throw new Error(`no remote named ${name}`);
    return r;
  }
  const all = listRemotes(options);
  if (!all.length) throw new Error("no sync remote configured (omem remote add <name> <url>, then omem remote login <name>)");
  if (all.length > 1) throw new Error(`several remotes configured (${all.map((r) => r.name).join(", ")}); pass --remote <name>`);
  return all[0];
}

/** What output may show about a remote: never the token. */
export function describeRemote(r) {
  return { name: r.name, kind: r.kind, url: r.url, vault: r.vault, loggedIn: Boolean(r.token), auto: r.auto !== false, addedAt: r.addedAt, tokenSetAt: r.tokenSetAt ?? null };
}

/** The sync-record peer name for a remote: what the three-way merge calls the other side. */
export function peerOf(remote) {
  const host = (() => { try { return new URL(remote.url).host; } catch { return remote.url; } })();
  return `fns:${host}/${remote.vault}`;
}
