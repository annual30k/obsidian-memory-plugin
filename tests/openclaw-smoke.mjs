// Run explicitly after npm pack. Uses only an isolated state/config and no live Gateway.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

let archivePath = process.argv[2];
if (!archivePath) {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const expectedName = `${pkg.name}-${pkg.version}.tgz`;
  const candidates = [
    join(process.cwd(), "dist", expectedName),
    join(process.cwd(), expectedName),
  ];
  archivePath = candidates.find(c => existsSync(c));
}
if (!archivePath) throw new Error("Usage: node tests/openclaw-smoke.mjs <package.tgz>");
const archive = resolve(archivePath);
const sandbox = await mkdtemp(join(tmpdir(), "obsidian-memory-smoke-"));
try {
  const unpacked = join(sandbox, "unpacked");
  const state = join(sandbox, "state");
  const vault = join(sandbox, "synthetic-vault");
  const configPath = join(state, "openclaw.json");
  await mkdir(unpacked);
  await mkdir(state);
  await mkdir(vault);
  execFileSync("tar", ["-xzf", archive, "-C", unpacked], { timeout: 15000 });
  const packageRoot = join(unpacked, "package");
  const packedManifest = JSON.parse(await readFile(join(packageRoot, "openclaw.plugin.json"), "utf8"));
  await writeFile(configPath, JSON.stringify({
    plugins: {
      allow: ["obsidian-memory-plugin"],
      load: { paths: [packageRoot] },
      entries: {
        "obsidian-memory-plugin": {
          enabled: false
        }
      }
    }
  }));
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: configPath,
    // Setup links the `omem` command; keep it in the sandbox, never the user's ~/.local/bin.
    OBSIDIAN_MEMORY_BIN_DIR: join(sandbox, "bin")
  };
  const binary = process.env.OPENCLAW_BIN || "openclaw";
  const run = (args) => execFileSync(binary, args, {
    env, cwd: sandbox, encoding: "utf8",
    timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const version = run(["--version"]).trim();
  const setup = join(packageRoot, "scripts", "setup-openclaw.mjs");
  // README tells users to rehearse first; --dry-run must pass on this OpenClaw and change nothing.
  const rehearsal = execFileSync(process.execPath, [setup, "--vault", vault, "--agent", "main", "--dry-run"], {
    env, cwd: sandbox, encoding: "utf8", timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"]
  });
  assert.match(rehearsal, /Dry run passed/u);
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")).plugins.entries["obsidian-memory-plugin"], { enabled: false });
  execFileSync(process.execPath, [setup, "--vault", vault, "--agent", "main", "--yes"], {
    env, cwd: sandbox, encoding: "utf8", timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"]
  });
  const configured = JSON.parse(run(["config", "get", "plugins.entries.obsidian-memory-plugin", "--json"]));
  assert.ok(configured.config, JSON.stringify(configured));
  assert.equal(configured.config.agentConfigs.main.vaultPath, vault);
  // OpenClaw 2026.12+ calls the grant allowPromptModification; earlier versions allowPromptInjection.
  // Exactly one of the two: the other name fails that OpenClaw's schema.
  const promptGrants = ["allowPromptModification", "allowPromptInjection"].filter((key) => Object.hasOwn(configured.hooks, key));
  assert.equal(promptGrants.length, 1, JSON.stringify(configured));
  assert.equal(configured.hooks[promptGrants[0]], true, JSON.stringify(configured));
  const raw = run(["plugins", "inspect", "obsidian-memory-plugin", "--runtime", "--json"]);
  const offset = raw.indexOf("{");
  assert.ok(offset >= 0, "Expected JSON plugin inspection");
  const report = JSON.parse(raw.slice(offset));
  assert.equal(report.plugin?.id, "obsidian-memory-plugin");
  assert.equal(report.plugin.version, packedManifest.version);
  assert.equal(report.plugin.status, "loaded", JSON.stringify(report));
  // Prompt guidance plus the two end-of-turn hooks of the default digest mode (explicit-request check,
  // capture queue); the same set tests/plugin.test.mjs expects from register().
  assert.deepEqual(report.typedHooks?.map(hook => hook.name).sort(), ["agent_end", "before_agent_finalize", "before_prompt_build"]);
  assert.deepEqual(report.tools, []);
  assert.deepEqual(report.services, []);
  assert.deepEqual(report.mcpServers, []);
  assert.ok(!report.diagnostics?.some(item => item.level === "error" || item.severity === "error"));
  const skills = run(["skills", "--agent", "main", "info", "obsidian-memory", "--json"]);
  const skillInfo = JSON.parse(skills.slice(skills.indexOf("{")));
  assert.equal(skillInfo.name, "obsidian-memory");
  assert.equal(skillInfo.eligible, true);
  assert.equal(skillInfo.modelVisible, true);
  // OpenClaw materializes plugin skills in its state directory; prove the
  // exposed copy and its relative references match the packed source exactly.
  const packedSkill = join(packageRoot, "skills", "obsidian-memory");
  const skillFiles = (await readdir(packedSkill, { recursive: true })).filter(path => path.endsWith(".md"));
  for (const relative of skillFiles) {
    assert.equal(
      await readFile(join(skillInfo.baseDir, relative), "utf8"),
      await readFile(join(packedSkill, relative), "utf8")
    );
  }
  console.log(JSON.stringify({
    version, pluginVersion: report.plugin.version, pluginId: report.plugin.id, status: report.plugin.status,
    hooks: report.typedHooks.map(hook => hook.name).sort(), promptGrant: promptGrants[0],
    skillSource: "extracted tarball",
    verifiedSkillFiles: skillFiles.length,
    liveGatewayChanged: false, syntheticVaultOnly: true,
    memoryNotesWritten: (await readdir(vault)).length === 0 ? false : "unexpected"
  }, null, 2));
} finally {
  await rm(sandbox, { recursive: true, force: true });
}
