# 架构与名词

一句话：**Skill 是规则的主人，宿主接入层把它接进六个 Agent 宿主，记忆路由在每轮开头给一行建议，Laya 服务是路由用的本地模型（判断分 + Vault 检索），Vault 是存放记忆的 Markdown 文件。**

```mermaid
flowchart TD
  H["宿主：OpenClaw · Codex · Claude Code<br/>Antigravity · Hermes · OpenCode"] -->|每轮调用模型前的钩子| R["记忆路由<br/>Fast-Path → 记忆需求分 → Vault 语义匹配"]
  R <-->|本地调用| L["Laya 服务（~/.laya）<br/>判断：零样本 + 分类头<br/>检索：句向量模型"]
  R -->|一行 Obsidian Memory hint| A["Agent + obsidian-memory Skill"]
  A -->|召回 · 暂存 · 按需入库 · 巡检| V["Obsidian Vault<br/>00-System · 10-Global · 20-Projects · 30-Shared"]
  A -.->|可选：写入/关系的第二意见| L
```

路由是可选的优化层：`mode: off` 或 Laya 不可用时，Skill 照常工作，只是每轮都按"可能需要记忆"处理。

- **`mode: off`** 等于没有路由：不调模型、不加每轮提示，也不写任何本机文件（没有会话状态、Vault 索引、判断日志、整理队列，不做会话整理，`~/.laya` 里什么都不新增）。只剩常驻规则和 Skill，由 agent 自己判断；你说"记住"时 agent 照样按 Skill 写 Obsidian inbox，只是没有回合结束的兜底检查。
- **Laya 没装或没启动**（默认 `auto`）：不依赖模型的部分照常运行，包括 Vault 词重叠提示、会话延续、判断日志、整理队列和按结论词筛选的会话整理，这些文件都在 `~/.laya`。

## 名词表

| 名词 | 是什么 | 在哪 |
|---|---|---|
| 常驻规则 | 所有宿主都带的一句话："代码任务先用 obsidian-memory Skill，除非本轮提示说不需要" | 唯一来源 `lib/guidance.json` |
| 每轮提示（Obsidian Memory hint） | 路由在本轮开头加的一行 `[Obsidian Memory hint: …]`：*不需要记忆* / *先查记忆* / *用户要求保存*。只是建议 | `lib/prompt.js` |
| 召回（Recall） | Skill 里真正去搜 Vault 的步骤：只搜当前范围的 wiki / raw / checkpoints，必要时看 pending inbox | `SKILL.md` |
| 记忆需求分 | Laya 给出的 0–1 分，表示本轮是否需要长期记忆。服务接口仍叫 `/judge/recall` | `lib/laya-service/service.py` |
| 分类头（recall head） | 在 Laya 句向量上训练的逻辑回归，替代零样本打分 | `~/.laya/recall-head.json`，插件自带一份 |
| 持久性判断头（durable head） | 在 Laya 句向量上训练的逻辑回归，判断用户这句话是不是以后也要遵守的规则/偏好/决定；用 `laya label` 的 `d` 标注积累数据，`laya train --target durable` 训练 | `~/.laya/durable-head.json`，插件自带一份 |
| 检索器（retriever） | Laya 服务里另一个小模型（默认 `intfloat/multilingual-e5-small`；Apple Silicon 上用 MLX 运行，其他平台用 PyTorch，两者向量一致）：把本轮提示和 Vault 笔记都变成向量，回答"Vault 里有没有一篇笔记明显对应这句话" | `lib/laya-service/bert_embed.py`，笔记向量缓存在 `~/.laya/cache/vault-embeddings-v<版本>.bin`（float32 二进制；文件名带格式版本，开发版与已装版互不覆盖；`omem index` 可一次补齐） |
| 突出度（prominence） | 最相关笔记的相似度减去所有候选笔记相似度的中位数。绝对相似度分不开（同一项目的笔记和任务本来就都相似），突出度问的是"有没有一篇特别对得上" | `lib/memory-router/vault-index.js` |
| 项目远程地址（remotes） | `projects.yaml` 里项目的可选字段，记规范化后的 Git origin（`github.com/owner/repo`）。路径匹配不上时按它认出"同一个仓库在另一台电脑的另一个路径"，只追加路径、不新建项目。Git worktree 先按主检出目录匹配路径，再看远程地址，自身路径从不登记 | `lib/vault-transfer/projects.js` |
| 多项目入口（hubs） | `projects.yaml` 里项目的可选列表：其下启动的会话（如 Orca 各 bot 的文件夹）同时处理多个项目，目录本身不决定归属。整理时每条结论按模型标出的项目写入，声明它的项目只收讲入口本身的结论，判断不出的暂存；召回时提示里恰好点名一个项目就按它查。可选 `description` 一行话帮模型区分项目；可选 `aliases` 登记别名，提示里点名项目时连同代码目录名、仓库名一起识别（`rosterMentions`） | `lib/vault-transfer/projects.js`、`lib/memory-router/digest.js` |
| 导出包（export bundle） | `omem export` 生成的 `.tar.gz`（可加密）：`manifest.json` + `vault/` + `laya/`（标注与判断头）。`omem import` 先预演，再按文件合并进本机 Vault，不覆盖本地内容 | `lib/vault-transfer/` |
| 暂存（Capture） | Skill 把值得长期保存的内容写成 `inbox/` 下的 `pending-ingest` 候选 | `SKILL.md` |
| 入库（Ingest） | 只在用户要求时，把候选冻结为 raw 并整理进 wiki | `SKILL.md` |

## 写入由谁决定

**回合内只有 Skill 的规则能决定写入；回合外的自动暂存由会话整理（digest）按同一套硬规则在代码里执行。** 分两条路：

**一、显式要求：回合内，同步。** 用户说"记住……""写到 agent.md""记录一下这个坑" → Fast-Path 给出 *用户要求保存* 提示 → agent 按 Skill 在本轮结束前写 inbox 候选。这是唯一在回合内兜底的信号：路由在提问时记下目标 inbox 里最新候选的修改时间，回合结束时（OpenClaw `before_agent_finalize`、Codex 和 Claude Code 的 `Stop`）若没有比它更新、且不是整理自动写的候选（新建或原地更新都算），就要求模型再跑一轮补上，每次请求最多一次；只比较文件时间和文件时间，不依赖系统时钟；解析不到项目时检测覆盖所有项目的 inbox，指令里不指定 Global。**回合结束时仍未写入**（agent 没照做、宿主忽略了补跑、或宿主根本没有回合结束控制）的请求会以 `explicit` 记录进入整理队列，由整理把用户原话写成候选（`auto_kind: explicit-request`），所以"记住"不会悄悄丢失；已交给整理的请求不再在下一轮提醒，避免写两份。

**二、自动暂存：回合外，异步（`autoCapture: "digest"`，默认）。**

```mermaid
flowchart LR
  T["回合结束<br/>Codex / Claude Code Stop · OpenClaw agent_end<br/>Hermes post_llm_call · OpenCode session.execution.succeeded<br/>Antigravity 下一轮开始时 / 会话记录空闲后"] -->|提问 + 最终回复，脱敏；未写入的显式请求| Q["本地队列<br/>~/.laya/capture-queue/&lt;会话&gt;.jsonl"]
  P["提问时<br/>长期规则陈述 · 排错后说'好了'"] -->|statement / solved| Q
  Q -->|会话空闲 20 分钟，后台等待进程或下一个钩子拉起| D["会话整理 memory-digest.mjs<br/>大模型读整个会话，提取值得长期记的内容"]
  D -->|代码执行硬规则| I["项目 inbox/cand-&lt;uuid&gt;.md<br/>origin: auto-digest，pending-ingest"]
  D -->|会话没有项目 / 像是另一个项目的| H["暂存区 ~/.laya/state/held/<br/>下一轮问用户归属，最长 30 天"]
```

1. **入队**（`capture-queue.js`）：钩子只把本回合的提问和最终回复（≥ 200 字）追加到该会话的私有队列文件，写入前脱敏，不调用任何模型，毫秒级。只收真实用户回合：OpenClaw 的 cron / heartbeat / 系统回合和模型调用失败的回合不入队，最后一条回复为空或报错时不往历史里回找；同一问答重复上报只记一次。宿主自己发的通知（`isResumeNotice`：后台命令结束、CI 或子会话事件、子 agent 汇报、压缩摘要）不是用户的话，但 agent 常在这一轮才写出结论，所以照常入队，提取时标成“继续上一个请求”；其他会话的消息（`isAgentMessage`）标成另一个 agent 说的。队列按会话分文件：钩子追加到 `<会话>.jsonl`，整理开始前先把它原子改名为 `<会话>.<时间>-<pid>.claimed.jsonl` 再读，所以整理期间结束的回合会进新文件，不会随已领取的部分一起被删。Antigravity 没有回合结束钩子：上一轮在下一轮开始时入队，会话的**最后一轮**由钩子登记会话记录（`state/open-transcripts/`），等会话记录空闲 20 分钟后由整理补记。提问时的长期规则陈述（Laya 持久性判断头 ≥ 0.5，与召回提示互不排斥；或"以后……都……""统一用……""我对……过敏"这类确定性说法）、排错后用户说"好了/可以了"的确认也进队列，不再当场提示模型。显式"记住"的回合如果 agent 已经写了候选，标记 `staged`，整理时不再写第二份。
2. **整理**（`digest.js`、`scripts/memory-digest.mjs`）：某个会话 20 分钟没有新内容后开始整理。有队列但都还在进行中时，钩子会拉起一个后台等待进程（`--wait`，全机最多一个），它睡到会话空闲再整理，队列清空或 24 小时后退出，所以用户不再聊天也会整理；已经空闲的队列由下一个钩子直接拉起（同一时间只跑一个，两次之间至少隔 5 分钟）。也可以手动 `omem digest --now`。整理时：
   - **模型提取**（`llm-extract.js`，默认）：把会话的每轮提问和最终回复（agent 已为显式请求写过候选的回合除外）交给本机的一个大模型 CLI，问它哪些内容以后的会话还用得上、代码和 git 历史里又看不出来。按价值排序：决策和原因（产品范围、做什么不做什么、架构、谁负责什么）、用户定下的做法、用户本人的偏好（`global`）、环境事实；技术坑只在会反复踩到且代码里看不出来时才记。不记进度汇报、普通 bug 修复、用户的提问和报错本身、通用知识、后来被推翻的结论。每个会话最多 3 条（≥ 8 轮 4 条，≥ 20 轮 5 条）；超过约 3 万字的会话分段提取（每段最多 3 条）再合并一次。CLI 由 `omem extractor` 或 `OBSIDIAN_MEMORY_DIGEST_EXTRACTOR` 选；默认 `auto` 按 Codex（已登录，用用户在 Codex 里配置的模型）→ Claude Code → OpenClaw → Hermes 的顺序试本机装了的（`AUTO_ORDER`）。例如 `codex exec --ephemeral --ignore-user-config --disable hooks --disable plugins -s read-only --output-schema` 在空目录里运行，`hermes -z --ignore-rules`，`openclaw infer model run`；调用时都关掉本插件的路由，提取调用本身不会被捕获。选择按机器生效，所有宿主的会话都用它。调用失败时保留队列重试（`extract_failed`，7 天后放弃）；显式请求照常写。模型只提议，下面的硬规则照样由代码执行。
     - **默认标准是通用的**：提取、合并、筛查共用 `MEMORY_RULES`（`llm-extract.js`），先说什么值得留，再说什么不值得，不出现产品、文件、项目或行业。判错了就把对应那条原则说清楚，不往里加个案；测试会检查三份提示词都用它且不含这类词。2026-12-31 用 74 条真实候选比过筛查写法：“必须通过全部四条检验”只留 39 条，丢掉了用户的决定；现在的写法两次都留 51 条，改写前的清单式写法留 47 和 53 条。
     - **备用模型由用户选**：默认 `auto` 在本机 CLI 间轮换并记住能用的那个（`extractorChain`）。用户选定主用后只用它，除非另设了备用（`omem extractor --backup`，`digest-settings.js`，存 `~/.laya/digest.json`）；这时每次整理都从主用开始，失败才按顺序换（`backupChain`），不记住。提取和筛查共享本次已失败的模型，日志里记 `fallback`（替谁、为什么）。Antigravity（`agy`）只能由用户点名，不进 `auto`（每次多带约 2 万 token，额度常和 agent 共用）；调用时禁止命令、文件和 MCP，用完按编号删除这次的会话记录。
     - **提取之后再筛查**（`screen.js`）：第二次调用默认拒绝，说不清"忘了会出什么错"的不写，只在日志里计数；与某条待审候选同一主题的追加到那一条。默认用提取的那个模型，`omem screen` 可以另选或关掉。
     - **个人要求另外放**：用户想多记或少记哪类内容，写在自己的 Vault 里（`00-System/capture.yaml`，`capture-rule.js`，`omem capture-rule` 读写）。`runDigest` 每次筛查前读它，`buildScreenPrompt` 把它放在通用标准之后，两者不一致时以它为准；没有这个文件时提示词与原来逐字相同。只影响筛查，明确要求记住的内容（`explicit`）不经过这一步
     - **为什么换掉关键词选轮**：2026-10 用 9 月 84 个真实 Codex 会话（681 轮）离线回放（`scripts/replay-digest.mjs`），盲评裁判 + 用户抽检：旧办法 117 条候选里 48% 没有长期价值（用户陈述 63 条里 36 条是报错和临时需求），对池内有用记忆的召回 16%；模型提取 60 条、召回 62%，用户抽检 12 条里 8 条值得记、1 条不该记。用户对技术坑的评价明显低于决策和约定，于是提示词把决策和约定排在前面、技术坑收紧，条数上限随会话长度放宽，长会话分段；按用户口径校准过的裁判再比一次：有用率 73% → 86%，召回 57% → 67%，59 条里 1 条不该记，中位数每个会话 15 秒（88 次调用，0 失败，48 个会话不产出）。
   - **关键词选轮**（没有可用的 CLI，或 `OBSIDIAN_MEMORY_DIGEST_EXTRACTOR=off`）：整理前先唤醒本地模型（后台最多等 45 秒，用户的回合从不等），这样结论词不够的回复也能拿到 Laya 分。
   - **选结论**：最终回复有 ≥ 2 个结论词且其中至少一个是强结论词（根因 / 原因是 / 修法 / 已修复 / 决定 / 约定 / 规则……），或 Laya capture 分 ≥ 0.5，或之后被用户确认"好了"的回合；通用知识问答（"X 和 Y 的区别"）不算，除非用户确认了修复。
   - **按话题合并，只取最后一轮**：9 月的真实数据里，触发集中在同一个问题的连续排查中（有触发的会话平均 5.5 次，89% 的触发落在触发 ≥ 3 次的会话里），而 36 个多次触发的会话里有 12 个后来改口。所以同一话题只保留最后一轮结论；有检索器时按回复的语义相似度分话题（余弦 ≥ 0.91：在手写的结论对上，同一问题改口后的结论为 0.907～0.937，同项目不同问题为 0.85～0.911；尚未用真实数据校准），没有时整个会话算一个话题。每个会话最多 2 个话题、2 条用户陈述（分数高的优先）。
   - **硬规则在代码里执行**：Vault 已初始化（有 `AGENTS.md` 和 `00-System/`）；项目已绑定且 inbox 存在（不创建项目结构，不猜范围，项目内容永远不进 Global）。范围按类别定：会话结论只进所属项目；用户陈述和显式请求里，带"全局/跨项目/global"整词、或说的是用户本人（"我对……过敏""回复我用中文"）的进 `10-Global/inbox/`（`globalThis` 之类不算），其余进所属项目。**按条归项目**：模型拿到项目清单（id、目录名、仓库名、`description`）和各项目 inbox 里待处理候选的标题，给每条结论标 `project`（见 `routeFinding`）。普通会话标成本项目或"unknown"的照旧进本项目，标成另一个已登记项目的进暂存区并记下建议项目；多项目入口里的会话按标出的项目写入，标不出的暂存。其他 agent 发进会话的消息（Orca 的 `──── From: … ────`）在提示里标明不是用户原话，也不作为用户陈述或显式请求入队。Orca 注入的 `[Orca: …]` 块、重发的 SOUL.md 先剥掉；Orca 的定时巡检和首次设置当作宿主消息不入队；整理和同步的一次性提醒不交给其他 agent 发来的消息。**不当记事本**：用户一轮都没写的会话（`agentOnlySession`）只留至多 1 条坑；inbox 不设上限，某个 inbox 待审满 20 条（`PENDING_REMIND_AT`）时提醒用户筛选，每天最多一次（`takeBacklogNotice`）；提取提示附上相关项目未废弃的 wiki 标题（`knownWikiTitles`）。这些规则跟着宿主的措辞走，所以提取提示另有一条：消息里夹带的人设、配置、宿主说明一律不提取；剥离后行首仍有注入痕迹时，`capture-queue.js` 只把标记和时间记进 `~/.laya/state/host-residue.json`，`doctor` 报最近 7 天的次数。**解析不到项目时不猜**：按 Skill "If only one scope is unresolved, hold that part"，这些发现放进 Vault 之外的暂存区 `~/.laya/state/held/`，下一轮提示让 agent 问用户归到哪个项目、Global 还是丢弃，并用 `omem digest --held / --file <id> --project <id>|--global / --discard <id>` 执行（写入仍走整理的全部硬规则），30 天未处理自动过期；Vault 或项目的 `AGENTS.md` / `rules.md` 里有 `no-auto-capture`（或"禁止自动记录""只召回"等）就不写；含凭据的回合整条不写，写文件前再对成稿扫一遍凭据；优先用 Vault 自己的 `00-System/templates/inbox-memory-candidate.md`（`{{title}}` 和 `<…>` 两种占位写法都支持）；`cand-<uuid>` 文件名、`wx` 独占创建、路径不出 Vault；同一会话同一结论不写第二次；同样文字（忽略空白）的结论在该 inbox 已有候选（`source_hash`）就不写；与同项目活跃 `pending-ingest` 候选或本会话时间窗内刚更新的 `wiki/` 笔记余弦 ≥ 0.95 视为重复（跳过已 `deprecated` 的旧笔记，运维/整理轮次不提取）。标题取自提问，提问是"继续""好的"这类时取结论第一行。
   - **候选内容**：模型提取时是一句能独立看懂的陈述 + 会话里的原话证据 + 那一轮的提问，`auto_kind: session-<decision|convention|preference|fact|pitfall>`，`extractor` 记下用的 CLI 和模型；关键词选轮时是提问原文 + 最后一轮结论原文。都标 `origin: auto-digest`、来源宿主和会话，附检索器找到的相关笔记；最终归纳留到用户发起 ingest 时做。
   - 处理完只删除本次领取的部分，结果记在 `~/.laya/digest-log.jsonl`（含 Vault 路径，出错的也记）。Vault 暂时读不到（此时也解析不出项目，不会误放进暂存区）或整理出错时保留已领取的部分，下次和新回合一起再试；超过 7 天的也先整理，整理不了才删除并记日志。
   - **让用户知道**：下一轮提示里告诉 agent 整理暂存了几条候选（每批只说一次），由它在回复末尾用一句话告诉用户；`npm run doctor` 显示队列积压、上次整理时间、7 天内写入数和暂存区条数，并报出卡住或写满 2 MB 的队列、暂存待定的发现、索引超上限被裁掉的笔记和没注册 / 没批准的 Codex 钩子。`omem digest --stats` 统计候选最终的去向（待审 / 已 ingest / 被删），即保留率，用来校准门槛。
3. **其他模式**：`revise`（回合结束时让模型当场再跑一轮暂存，实测每次写入约 66 秒、平均每回合多 15～20 秒）、`remind`（下一轮提醒）、`off`（关闭自动暂存；显式要求照常）。`proactiveCapture: false` 关闭全部主动信号。

**对比回合内补跑**（`revise`）：digest 不让用户等（钩子毫秒级，补跑实测 4～66 秒），大模型调用在会话空闲后的后台进行、每个会话一次，硬规则由代码执行而不是靠模型读完 Skill，同一问题不重复记，也不会记下中途被推翻的结论；覆盖六个宿主（Antigravity 通过会话记录在下一轮开始时补记上一轮，最后一轮在会话空闲后由整理从会话记录补记）。代价是候选要到会话结束后才出现。

Laya 的 `capture` 判断（`obsidian-memory-laya-judge --capture`）在回合内只能作为已通过测试的候选的第二意见；在 digest 里它只用来补救结论词不够的回复。按分类在每轮主动建议写入的旧机制已移除（真实提示上 40 次触发 0 次正确）；配置里的 `layaCapture` 保留为无效兼容项。

入库时 Laya 的 `relation` 判断同样只是建议，不能授权合并、替代或删除。

## 每轮路由

"要不要查记忆"和"查哪一篇"是两个问题。只看单句文本的模型答不了前者（真实流量里需要记忆的提问几乎都靠显式规则就能抓到，剩下的取决于 Vault 里有什么）；检索能答后者。所以路由把两者合起来：

1. `fast-path.js`：含密钥 / 问候 → 跳过；明确要求保存 → *保存*；"全部摄入 / 知识库体检 / vault lint" → *记忆维护*；"还记得""去 obsidian 查""照老规矩" → *先查记忆*。
   - 这些规则对所有人一样，不含谁的个人说法。每个用户自己的说法在他的 Vault 里：`00-System/habits.yaml`（`habits.js`，`omem habit` 读写），`evaluateTurn` 在通用规则之后套用：整句或某个分句去掉“现在 / 一下 / 查询”这类词后等于记录的说法才算。带 `action` 的直接定路由，不带的只把意思告诉模型；用户在解释自己的说法时，提示 agent 当场记下来。其他 agent 发来的消息不套用。
2. 记忆需求分（Laya，优先用分类头），同一次调用顺带返回本轮提示的向量。通用知识、写作、询问助手本身的问题不会因分数偏高而查记忆。
3. `vault-index.js`：仅索引活跃 `wiki/`（含业务 `##` 节标题、折叠大代码块保留注释摘要、长文按 `##` 分段并取最高分聚合）与 `pending-ingest` 候选（排除 `index-*.md` / `raw-index.md` 与 `deprecated` 笔记，显式查历史无命中时可兜底），用检索器建向量缓存并结合文件 `stat` 签名即时失效，算本轮提示的突出度：
   - **强**（默认 ≥ 0.048）：改为 *先查记忆*，即使分数说不需要；提示里列出最相关的 1–3 篇笔记路径。
   - **弱**（≥ 0.038）：本轮不跳过，提示里点名这些笔记（只供参考，不要求先查）。
   - **两种匹配一致**：分数说不需要、也没有笔记突出时，若语义最接近的笔记正好也是词重叠最多的那篇，本轮不跳过，提示里点名这一篇（只供参考，不要求先查）。
   - 项目笔记很少（不足 5 篇）时以整个 Vault 为参照，同样能得出强或弱；得不出时再看词重叠。
   - 检索器不可用（旧服务、`--embed-model off`、`vaultSemantic: false`）时退回词重叠匹配，只补拿不准的轮次。
4. `turn-context.js`：会话延续；把判断写入本机 `~/.laya/decisions.jsonl` 供标注。
5. 输出：分数 ≥ 0.50 或强匹配 → *先查记忆*；分数 < 0.35 且无匹配 → *不需要记忆*；其余或 Laya 不可用 → 不加提示。模式 `off` / `auto`（出错放行）/ `strict`（出错拦截，仅 Codex、Claude Code、OpenClaw；其余宿主照样放行）。

在作者的 Vault 上（501 条真实无关提示 + 66 条针对 Vault 内容的提问）测得：只用分类头时误跳过 5%、召回 86%；加上检索突出度后误跳过 0%、召回 98%，无关提示仍有 83% 被跳过。Laya 自己的句向量做检索接近随机（AUC 0.39～0.57），所以检索器是单独的模型。

## 本机文件

插件在本机只用一个文件夹 `~/.laya`（和 Laya 服务共用；`LAYA_HOME` 可以改它的上级目录，与 `laya` 命令一致）。路径统一由 `lib/memory-router/paths.js` 给出。

| 位置 | 内容 | 能不能删 |
|---|---|---|
| `service.json` `service.sock` `daemon.pid` `venv/` `runtime/` | Laya 服务（从 `runtime/` 里的副本运行，不占用插件目录） | 用 `laya stop` / `laya uninstall` |
| `recall-head.json` `durable-head.json` | 用你的标注训练的判断头 | 删了回到插件自带的 |
| `labels*.jsonl` `testsets/` | 标注 | 你的数据 |
| `digest.json` | 会话整理用哪个模型：主用、备用、筛查（`omem extractor` / `omem screen` 写） | 删了回到默认 |
| `decisions.jsonl` | 每轮判断日志（供 `laya label`） | 可以 |
| `digest-log.jsonl` | 会话整理写了什么、跳过了什么 | 可以 |
| `capture-queue/` | 等待整理的回合（`<会话>.jsonl` 正在追加，`*.claimed.jsonl` 已被整理领取；整理后自动删除，超过 7 天且整理不了才删除） | 删了这些回合就不整理了 |
| `state/` | 会话状态、服务健康缓存、整理记录与锁、Antigravity 回合记录与会话记录登记、暂存区 `held/`、补算向量的暂停记录、宿主注入残留计数 `host-residue.json` | 可以，会重建（`held/` 里是等你决定的发现，删了就丢了） |
| `cache/` | Vault 索引和笔记向量 | 可以，会重建 |

旧版本放在 `~/.cache/obsidian-memory-plugin`（Windows 为 `%LOCALAPPDATA%\obsidian-memory-plugin`）的文件会在第一次运行时自动搬进来，旧文件夹清空后删除。

## 各宿主读哪些文件

每个宿主只认自己的格式，所以清单和配置位置无法合并；内容由单一来源生成，由测试和 `omem doctor` 保证一致。

| 宿主 | 插件清单 | 每轮钩子 | 常驻规则注入 | Vault 路径配置 | 安装 / 更新 |
|---|---|---|---|---|---|
| OpenClaw | `openclaw.plugin.json` + `index.js` | `before_prompt_build` / `before_agent_run`，回合结束 `before_agent_finalize` | 每轮 `prependContext` | `openclaw.json` → `agentConfigs.<agent>.vaultPath` | `openclaw plugins install <tgz> --force` |
| Codex | `.codex-plugin/plugin.json` + `hooks/hooks.json`（插件页 Hooks 一栏 Trust all 批准一次；根 `plugin.json` 不得声明 Agent Plugins `$schema`，否则 Codex 忽略钩子） | `UserPromptSubmit`，回合结束 `Stop` | `~/.codex/AGENTS.md` 受管区块 | 同一受管区块 | `codex plugin marketplace upgrade` + `codex plugin add` |
| Claude Code | `.claude-plugin/plugin.json` + `hooks/hooks.json`（与 Codex 同一份，启用插件即生效） | `UserPromptSubmit`，回合结束 `Stop` | `~/.claude/CLAUDE.md` 受管区块 | 同一受管区块 | `claude plugin install obsidian-memory --marketplace annual30k/obsidian-memory-plugin`；更新用 `claude plugin update` |
| Antigravity | `plugin.json` + `hooks.json` | `PreInvocation` | `~/.gemini/GEMINI.md` 受管区块 | 同一受管区块 | 放入发布包到 `~/.gemini/config/plugins/` |
| Hermes | `plugin.yaml` + `__init__.py` | `pre_llm_call` | 系统提示词区块 | `config.yaml` → `settings.vault_path` | `git clone` 到 `~/.hermes/plugins/obsidian-memory-plugin` + `hermes plugins enable`；更新用 `git pull`（`hermes plugins install` 会按 Agent Plugins 校验根 `plugin.json`，不支持） |
| OpenCode 2 | `opencode/plugin.js`（加载文件由 setup 写到 `~/.config/opencode/plugins/`） | `context` 加提示，`session.text.ended` / `session.execution.succeeded` 把回合入队；都在 `scripts/opencode-hook.mjs` 子进程里 | 不能补一轮，漏写的“记住”由整理补上；提示跟在当条用户消息后面 | `~/.config/opencode/obsidian-memory.json` | `npm run setup:opencode`（复制一份到 `~/.config/opencode/obsidian-memory-plugin`） |

`OBSIDIAN_MEMORY_VAULT` 环境变量可以覆盖以上任意一处。`package.json` 给 npm / OpenClaw 用，`.agents/plugins/marketplace.json` 是 Codex 的 marketplace 条目。版本号用 `npm run version:set -- X.Y.Z` 一次改齐，`tests/manifests.test.mjs` 在不一致时失败。

## 工具

两个命令：`omem` 是记忆库工具，不依赖 Laya（只有 `omem index` 用到 Laya 服务的检索模型），由各宿主 setup 链接；`laya` 只管 Laya 服务和模型。旧写法 `laya search` 等仍转给 `omem`。

| 命令 | 用途 |
|---|---|
| `omem export` / `import` | 导出包 / 导入本机 Vault（默认预演，`--yes` 写入） |
| `omem projects` | 项目在本机的路径与 Git remote；`bind` 绑定本机代码目录，`backfill-remotes` 补远程地址 |
| `omem search` | 只读分段检索 Vault（按项目隔离、默认跳过 `deprecated`，返回命中章节名与行号范围） |
| `omem inbox` | `review` 列出待审候选（只读）；`discard` 标为丢弃，`prune` 删除已丢弃的（都默认预演，`--yes` 执行） |
| `omem remote` / `sync` | 登记自建中心库（fast-note-sync-service）/ 与它双向同步（默认预演）；`sync watch` 常驻，秒级同步 |
| `omem index` | 一次补齐笔记向量（需要 Laya 服务） |
| `omem templates` | 检查 / 安装 / 升级 Vault 模板（按指纹区分当前版、旧版、改过、缺字段） |
| `omem ingest` | 入库的确定性部分：`freeze` 由候选生成 Raw（逐字节可复现），`complete` 校验后标记已入库 |
| `omem reconcile` | 两台电脑都入库同一候选后，记录"某页并入另一页"，让双方收敛 |
| `omem digest` | 立即整理已结束的会话，把结论暂存进 inbox（`--now` 包括未空闲的会话，`--dry-run` 只报告） |
| `omem extractor` | 会话整理用哪个模型提取，`--backup` 设备用 |
| `omem screen` | 用哪个模型筛查提取结果，或关掉筛查 |
| `omem capture-rule` | 你自己想记哪类内容，筛查时优先按它来 |
| `omem habit` | 你自己的说法是什么意思 |
| `omem doctor` / `check` | 只读体检：六个宿主的版本、安装方式、Vault 路径是否一致 / Vault 健康检查 |
| `laya install` / `start` / `stop` / `status` | 管理本地 Laya 服务（`status` 显示分类头和检索器；`start --embed-model off` 关闭检索器） |
| `laya label` | 标注积累的真实提示（y 先查记忆 / c 保存 / d 陈述长期规则 / n 不需要 / x 单句判断不了）；`--review` 校对已有标注 |
| `laya train` | 用标注训练分类头并自动重启服务；`--target durable` 训练持久性判断头 |
| `laya eval` | 在标注集上评估（`--errors` 列出误判） |
| `laya tune` / `calibrate-vault` / `bench` | 高级：比较 Laya 提问、校准 Vault 匹配阈值、性能基准 |

日常只需要 `laya label` → `laya train`。

## 文件地图

```text
skills/obsidian-memory/      Skill：SKILL.md + references/（Vault 结构、初始化、模板、ID 与恢复、依赖）
lib/guidance.json            常驻规则（唯一来源）
lib/prompt.js                每轮提示文字
lib/config.js                配置解析（各宿主共用）
lib/managed-block.js         AGENTS.md / CLAUDE.md / GEMINI.md 受管区块
lib/memory-router/           路由：fast-path、router、vault-index、turn-context、capture-queue、digest、llm-extract（整理时的模型提取）、screen（筛查）、digest-settings（用哪个模型）、capture-rule、habits、hook-host（分辨 Codex 与 Claude Code）、transcripts（Antigravity 会话记录）、paths（本机文件位置）、client、cache、circuit-breaker、auto-restart、schemas、security、cli
lib/laya-service/            Laya 服务（service.py）、检索器编码器（bert_embed.py）与插件自带分类头
index.js / __init__.py       OpenClaw / Hermes 适配器
opencode/plugin.js           OpenCode 适配器（在 OpenCode 里运行，判断交给 scripts/opencode-hook.mjs）
scripts/*-hook.mjs           Codex 与 Claude Code 共用（提问、Stop）/ Antigravity / OpenCode 钩子
scripts/memory-digest.mjs    会话整理（后台自动运行，或 omem digest）
scripts/search-vault.mjs     只读分段检索 CLI（omem search）
scripts/replay-digest.mjs    离线回放：用真实历史会话对比整理的选法（build / baseline / extract / pool / report）
scripts/setup-*.mjs          各宿主配置向导
scripts/laya-service.mjs     laya 命令入口（服务与模型）
scripts/omem.mjs             omem 命令入口（记忆库工具）
scripts/*-vault.mjs          omem 各子命令的实现；另有 extractor-model、screen-model、capture-rule
lib/vault-transfer/          导出包、导入合并、projects.yaml 与 Git remote
lib/vault-sync/              omem remote / sync：fns 客户端、双向同步、后台同步、watch、token 存放
lib/vault-inbox.js           omem inbox 的审阅、丢弃、清理；lib/pruned-candidates.js 记下已清理的候选，避免同步后又回来
lib/opencode-settings.js     OpenCode 适配器的设置
lib/cli-link.js              把 omem 链接到 ~/.local/bin
lib/vault-ingest.js          入库的确定性步骤（冻结 Raw、标记完成）
lib/vault-transfer/stream.js     流式导出导入（tar + 分段 gzip + 可选加密），已压缩格式原样存放，内存占用恒定
lib/vault-transfer/sync-base.js  三方比较的共同祖先：按对方电脑分开的本机记录（~/.laya/state/sync/）、导出包里的 syncedByDevice、--base
lib/vault-transfer/reconcile.js  导入时按候选 id 对账与合并记录（00-System/reconciliation.jsonl）
lib/vault-templates.js       Vault 模板的分类、安装与升级；lib/template-hashes.json 是各版本模板指纹（scripts/build-template-hashes.mjs 生成）
scripts/doctor.mjs           体检
scripts/set-version.mjs      同步版本号
```
