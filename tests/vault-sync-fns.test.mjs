// Against a real fast-note-sync-service. Skipped unless pointed at a TEST server:
//   OMEM_FNS_TEST_URL        e.g. http://127.0.0.1:19000 (docker run -p 127.0.0.1:19000:9000 haierkeys/fast-note-sync-service)
//   OMEM_FNS_TEST_WEB_TOKEN  a WebGUI login token of a throwaway account on that server
// Each run creates its own vault and a token limited to it, as a user would in the web interface.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFnsClient } from "../lib/vault-sync/fns.js";
import { applySync, planSync, summarize } from "../lib/vault-sync/sync.js";
import { checkRemote } from "../scripts/remote-vault.mjs";

const URL_ = process.env.OMEM_FNS_TEST_URL;
const WEB = process.env.OMEM_FNS_TEST_WEB_TOKEN;
const skip = !URL_ || !WEB ? "set OMEM_FNS_TEST_URL and OMEM_FNS_TEST_WEB_TOKEN to run against a test fns server" : false;

const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = (file) => fs.readFileSync(file, "utf8");

async function web(method, p, json) {
  const res = await fetch(URL_ + p, { method, headers: { Authorization: `Bearer ${WEB}`, "X-Client": "WebGui", "Content-Type": "application/json" }, body: JSON.stringify(json) });
  const out = await res.json();
  if (![1, 2].includes(out.code)) throw new Error(`${p}: ${out.message} ${out.details ?? ""}`);
  return out.data;
}

test("two machines sync through a real fns server", { skip, timeout: 120000 }, async () => {
  const vault = `omem-it-${Date.now()}`;
  await web("POST", "/api/vault", { vault });
  const minted = await web("POST", "/api/token", { clientType: "omem", protocol: "rest,ws", function: "note_rw,file_rw", expiredDays: 1, vaults: vault });
  const remote = { name: "it", kind: "fns", url: URL_, vault, token: minted.token };
  const client = () => createFnsClient({ url: URL_, token: minted.token, vault });

  const status = await checkRemote(remote);
  assert.deepEqual(status.problems, []);
  assert.equal(status.ws, true);

  const mk = (p) => { const root = tmp(p); return { vault: path.join(root, "vault"), layaDir: path.join(root, "laya") }; };
  const run = async (m, opts = {}) => {
    const backend = client();
    try {
      const sp = await planSync({ vaultPath: m.vault, remote, backend, layaDir: m.layaDir, ...opts });
      return { summary: summarize(sp), result: await applySync(sp, { backend }) };
    } finally { backend.close(); }
  };
  const P = (m, rel) => path.join(m.vault, ...rel.split("/"));
  const NOTE = "20-Projects/alpha-11111111/wiki/knowledge/note.md";
  const PNG = "20-Projects/alpha-11111111/inbox/assets/c1/dot.png";

  const a = mk("fns-a-");
  write(P(a, "00-System/projects.yaml"), "projects:\n  - id: alpha-11111111\n    roots:\n      - \"/work/alpha\"\n    scope: private\n");
  write(P(a, "10-Global/log.md"), "# Global Log\n\n## [2026-09-01] ingest | first\n\n- a\n");
  write(P(a, "20-Projects/alpha-11111111/AGENTS.md"), "# alpha\n");
  write(P(a, NOTE), "---\ntitle: 中文 Note\n---\n\nbody\n");
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  fs.mkdirSync(path.dirname(P(a, PNG)), { recursive: true });
  fs.writeFileSync(P(a, PNG), png);

  const seeded = await run(a);
  assert.deepEqual(seeded.result.failed, []);
  assert.ok(seeded.result.pushed.includes(NOTE) && seeded.result.pushed.includes(PNG));

  const b = mk("fns-b-");
  const pulled = await run(b);
  assert.deepEqual(pulled.result.failed, []);
  assert.equal(read(P(b, NOTE)), read(P(a, NOTE)));
  assert.ok(fs.readFileSync(P(b, PNG)).equals(png));
  assert.deepEqual(pulled.result.pushed, []);

  // Both edit the same note: the server refuses nothing here (A first), B's pull parks A's version.
  write(P(a, NOTE), "from A\n");
  write(P(b, NOTE), "from B\n");
  fs.appendFileSync(P(b, "10-Global/log.md"), "\n## [2026-11-29] ingest | from B\n\n- b\n");
  assert.deepEqual((await run(a)).result.pushed, [NOTE]);
  const rb = await run(b);
  assert.equal(rb.summary.pull.conflicts.length, 1);
  assert.deepEqual(rb.summary.waiting.map((w) => w.rel), [NOTE]);

  // A stale write straight over the WebSocket: fns answers 530 under manualMerge.
  const raw = client();
  try {
    const refused = await raw.putNote(NOTE, "blind overwrite\n", "12345");
    assert.equal(refused.conflict, true);
  } finally { raw.close(); }

  // B merges, deletes the parked copy; the merge goes up and reaches A.
  write(P(b, NOTE), "from A and B\n");
  fs.rmSync(P(b, rb.summary.pull.conflicts[0].copy));
  const merged = await run(b);
  assert.ok(merged.result.pushed.includes(NOTE));
  await run(a);
  assert.equal(read(P(a, NOTE)), "from A and B\n");
  assert.match(read(P(a, "10-Global/log.md")), /from B/u);

  // Deleted on A -> recycle bin -> removed on B. Then nothing moves.
  fs.rmSync(P(a, NOTE));
  assert.deepEqual((await run(a)).result.deleted, [NOTE]);
  await run(b);
  assert.ok(!fs.existsSync(P(b, NOTE)));
  for (const m of [a, b]) {
    const again = await run(m);
    assert.deepEqual(again.summary.push, []);
    assert.equal(again.result.pulled, 0);
  }
});
