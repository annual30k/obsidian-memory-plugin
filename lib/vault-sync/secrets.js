/**
 * Where a sync remote's token is kept: the operating system's credential store when there is one,
 * otherwise the remote's 0600 file (~/.laya/state/remotes/<name>.json).
 *
 *   macOS     the login Keychain, through /usr/bin/security
 *   Linux     the desktop keyring (Secret Service: GNOME Keyring, KWallet ...), through secret-tool
 *   Windows   DPAPI, through PowerShell's ConvertFrom-SecureString: an encrypted blob only the same
 *             Windows user on the same machine can decrypt (the protection behind Credential Manager)
 *
 * The token is always handed to those tools on stdin, never on a command line (where `ps` would show it).
 * OMEM_SYNC_TOKEN_STORE=file forces the plain 0600 file. No npm dependency.
 */

import { spawnSync } from "node:child_process";

export const SERVICE = "obsidian-memory.omem-sync";
const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]+$/u;
/** A tool's complaint, with the token taken out (some tools echo the command they were given). */
const scrub = (text, token) => String(text ?? "").split(token).join("<token>").trim().slice(0, 300);

function defaultRun(command, args, { input = null, timeoutMs = 15000 } = {}) {
  const r = spawnSync(command, args, { input: input ?? undefined, encoding: "utf8", timeout: timeoutMs, windowsHide: true });
  return { ok: !r.error && r.status === 0, status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", missing: r.error?.code === "ENOENT" };
}

const PS_PROTECT = "$t=[Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString $t -AsPlainText -Force | ConvertFrom-SecureString";
const PS_UNPROTECT = "$b=[Console]::In.ReadToEnd().Trim(); $s=ConvertTo-SecureString $b; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))";

/**
 * The credential store of this machine: { kind, label, available(), save(name, token) -> fields to keep
 * in the remote's file, load(remote) -> token | null, remove(remote) }.
 */
export function secretStore({ platform = process.platform, env = process.env, run = defaultRun } = {}) {
  const forced = String(env.OMEM_SYNC_TOKEN_STORE ?? "").trim().toLowerCase();
  if (forced === "file") return fileStore();

  if (platform === "darwin") {
    return {
      kind: "keychain", label: "the macOS Keychain",
      available: () => !run("/usr/bin/security", ["help"]).missing,
      save(name, token) {
        // `security -i` reads the command from stdin, so the token is not on any command line.
        const cmd = `add-generic-password -U -a "${name}" -s "${SERVICE}" -l "Obsidian Memory sync (${name})" -w "${token}"\n`;
        const r = run("/usr/bin/security", ["-i"], { input: cmd });
        if (!r.ok || /error|fail/iu.test(r.stderr)) throw new Error(`the Keychain refused the token (${scrub(r.stderr, token) || `exit ${r.status}`})`);
        return { tokenStore: "keychain" };
      },
      load(remote) {
        const r = run("/usr/bin/security", ["find-generic-password", "-a", remote.name, "-s", SERVICE, "-w"]);
        return r.ok ? r.stdout.trim() || null : null;
      },
      remove(remote) { run("/usr/bin/security", ["delete-generic-password", "-a", remote.name, "-s", SERVICE]); }
    };
  }

  if (platform === "linux") {
    const attrs = (name) => ["service", SERVICE, "account", name];
    return {
      kind: "secret-service", label: "the desktop keyring (Secret Service)",
      available() {
        // Present and reachable: a lookup of something absent exits 1 quietly; without a keyring daemon
        // or D-Bus session it complains on stderr.
        const r = run("secret-tool", ["lookup", ...attrs("__omem_probe__")]);
        if (r.missing) return false;
        return !/dbus|secrets|autolaunch|not provided|cannot/iu.test(r.stderr);
      },
      save(name, token) {
        const r = run("secret-tool", ["store", `--label=Obsidian Memory sync (${name})`, ...attrs(name)], { input: token });
        if (!r.ok) throw new Error(`the keyring refused the token (${scrub(r.stderr, token) || `exit ${r.status}`})`);
        return { tokenStore: "secret-service" };
      },
      load(remote) {
        const r = run("secret-tool", ["lookup", ...attrs(remote.name)]);
        return r.ok ? r.stdout.trim() || null : null;
      },
      remove(remote) { run("secret-tool", ["clear", ...attrs(remote.name)]); }
    };
  }

  if (platform === "win32") {
    const ps = (script, input) => run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { input });
    return {
      kind: "dpapi", label: "Windows DPAPI (this Windows user only)",
      available: () => !ps("$PSVersionTable.PSVersion.Major", "").missing,
      save(name, token) {
        const r = ps(PS_PROTECT, token);
        const blob = r.stdout.trim();
        if (!r.ok || !/^[0-9a-f]+$/iu.test(blob)) throw new Error(`Windows could not protect the token (${scrub(r.stderr, token) || `exit ${r.status}`})`);
        return { tokenStore: "dpapi", tokenDpapi: blob };
      },
      load(remote) {
        if (!remote.tokenDpapi) return null;
        const r = ps(PS_UNPROTECT, remote.tokenDpapi);
        return r.ok ? r.stdout.trim() || null : null;
      },
      remove() {}
    };
  }

  return fileStore();
}

function fileStore() {
  return {
    kind: "file", label: "the remote's file (0600)",
    available: () => true,
    save(name, token) { return { tokenStore: "file", token }; },
    load(remote) { return remote.token ?? null; },
    remove() {}
  };
}

/** Whether a token value can be handed to the stores safely (an fns token is a JWT). */
export function plausibleToken(token) {
  return typeof token === "string" && token.length >= 8 && token.length <= 8192 && TOKEN_CHARS.test(token);
}
