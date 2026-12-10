// Isolation first: never touch the real ~/.laya, Vault or Laya service, however this file is run.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { buildEntry, runSetup } from "../scripts/setup-openclaw.mjs";

function host({ entry, allow, agents = [{ id: "main" }, { id: "health-manager" }], unknownHookKeys = [], rejectEntry } = {}) {
  const state = { entry, allow, writes: [], dryRuns: 0, sets: [] };
  const run = (_bin, args) => {
    if (args[0] === "agents") return { status: 0, stdout: JSON.stringify(agents) };
    if (args[0] === "config" && args[1] === "get") {
      const value = args[2].endsWith("obsidian-memory-plugin") ? state.entry : state.allow;
      return value === undefined
        ? { status: 1, stdout: JSON.stringify({ error: { message: "Config path is valid but unset" } }) }
        : { status: 0, stdout: JSON.stringify(value) };
    }
    if (args[0] === "config" && args[1] === "set") {
      const key = args[2].endsWith("obsidian-memory-plugin") ? "entry" : "allow";
      const expected = args.indexOf("--expect-current-json");
      const unknown = key === "entry" && Object.keys(JSON.parse(args[3]).hooks ?? {}).find((k) => unknownHookKeys.includes(k));
      if (args.includes("--dry-run")) state.dryRuns++;
      state.sets.push(args);
      if (key === "entry" && rejectEntry) return { status: 1, stdout: "", stderr: rejectEntry };
      if (unknown) return { status: 1, stdout: "", stderr: `Dry run failed: config schema validation failed.\n- - plugins.entries.obsidian-memory-plugin.hooks: Unrecognized key: "${unknown}"\n` };
      if (!args.includes("--dry-run")) {
        if (expected >= 0) assert.deepEqual(state[key], JSON.parse(args[expected + 1]));
        else assert.equal(state[key], undefined);
        state[key] = JSON.parse(args[3]);
        state.writes.push(key);
      }
      return { status: 0, stdout: "ok" };
    }
    throw new Error(`Unexpected command ${args.join(" ")}`);
  };
  return { state, run };
}

test("OpenClaw setup merges a new agent without erasing existing agents, hooks, or allowlist", async () => {
  const root = mkdtempSync(join(tmpdir(), "obsidian-memory-openclaw-"));
  try {
    const vault = join(root, "vault");
    mkdirSync(vault);
    const { state, run } = host({
      entry: {
        enabled: false,
        hooks: { custom: true },
        config: { agentId: "health-manager", vaultPath: "/old-vault", projectId: "Health" }
      },
      allow: ["another-plugin"]
    });
    await runSetup(["--vault", vault, "--agent", "main", "--yes"], {
      input: new PassThrough(), output: new PassThrough(), run
    });
    assert.deepEqual(state.writes, ["entry", "allow"]);
    assert.equal(state.entry.enabled, true);
    assert.equal(state.entry.hooks.custom, true);
    assert.equal(state.entry.hooks.allowPromptModification, true);
    assert.equal("allowPromptInjection" in state.entry.hooks, false);
    assert.equal(state.entry.hooks.allowConversationAccess, true);
    assert.equal(state.entry.config.agentConfigs.main.vaultPath, vault);
    assert.equal(state.entry.config.agentConfigs["health-manager"].projectId, "Health");
    assert.deepEqual(state.allow, ["another-plugin", "obsidian-memory-plugin"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw buildEntry declares hook permissions allowConversationAccess and allowPromptModification while preserving existing hooks", () => {
  const previous = {
    hooks: {
      "internal.entries.memory-judge": { enabled: true },
      preserveMe: 42,
      allowPromptInjection: true
    },
    config: {
      agentId: "agent-alpha",
      vaultPath: "/alpha-vault"
    }
  };
  const entry = buildEntry(previous, "agent-beta", "/beta-vault");
  assert.equal(entry.enabled, true);
  assert.equal(entry.hooks.allowConversationAccess, true);
  assert.equal(entry.hooks.allowPromptModification, true);
  assert.equal("allowPromptInjection" in entry.hooks, false, "only one prompt grant name: the other fails OpenClaw's schema");
  assert.equal(buildEntry(previous, "agent-beta", "/beta-vault", { promptKey: "allowPromptInjection" }).hooks.allowPromptInjection, true);
  assert.equal(entry.hooks.preserveMe, 42);
  assert.deepEqual(entry.hooks["internal.entries.memory-judge"], { enabled: true });
  assert.equal(entry.config.agentConfigs["agent-alpha"].vaultPath, "/alpha-vault");
  assert.equal(entry.config.agentConfigs["agent-beta"].vaultPath, "/beta-vault");
});

// OpenClaw 2026.12 renamed the grant to allowPromptModification and rejects the old name; older versions
// know only allowPromptInjection. Setup uses whichever this OpenClaw accepts.
test("OpenClaw setup writes the prompt grant name this OpenClaw accepts", async () => {
  const root = mkdtempSync(join(tmpdir(), "obsidian-memory-openclaw-"));
  try {
    const vault = join(root, "vault");
    mkdirSync(vault);
    const older = host({ unknownHookKeys: ["allowPromptModification"] });
    await runSetup(["--vault", vault, "--agent", "main", "--yes"], { input: new PassThrough(), output: new PassThrough(), run: older.run });
    assert.equal(older.state.entry.hooks.allowPromptInjection, true);
    assert.equal("allowPromptModification" in older.state.entry.hooks, false);

    const newer = host({ entry: { enabled: true, hooks: { allowPromptInjection: true } }, unknownHookKeys: ["allowPromptInjection"] });
    await runSetup(["--vault", vault, "--agent", "main", "--yes"], { input: new PassThrough(), output: new PassThrough(), run: newer.run });
    assert.equal(newer.state.entry.hooks.allowPromptModification, true);
    assert.equal("allowPromptInjection" in newer.state.entry.hooks, false, "the old name is dropped");
    assert.equal(newer.state.dryRuns, 1);

    const neither = host({ unknownHookKeys: ["allowPromptModification", "allowPromptInjection"] });
    await assert.rejects(runSetup(["--vault", vault, "--agent", "main", "--yes"], { input: new PassThrough(), output: new PassThrough(), run: neither.run }),
      /rejected the plugins\.entries\.obsidian-memory-plugin update.*Unrecognized key: "allowPromptModification"/u);
    assert.deepEqual(neither.state.writes, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw setup reports a rejection that is not about the grant name without trying the other name", async () => {
  const root = mkdtempSync(join(tmpdir(), "obsidian-memory-openclaw-"));
  try {
    const vault = join(root, "vault");
    mkdirSync(vault);
    const { state, run } = host({ rejectEntry: "Dry run failed: config schema validation failed.\n- plugins.entries.obsidian-memory-plugin.config: Invalid input\n" });
    await assert.rejects(runSetup(["--vault", vault, "--agent", "main", "--yes"], { input: new PassThrough(), output: new PassThrough(), run }),
      /rejected the plugins\.entries\.obsidian-memory-plugin update.*config: Invalid input/u);
    assert.equal(state.dryRuns, 1, "only the current grant name is tried");
    assert.deepEqual(state.writes, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw buildEntry moves to one grant name in either direction, keeps other hooks and leaves its input alone", () => {
  for (const [from, to] of [["allowPromptInjection", "allowPromptModification"], ["allowPromptModification", "allowPromptInjection"]]) {
    const previous = { enabled: false, hooks: { [from]: true, allowConversationAccess: false, timeoutMs: 5000 } };
    const snapshot = structuredClone(previous);
    const entry = buildEntry(previous, "main", "/vault", { promptKey: to });
    assert.deepEqual(entry.hooks, { allowConversationAccess: true, timeoutMs: 5000, [to]: true });
    assert.deepEqual(previous, snapshot, "the previous entry is not mutated");
  }
});

test("OpenClaw setup rehearses with --dry-run alone and writes with the current-value guard", async () => {
  const root = mkdtempSync(join(tmpdir(), "obsidian-memory-openclaw-"));
  try {
    const vault = join(root, "vault");
    mkdirSync(vault);
    const guards = (args) => args.filter((arg) => arg.startsWith("--expect-current"));
    const dry = host({ entry: { enabled: false }, allow: ["other"], unknownHookKeys: ["allowPromptInjection"] });
    await runSetup(["--vault", vault, "--agent", "main", "--dry-run"], { input: new PassThrough(), output: new PassThrough(), run: dry.run });
    assert.equal(dry.state.sets.length, 2);
    for (const args of dry.state.sets) {
      assert.ok(args.includes("--dry-run"));
      assert.deepEqual(guards(args), [], "OpenClaw refuses --expect-current-* together with --dry-run");
    }

    const real = host({ entry: { enabled: false }, unknownHookKeys: ["allowPromptInjection"] });
    await runSetup(["--vault", vault, "--agent", "main", "--yes"], { input: new PassThrough(), output: new PassThrough(), run: real.run });
    const write = real.state.sets.find((args) => !args.includes("--dry-run"));
    assert.deepEqual(guards(write), ["--expect-current-json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw setup dry-run validates but changes nothing", async () => {
  const root = mkdtempSync(join(tmpdir(), "obsidian-memory-openclaw-"));
  try {
    const vault = join(root, "vault");
    mkdirSync(vault);
    const { state, run } = host();
    await runSetup(["--vault", vault, "--agent", "main", "--dry-run"], {
      input: new PassThrough(), output: new PassThrough(), run
    });
    assert.deepEqual(state.writes, []);
    assert.equal(state.entry, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw setup refuses unknown agents and noninteractive inference", async () => {
  const root = mkdtempSync(join(tmpdir(), "obsidian-memory-openclaw-"));
  try {
    const vault = join(root, "vault");
    mkdirSync(vault);
    const { state, run } = host();
    await assert.rejects(() => runSetup(["--vault", vault, "--yes"], {
      input: new PassThrough(), output: new PassThrough(), run
    }), /requires explicit/);
    await assert.rejects(() => runSetup(["--vault", vault, "--agent", "missing", "--yes"], {
      input: new PassThrough(), output: new PassThrough(), run
    }), /does not exist/);
    await assert.rejects(() => runSetup(["--vault", vault, "--agent", " ", "--yes"], {
      input: new PassThrough(), output: new PassThrough(), run
    }), /Invalid OpenClaw agent ID/);
    assert.deepEqual(state.writes, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("OpenClaw setup keeps existing multi-agent settings when updating one Vault", () => {
  const entry = buildEntry({
    config: {
      memoryJudge: { mode: "manual", endpoint: "http://127.0.0.1:18791" },
      agentConfigs: {
        main: { vaultPath: "/old", projectId: "Personal" },
        "health-manager": { vaultPath: "/health", projectId: "Health" }
      }
    }
  }, "main", "/new");
  assert.equal(entry.config.agentConfigs.main.vaultPath, "/new");
  assert.equal(entry.config.agentConfigs.main.projectId, "Personal");
  assert.equal(entry.config.agentConfigs["health-manager"].vaultPath, "/health");
  assert.deepEqual(entry.config.memoryJudge, { mode: "manual", endpoint: "http://127.0.0.1:18791" });
});
