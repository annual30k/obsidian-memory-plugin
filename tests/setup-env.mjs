// Loaded with `node --import` for every test process: keep tests away from the user's real
// decision log (~/.laya/decisions.jsonl) and cache directory (session state, Vault index).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.OBSIDIAN_MEMORY_DECISION_LOG = "off";
// Never start a background session digest from a test process (tests call runDigest directly).
process.env.OBSIDIAN_MEMORY_DIGEST = "off";
// Sync tokens: never the real macOS Keychain / desktop keyring / DPAPI from a test.
process.env.OMEM_SYNC_TOKEN_STORE = "file";
if (!process.env.OBSIDIAN_MEMORY_TEST_CACHE) {
  process.env.OBSIDIAN_MEMORY_TEST_CACHE = mkdtempSync(join(tmpdir(), "om-test-cache-"));
}
process.env.XDG_CACHE_HOME = process.env.OBSIDIAN_MEMORY_TEST_CACHE;
// All plugin files (state, caches, capture queue, digest log) go to a private test folder, never ~/.laya.
process.env.OBSIDIAN_MEMORY_LAYA_DIR = process.env.OBSIDIAN_MEMORY_TEST_CACHE;
// Hook processes would otherwise find the developer's real Vault through ~/.codex/AGENTS.md or
// ~/.gemini/GEMINI.md and add Vault hints to turns the tests expect to stay unchanged.
process.env.OBSIDIAN_MEMORY_VAULT = "/nonexistent-obsidian-memory-test-vault";
process.env.CODEX_HOME = process.env.OBSIDIAN_MEMORY_TEST_CACHE;
// The same for Claude Code (~/.claude/CLAUDE.md), and never let a test run inside a Claude Code hook
// make the shared hooks think they were called by Claude Code.
process.env.CLAUDE_CONFIG_DIR = process.env.OBSIDIAN_MEMORY_TEST_CACHE;
delete process.env.CLAUDE_PROJECT_DIR;
// Keep tests offline from a Laya service the developer may have running (~/.laya/service.json);
// tests that need a service start their own and pass its file explicitly.
if (!process.env.OBSIDIAN_MEMORY_TEST_KEEP_SERVICE) {
  process.env.OBSIDIAN_MEMORY_SERVICE_FILE = join(process.env.OBSIDIAN_MEMORY_TEST_CACHE, "no-laya-service.json");
}
// Setup scripts and `laya install` link the `omem` command; keep it out of the real ~/.local/bin.
process.env.OBSIDIAN_MEMORY_BIN_DIR = join(process.env.OBSIDIAN_MEMORY_TEST_CACHE, "bin");
