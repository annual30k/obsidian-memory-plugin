const SENSITIVE_PATTERNS = [
  // Conservative credential label check (no min length required, catches password=hunter2, secret: xyz, etc.)
  /(?:password|passwd|pwd|client[_-]?secret|api[_-]?key|auth[_-]?token|access[_-]?key|private[_-]?key)\s*[:=]\s*\S+/iu,
  // Environment variable secret exports
  /(?:export\s+)?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY)\s*=\s*\S+/iu,
  // JWT tokens (3 base64url segments separated by dots)
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
  // Quoted keys in JSON / YAML / code: "apiKey": "…", 'token': '…'
  /["'](?:api[_-]?key|apikey|secret|client[_-]?secret|token|access[_-]?token|refresh[_-]?token|auth[_-]?token|password|passwd)["']\s*[:=]\s*["'][^"'\s]{8,}["']/iu,
  // Chinese labels: "密码是 hunter22", "密钥：…", "令牌为 …"
  /(?:密码|口令|密钥|秘钥|私钥|令牌)\s*(?:是|为|[:：=])\s*\S{6,}/u,
  // Credentials inside a URL: postgres://user:pass@host, https://user:token@host
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]+@/iu,
  // OpenAI / Anthropic / generic "sk-" keys, including sk-proj-, sk-ant-api03-, sk-svcacct-
  /\bsk-[a-zA-Z0-9]{20,}\b/u,
  /\bsk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9][A-Za-z0-9_-]{23,}/u,
  // Stripe live/test keys
  /\b[rsp]k_(?:live|test)_[A-Za-z0-9]{16,}\b/u,
  // Slack tokens
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/u,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{35}\b/u,
  // Hugging Face, GitLab, npm tokens
  /\bhf_[A-Za-z0-9]{30,}\b/u,
  /\bglpat-[A-Za-z0-9_-]{20,}/u,
  /\bnpm_[A-Za-z0-9]{36}\b/u,
  // GitHub Personal Access Tokens & Fine-Grained Tokens
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{82}\b/u,
  // AWS Access Key IDs
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  // Private Key Blocks
  /-----BEGIN\s+[A-Z\s]+PRIVATE KEY-----/u,
  // HTTP Authorization Bearer tokens
  /Bearer\s+[a-zA-Z0-9._~+/-]{10,}/iu
];

// Codex's own background task that proposes suggestions ("# Overview … Generate 0 to 3 hyperpersonalized
// suggestions …", 2026-09-28) is sent through UserPromptSubmit like a user turn. OpenClaw's heartbeat poll is
// only a system message when it is the whole message (a chat bridge keeps "[OpenClaw heartbeat poll] please
// explain" as real chat). Orca's scheduled read-only run ("Look around: find what is waiting on your owner and
// suggest up to 5 next steps …") and its first-run setup of a new bot ("## First run … Orca: you were just
// created. Start your first-run setup. …", also left alone once its "## First run" list is stripped) are the
// app, not the owner, talking to a bot. The Claude desktop app sends its usage-limit notices ("[Usage limit
// reached; …]", "[Earlier usage-limit notes no longer apply. …]") as turns of their own (2026-12-10). So are
// Hermes' scheduled jobs, and the digest's own extraction, merge and screening prompts: a host CLI used as the
// model may run its hooks on that call despite the capture-off variables (`hermes -z` does), and capturing it
// makes the digest extract its own extractions without end.
const SYSTEM_MESSAGE = /^(?:__[A-Za-z0-9_]{3,}__\s*$|\[Usage limit reached;|\[Earlier usage-limit notes no longer apply\b|\[cron:[^\]\n]*\]|\[OpenClaw cron wake\]|\[?OpenClaw heartbeat poll\]?\s*$|# Overview\s+Generate \d+ to \d+ hyperpersonalized suggestions|Look around: find what is waiting on your owner\b|## First run\s+- You are new\.[\s\S]*\nOrca: you were just created\. Start your first-run setup\.[^\n]*\s*$|(?:<orca-first-run>[\s\S]*?<\/orca-first-run>\s*)?Orca: you were just created\. Start your first-run setup\.[^\n]*\s*$|\[Orca sent this automation run\. No person sent a new message\.\]|Tidy-up: tidy your memory using your chats since your last tidy-up\.|\[IMPORTANT: You are running as a scheduled cron job\b|You review a finished chat session between a user and an AI coding\/assistant agent and decide what\b|A long chat session was reviewed in parts for the user's long-term memory\b|You screen findings proposed for a user's long-term memory\b)/u;
// Orca's scheduled run may list "Idle or stale items …" (a "<<< … >>>" block) before its "Look around:" line.
const ORCA_LOOK_AROUND = /^Look around: find what is waiting on your owner\b/mu;

// Context a host or bridge adds to the user's message, which is not the user's words. Seen on real turns:
// Codex wraps blocks such as <in-app-browser-context source="ambient-ui-state">, <environment_context>,
// <codex_internal_context>, <recommended_plugins> and "# AGENTS.md instructions … <INSTRUCTIONS>"; Hermes
// appends "[Hermes runtime context]" and a mobile chat bridge appends "[<name> mobile bridge]" and
// "[<name> mobile turn]" (sourceRunId / sessionKey metadata) paragraphs (an ambient-UI block was staged
// as a "user statement", 2026-09-29). Claude Code puts <system-reminder> blocks (worktree notes, the desktop
// app's instructions) before the user's words (staged as "the user's request", 2026-12-10).
const HOST_CONTEXT_BLOCK = /<((?:[a-z]+[_-])+context|orca-first-run|recommended_plugins|INSTRUCTIONS|system-reminder)\b[^>]*>[\s\S]*?<\/\1>/gu;
const HOST_CONTEXT_HEADING = /^# AGENTS\.md instructions\b[^\n]*$/gmu;
const HOST_CONTEXT_PARAGRAPH = /(?:^|\n)\[(?:Hermes runtime context|[A-Za-z][A-Za-z0-9_-]{0,39} mobile (?:bridge|turn))\][\s\S]*?(?=\n[ \t]*\n|$)/gu;
// Orca puts its notes to a bot before the owner's message: "[Orca: your other chats …]" with "<<< … >>>" data,
// "[Orca: your items in Needs you … ]" and the like, each a bracketed block that ends with "]" at a line end,
// its data either inside the brackets or in one or more "<<< … >>>" blocks (optionally labelled Added:/Removed:/Changed:)
// right after them. Needs-you blocks may also be followed by a fixed "If your owner's message answers one…" note.
const ORCA_FENCE = "\\n<<<[ \\t]*(?:\\n(?!>>>[ \\t]*(?:\\n|$))[^\\n]*)*\\n>>>[ \\t]*(?=\\n|$)";
const ORCA_DATA_TAIL = `(?:\\n(?:Added|Removed|Changed):[ \\t]*)?${ORCA_FENCE}`;
const ORCA_BODY = `(?:(?!\\n<<<[ \\t]*(?:\\n|$))[\\s\\S]|${ORCA_FENCE})*?`;
const ORCA_NEEDS_YOU_TAIL = "(?:\\n(?:[ \\t]*\\n)?If your owner's message answers one[\\s\\S]*?(?=\\n[ \\t]*\\n|\\n\\[(?:Orca: |Your |You )|$))?";
const ORCA_NEEDS_YOU_BLOCK = new RegExp(
  `(?:^|\\n)\\[Orca: your items in Needs you\\b${ORCA_BODY}\\][ \\t]*(?:${ORCA_DATA_TAIL})*${ORCA_NEEDS_YOU_TAIL}(?=\\n|$)`,
  "gu"
);
const ORCA_CONTEXT_BLOCK = new RegExp(
  `(?:^|\\n)\\[Orca: ${ORCA_BODY}\\][ \\t]*(?:${ORCA_DATA_TAIL})*(?=\\n|$)`,
  "gu"
);
// Its one-line notices about the bot's own files ("[Your MEMORY.md changed outside this chat …]",
// "[You have no skills from linked projects now; …]"), optionally followed by Added:/Removed:/Changed: data blocks.
// "[Your memory/ topic files changed …]" also names each file on a line of its own ("Changed: memory/a.md").
const ORCA_NOTICE = new RegExp(
  `(?:^|\\n)\\[(?:Your (?:(?:MEMORY|SOUL)\\.md|memory/ topic files) |You have no skills )[^\\n]*\\][ \\t]*(?:\\n[A-Z][a-z]+: memory/[^\\n]*|${ORCA_DATA_TAIL})*(?=\\n|$)`,
  "gu"
);
// What its automations reported while the owner was away, one "- <time>, <name>, finished: …" line each.
const ORCA_AUTOMATION_RESULTS = /(?:^|\n)\[Since your last message: \d+ automation results?\b[^\n]*(?:\n- [^\n]*)*\][ \t]*(?=\n|$)/gu;
// When a chat moves to another agent, Orca repeats the whole earlier chat before the owner's new message. It was
// judged and queued where it took place, and its old requests are not made again. Only what follows the closing
// line is new; without one there is nothing new. The earlier chat can itself quote a closing line, so the last counts.
const CARRIED_OVER = /^\s*\[Conversation context carried over from an earlier agent\b(?:[\s\S]*\n\[End of prior conversation context\b[^\n]*\]|[\s\S]*$)/u;
// When a bot's SOUL.md changed, Orca sends the whole new persona ("[Your SOUL.md was updated; …]" and the
// file) before its other notes: it is the bot's configuration, not the owner's words. It ends where the next
// Orca note starts ("[Orca: …", "[Your …", "[You …"); without one only the notice line is dropped.
const ORCA_SOUL_RESEND = /(?:^|\n)\[Your SOUL\.md was updated[^\n]*\]/u;
const ORCA_NEXT_NOTE = /\n\n(?=\[(?:Orca: |Your |You ))/u;

// When Orca's own bot rules change it resends them first: "[Orca rules update: your name and the Tools and
// Rules below replace …]", "Your name is …", "## Tools" and "## Rules" lists (seen 2026-12-10: its rule text
// fired explicit recall on every resend). A new bot's first turns likewise carry "[Orca: you are in your first
// run …]" and a "## First run" list. Each ends where the next note or another agent's mail ("──── From:",
// sometimes right after the last rule line) starts; without one, after its last list (each item one "- "
// line); without that, only the notice line is dropped.
const ORCA_RULES_UPDATE = /(?:^|\n)\[Orca rules update\b[^\n]*\]/u;
const ORCA_FIRST_RUN = /(?:^|\n)\[Orca: you are in your first run\b[^\n]*\]/u;
const ORCA_RESEND_NEXT = /\n(?:[ \t]*\n)?(?=─{3,}[ \t]*From:)|\n\n(?=\[(?:Orca: |Your |You ))/u;
const listSectionEnd = (heading) => new RegExp(`\\n## ${heading}[ \\t]*\\n(?:[ \\t]*\\n)*(?:- [^\\n]*(?:\\n(?:[ \\t]*\\n)*|$))*`, "u");
const ORCA_RULES_LIST_END = listSectionEnd("Rules");
const ORCA_FIRST_RUN_LIST_END = listSectionEnd("First run");

function stripOrcaResend(text, startRe, nextRe, fallbackEndRe = null) {
  const start = startRe.exec(text);
  if (!start) return text;
  const after = start.index + start[0].length;
  const rest = text.slice(after);
  const next = nextRe.exec(rest);
  if (next) return text.slice(0, start.index) + rest.slice(next.index);
  const end = fallbackEndRe?.exec(rest);
  return text.slice(0, start.index) + (end ? `\n\n${rest.slice(end.index + end[0].length)}` : rest);
}

function stripOrcaSoulResend(text) {
  return stripOrcaResend(text, ORCA_SOUL_RESEND, ORCA_NEXT_NOTE);
}

function stripOrcaRulesUpdate(text) {
  const out = stripOrcaResend(text, ORCA_RULES_UPDATE, ORCA_RESEND_NEXT, ORCA_RULES_LIST_END);
  return stripOrcaResend(out, ORCA_FIRST_RUN, ORCA_RESEND_NEXT, ORCA_FIRST_RUN_LIST_END);
}
// Codex puts attached files first and the request after this heading.
const CODEX_REQUEST_MARKER = /\n## My request:\s*\n/u;

// Messages the host app sends into a session as a turn of their own (Claude Code, OpenCode; 2026-12: 100 of 1404
// logged turns, 8 of them taken for a question about the past). Two kinds:
// - a notice that lets the agent go on with what the user asked: a finished background command, a CI or
//   side-session event, a subagent's report, the summary left by compaction;
// - a message from another session or agent.
// Each opening is matched with what the host writes right after it, so a user asking about a tag is not taken
// for one. The closing tag may be missing: the queue and the log keep only the start of a long message.
const NOTICE_OPENING = "<(?:task-notification>\\s*<task-id>|background-result\\s+kind=\"|conversation-checkpoint>\\s*The following is a summary\\b|agent-message\\s+from=\"[^\"\\n]*\"[^>\\n]*>\\s*\\[Subagent hand-back\\]|(?:ci-monitor|side-sessions)-event>(?=[\\s\\S]*?<\\/|[\\s\\S]{200}))";
const PEER_OPENING = "<(?:cross-session-message|agent-message)\\s+from=\"";
const HOST_NOTICE = new RegExp(`^\\s*${NOTICE_OPENING}`, "u");
const PEER_MESSAGE = new RegExp(`^\\s*(?!${NOTICE_OPENING})${PEER_OPENING}`, "u");
const HOST_MESSAGE_BLOCK = new RegExp(`^\\s*(?=${NOTICE_OPENING}|${PEER_OPENING})<([a-z-]+)[\\s\\S]*?<\\/\\1>\\s*`, "u");

/**
 * What the user wrote after such messages. With nothing after them the text stays (from the first message of
 * another agent on, if there is one), so the caller can tell what kind it is.
 */
function stripHostMessages(text) {
  let rest = text;
  let peer = null;
  for (let m; (m = HOST_MESSAGE_BLOCK.exec(rest)); rest = rest.slice(m[0].length)) {
    if (peer === null && PEER_MESSAGE.test(rest)) peer = rest;
  }
  return rest.trim() ? rest : peer ?? text;
}

/** The user's own words: `text` without host-injected context (see above). */
export function stripHostContext(text) {
  if (typeof text !== "string") return "";
  let out = text.replace(CARRIED_OVER, "");
  const marker = /^\s*# Files mentioned by the user:/u.test(out) ? CODEX_REQUEST_MARKER.exec(out) : null;
  if (marker) out = out.slice(marker.index + marker[0].length);
  out = stripOrcaSoulResend(stripOrcaRulesUpdate(out.replace(HOST_CONTEXT_BLOCK, "").replace(HOST_CONTEXT_HEADING, "").replace(HOST_CONTEXT_PARAGRAPH, "")));
  return stripHostMessages(out)
    .replace(ORCA_NEEDS_YOU_BLOCK, "")
    .replace(ORCA_CONTEXT_BLOCK, "")
    .replace(ORCA_NOTICE, "")
    .replace(ORCA_AUTOMATION_RESULTS, "")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

// What host-injected text looks like at a line start: if any is left after stripHostContext, a host (Orca)
// probably changed its wording and the rules above no longer match it. Checked on the user's request only.
const HOST_RESIDUE = /^(?:<\/?system-reminder>|\[Orca: |\[Orca rules update\b|\[Your (?:SOUL|MEMORY)\.md |\[Your memory\/ topic files |\[You have no skills |\[The skills from your linked projects\b|\[Since your last message: |<\/?orca[-_]|Orca: you were just created\b|<(?:task-notification|background-result|conversation-checkpoint|cross-session-message|agent-message|ci-monitor-event|side-sessions-event)\b|<<<[ \t]*$)/mu;

/** The marker of host-injected text left in an already stripped message (e.g. "[Orca: "), or null. */
export function hostContextResidue(stripped) {
  if (typeof stripped !== "string") return null;
  const m = HOST_RESIDUE.exec(stripped);
  return m ? m[0].trim() : null;
}

/** True when a non-empty message is host-internal: only host context, or a host's own job prompt (see SYSTEM_MESSAGE). */
export function isSystemMessage(text) {
  if (typeof text !== "string" || !text.trim()) return false;
  const own = stripHostContext(text);
  return !own || SYSTEM_MESSAGE.test(own) || ORCA_LOOK_AROUND.test(own);
}

// Sent by the app, not typed, to pick up a turn that was cut off (Orca after a restart or a refused model). It asks
// for nothing new, so there is nothing to look up; but the reply it gets finishes the user's own request, so unlike
// a system message the turn is still queued for the digest.
const RESUME_NOTICE = /^(?:Orca restarted(?:\. Resume the original unfinished user task\b|, so your previous reply was cut off\b)|Continue where you left off\. Retry with the same models you were using\b)[^\n]*$/u;

/** True when the whole message only lets the agent go on with the user's request (see RESUME_NOTICE, HOST_NOTICE). */
export function isResumeNotice(text) {
  if (typeof text !== "string") return false;
  const own = stripHostContext(text);
  return RESUME_NOTICE.test(own) || HOST_NOTICE.test(own);
}

// A message another agent sent into this session, not the user typing: Orca's orchestration delivers
// handoffs, questions and status reports between bots as "──── From: <sender> (<id>) (<kind>) ────"
// (often with a "[Payload: {…}]" line). It may relay the user's request, but its wording is the sender's.
// One-line bracketed notices the host puts first ("[You have no skills from linked projects now; …]") may precede it.
// A Claude Code session started by another session gets that session's brief as its first turn ("Background
// (from the session that started this one): … Task: …", 2026-12-10): the other session's words, not the user's.
// So does a worker an Orca coordinator dispatched ("You are working inside Orca, …. You are a dispatched worker.").
const AGENT_MESSAGE = /^(?:\s*You are working inside Orca\b[^\n]*\bYou are a dispatched worker\.|(?:\s*\[[^\n]*\][ \t]*\n)*\s*─{3,}[ \t]*From:[^\n]*─{3,}[ \t]*(?:\n|$)|\s*Background \(from the session that started this one\):)/u;

/** True when `text` is a message from another agent (see AGENT_MESSAGE, PEER_OPENING), not the user's own words. */
export function isAgentMessage(text) {
  if (typeof text !== "string") return false;
  const own = stripHostContext(text);
  return AGENT_MESSAGE.test(own) || PEER_MESSAGE.test(own);
}

const TRIVIAL_GREETINGS = new Set([
  "你好", "您好", "hi", "hello", "hey",
  "谢谢", "多谢", "thx", "thanks", "thank you",
  "好的", "好", "ok", "okay", "收到", "明白",
  "早", "早安", "晚安", "再见", "bye"
]);

const PAST = "(?:之前|上次|上回|以前|过去|此前)";
const HOW_OR_WHY = "(?:怎么|怎样|如何|为什么|为何|为啥)";
const DECIDED = "(?:决定|约定|商量|商定|敲定|选定|选用|选择了|选[了的]|定[的了下])";
const WITHIN = "[^。！？?!\\n]"; // stay inside one sentence
const LOOK_UP = /(?:回忆|检索|查找|搜索|查一下|找一下|回忆一下|翻一下).*(?:记忆|知识库|之前|上次|历史|决策|踩坑|偏好|pitfall|decision|preference)/u;
const GO_TO_VAULT = /(?:查看|查查|查一下|去查|查|看看|去看|去|结合|通过|使用|用|参考|对照|翻翻?)\s*(?:一下\s*)?(?:obsidian(?![-\s]*memory)|vault|知识库)/iu;
// "检查一下知识库的健康度" asks for a check of the Vault, not for something in it.
const HEALTH_OF_VAULT = /(?:记忆|知识库|笔记库|vault|wiki|obsidian)\s*(?:库|笔记)?\s*(?:的\s*)?健康(?:度|程度|状况)/iu;

const EXPLICIT_RECALL_PATTERNS = [
  /(?:@memory|#memory)\b/iu,
  LOOK_UP,
  /(?:之前|上次|过去).*(?:怎么解决|怎么配置|怎么处理|方案是什么|结论是什么|讨论了什么|踩过什么坑)/u,
  // "How / why was X decided before", "what did we settle on last time". Decided here because Laya scores some
  // of them below the threshold (0.476 for "之前为什么决定用 e5") and gives no verdict while it is slow or its
  // breaker is open. "定" needs 的/了/下 after it, so "怎么定义", "怎么定位" and "定时" stay with Laya.
  new RegExp(`${PAST}${WITHIN}{0,40}?${HOW_OR_WHY}${WITHIN}{0,8}?${DECIDED}`, "u"),
  new RegExp(`${HOW_OR_WHY}${WITHIN}{0,6}?${PAST}${WITHIN}{0,16}?${DECIDED}`, "u"),
  new RegExp(`${PAST}${WITHIN}{0,40}?(?:决定|约定|商定|敲定|定)(?:了|的)?是?(?:什么|哪)`, "u"),
  /\b(?:recall|search memory|check memory|previous solution|past decision|lookup memory)\b/iu,
  // "Do it the way we did / agreed before": explicit references to earlier work or conventions.
  // Laya scored several of these near 0 during tuning, so they are decided here.
  /(?:照|按)(?:老规矩|惯例|之前|上次|以前|我们|咱们|团队)/u,
  /(?:和|跟|同)(?:上次|之前|以前|上回)一样/u,
  /(?:延续|继续)(?:前面|之前|上次|昨天|前天|上周)/u,
  /(?:咱们|我们)(?:定的|约定|商量好|说好)/u,
  // "Did we write this down anywhere?": asking whether a record already exists.
  /(?:有没有|是否|有无|之前)(?:记录|记下|记过|写过|存过|沉淀)/u,
  /\b(?:did we (?:note|record|write down|document)|do we have (?:a )?(?:note|record))\b/iu,
  // "Why did we do X back then": asking for the reason behind an earlier decision.
  /(?:当时|当初|那时候?)(?:为什么|为何|怎么|是怎么|选了?|定了?|用了?)/u,
  // Not decided here: "改成之前的", "撤销上次的提交", "继续没做完的". Labelled real prompts showed these
  // mostly depend on the current conversation or on git history, not on long-term memory.
  // "Do you remember ...", "I remember there was ...", "did it all go into long-term memory?"
  /(?:还记得|你记得|记得吗|我记得|记不记得)/u,
  /(?:写到|写入|写进|记到|存到|沉淀到)了?.{0,8}(?:记忆|obsidian|vault|知识库).{0,4}(?:了吗|了没|没有)/iu,
  /\b(?:remind me|how did we|what did we|last few (?:releases|times)|do you remember)\b/iu,
  // Explicitly sending the agent to the knowledge base: "去obsidian中验证", "通过obsidian去查找", "结合vault看看".
  // ("obsidian-memory" is the plugin's own name, not the Vault.)
  GO_TO_VAULT,
  /\b(?:as usual|like (?:last time|before)|the way we (?:agreed|decided|did it)|where we left off|did we (?:decide|agree|settle)|we (?:agreed|decided|settled) on|our (?:usual|conventions?|agreed))\b/iu
];

const EXPLICIT_REMEMBER_PATTERNS = [
  // "记住密码 / 记住我 / 记住登录状态" is a login feature, not a request to remember something.
  // "标记一下", "登记下来", "登记住址" are other verbs that end in 记.
  /(?<![标登])记住(?!密码|账号|帐号|用户名|登录|我的?(?:账号|帐号|密码|登录)?(?:[\s，。！？,.!?的]|$))|(?:存入记忆|记入知识库|记录这个|记录一下|(?<![标登])记(?:一下|下来)|别忘了)/u,
  // "写到 agent.md 中", "写入到 obsidian 中", "沉淀成长期记忆", "给你定一条规则".
  /(?:写到|写在|写进|写入到?|记到|存到)\s*(?:agents?\.md|claude\.md|gemini\.md|obsidian|长期记忆|记忆|vault|知识库)/iu,
  /沉淀(?:成|为|到)?(?:长期)?记忆|(?:给你)?定(?:一|几)?条规则|这(?:一)?条(?:规则|原则)你/u,
  // "那帮我记忆吧", "这个要长期记忆", "把这个记录放到agent.md中".
  /帮我记(?:忆|下|住)|(?:要|需要|作为)长期记忆|(?:放到|放进|加到|加进|同步到|更新到)\s*(?:agents?\.md|memory(?:\.md)?|长期记忆)/iu,
  // "记录下来：……", "以后记得……", "记得下次……" ("我记得……" / "记得吗" are recall, see above).
  /记录下来|(?:以后|下次|之后|往后)(?:都)?(?:要)?记得|记得(?:以后|下次|之后|往后)/u,
  /\b(?:remember (?:this|that)|don'?t forget|do not forget|keep (?:this|that) in mind|note (?:this|that) down|save (?:this|that|it) (?:to|in) (?:memory|the vault|obsidian)|save to memory|(?:record|store) (?:this|that|it) (?:in|to|into) (?:memory|the vault|obsidian|your notes))\b/iu
];

const EXPLICIT_PITFALL_PATTERNS = [
  /(?:踩坑|踩了个坑|排坑|避坑|排错教训|复盘教训|bug教训)/u,
  /\b(?:pitfall|bug lesson|gotcha|troubleshooting lesson)\b/iu
];

// Explicit memory-maintenance directives (ingest / lint). Evaluated against ownWords() and scoped to
// memory/vault vocabulary so pasted code, ESLint errors, or DB/nutrition discussions do not match.
// "摄入" is this skill's own word for Ingest; "入库" is common business wording (warehouse stock-in,
// database writes), so it only counts next to a memory noun or as a bare command ("全部入库").
const MEMORY_NOUN = "(?:inbox|候选|待审候选|待入库|记忆候选|记忆|知识库|笔记库|vault|wiki|obsidian\\s*(?:库|笔记))";
const EXPLICIT_INGEST_PATTERNS = [
  /(?:现在|请|帮我|帮忙|把|将|全部|批量|逐条|统一|未|为|待).{0,12}摄入/u,
  /^(?:请|帮我|帮忙|现在)?(?:全部|批量|开始|执行)?(?:摄入|入库)(?:一下|吧)?[。.!！~]*$/u,
  new RegExp(`${MEMORY_NOUN}.{0,12}(?:摄入|入库)`, "iu"),
  new RegExp(`(?:处理|整理|清理|导入|入库|摄入)\\s*(?:一下\\s*)?(?:inbox|候选|待审候选|待入库|记忆候选)`, "iu"),
  /\b(?:ingest|process)\s+(?:the\s+)?(?:all\s+)?(?:pending\s+)?(?:inbox|candidates?|memory|notes?)\b/iu
];
// Every one names the memory. What a bare "健康度" means differs from user to user: see habits.js.
const EXPLICIT_LINT_PATTERNS = [
  /(?:记忆|知识库|笔记库|vault|wiki|obsidian).{0,6}(?:健康(?:度|程度|状况|检查)|巡检|体检|lint)/iu,
  /(?:记忆|知识库|笔记库|vault)\s*维护/iu,
  /\b(?:(?:lint|health[\s-]?check)\s+(?:the\s+)?(?:vault|wiki|memory|obsidian)|(?:run|do)\s+(?:a\s+)?(?:memory|vault|wiki)\s+(?:lint|health[\s-]?check))\b/iu
];
// Moving the memory between machines (`omem export` / `omem import`). Only next to a memory noun, so
// "导出 Excel" or "导入数据库" stay ordinary tasks.
const TRANSFER_NOUN = "(?:记忆|知识库|笔记库|记忆库|vault|obsidian\\s*(?:库|笔记|vault))";
const EXPLICIT_EXPORT_PATTERNS = [
  new RegExp(`(?:导出|备份|打包)(?:一下|一份)?\\s*(?:我的|整个|全部|所有)?(?:的)?\\s*${TRANSFER_NOUN}`, "iu"),
  new RegExp(`${TRANSFER_NOUN}.{0,8}(?:导出|备份|打包|迁移到|迁到|搬到|转移到)`, "iu"),
  /(?:迁移|搬|转移)(?:到|去)(?:另一台|另外一台|新的?)(?:电脑|机器|mac|设备)/iu,
  /\b(?:export|back\s*up|migrate)\s+(?:the\s+|my\s+)?(?:memory|memories|vault|knowledge\s+base)\b/iu
];
const EXPLICIT_IMPORT_PATTERNS = [
  new RegExp(`(?:导入|恢复|还原|合并)(?:一下)?\\s*(?:这个|这份|那个|我的)?(?:的)?\\s*${TRANSFER_NOUN}(?:包|备份|导出包|文件)?`, "iu"),
  new RegExp(`${TRANSFER_NOUN}(?:包|备份|导出包).{0,8}(?:导入|恢复|还原)`, "iu"),
  /(?:导入|import).{0,40}obsidian-memory-export-[\w.-]*\.tar\.gz/iu,
  /\b(?:import|restore)\s+(?:this\s+|the\s+|my\s+)?(?:memory|memories|vault)(?:\s+(?:bundle|backup|export))?\b/iu
];
const INGEST_FALSE_POSITIVE_CONTEXT = /(?:大卡|卡路里|热量|蛋白|碳水|脂肪|营养|饮食|饮水|水分|数据库|数据表|mysql|postgres|sqlite|redis|etl|sql|入库接口|入库慢|写库|仓库|库存|出库|货|商品|物料|采购|订单)/iu;
const LINT_FALSE_POSITIVE_CONTEXT = /(?:接口|服务|集群|容器|节点|网关|端口|http|k8s|pod|nginx|liveness|readiness|hashicorp|consul|secret)/iu;
// Next to an ingest request a health check is the memory's.
const LINT_AFTER_INGEST = /健康(?:度|检查)|巡检|体检|\blint\b/iu;
// No \b here: between two CJK characters \b never matches, so "为什么这批订单未入库" slipped through.
const MAINTENANCE_PURE_QUESTION = /^(?:什么是|何为|怎么理解|为什么|为啥)|^(?:what is|what does|how does|why)\b|(?:是什么|是什么意思|原理是什么)[？?]?$|(?:怎么|如何|怎样)(?:配|配置|写|做|实现|设计|理解)/iu;

// A general knowledge question ("X 和 Y 有什么区别", "默认是多少", "what is ...") that does not point at
// this user's own work. Such questions share words with Vault notes by chance, so they should not be
// pushed to recall by a Vault match or a lukewarm Laya score.
const GENERIC_QUESTION_PATTERNS = [
  /(?:和|与|跟|vs\.?|versus).{1,40}(?:有什么|有啥|的)?(?:区别|差别|不同|关系)/iu,
  /(?:默认(?:是|值|的)|是什么意思|什么原理|原理是什么|怎么(?:输出|实现|解析|计算|创建|写一个)|如何(?:实现|输出|解析|计算|创建))/u,
  /(?:支持哪些|能用.{1,20}吗|是.{1,12}吗$)/u,
  /^(?:explain|what is|what's|what are|how do i|how to|difference between|is there a way)\b/iu,
  /\b(?:difference between|vs\.?)\b/iu,
  // Writing requests with the whole brief in the text: "写一篇关于灯塔历史的短文", "用 200 字介绍一下茶叶的历史".
  /(?:写|生成|起草)(?:一篇|一首|一段|一份)?.{0,24}(?:文章|作文|短文|诗|故事|文案)|^(?:用\s*\d+\s*字)?介绍一下/u,
  // Questions about the assistant itself or live facts: "你现在的版本是什么", "你可以生成图片吗", "明天天气".
  /你(?:现在)?(?:的)?(?:版本|是什么模型|是哪个模型|是最新的?版本)|你(?:可以|能|会)(?:生成|画|做|写|识别).{0,12}吗|几个可用的模型|天气/u
];
const SELF_REFERENCE = /(?:我们|咱们|我的|我之前|我说过|你之前|你上次|这个项目|本项目|项目里|项目中|仓库里|之前|上次|以前|当时|当初|原来|记得|规定|约定|规矩|惯例|\b(?:we|our|us|my|last time|previously|earlier)\b)/iu;

// A statement of something that should still hold later: a rule or convention ("以后提交信息都用中文",
// "测试统一放 tests/", "别再用 npm"), or a lasting personal fact or preference ("我对花生过敏",
// "我的减脂目标是每天 1800 大卡"). Deterministic backup for the durable-statement head, which scores
// personal facts low. Only used to queue the prompt for the session digest, never to hint or enforce.
const DURABLE_STATEMENT_PATTERNS = [
  /(?:以后|今后|往后|从现在起|从今天起|接下来)[^。！？?!]{0,30}?(?:都|一律|统一|必须|一定要|不要|别|不再|只用|改用|改成)/u,
  /(?:我们|咱们|团队|项目)?(?:约定|规定|惯例|规矩)(?:是|为|好了|一下)?[:：，,]?/u,
  /(?:统一|一律)(?:用|使用|采用|放|放在|写|走)|(?:别|不要|禁止)再?(?:用|使用)\S/u,
  /我(?:对.{1,12}过敏|不吃|不喝|吃素|偏好|习惯(?:用|于)|更喜欢|喜欢用)/u,
  /我的.{0,12}(?:目标|偏好|习惯|过敏|饮食|作息|工作时间|时区)(?:是|为|定为|[:：])/u,
  /\b(?:from now on|going forward|always use|never use|by default,? use|we (?:always|never|agreed))\b/iu
];
const QUESTION_SHAPE = /[?？]\s*$|(?:吗|呢|么|嘛)\s*[。.!！~]?\s*$|(?:什么|哪个|哪些|哪里|怎么|如何|为什么|为啥|是否|有没有|是不是)|^(?:what|how|why|which|is|are|do|does|did|can|could|should)\b/iu;

// Narrower than QUESTION_SHAPE: a save request may contain "怎么" or "为什么" in what it asks to keep.
const ASKS_BACK = /[?？]\s*$|(?:吗|呢|么|嘛)\s*[。.!！~]?\s*$|还记得|你记得(?!以后|下次|之后|往后)|记不记得|记得吗|^(?:do|did|can|could|will) you\b/iu;

export function looksLikeDurableStatement(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (trimmed.length < 4 || trimmed.length > 300 || QUESTION_SHAPE.test(trimmed)) return false;
  return DURABLE_STATEMENT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

// Quoted, pasted or code text is data the user shows, not a request: "记住" inside it does not count.
// In a long message (a pasted document, a host's own task prompt) only the opening and closing lines are
// where a request to save sits; "Remember that Codex can …" 5 000 characters into Codex's suggestion
// prompt, or a pasted note quoting "记住", is not one.
const LONG_TEXT = 800;
const EDGE = 300;
function ownWords(text) {
  const edges = text.length > LONG_TEXT ? `${text.slice(0, EDGE)}\n${text.slice(-EDGE)}` : text;
  return edges
    .replace(/```[\s\S]*?```/gu, " ")
    .replace(/`[^`\n]*`/gu, " ")
    .replace(/[“"「『][^”"」』\n]{0,400}[”"」』]/gu, " ")
    .split("\n").filter((line) => !/^\s*>/u.test(line)).join("\n");
}

export function isGenericQuestion(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 160 || SELF_REFERENCE.test(trimmed)) return false;
  return GENERIC_QUESTION_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** Replace every credential-looking match with a marker. Returns { text, redacted }. */
export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return { text: typeof text === "string" ? text : "", redacted: false };
  let out = text;
  let redacted = false;
  for (const pattern of SENSITIVE_PATTERNS) {
    const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g");
    out = out.replace(global, () => { redacted = true; return "[REDACTED]"; });
  }
  return { text: out, redacted };
}

export function containsSensitiveContent(text) {
  if (typeof text !== "string") return false;
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text));
}

export function detectScope(text) {
  if (typeof text !== "string") return "project";
  // Whole words only: "globalThis", "global.css" or "npm i -g" are not a request for the Global scope.
  if (/(?:全局|跨项目|所有项目|\bglobal(?:ly)?\b(?![.\w])|\buser-wide\b)/iu.test(text)) {
    return "global";
  }
  return "project";
}

export function evaluateFastPath(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    return {
      action: "skip",
      reason: "empty_text",
      recallRecommended: false,
      captureRecommended: false,
      captureCategory: null,
      score: null,
      scope: null
    };
  }

  // Host-injected context is not the user's: a message that is nothing else is a host-internal message.
  const trimmed = stripHostContext(text);
  if (!trimmed) {
    return {
      action: "skip",
      reason: "system_message",
      recallRecommended: false,
      captureRecommended: false,
      captureCategory: null,
      score: null,
      scope: null
    };
  }

  // 1. Sensitive Secret Shield
  if (containsSensitiveContent(trimmed)) {
    return {
      action: "skip",
      reason: "sensitive_content",
      recallRecommended: false,
      captureRecommended: false,
      captureCategory: null,
      score: null,
      scope: null
    };
  }

  // 1b. Host-internal messages, not the user's words: OpenClaw memory-core's "__openclaw_memory_core_…__"
  // dreaming token (it ran without a cron trigger and was staged as a "user statement", 2026-09-27),
  // "[cron:<id> <name>] …" job prompts and "[OpenClaw cron wake]".
  if (SYSTEM_MESSAGE.test(trimmed) || RESUME_NOTICE.test(trimmed) || HOST_NOTICE.test(trimmed)) {
    return {
      action: "skip",
      reason: "system_message",
      recallRecommended: false,
      captureRecommended: false,
      captureCategory: null,
      score: null,
      scope: null
    };
  }

  // 2. Trivial Greetings / Acknowledgments
  if (trimmed.length <= 20) {
    const cleaned = trimmed.toLowerCase().replace(/^[!?,.，。！？\s]+|[!?,.，。！？\s]+$/gu, "");
    if (TRIVIAL_GREETINGS.has(cleaned)) {
      return {
        action: "skip",
        reason: "trivial_greeting",
        recallRecommended: false,
        captureRecommended: false,
        captureCategory: null,
        score: null,
        scope: null
      };
    }
  }

  const scope = detectScope(trimmed);
  const own = ownWords(trimmed);
  const ownTrimmed = own.trim();
  const question = ASKS_BACK.test(ownTrimmed);
  const recallAsked = EXPLICIT_RECALL_PATTERNS.some((pattern) => pattern.test(trimmed));

  // 3. Explicit Remember / Note-taking Intent. Checked before recall so "记住，我们约定……" keeps its
  // end-of-turn check. A question about the past or about what was saved ("你还记得……吗", "写进记忆了吗")
  // stays a recall; a request phrased as a question ("你看这些有需要沉淀成长期记忆的吗") is still a save.
  if (!(question && recallAsked) && EXPLICIT_REMEMBER_PATTERNS.some((pattern) => pattern.test(own))) {
    return {
      action: "force_capture",
      reason: "explicit_remember_intent",
      recallRecommended: false,
      captureRecommended: true,
      captureCategory: "decision",
      ...(recallAsked ? { alsoRecall: true } : {}),
      score: 1.0,
      scope
    };
  }

  // 4. Explicit Recall Intent
  for (const pattern of EXPLICIT_RECALL_PATTERNS) {
    if (pattern.test(trimmed) && !((pattern === LOOK_UP || pattern === GO_TO_VAULT) && HEALTH_OF_VAULT.test(own) && !/之前|上次|过去|历史/u.test(own))) {
      return {
        action: "force_recall",
        reason: "explicit_recall_intent",
        recallRecommended: true,
        captureRecommended: false,
        captureCategory: null,
        score: 1.0,
        scope
      };
    }
  }

  // 4a. Moving the memory to or from another machine (export / import bundle).
  if (!MAINTENANCE_PURE_QUESTION.test(ownTrimmed)) {
    const exportMatch = EXPLICIT_EXPORT_PATTERNS.some((pattern) => pattern.test(own));
    const importMatch = EXPLICIT_IMPORT_PATTERNS.some((pattern) => pattern.test(own));
    if (exportMatch || importMatch) {
      return {
        action: "force_maintenance",
        reason: "explicit_maintenance_intent",
        maintenanceRecommended: true,
        maintenanceKind: importMatch ? "import" : "export",
        recallRecommended: false,
        captureRecommended: false,
        captureCategory: null,
        score: 1.0,
        scope
      };
    }
  }

  // 4b. Explicit Memory Maintenance Intent (Ingest / Lint). After remember and recall, so "记住：……入库……"
  // stays a save and "你还记得上次入库的决策吗" a recall.
  const ingestMatch = !MAINTENANCE_PURE_QUESTION.test(ownTrimmed) &&
    !INGEST_FALSE_POSITIVE_CONTEXT.test(ownTrimmed) &&
    EXPLICIT_INGEST_PATTERNS.some((pattern) => pattern.test(own));
  const lintMatch = !MAINTENANCE_PURE_QUESTION.test(ownTrimmed) &&
    !LINT_FALSE_POSITIVE_CONTEXT.test(ownTrimmed) &&
    (EXPLICIT_LINT_PATTERNS.some((pattern) => pattern.test(own)) || (ingestMatch && LINT_AFTER_INGEST.test(own)));
  if (ingestMatch || lintMatch) {
    return {
      action: "force_maintenance",
      reason: "explicit_maintenance_intent",
      maintenanceRecommended: true,
      maintenanceKind: ingestMatch && lintMatch ? "ingest_and_lint" : (ingestMatch ? "ingest" : "lint"),
      recallRecommended: false,
      captureRecommended: false,
      captureCategory: null,
      score: 1.0,
      scope
    };
  }

  // 5. Explicit Pitfall Intent ("记一下这个坑"); "这个库有哪些踩坑点？" is a question, left to Laya.
  for (const pattern of EXPLICIT_PITFALL_PATTERNS) {
    if (!question && pattern.test(own)) {
      return {
        action: "force_capture",
        reason: "explicit_pitfall_intent",
        recallRecommended: false,
        captureRecommended: true,
        captureCategory: "pitfall",
        score: 1.0,
        scope
      };
    }
  }

  // 6. Ambiguous: Consult Laya
  return { action: "consult_laya", reason: "needs_judgment" };
}
