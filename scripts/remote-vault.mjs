#!/usr/bin/env node
/**
 * `omem remote`: the sync remotes this machine knows (a self-hosted fast-note-sync-service vault).
 *
 *   omem remote list
 *   omem remote add <name> <url> [--vault memory] [--allow-http]
 *   omem remote login <name> [--token-file <file>]     (token: OMEM_SYNC_TOKEN, the file, or a hidden prompt)
 *   omem remote status [<name>] [--json]
 *   omem remote remove <name>
 *
 * Configuration and token live in ~/.laya/state/remotes/<name>.json (0600), never in the Vault, and the
 * token is never printed. Create the vault and a token for it in the fns web interface first; the token
 * should allow protocols rest,ws and functions note_rw,file_rw, and be limited to that one vault.
 */
import fs from "node:fs";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { addRemote, describeRemote, listRemotes, pickRemote, readRemote, removeRemote, setRemoteToken } from "../lib/vault-sync/remotes.js";
import { createFnsClient } from "../lib/vault-sync/fns.js";
import { promptHidden } from "../lib/vault-transfer/passphrase.js";
import { exitAfterFlush } from "../lib/exit-after-flush.js";

const USAGE = `Usage:
  omem remote list
  omem remote add <name> <url> [--vault <name>] [--allow-http]
  omem remote login <name> [--token-file <file>]
  omem remote status [<name>] [--json]
  omem remote remove <name>

Create the vault and an API token in the fast-note-sync-service web interface first. The token should
allow protocols rest,ws and functions note_rw,file_rw, limited to that vault. It is read from
OMEM_SYNC_TOKEN, --token-file, or a hidden prompt, stored in ~/.laya/state/remotes/ (0600) and never shown.
`;

export function parseArgs(argv = []) {
  const opts = { command: null, args: [], vault: "memory", allowHttp: false, tokenFile: null, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--vault" && argv[i + 1]) opts.vault = argv[++i];
    else if (a === "--allow-http") opts.allowHttp = true;
    else if (a === "--token-file" && argv[i + 1]) opts.tokenFile = argv[++i];
    else if (a === "--json") opts.json = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else if (!opts.command) opts.command = a;
    else opts.args.push(a);
  }
  return opts;
}

/** Talks to the remote: version, the vault (REST, note read) and a WebSocket login (ws scope). */
export async function checkRemote(remote, { client = null } = {}) {
  const out = { name: remote.name, url: remote.url, vault: remote.vault, reachable: false, version: null, loggedIn: Boolean(remote.token), vaultFound: null, ws: null, problems: [] };
  if (!remote.token) { out.problems.push(`not logged in (omem remote login ${remote.name})`); return out; }
  const c = client ?? createFnsClient({ url: remote.url, token: remote.token, vault: remote.vault, timeoutMs: 15000 });
  try {
    out.version = await c.version();
    out.reachable = true;
    const vaults = await c.listVaults();
    out.vaultFound = vaults.includes(remote.vault);
    if (!out.vaultFound) out.problems.push(`vault "${remote.vault}" is not visible to this token (create it in the fns web interface, or check the token's vault restriction)`);
    try { await c.checkWs(); out.ws = true; } catch (error) { out.ws = false; out.problems.push(`WebSocket login failed: ${error.message} (the token needs protocol ws)`); }
  } catch (error) {
    out.problems.push(error.message);
  } finally {
    c.close();
  }
  return out;
}

async function readToken(opts, env, deps) {
  if (opts.tokenFile) return fs.readFileSync(path.resolve(opts.tokenFile), "utf8").trim();
  if (env.OMEM_SYNC_TOKEN?.trim()) return env.OMEM_SYNC_TOKEN.trim();
  if (!deps.prompt && !process.stdin.isTTY) throw new Error("no token given: set OMEM_SYNC_TOKEN or pass --token-file <file>");
  return (deps.prompt ?? promptHidden)("API token (input hidden): ");
}

export async function main(argv = process.argv.slice(2), out = process.stdout, err = process.stderr, deps = {}) {
  let opts;
  try { opts = parseArgs(argv); } catch (error) { err.write(`Error: ${error.message}\n${USAGE}`); return 1; }
  if (opts.help || !opts.command) { (opts.help ? out : err).write(USAGE); return opts.help ? 0 : 1; }
  const env = deps.env ?? process.env;
  const where = deps.layaDir ? { layaDir: deps.layaDir } : {};
  try {
    if (opts.command === "list") {
      const all = listRemotes(where).map(describeRemote);
      if (opts.json) { out.write(JSON.stringify(all, null, 2) + "\n"); return 0; }
      if (!all.length) { out.write("No sync remote yet (omem remote add <name> <url>).\n"); return 0; }
      for (const r of all) out.write(`${r.name}\t${r.url}\tvault ${r.vault}\t${r.loggedIn ? "logged in" : "not logged in"}\n`);
      return 0;
    }
    if (opts.command === "add") {
      const [name, url] = opts.args;
      if (!name || !url) { err.write(USAGE); return 1; }
      const r = addRemote(name, url, { vault: opts.vault, allowHttp: opts.allowHttp, ...where });
      out.write(`Added remote ${r.name}: ${r.url}, vault ${r.vault}.\nNext: omem remote login ${r.name}\n`);
      return 0;
    }
    if (opts.command === "login") {
      const [name] = opts.args;
      if (!name || !readRemote(name, where)) { err.write(name ? `Error: no remote named ${name}\n` : USAGE); return 1; }
      const token = await readToken(opts, env, deps);
      setRemoteToken(name, token, where);
      const check = await checkRemote(readRemote(name, where), { client: deps.client ?? null });
      if (check.problems.length) {
        out.write(`Token saved for ${name}, but the check found problems:\n${check.problems.map((p) => `  - ${p}`).join("\n")}\n`);
        return 1;
      }
      out.write(`Logged in to ${name} (fns ${check.version}, vault ${check.vault}, REST and WebSocket OK). Token stored in ~/.laya/state/remotes/ (0600).\n`);
      return 0;
    }
    if (opts.command === "status") {
      const remotes = opts.args[0] ? [pickRemote(opts.args[0], where)] : listRemotes(where);
      if (!remotes.length) { out.write("No sync remote yet (omem remote add <name> <url>).\n"); return 0; }
      const results = [];
      for (const r of remotes) results.push(await checkRemote(r, { client: deps.client ?? null }));
      if (opts.json) { out.write(JSON.stringify(results, null, 2) + "\n"); return results.every((r) => !r.problems.length) ? 0 : 1; }
      for (const r of results) {
        out.write(`${r.name}: ${r.url} vault ${r.vault}\n`);
        out.write(r.problems.length ? r.problems.map((p) => `  - ${p}\n`).join("") : `  OK (fns ${r.version}, REST and WebSocket)\n`);
      }
      return results.every((r) => !r.problems.length) ? 0 : 1;
    }
    if (opts.command === "remove") {
      const [name] = opts.args;
      if (!name) { err.write(USAGE); return 1; }
      out.write(removeRemote(name, where) ? `Removed remote ${name} (its token is deleted here; the server and the Vault are unchanged).\n` : `No remote named ${name}.\n`);
      return 0;
    }
    err.write(`Unknown remote command: ${opts.command}\n${USAGE}`);
    return 1;
  } catch (error) {
    err.write(`Error: ${error.message}\n`);
    return 1;
  }
}

const isEntrypoint = process.argv[1] && (() => {
  try { return realpathSync(path.resolve(process.argv[1])) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntrypoint) main().then((code) => exitAfterFlush(code));
