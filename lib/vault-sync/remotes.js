/**
 * Sync remotes this machine knows: ~/.laya/state/remotes/<name>.json (0600), never inside the Vault.
 * A remote is { name, kind: "fns", url, vault, addedAt, tokenStore, token? | tokenDpapi? }. The token
 * goes to the OS credential store when there is one (secrets.js), else into this 0600 file; it is
 * written only by `omem remote login` and never printed; `describeRemote` is what output shows instead.
 */

import fs from "node:fs";
import path from "node:path";
import { layaHome } from "../memory-router/paths.js";
import { checkServerUrl } from "./fns.js";
import { plausibleToken, secretStore } from "./secrets.js";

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

/**
 * Keep a remote's token: in the OS credential store when this machine has one (secrets.js), else in
 * the remote's 0600 file. Returns { kind, label, fellBack } (fellBack: why the OS store was not used).
 */
export function setRemoteToken(name, token, { store = null, ...options } = {}) {
  const remote = readRemote(name, options);
  if (!remote) throw new Error(`no remote named ${name} (omem remote add ${name} <url>)`);
  const clean = String(token ?? "").trim();
  if (!clean || /\s/u.test(clean)) throw new Error("the token is empty or contains spaces");
  if (!plausibleToken(clean)) throw new Error("that does not look like an fns API token (copy it again from the fns web interface)");
  const s = store ?? secretStore();
  let fields = null;
  let used = s;
  let fellBack = null;
  if (s.kind !== "file") {
    try {
      if (!s.available()) fellBack = `${s.label} is not available here`;
      else fields = s.save(name, clean);
    } catch (error) { fellBack = error.message; }
  }
  if (!fields) { used = secretStore({ env: { OMEM_SYNC_TOKEN_STORE: "file" } }); fields = used.save(name, clean); }
  const { token: _old, tokenDpapi: _blob, tokenStore: _kind, ...rest } = remote;
  writeSecret(fileOf(name, options), { ...rest, ...fields, tokenSetAt: new Date().toISOString() });
  return { kind: used.kind, label: used.label, fellBack };
}

/** Whether a remote has a token somewhere (without reading the credential store). */
export function hasToken(r) {
  return Boolean(r && (r.token || (r.tokenStore && r.tokenStore !== "file")));
}

/** The token itself, from wherever setRemoteToken put it; null when it cannot be read. */
export function resolveToken(r, { store = null } = {}) {
  if (!r) return null;
  if (!r.tokenStore || r.tokenStore === "file") return r.token ?? null;
  const s = store ?? secretStore({ env: {} });
  if (s.kind !== r.tokenStore) return null;
  try { return s.load(r); } catch { return null; }
}

/** Background sync from the hooks on (default) or off for this remote. */
export function setRemoteAuto(name, on, options = {}) {
  const remote = readRemote(name, options);
  if (!remote) throw new Error(`no remote named ${name}`);
  writeSecret(fileOf(name, options), { ...remote, auto: Boolean(on) });
}

/**
 * This machine's per-project sync choice for a remote: mode "ignore" (neither pulled nor pushed),
 * "readonly" (pulled, never pushed) or "include" (back to normal). Ids are project ids or "global".
 * Kept in the remote's file on this machine only. Returns the lists after the change.
 */
export function setRemoteProjects(name, ids, mode, options = {}) {
  const remote = readRemote(name, options);
  if (!remote) throw new Error(`no remote named ${name}`);
  if (!["ignore", "readonly", "include"].includes(mode)) throw new Error(`unknown mode ${mode}`);
  const bad = ids.filter((id) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id));
  if (bad.length) throw new Error(`not a project id: ${bad.join(", ")}`);
  const ignore = new Set(remote.projects?.ignore ?? []);
  const readonly = new Set(remote.projects?.readonly ?? []);
  for (const id of ids) {
    ignore.delete(id);
    readonly.delete(id);
    if (mode === "ignore") ignore.add(id);
    if (mode === "readonly") readonly.add(id);
  }
  const projects = { ignore: [...ignore].sort(), readonly: [...readonly].sort() };
  writeSecret(fileOf(name, options), { ...remote, projects });
  return projects;
}

export function removeRemote(name, { store = null, ...options } = {}) {
  const file = fileOf(name, options);
  if (!fs.existsSync(file)) return false;
  const r = readRemote(name, options);
  if (r?.tokenStore && r.tokenStore !== "file") {
    const s = store ?? secretStore({ env: {} });
    if (s.kind === r.tokenStore) { try { s.remove(r); } catch {} }
  }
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
  return { name: r.name, kind: r.kind, url: r.url, vault: r.vault, loggedIn: hasToken(r), tokenStore: hasToken(r) ? (r.tokenStore ?? "file") : null, auto: r.auto !== false, ignore: r.projects?.ignore ?? [], readonly: r.projects?.readonly ?? [], addedAt: r.addedAt, tokenSetAt: r.tokenSetAt ?? null };
}

/** The sync-record peer name for a remote: what the three-way merge calls the other side. */
export function peerOf(remote) {
  const host = (() => { try { return new URL(remote.url).host; } catch { return remote.url; } })();
  return `fns:${host}/${remote.vault}`;
}
