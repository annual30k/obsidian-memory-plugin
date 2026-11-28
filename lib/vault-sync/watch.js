/**
 * `omem sync watch`: keep one Vault in step with the hub within seconds instead of every 10 minutes.
 *
 *   hub → here   one WebSocket session stays open; fns pushes every change another client makes
 *                (NoteSyncModify, FileSyncDelete ...), and a sync runs 2 s after the last one
 *   here → hub   the Vault folder is watched; a sync runs 10 s after the last local change (an ingest
 *                writes several files in a row)
 *   fallback     a full sync every 10 minutes, and one after every reconnect
 *
 * Each sync is the ordinary `omem sync --yes --auto` in a child process (same lock, status file and
 * hints as the background sync). This machine's own uploads come back as pushes too (fns v3.6.1 does
 * not say who wrote them): they cost one more sync, which finds nothing to do. File events are never dropped: one during a sync (which may
 * be the sync's own writes, or a real edit) gets one more sync afterwards, which finds nothing to do when
 * the events were its own.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deviceName } from "../vault-ingest.js";
import { CLIENT_TYPE, createFnsClient } from "./fns.js";

const SYNC_SCRIPT = fileURLToPath(new URL("../../scripts/sync-vault.mjs", import.meta.url));
const PUSH_ACTION = /^(?:Note|File|Folder)Sync(?:Modify|Delete|Rename|Update|Mtime|NeedPush)?$/u;

export const watchClientName = () => `${CLIENT_TYPE}@${deviceName()}`.slice(0, 64);

/** Vault-relative paths whose changes do not concern the hub. */
export function ignoredLocalPath(rel) {
  if (!rel) return true;
  const parts = String(rel).split(/[\\/]/u);
  if (parts.some((p) => p.startsWith("."))) return true;                 // .obsidian, .git, .DS_Store, .trash
  if (parts[0] === "00-System" && (parts[1] === "import-conflicts" || parts[1] === "template-backups")) return true;
  return /\.\d+\.tmp$|~$|\.swp$/u.test(parts.at(-1));
}

function defaultRunSync({ vaultPath, remote, env, log }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SYNC_SCRIPT, "--yes", "--auto", "--vault", vaultPath, "--remote", remote.name], { stdio: ["ignore", "ignore", "pipe"], env, windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-2000); });
    child.on("error", (error) => { log(`could not start a sync: ${error.message}`); resolve(1); });
    child.on("exit", (code) => {
      if (code && stderr.trim()) log(stderr.trim().split("\n").at(-1));
      resolve(code ?? 1);
    });
  });
}

/**
 * Start watching. Returns { stop() }. Injectable for tests: client (fns-shaped, with onPush/onClose),
 * runSync, watchFs, timers.
 */
export function runWatch({
  vaultPath, remote, token, env = process.env, log = () => {},
  client = null, runSync = null, watchFs = null,
  remoteDebounceMs = 2000, localDebounceMs = 10000, periodicMs = 10 * 60 * 1000,
  reconnectMinMs = 5000, reconnectMaxMs = 60000, now = () => Date.now()
}) {
  const me = watchClientName();
  const sync = runSync ?? ((why) => defaultRunSync({ vaultPath, remote, env, why, log }));
  let stopped = false;
  let running = false;
  let again = false;
  let timer = null;
  let reconnectDelay = reconnectMinMs;
  let reconnectTimer = null;
  let c = null;

  async function fire(why) {
    timer = null;
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    log(`sync (${why})`);
    const code = await sync(why);
    running = false;
    if (code !== 0) log(`sync ended with code ${code}; see omem sync status`);
    if (again && !stopped) { again = false; schedule("changes during the last sync", localDebounceMs); }
  }
  function schedule(why, delay) {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fire(why), delay);
  }

  function onPush({ action, msg }) {
    if (!PUSH_ACTION.test(action)) return;
    if (msg?.vault && msg.vault !== remote.vault) return;
    if (msg?.data?.clientName && msg.data.clientName === me) return;      // our own write coming back
    schedule(`hub changed: ${action}`, remoteDebounceMs);
  }

  function connect() {
    if (stopped) return;
    c = client ?? createFnsClient({ url: remote.url, token, vault: remote.vault, clientName: me });
    c.onPush(onPush);
    c.onClose(() => {
      if (stopped) return;
      log(`hub connection lost; reconnecting in ${Math.round(reconnectDelay / 1000)} s`);
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, reconnectMaxMs);
    });
    c.checkWs().then(() => {
      reconnectDelay = reconnectMinMs;
      log("connected to the hub; watching");
      schedule("connected", 0);                                              // catch up on what was missed
    }, (error) => {
      if (stopped) return;
      log(`cannot connect to the hub (${error.message}); retrying in ${Math.round(reconnectDelay / 1000)} s`);
      try { c.close(); } catch {}
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, reconnectMaxMs);
    });
  }

  const fsWatcher = (watchFs ?? ((dir, cb) => fs.watch(dir, { recursive: true }, cb)))(vaultPath, (event, filename) => {
    if (stopped) return;
    if (ignoredLocalPath(filename ? String(filename) : "")) return;
    if (running) { again = true; return; }                                   // looked at right after this sync
    schedule("Vault changed here", localDebounceMs);
  });
  const periodic = setInterval(() => schedule("periodic", 0), periodicMs);
  connect();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearInterval(periodic);
      try { fsWatcher?.close?.(); } catch {}
      try { c?.close(); } catch {}
    },
    get running() { return running; }
  };
}

// ---------------------------------------------------------------- run at login

const LABEL = "com.obsidian-memory.omem-sync-watch";

function xml(s) { return String(s).replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;"); }

/** Where each system keeps a per-user login service, and what it contains. */
export function serviceSpec({ platform = process.platform, home, vaultPath, remote, logFile, node = process.execPath }) {
  const args = [node, SYNC_SCRIPT, "watch", "--vault", vaultPath, "--remote", remote.name];
  // The target system's path rules, whatever system builds the spec.
  const p = platform === "win32" ? path.win32 : path.posix;
  if (platform === "darwin") {
    const file = p.join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`;
    return { kind: "launchd", file, body, label: LABEL };
  }
  if (platform === "linux") {
    const file = p.join(home, ".config", "systemd", "user", "omem-sync-watch.service");
    const q = (a) => `"${String(a).replace(/(["\\\\])/gu, "\\$1")}"`;
    const body = `[Unit]
Description=Obsidian Memory: keep the Vault in step with the memory hub
After=network-online.target

[Service]
ExecStart=${args.map(q).join(" ")}
Restart=always
RestartSec=30
StandardOutput=append:${logFile}
StandardError=append:${logFile}

[Install]
WantedBy=default.target
`;
    return { kind: "systemd", file, body, label: "omem-sync-watch.service" };
  }
  if (platform === "win32") {
    const command = args.map((a) => `"${a}"`).join(" ");
    return { kind: "schtasks", file: null, body: command, label: "ObsidianMemory-omem-sync-watch" };
  }
  return null;
}
