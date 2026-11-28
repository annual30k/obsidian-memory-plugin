// Isolation first: never touch the real Keychain, keyring or DPAPI, however this file is run.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SERVICE, plausibleToken, secretStore } from "../lib/vault-sync/secrets.js";
import { addRemote, describeRemote, readRemote, remotesDir, removeRemote, resolveToken, setRemoteToken } from "../lib/vault-sync/remotes.js";
import { main as remoteMain } from "../scripts/remote-vault.mjs";

const TOKEN = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjF9.c2lnbmF0dXJl";
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const sink = () => { let s = ""; return { write: (x) => { s += x; }, get text() { return s; } }; };

/** A fake of each OS tool that records every call, so the tests can prove the token never is an argument. */
function fakeTools({ secretToolDown = false } = {}) {
  const calls = [];
  const keychain = new Map();
  const keyring = new Map();
  const run = (cmd, args, { input = null } = {}) => {
    calls.push({ cmd, args });
    const ok = (stdout = "") => ({ ok: true, status: 0, stdout, stderr: "", missing: false });
    const fail = (stderr = "", status = 1) => ({ ok: false, status, stdout: "", stderr, missing: false });
    if (cmd === "/usr/bin/security") {
      if (args[0] === "help") return ok();
      if (args[0] === "-i") {
        const m = /-a "([^"]+)" -s "([^"]+)".* -w "([^"]+)"/u.exec(input ?? "");
        if (!m || m[2] !== SERVICE) return fail("bad command");
        keychain.set(m[1], m[3]);
        return ok();
      }
      const account = args[args.indexOf("-a") + 1];
      if (args[0] === "find-generic-password") return keychain.has(account) ? ok(`${keychain.get(account)}\n`) : fail("not found", 44);
      if (args[0] === "delete-generic-password") { keychain.delete(account); return ok(); }
    }
    if (cmd === "secret-tool") {
      if (secretToolDown) return fail("Cannot autolaunch D-Bus without X11 $DISPLAY");
      const account = args[args.indexOf("account") + 1];
      if (args[0] === "lookup") return keyring.has(account) ? ok(keyring.get(account)) : fail("");
      if (args[0] === "store") { keyring.set(account, input); return ok(); }
      if (args[0] === "clear") { keyring.delete(account); return ok(); }
    }
    if (cmd === "powershell.exe") {
      const script = args.at(-1);
      if (script.includes("PSVersion")) return ok("5\n");
      if (script.includes("ConvertFrom-SecureString")) return ok(Buffer.from(`dpapi:${input}`).toString("hex") + "\n");
      if (script.includes("PtrToStringBSTR")) {
        const plain = Buffer.from(String(input), "hex").toString("utf8");
        return plain.startsWith("dpapi:") ? ok(`${plain.slice(6)}\n`) : fail("bad blob");
      }
    }
    return { ok: false, status: null, stdout: "", stderr: "", missing: true };
  };
  return { run, calls, keychain, keyring };
}

const neverAnArgument = (calls) => {
  for (const c of calls) assert.ok(!c.args.some((a) => String(a).includes(TOKEN)), `${c.cmd} ${c.args.join(" ")} carries the token`);
};

for (const [platform, kind] of [["darwin", "keychain"], ["linux", "secret-service"], ["win32", "dpapi"]]) {
  test(`${platform}: the token goes to ${kind}, never onto a command line nor into the file in plain text`, () => {
    const layaDir = tmp("secrets-laya-");
    const tools = fakeTools();
    const store = secretStore({ platform, env: {}, run: tools.run });
    assert.equal(store.kind, kind);
    addRemote("hub", "https://memory.example.test", { layaDir });
    const kept = setRemoteToken("hub", TOKEN, { layaDir, store });
    assert.equal(kept.kind, kind);
    assert.equal(kept.fellBack, null);
    const onDisk = fs.readFileSync(path.join(remotesDir({ layaDir }), "hub.json"), "utf8");
    assert.ok(!onDisk.includes(TOKEN), "no plain token in the remote file");
    const r = readRemote("hub", { layaDir });
    assert.equal(r.tokenStore, kind);
    assert.equal(describeRemote(r).loggedIn, true);
    assert.equal(resolveToken(r, { store }), TOKEN);
    neverAnArgument(tools.calls);
    removeRemote("hub", { layaDir, store });
    if (kind === "keychain") assert.equal(tools.keychain.size, 0, "removed from the Keychain too");
    if (kind === "secret-service") assert.equal(tools.keyring.size, 0, "removed from the keyring too");
  });
}

test("no keyring daemon (a headless Linux server): falls back to the 0600 file and says why", () => {
  const layaDir = tmp("secrets-laya-");
  const tools = fakeTools({ secretToolDown: true });
  const store = secretStore({ platform: "linux", env: {}, run: tools.run });
  addRemote("hub", "https://memory.example.test", { layaDir });
  const kept = setRemoteToken("hub", TOKEN, { layaDir, store });
  assert.equal(kept.kind, "file");
  assert.match(kept.fellBack, /not available/u);
  assert.equal(resolveToken(readRemote("hub", { layaDir })), TOKEN);
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(remotesDir({ layaDir }), "hub.json")).mode & 0o777, 0o600);
});

test("OMEM_SYNC_TOKEN_STORE=file forces the file; a token from another store that cannot be read gives null", () => {
  assert.equal(secretStore({ platform: "darwin", env: { OMEM_SYNC_TOKEN_STORE: "file" } }).kind, "file");
  const tools = fakeTools();
  const store = secretStore({ platform: "darwin", env: {}, run: tools.run });
  assert.equal(resolveToken({ name: "hub", tokenStore: "keychain" }, { store }), null, "not in the Keychain");
  assert.equal(resolveToken({ name: "hub", tokenStore: "dpapi", tokenDpapi: "00" }, { store }), null, "a Windows blob on a Mac");
});

test("token format is checked before it reaches any tool", () => {
  assert.equal(plausibleToken(TOKEN), true);
  for (const bad of ['tok"; rm -rf ~', "a b", "short", "x".repeat(9000)]) assert.equal(plausibleToken(bad), false, bad);
  const layaDir = tmp("secrets-laya-");
  addRemote("hub", "https://memory.example.test", { layaDir });
  assert.throws(() => setRemoteToken("hub", 'abc"def-ghi', { layaDir }), /does not look like an fns API token/u);
});

test("omem remote login says where the token went; list shows the store; status reads it back", async () => {
  const layaDir = tmp("secrets-laya-");
  const tools = fakeTools();
  const store = secretStore({ platform: "darwin", env: {}, run: tools.run });
  addRemote("hub", "https://memory.example.test", { layaDir });
  const client = { version: async () => "3.6.1", listVaults: async () => ["memory"], checkWs: async () => true, close() {} };
  const out = sink();
  assert.equal(await remoteMain(["login", "hub"], out, sink(), { layaDir, client, store, prompt: async () => TOKEN }), 0);
  assert.match(out.text, /Token stored in the macOS Keychain/u);
  const list = sink();
  await remoteMain(["list"], list, sink(), { layaDir });
  assert.match(list.text, /token in keychain/u);
  const status = sink();
  assert.equal(await remoteMain(["status"], status, sink(), { layaDir, client, store, vaultPath: tmp("v-") }), 0);
  assert.match(status.text, /OK \(fns 3\.6\.1/u);
  neverAnArgument(tools.calls);
});

test("a tool that echoes its command in an error never puts the token in the message", () => {
  const layaDir = tmp("secrets-laya-");
  const run = (cmd, args, { input = null } = {}) => (cmd === "/usr/bin/security" && args[0] === "-i"
    ? { ok: false, status: 1, stdout: "", stderr: `security> ${input} -- error: The user name or passphrase you entered is not correct.`, missing: false }
    : { ok: true, status: 0, stdout: "", stderr: "", missing: false });
  const store = secretStore({ platform: "darwin", env: {}, run });
  addRemote("hub", "https://memory.example.test", { layaDir });
  const kept = setRemoteToken("hub", TOKEN, { layaDir, store });
  assert.equal(kept.kind, "file", "fell back");
  assert.ok(kept.fellBack && !kept.fellBack.includes(TOKEN), kept.fellBack);
  assert.match(kept.fellBack, /<token>/u);
});
