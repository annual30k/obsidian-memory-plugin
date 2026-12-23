// Isolation first: never touch the real ~/.laya, Vault or Laya service, however this file is run.
import "./setup-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { evaluateFastPath, stripHostContext, isAgentMessage, isSystemMessage, hostContextResidue } from "../lib/memory-router/fast-path.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { enqueueCapture, readQueueFile, sessionIdFor } from "../lib/memory-router/capture-queue.js";

test("evaluateFastPath handles empty or non-string input safely", () => {
  assert.equal(evaluateFastPath("").action, "skip");
  assert.equal(evaluateFastPath("   \n\t  ").action, "skip");
  assert.equal(evaluateFastPath(null).action, "skip");
  assert.equal(evaluateFastPath(undefined).action, "skip");
});

test("evaluateFastPath shields sensitive credentials and tokens", () => {
  const secretSamples = [
    "Here is my API key: sk-1234567890abcdef1234567890",
    "Authorization: Bearer my-secret-jwt-token-value-abcdef123456",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0...",
    "password = 'super-secret-password-12345'"
  ];

  for (const text of secretSamples) {
    const result = evaluateFastPath(text);
    assert.equal(result.action, "skip", `Expected secret shielding for: ${text}`);
    assert.equal(result.reason, "sensitive_content");
    assert.equal(result.recallRecommended, false);
  }
});

test("evaluateFastPath short-circuits trivial greetings without calling Laya", () => {
  const greetings = [
    "你好", "您好！", "hi", "Hello", "hey!", "谢谢", "Thanks", "好的", "ok", "OK!", "收到。"
  ];

  for (const text of greetings) {
    const result = evaluateFastPath(text);
    assert.equal(result.action, "skip", `Expected greeting short-circuit for: ${text}`);
    assert.equal(result.reason, "trivial_greeting");
    assert.equal(result.recallRecommended, false);
  }
});

test("evaluateFastPath short-circuits explicit recall directives", () => {
  const recallPrompts = [
    "帮我查一下上次关于 gateway 超时的 pitfall 记录",
    "回忆一下我们之前是怎么处理跨宿主适配的？",
    "@memory 之前的方案是什么",
    "search memory for past decisions on indexing"
  ];

  for (const text of recallPrompts) {
    const result = evaluateFastPath(text);
    assert.equal(result.action, "force_recall", `Expected explicit recall for: ${text}`);
    assert.equal(result.recallRecommended, true);
    assert.equal(result.score, 1.0);
  }
});

test("evaluateFastPath short-circuits explicit remember directives to force_capture without recall", () => {
  const rememberPrompts = [
    "记住这个配置：timeout 设置为 5000",
    "把刚才的踩坑存入记忆库",
    "remember this decision for later"
  ];

  for (const text of rememberPrompts) {
    const result = evaluateFastPath(text);
    assert.equal(result.action, "force_capture", `Expected force_capture for: ${text}`);
    assert.equal(result.recallRecommended, false);
    assert.equal(result.captureRecommended, true);
  }
});

test("evaluateFastPath delegates ambiguous queries to Laya", () => {
  const ambiguousQueries = [
    "如何在 OpenClaw 中配置代理？",
    "这个报错的原因可能是什么？",
    "请重构这段代码的结构"
  ];

  for (const text of ambiguousQueries) {
    const result = evaluateFastPath(text);
    assert.equal(result.action, "consult_laya");
  }
});

test("evaluateFastPath detects scope accurately (project vs global)", () => {
  const globalRecall = evaluateFastPath("帮我回忆一下全局偏好配置");
  assert.equal(globalRecall.action, "force_recall");
  assert.equal(globalRecall.scope, "global");

  const projectRecall = evaluateFastPath("帮我回忆一下之前的踩坑记录");
  assert.equal(projectRecall.action, "force_recall");
  assert.equal(projectRecall.scope, "project");

  const globalCapture = evaluateFastPath("全局记住：默认使用 UTF-8 编码");
  assert.equal(globalCapture.action, "force_capture");
  assert.equal(globalCapture.scope, "global");

  const projectCapture = evaluateFastPath("踩坑教训：端口被占用了");
  assert.equal(projectCapture.action, "force_capture");
  assert.equal(projectCapture.scope, "project");
});

test("fast path recognises explicit 'as before / as agreed' requests without over-matching", async () => {
  const { evaluateFastPath } = await import("../lib/memory-router/fast-path.js");
  for (const text of ["照老规矩写 commit message", "按我们项目的惯例，新接口的错误码应该怎么定义", "和上次一样，把 changelog 补上", "延续前面的重构思路", "咱们定的日志格式是哪种", "Write the migration the way we agreed", "Pick up where we left off", "What did we decide about retries?", "Use the retry strategy we settled on", "Follow our usual naming conventions"]) {
    assert.equal(evaluateFastPath(text).recallRecommended, true, text);
  }
  for (const text of ["写一个 Python 函数，把列表按指定大小分块", "Python 里怎么读取一个 CSV 文件并按列求和", "按下回车键没反应怎么办", "Write a SQL query that returns the top 5 customers", "How do I center a div with flexbox?", "Explain big-O notation with an example"]) {
    assert.notEqual(evaluateFastPath(text).recallRecommended, true, text);
  }
});

test("asking whether something was recorded before is an explicit recall", async () => {
  const { evaluateFastPath } = await import("../lib/memory-router/fast-path.js");
  for (const t of ["这个问题我们项目里有没有记录过处理办法", "之前记录过这个坑吗", "did we note this anywhere?", "当初为什么选 SQLite"]) {
    assert.equal(evaluateFastPath(t).reason, "explicit_recall_intent", t);
  }
  assert.equal(evaluateFastPath("记录一下这个坑").reason === "explicit_recall_intent", false);
});

test("asking how, why or what was decided before is an explicit recall, without Laya", () => {
  for (const text of ["我们之前关于发布流程是怎么决定的？", "发布流程之前是怎么定的", "之前为什么决定用 e5", "为什么之前选了自建的同步", "上次决定了什么", "以前端口如何约定的"]) {
    assert.equal(evaluateFastPath(text).reason, "explicit_recall_intent", text);
  }
  // Same words, but about code, or the past and the question are in different sentences.
  for (const text of ["以前的 token 是怎么定义的", "之前的按钮怎么定位到右上角", "上次选中的文件怎么取消", "之前的定时任务怎么停", "过去 7 天的数据怎么统计", "先还原到之前。这个颜色怎么选的", "帮我决定用哪个库"]) {
    assert.equal(evaluateFastPath(text).reason, "needs_judgment", text);
  }
  assert.equal(evaluateFastPath("记住：之前是怎么定的就怎么做").reason, "explicit_remember_intent", "a save request still wins");
});

test("a login 'remember me / remember password' feature request is not a remember-this request", () => {
  for (const text of ["增加一个记住密码的", "登录页加个记住我", "勾选记住我", "记住账号功能坏了", "Add a remember me checkbox"]) {
    assert.equal(evaluateFastPath(text).reason, "needs_judgment", text);
  }
  for (const text of ["记住：这个项目的日志统一用 JSON 格式", "你要记住要和openclaw拆开减少耦合", "这个坑记录一下", "把这些规则也要写到agent.md省的之后的修改改错", "把需要长期记忆的写入到obsidian中", "给你定一条规则你不能改openclaw安装包", "你看这些有需要沉淀成长期记忆的吗"]) {
    assert.equal(evaluateFastPath(text).reason, "explicit_remember_intent", text);
  }
});

test("'do you remember' and asking whether something was recorded are recall; earlier code states and 'continue' are left to Laya", () => {
  for (const text of ["Windows 换行那个问题的修法还记得吗", "都写到长期记忆了吗", "Remind me which env vars staging needs", "How did we fix the flaky test?"]) {
    assert.equal(evaluateFastPath(text).reason, "explicit_recall_intent", text);
  }
  // These usually depend on the current conversation or on git history, not on long-term memory.
  for (const text of ["还是改成之前的猫", "撤销上次的提交", "你可以去看之前的代码实现", "按照原来框架的风格统一命名", "继续做你未完成的验证", "继续没做完的", "删除 30 天之前的日志", "继续"]) {
    assert.equal(evaluateFastPath(text).reason, "needs_judgment", text);
  }
});

test("isGenericQuestion flags general knowledge, writing and assistant questions but not questions about our work", async () => {
  const { isGenericQuestion } = await import("../lib/memory-router/fast-path.js");
  for (const text of ["Node 里 existsSync 和 lstatSync 有什么区别", "Python sqlite3 的事务默认是自动提交吗", "What is a git tag vs a GitHub release?", "How do I parse ISO dates?", "写一篇关于风车历史的短文", "用 200 字介绍一下茶叶的历史", "你现在的版本是什么", "你可以生成图片吗", "看看明天北京天气如何"]) {
    assert.equal(isGenericQuestion(text), true, text);
  }
  for (const text of ["我们这个项目里时间统一用什么时区存", "Remind me how we handle broken symlinks", "wx 的 tag 什么时候打", "给 README 加一段安装说明，风格和其他章节保持一致", "What was the reason we dropped GraphQL?", "", null]) {
    assert.equal(isGenericQuestion(text), false, String(text));
  }
});

test("sending the agent to the knowledge base is recall; asking to keep something in agent.md / long-term memory is capture", () => {
  for (const text of ["你可以去obsidian中验证一下再重新设计", "通过obsidian去查找现在已有的资料", "结合vault看看这些记录", "Check the vault for this"]) {
    assert.equal(evaluateFastPath(text).reason, text.startsWith("Check") ? "needs_judgment" : "explicit_recall_intent", text);
  }
  assert.equal(evaluateFastPath("那现在obsidian-memory-plugin这个插件修复了吗").reason, "needs_judgment");
  for (const text of ["那帮我记忆吧", "这个要长期记忆，省的我每次叫你安装", "看看要不要把这个记录放到agent.md中"]) {
    assert.equal(evaluateFastPath(text).reason, "explicit_remember_intent", text);
  }
});

test("looksLikeDurableStatement: rules and personal facts, never questions", async () => {
  const { looksLikeDurableStatement: f } = await import("../lib/memory-router/fast-path.js");
  for (const t of ["以后这个项目的 commit message 都用中文写", "我对花生过敏", "我的减脂目标是每天摄入1800大卡", "我们项目统一用 pnpm，别再用 npm", "我们约定：README 只写中文", "from now on use tabs"]) assert.equal(f(t), true, t);
  for (const t of ["我们约定的是什么？", "以后都用什么？", "怎么统一用 pnpm", "帮我修一下这个 bug", "别再用 npm 了吗", "统一一下格式吧"]) assert.equal(f(t), false, t);
});

test("save requests win over recall rules, more phrasings are caught, and questions, quotes and code are not saves", () => {
  const both = evaluateFastPath("记住，我们约定以后都用 pnpm");
  assert.equal(both.reason, "explicit_remember_intent", "the save keeps its end-of-turn check");
  assert.equal(both.alsoRecall, true);
  for (const text of ["你记得以后提交前先跑测试", "记录下来：部署前要先备份", "以后记得先 lstat 再删", "Remember that the API is rate limited", "don't forget to bump the version", "记一下这个坑：怎么都连不上，原因是代理", "能帮我记住这个吗"]) {
    assert.equal(evaluateFastPath(text).reason, "explicit_remember_intent", text);
  }
  for (const text of ["你记得上次那个方案吗", "写进记忆了吗", "你还记得我们约定的吗？"]) {
    assert.equal(evaluateFastPath(text).reason, "explicit_recall_intent", text);
  }
  for (const text of ["Store this value in a variable", "Record this video at 1080p", "有哪些踩坑点？", "他说\"记住我的密码\"是什么意思", "> 记住：这是引用\n帮我看看这段话", "看看这段代码 `// 记住：先初始化` 有没有问题"]) {
    assert.equal(evaluateFastPath(text).reason, "needs_judgment", text);
  }
});

test("host-internal messages are skipped and never treated as the user's words", () => {
  for (const text of ["__openclaw_memory_core_short_term_promotion_dream__", "[cron:e838772c demo-agent-nightly-review] 执行每日晚间复盘", "[OpenClaw cron wake]"]) {
    assert.equal(evaluateFastPath(text).reason, "system_message", text);
  }
  assert.equal(evaluateFastPath("__init__.py 为什么没被导入").reason, "needs_judgment", "a dunder file name in a question is the user's words");
});

test("a save request is looked for only at the start and end of a long message; Codex's suggestion task is a system message", () => {
  const filler = "Some pasted documentation line about the build.\n".repeat(40);
  assert.equal(evaluateFastPath(`${filler}Remember that Codex can do both knowledge work and software engineering.\n${filler}`).reason, "needs_judgment");
  assert.equal(evaluateFastPath(`记住：发布前先跑 doctor\n${filler}`).reason, "explicit_remember_intent", "a request at the start of a long message still counts");
  assert.equal(evaluateFastPath(`${filler}以上是日志，记住这个坑`).reason, "explicit_remember_intent", "and at the end");
  assert.equal(evaluateFastPath("# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions for what this user can do with Codex").reason, "system_message");
});

// Shapes seen on real turns (2026-09): Codex ambient UI state and environment blocks, Hermes and DemoChat suffixes.
const AMBIENT = `<in-app-browser-context source="ambient-ui-state">
This block is automatically supplied ambient UI state, not part of the user's request.
# In app browser:
- The user has the in-app browser open with tab "Docs".
</in-app-browser-context>`;
const HERMES_SUFFIX = `\n\n[Hermes runtime context]\nCurrent runtime: model=step-5-preview, provider=StepFun Step Plan.\nIf the user asks which model or provider is currently being used, answer from this runtime context.\n\n[DemoChat mobile bridge] You are connected to a mobile chat client through DemoChat. Only when the latest user request explicitly asks you to send a file, include its path.`;

test("host-injected context is not the user's words", () => {
  assert.equal(stripHostContext(AMBIENT), "");
  assert.equal(evaluateFastPath(AMBIENT).reason, "system_message");
  assert.equal(stripHostContext(`${AMBIENT}\n\n以后发布都由我来执行 npm publish`), "以后发布都由我来执行 npm publish");
  assert.equal(stripHostContext(`你的回复怎么这么慢啊${HERMES_SUFFIX}`), "你的回复怎么这么慢啊");
  assert.equal(evaluateFastPath(HERMES_SUFFIX.trim()).reason, "system_message");
  assert.equal(stripHostContext("<environment_context>\n  <cwd>/p</cwd>\n</environment_context>\n<recommended_plugins>\n- Airtable\n</recommended_plugins>"), "");
  assert.equal(stripHostContext("# AGENTS.md instructions for /p\n\n<INSTRUCTIONS>\n1、Before starting …\n</INSTRUCTIONS>"), "");
  assert.equal(stripHostContext('<codex_internal_context source="goal">Continue working toward the goal</codex_internal_context>'), "");
  assert.equal(stripHostContext("\n# Files mentioned by the user:\n\n## a.png: /tmp/a.png\n\n## My request:\n账单列表不能滚动了\n"), "账单列表不能滚动了");
  // The user's own markup and brackets stay.
  assert.equal(stripHostContext("把 <div class=\"context\">x</div> 改成 span"), "把 <div class=\"context\">x</div> 改成 span");
  assert.equal(stripHostContext("[TODO] 记住：发布前先跑 npm run check"), "[TODO] 记住：发布前先跑 npm run check");
  assert.equal(evaluateFastPath(`记住：发布前先跑 npm run check${HERMES_SUFFIX}`).reason, "explicit_remember_intent");
  // DemoChat's per-turn metadata (seen on a Hermes turn from the mobile client, 2026-10-07).
  const mobileTurn = "1+1等于几\n\n[DemoChat mobile turn]\nsourceRunId: m_1\nsessionKey: hermes:s1\nUse [DemoChat mobile turn] metadata only for DemoChat file-transfer attribution and message identity. Do not mention it in the answer.";
  assert.equal(stripHostContext(mobileTurn), "1+1等于几");
  assert.equal(stripHostContext(`你的回复怎么这么慢啊${HERMES_SUFFIX}\n\n[DemoChat mobile turn]\nsourceRunId: wx_1\nsessionKey: main`), "你的回复怎么这么慢啊");
});

// Claude Code and the Claude desktop app (2026-12-10): <system-reminder> blocks before the user's words, a
// session started by another session getting that session's brief, and usage-limit notices as whole turns.
test("Claude Code's reminders, another session's brief and usage-limit notices are not the user's words", () => {
  const reminder = "<system-reminder>\nWhen asked to suggest the user's next message, suggest nothing.\n</system-reminder>\n\n";
  assert.equal(stripHostContext(`${reminder}加第 1、2 条`), "加第 1、2 条");
  assert.equal(isSystemMessage("<system-reminder>\nYour response above was cut off mid-stream.\n</system-reminder>"), true);
  const brief = "<system-reminder>\nYou are operating in a git worktree.\nWorktree name: x\n</system-reminder>\n\nBackground (from the session that started this one):\n用户维护插件\n\nTask:\n修一下这条测试";
  assert.equal(isAgentMessage(brief), true, "the starting session's words");
  assert.equal(isSystemMessage(brief), false);
  assert.equal(isAgentMessage("修一下这条测试，背景是 Background (from the session that started this one) 那段"), false);
  assert.equal(isSystemMessage("[Usage limit reached; a short grace allowance remains, then this turn is cut off without warning.]"), true);
  assert.equal(isSystemMessage("[Earlier usage-limit notes no longer apply. Continue working normally.]"), true);
  assert.equal(isSystemMessage("[Usage limit] 的提示太烦了，以后都别弹"), false, "the user's own brackets stay");
  assert.equal(hostContextResidue(stripHostContext("<system-reminder>\nunclosed\n加一条")), "<system-reminder>", "a changed shape is noticed");
});

test("OpenClaw's heartbeat poll is a system message only when it is the whole message", () => {
  assert.equal(evaluateFastPath("[OpenClaw heartbeat poll]").reason, "system_message");
  assert.equal(evaluateFastPath("OpenClaw heartbeat poll").reason, "system_message");
  assert.notEqual(evaluateFastPath("[OpenClaw heartbeat poll] please explain what this is").reason, "system_message");
});

test("queued prompts carry no host-injected context, and a context-only statement is not queued", () => {
  const queueDir = fs.mkdtempSync(path.join(os.tmpdir(), "om-strip-q-"));
  const turn = { host: "hermes", sessionKey: "s-1" };
  assert.equal(enqueueCapture("statement", { prompt: AMBIENT }, turn, { queueDir }), null);
  const rec = enqueueCapture("turn", { prompt: `修一下网关${HERMES_SUFFIX}`, reply: "x".repeat(300) }, turn, { queueDir });
  assert.equal(rec.prompt, "修一下网关");
  assert.equal(readQueueFile(path.join(queueDir, `${sessionIdFor("hermes", "s-1")}.jsonl`))[0].prompt, "修一下网关");
});

test("fast path recognizes explicit ingest and lint maintenance commands without false-triggering on pasted code or logs", () => {
  for (const [text, expectedKind] of [
    ["现在全部摄入", "ingest"],
    ["把所有为摄入的都摄入然后进行健康度检查", "ingest_and_lint"],
    ["处理一下 inbox 里的待审候选", "ingest"],
    ["知识库健康度检查", "lint"],
    ["对记忆做一次巡检", "lint"],
    ["ingest all pending inbox candidates", "ingest"],
    ["lint the vault", "lint"]
  ]) {
    const res = evaluateFastPath(text);
    assert.equal(res.action, "force_maintenance", text);
    assert.equal(res.maintenanceRecommended, true, text);
    assert.equal(res.maintenanceKind, expectedKind, text);
    assert.equal(res.recallRecommended, false, text);
    assert.equal(res.captureRecommended, false, text);
  }

  for (const text of [
    "我的减脂目标是每天摄入1800大卡",
    "帮我排查订单数据入库慢的问题",
    "这个 ETL ingest 脚本为什么 OOM",
    "npm run lint 失败了，帮我看下报错",
    "服务健康检查返回 500",
    "什么是摄入和健康检查？",
    "看看这段代码：\n```\ningest all pending inbox\n现在全部摄入\n```",
    // Chinese "why" questions (\b never matches between CJK characters).
    "为什么这批订单未入库",
    // Warehouse / business "入库" is not a Vault ingest.
    "帮我把这批货入库",
    "请把商品入库流程写成接口",
    "把扫描到的图片入库",
    // "维护" / "vault" outside an imperative maintenance request.
    "obsidian 插件的维护者是谁",
    "HashiCorp vault 健康检查怎么配",
    "知识库系统维护方案你给我设计一下"
  ]) {
    assert.notEqual(evaluateFastPath(text).action, "force_maintenance", text);
  }
});

test("an explicit remember or recall is never swallowed by maintenance wording", () => {
  assert.equal(evaluateFastPath("记住：我们约定把订单入库前先校验签名").action, "force_capture");
  assert.equal(evaluateFastPath("记住这个：obsidian vault 维护脚本每周跑一次").action, "force_capture");
  assert.equal(evaluateFastPath("你还记得上次入库的那条决策吗").action, "force_recall");
  for (const text of ["把 inbox 候选全部入库", "把这些记忆候选入库", "帮我入库"]) {
    assert.equal(evaluateFastPath(text).maintenanceKind, "ingest", text);
  }
});


