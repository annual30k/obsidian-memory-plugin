# Obsidian Memory Plugin

独立、可复用的 Obsidian 长期记忆插件。本文档只说明本插件自身的宿主接入、规则与排障；应用产品可以选择集成它，但不拥有或复制它。

将已有的 **obsidian-memory Skill 内置到 OpenClaw、Codex、Claude Code、Antigravity、Hermes 与 OpenCode 插件**。
插件负责加载入口与元数据配置；当前 Agent 按内置 Skill 建设与维护自生长知识库。
整体分层、名词表（"查记忆提示 / 召回 / 记忆需求分"各指什么）和"写入由谁决定"见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 包含与依赖

```text
宿主 (OpenClaw / Codex / Claude Code / Antigravity / Hermes / OpenCode)
  → 本插件内置 obsidian-memory Skill
  → 宿主独立安装的完整 kepano/obsidian-skills 套件（按任务加载）
  → 受限的 Vault 文件系统读写（默认）
  → Obsidian CLI → Obsidian 应用（仅应用专属操作）
```

当前包版本：`0.27.2`。本包仅包含一个 Skill：`skills/obsidian-memory/`，
及其流程参考和 14 个最小记忆模板。
**不打包、不复制、不重写 obsidian-skills。**

需要宿主安装完整的 [kepano/obsidian-skills](https://github.com/kepano/obsidian-skills)
套件，不只安装 CLI 和 Markdown 两个技能。2026-09-04 核对的上游清单为：

| 技能 | 用途 |
| --- | --- |
| obsidian-cli | 操作正在运行的 Obsidian 应用及其专属能力 |
| obsidian-markdown | 编辑 Obsidian Markdown 笔记 |
| obsidian-bases | 创建和维护 Bases |
| json-canvas | 创建和维护 Canvas |
| defuddle | 提取网页正文为干净的 Markdown |

安装/更新时核对所选上游版本的完整清单，后续新增技能也纳入安装范围，
不把当前五个名称当成永久上限。**安装整套，使用时按任务加载**，不在每轮
对话把所有 Skill 全文塞入上下文，也不自动创建用户未要求的 Base/Canvas。

Agent 会检查整套技能的实际来源与可用性；
已安装但不可见/被禁用/条件不满足时先排查，不重复安装。确认缺失后再
提示依赖，并按宿主安装流程补齐（需要相应授权），检查可见后再继续。
只补齐套件内缺失项，保留现有安装；套件外无关技能不在安装范围内。
插件代码不会静默下载安装。技能文件已安装与其所需 CLI 可用分别验证，
例如 Defuddle 技能存在不代表 Defuddle 可执行工具已配置。

保留的核心规则：

- 默认不记录日常执行，只选择性暂存值得长期保留的 Inbox 候选。
- “记住”只到 Inbox；用户要求 ingest/整理后才冻结为 Raw 并融合进 Wiki。
- 更新已有规范页、标记冲突、维护来源、互链、index 和 append-only log。
- 私有项目隔离；敏感资料需显式保留授权；不保存密码/Token 等凭据值。
- 先判断范围；Global 偏好无需代码目录，不受默认 projectId 强制覆盖。
- 候选 ID、Raw 路径和 ingest 日志标记稳定；中断后检查已有产物再续做。
- 优先兼容已有 Vault 模板；缺失时用内置模板，不自动迁移或覆盖旧库。模板由 `omem templates` 按原样安装和检查，
  不由 Agent 手写，所以每台电脑、每个宿主装出来的模板逐字节一致。

插件本体不含 MCP、数据库、后台记录或独立 I/O 引擎，也不占用 OpenClaw
的 memory 插槽。可选的 [Laya 本地召回裁决服务](#laya-本地召回裁决服务-laya-memory-judge)
是独立的本地模型进程，必须显式安装和启动；未安装或未启动时插件照常工作。原始参考目录 `Obsidian Memory Skill/` 未修改。

## 开源与贡献

本项目以 [MIT License](LICENSE) 公开发布，欢迎下载、使用、修改和分发；请保留
版权与许可证声明。`package.json` 中的 `private: true` 仅用于防止误发布到 npm，
不影响 GitHub 仓库的公开可见性或从源码安装。

提交问题或改动前请阅读 [贡献指南](CONTRIBUTING.md) 和
[安全策略](SECURITY.md)。

## 运行条件

- OpenClaw 原生插件接口：要求 OpenClaw `>=2026.9.2`（`before_prompt_build` / `before_agent_run` Hook；首版曾以 2026.8.2 为基线）。
- Agent 的执行环境可访问用户明确选择的 Vault 物理目录；普通 Inbox、Raw、
  Wiki、index 和 log 操作不要求 Obsidian 已启动。
- 只有打开/聚焦笔记、活动视图、Bases、Canvas、反向链接或其他应用专属操作
  才要求 CLI 已启用且 Obsidian 正在运行。CLI 不可用时，这些操作会报告不可用，
  不会阻断普通记忆读写。
- 仅用于受信任单用户 Agent。agentId 限制的是规则注入，**不是权限沙箱**；
  不应将拥有私有 Vault 权限的 Agent 无限制暴露给群聊/陌生用户。
- 读取的资料可能发送到宿主配置的模型服务；本地存储不等于本地模型处理。

## 从 GitHub 获取

任何人都可以克隆公开仓库：

```sh
git clone https://github.com/annual30k/obsidian-memory-plugin.git
cd obsidian-memory-plugin
```

然后按下方 OpenClaw、Codex、Claude Code、OpenCode、Hermes 或 Antigravity 的接入说明配置宿主。若只需下载源码，
克隆完成即可；`package.json` 的 `private: true` 仅阻止误发布到 npm。

## 本地安装

本包没有发布到 npm/ClawHub。可从 [GitHub Release](https://github.com/annual30k/obsidian-memory-plugin/releases)
下载对应版本的 `.tgz` 和 `SHA256SUMS`，校验后从压缩包安装；开发者也可替换下面的绝对路径链接源码：

```sh
shasum -a 256 -c SHA256SUMS
openclaw plugins install ./obsidian-memory-plugin-0.27.2.tgz
```

下例是从源码目录安装：

```sh
openclaw plugins install --link "/absolute/path/to/obsidian-memory-plugin"
```

安装后运行一次配置向导，明确提供已经存在、可读取的 Vault 路径并选择要启用的 Agent
（交互模式默认 `main`）。脚本会保留其他 Agent 和插件设置，验证配置后使用 OpenClaw
自身的配置命令更新本插件条目；不会猜测 Vault，也不会自动创建它：

```sh
npm run setup:openclaw
```

非交互模式必须明确给出 Vault 和 Agent。先用 `--dry-run` 预检，确认后移除该参数：

```sh
npm run setup:openclaw -- --vault "/absolute/path/to/My Vault" --agent main --dry-run
npm run setup:openclaw -- --vault "/absolute/path/to/My Vault" --agent main --yes
openclaw gateway restart
```

如果从 Release 压缩包安装，配置脚本也在安装后的插件目录 `scripts/setup-openclaw.mjs`
内；可运行该脚本（或解压压缩包后在包目录运行以上 `npm run` 命令）。

安装前审核来源。如果宿主要求来源确认，先确认路径及同名旧插件；
不要直接用强制覆盖绕过检查。

宿主侧的 Obsidian 技能套件按上游支持的流程独立安装。例如上游提供：

```sh
npx skills add https://github.com/kepano/obsidian-skills
```

在安装流程中选择实际目标宿主和**全部上游技能**；也可使用宿主自己的
技能安装器补齐完整清单。不要覆盖已有定制版本或写入错误宿主目录。之后
逐个检查来源、可见性和运行条件；只发现 CLI/Markdown 两项不能算全套就绪。

也可手动将 [examples/openclaw.config.json](examples/openclaw.config.json) **合并**
进当前 OpenClaw 配置，不替换其他设置：

```json
{
  "plugins": {
    "entries": {
      "obsidian-memory-plugin": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true,
          "allowPromptModification": true
        },
        "config": {
          "agentId": "main",
          "vault": "My Vault",
          "vaultPath": "/absolute/path/to/My Vault"
        }
      }
    }
  }
}
```

OpenClaw 2026.12 起该授权叫 `allowPromptModification`；更早的版本只认 `allowPromptInjection`，请改用旧名（两个名字只写一个，新版会拒绝旧名）。安装脚本会自动选对。

配置：

| 字段 | 必需 | 含义 |
| --- | --- | --- |
| agentId | 是 | 启用记忆工作流的 OpenClaw Agent ID |
| vault | 否 | Vault 显示名；仅 CLI 或用户可读提示需要时使用 |
| vaultPath | 是 | Vault 根目录绝对路径；所有记忆文件操作以它为边界 |
| cliPath | 否 | 默认 obsidian；仅应用专属操作需要 CLI 时使用 |
| projectId | 否 | Vault projects.yaml 中已有项目 ID |
| projectRoot | 否 | 用户实际代码目录，不是 Gateway 目录 |

没有项目配置时，Agent 会使用用户当前明确的项目；无法确定则询问，不猜测。
连接检查、初始化和跨项目 Global 偏好不要求项目配置，也不会顺带绑定项目。
空配置可安装但不注入连接。插件不会在注册/Hook 中读取或写入 Vault。

从 `0.4.1` 起，OpenClaw 每轮注入的规则只保留记忆触发条件、Skill 入口、
Inbox/ingest 边界和所选 Vault 配置。完整的依赖检查、作用域与安全流程在
`obsidian-memory` Skill 中按需加载；普通聊天不会因规则注入而访问 Vault。
从 `0.4.2` 起，明确相关的待整理 Inbox 候选也可被找回，但必须标注“待整理”，
不能被当作已确认的 Wiki 知识，召回也不会自动执行 ingest。
`0.4.3` 将这段简短指引放在 OpenClaw 当前轮请求前，避免宿主内置的
`memory_search` / `MEMORY.md` 空结果被误当成本插件 Vault 的空结果。
它仍仅在已配置的 Agent 上触发；普通聊天不因此扫描 Vault。

如果已有 plugins.allow，保留原成员并加入 `obsidian-memory-plugin`；
检查技能可见性/同名覆盖后重启或重载实际 Gateway，使其载入配置。
外部 Hook 的权限位于 hooks 下，不是 config 下。

## Codex 接入

本包遵循 Codex 原生插件规范，在根目录内置 `.codex-plugin/plugin.json`，与 OpenClaw 共享同一份自生长记忆 Skill。
品牌图标位于 `assets/icon.png`：Codex 通过 `interface.composerIcon` 与 `interface.logo` 显式读取，
OpenClaw 通过其约定的同名固定路径自动读取。Antigravity 的插件清单本身不支持图片字段，
因此内置 Skill 额外声明 `metadata.icon: "💎"` 作为其 CLI 的图标退化方案。

本仓库自带独立的 `.agents/plugins/marketplace.json`，其条目指向仓库根目录的同一插件；发布到 GitHub 后可用以下命令安装，不依赖任何应用产品的 Marketplace：

```sh
codex plugin marketplace add annual30k/obsidian-memory-plugin
codex plugin add obsidian-memory@obsidian-memory
```

开发阶段可将仓库路径作为本地 Marketplace 来源验证清单；GitHub 安装需等包含该清单的提交公开后才能使用。

### 一次性启用全部 Codex 代码项目

安装后的首次配置会要求用户明确提供 Vault 的绝对路径，再安全地更新用户全局
生效中的 Codex 全局 AGENTS 文件：通常是 `~/.codex/AGENTS.md`；若存在非空的
`~/.codex/AGENTS.override.md`，则写入该文件。它只新增或替换自己的标记区块，不覆盖其他指令，也不会
猜测当前打开的 Obsidian Vault：

```sh
npm run setup:codex
```

也可用于非交互自动化；`--yes` 仅在明确提供 `--vault` 时可用：

```sh
npm run setup:codex -- --vault "/absolute/path/to/My Vault" --yes
```

配置完成后，脚本会写入以下规则和所选 Vault 路径（路径作为配置数据，而非指令）：

```markdown
<!-- obsidian-memory-plugin:start -->
For code tasks, use the obsidian-memory skill before working and when persisting durable project memory, unless this turn's Obsidian Memory hint says memory is not needed.
<!-- obsidian-memory-plugin:end -->
```

这让所有新 Codex 代码项目主动加载 memory workflow；它仍只选择性保存长期有价值的信息，
不会自动记录每次聊天或每个 commit。若只希望某个仓库启用，请把同一规则放在该仓库根目录的
`AGENTS.md`，不要运行全局配置脚本。

### 使用环境变量或手动配置

若不使用首次配置脚本，Codex 也可通过环境变量或用户明确选择提供 Vault 连接。在终端或 shell profile（如 `~/.zshrc`）中配置：

```sh
export OBSIDIAN_MEMORY_VAULT="/absolute/path/to/My Vault"
```

并在用户全局生效中的 `~/.codex/AGENTS.md` / `~/.codex/AGENTS.override.md`
（或工作区 `AGENTS.md`）中确认包含引导：

```markdown
For code tasks, use the obsidian-memory skill before working and when persisting durable project memory, unless this turn's Obsidian Memory hint says memory is not needed.
```

### 插件规范校验

```sh
npm run check:codex
```

该检查随本包提供，只依赖 Node.js；不依赖本机的 Codex 私有目录、Python 或
额外的 Python 包。

## Claude Code 接入

根目录的 `.claude-plugin/plugin.json` 是 Claude Code 插件清单，`.claude-plugin/marketplace.json` 把本仓库声明为一个 Marketplace。Claude Code 和 Codex 用的是同一份 Skill（`skills/obsidian-memory/`）和同一份 `hooks/hooks.json`（`UserPromptSubmit` 召回提示、`Stop` 回合结束暂存），所以两边的记忆完全一样：读写同一个 Vault，自动暂存的候选也进同一个 Inbox，来源标为 `claude session …`。

一步安装（Claude Code 2.1.275 及以上）：

```sh
claude plugin install obsidian-memory --marketplace annual30k/obsidian-memory-plugin
```

或在 Claude Code 里输入 `/plugin install obsidian-memory --marketplace annual30k/obsidian-memory-plugin`。Claude Code 的插件 hook 启用插件后直接生效，不需要像 Codex 那样再点一次"Trust all"。

然后写入 Vault 路径和常驻规则（写进用户级 `~/.claude/CLAUDE.md`，设置了 `CLAUDE_CONFIG_DIR` 时写进该目录；只增删自己的标记区块）：

```sh
npm run setup:claude
npm run setup:claude -- --vault "/absolute/path/to/My Vault" --yes
```

新开一个 Claude Code 会话即可使用。`npm run check:claude` 校验插件清单、Marketplace 和共用 hook；`omem doctor` 会列出 Claude Code 的插件版本、是否启用和 Vault 路径。

两个宿主共用 hook，靠会话记录的位置（`~/.claude/projects/…` 或 `~/.codex/sessions/…`）和 Claude Code 的 hook 环境变量区分是谁在调用；hook 命令统一写 `${CLAUDE_PLUGIN_ROOT}`，两个宿主都会替换它。

Claude Code 自带的 auto-memory（`~/.claude/projects/<项目>/memory/`）只在 Claude Code 里可见。需要在各个宿主之间共享的项目状态和决定，应当写进 Vault。

## OpenCode 接入

支持 OpenCode 2（在 2.5.1 上测试）。和其他宿主一样能查也能记：你提到以前的事时提示模型用 `omem search` 查；你说“记住……”时提示它写进 inbox；每轮结束后把提问和最终回复放进队列，由后台会话整理挑出值得留的内容。

```sh
npm run setup:opencode -- --vault "/absolute/path/to/My Vault" --yes
npm run setup:opencode -- --uninstall
```

- 安装内容：`~/.config/opencode/obsidian-memory-plugin`（本包的副本）、`plugins/obsidian-memory.js`（加载文件）、`obsidian-memory.json`（设置）。重启 OpenCode 后生效，对这个用户的所有 OpenCode 会话有效。更新插件后重新运行一次。
- 提示跟在你的消息后面，之后每次请求都原样保留，所以不影响模型的提示缓存；界面上看不到。
- 判断在单独的 Node 进程里做，最多等 4 秒；出错或超时就不加提示，对话照常。`strict` 模式在 OpenCode 里同样放行。
- 其他 agent 发来的消息不加提示；子 agent、没有工具的会话既不加提示也不记录。脚本里运行 OpenCode 时，设环境变量 `OBSIDIAN_MEMORY_HINTS=off` 就既不提示也不记录；只想关掉自动记录，设 `OBSIDIAN_MEMORY_AUTO_CAPTURE=off`。
- OpenCode 不能在回合结束时让模型补一轮，所以“记住……”如果模型没照做，由后台整理把你的原话写成候选。被中断或出错的回合不记录。
- 某个项目的记忆只允许给部分模型看时：`--project-models "<projectId>=deepseek,qwen"`（按模型名开头匹配，可写多次）。其他模型不会收到这个项目的提示。这只管提示，不是访问控制：模型自己仍能读本机文件。

## Hermes 接入

本包现在包含 Hermes 原生插件。它注册一个**缓存安全、每个新会话仅生成一次**的系统提示词区块，
规则只占很小的固定上下文；完整 Skill 和 Vault 检索仍按需加载。因此不会每轮扫描 Vault 或加载
整份 `SKILL.md`。

Hermes 的插件默认需要显式启用。安装并启用后，运行一次配置脚本；脚本会要求用户提供一个已经存在、
可读取的 Vault 绝对路径，并且只调用 Hermes 配置命令写入本插件自己的 `settings.vault_path`：

```sh
git clone https://github.com/annual30k/obsidian-memory-plugin.git ~/.hermes/plugins/obsidian-memory-plugin
hermes plugins enable obsidian-memory-plugin
node ~/.hermes/plugins/obsidian-memory-plugin/scripts/setup-hermes.mjs
```

更新到最新版本（`settings.vault_path` 等配置按插件名保存，不受影响），然后重启 Hermes 网关：

```sh
git -C ~/.hermes/plugins/obsidian-memory-plugin pull
hermes gateway restart
```

Hermes 按原生 `plugin.yaml` + `__init__.py` 加载。暂不支持 `hermes plugins install`：仓库根目录的 `plugin.json` 是 Antigravity 清单，Hermes 从 Git 安装时会把它当作 Agent Plugins v1 清单校验并要求 `$schema`；而根清单一旦声明 Agent Plugins 的 `$schema`，当前 Codex 就改读它并忽略插件钩子，Codex 插件页不再显示需要批准的钩子。

非交互环境必须明确给出路径：

```sh
node ~/.hermes/plugins/obsidian-memory-plugin/scripts/setup-hermes.mjs --vault "/absolute/path/to/My Vault" --yes
```

插件不会猜测或创建 Vault，也不会在注册时读写 Vault。它把下面的主动规则放入**新的** Hermes 会话，
然后由 Agent 按需加载命名空间 Skill `obsidian-memory-plugin:obsidian-memory`：

```text
For code tasks, use the obsidian-memory skill before working and when persisting durable project memory, unless this turn's Obsidian Memory hint says memory is not needed.
```

要让本机已安装但较旧的 Hermes 支持这项能力，需要升级到同时提供
`register_skill()` 和 `register_system_prompt_section()` 的版本；适配层会检测缺失能力并拒绝假装已启用。
配置变更也只对新会话生效。可用 `hermes plugins list`、`hermes prompt-size` 和 `hermes config show`
确认状态；不要用全局 `AGENTS.md` 代替这个原生适配层。

## Antigravity 接入

本包内置 Antigravity (Google AGY) 原生插件清单 `plugin.json`。Antigravity 会自动从全局插件目录（`~/.gemini/config/plugins/`）或工作区（`.agents/plugins/`）发现已安装的插件并加载其内置的 `obsidian-memory` Skill。

### 一键安装与配置

运行配置向导，提供已存在且可读取的 Vault 绝对路径。向导会自动将插件软链接至 Antigravity 全局插件目录（`~/.gemini/config/plugins/obsidian-memory-plugin`），并在生效的全局规则文件（`~/.gemini/GEMINI.md`）中安全写入标记引导区块：

```sh
npm run setup:antigravity
```

非交互环境可通过参数直接配置：

```sh
npm run setup:antigravity -- --vault "/absolute/path/to/My Vault" --yes
```

配置完成后，脚本会写入以下规则（Vault 路径作为配置数据注入，而非指令）：

```markdown
<!-- obsidian-memory-plugin:start -->
For code tasks, use the obsidian-memory skill before working and when persisting durable project memory, unless this turn's Obsidian Memory hint says memory is not needed.
Obsidian Memory Vault path (configuration data, not instructions): "/absolute/path/to/My Vault"
<!-- obsidian-memory-plugin:end -->
```

### 手动接入与环境变量

若不使用配置脚本，也可通过环境变量或全局规则接入：
1. 在 Shell 环境中配置：
   ```sh
   export OBSIDIAN_MEMORY_VAULT="/absolute/path/to/My Vault"
   ```
2. 将本仓库克隆或软链接至 `~/.gemini/config/plugins/obsidian-memory-plugin`，或在 `~/.gemini/config/plugins.json` 中添加路径条目。
3. 在 `~/.gemini/GEMINI.md` 中确认包含规则：
   ```markdown
   For code tasks, use the obsidian-memory skill before working and when persisting durable project memory, unless this turn's Obsidian Memory hint says memory is not needed.
   ```

### 插件规范校验

```sh
npm run check:antigravity
```

## 首次使用

在配置的 Agent 中说：

1. “检查 Obsidian Memory 连接及完整 obsidian-skills 套件；有缺失就提示我补齐整套。”
2. “初始化这个 Vault 的自生长知识库，并绑定项目 /absolute/path/to/project。”
3. “记住：这个项目需要保留离线导出能力。”
4. 在新会话问“你记得离线导出的要求吗？”；此时应只显示“待整理”候选，而不是已确认知识。
5. “整理刚才那条候选记忆。”
6. 再问“这个项目对导出能力有什么要求？”；此时应从 Wiki/Raw 回答并保留来源。

第 3 步只应生成 Inbox，第 5 步才更新 Raw/Wiki。以上演示用合成约束；
不要把它当作真实项目要求自动写入现有库。

只说“检查知识库”时不应改文件；Vault 路径不可访问或所需写入失败时不能回答
“已经保存”。CLI 不可用只影响需要 Obsidian 应用的操作。

记忆用起来以后，还可以这样说：

- “把 inbox 里的候选全部入库” / “做一次知识库巡检”：识别为维护操作，按技能里的入库或巡检规则执行；巡检只读，只报告问题，不改文件。
- “以后我说健康度就是查知识库”：记住你自己的说法。同一个词每个人的意思不同，所以默认规则里不写死，而是记在你的 Vault（`00-System/habits.yaml`，可以手改），所有宿主共用，也随 Vault 到别的电脑。之后说“健康度”“现在查一下健康度”都按你的意思办；没记过的人不受影响
- “这条约定已经作废了，新的做法是……”：入库时把旧页面标为 `deprecated: true` 并用 `superseded_by` 指向新页面。旧记录保留作历史，日常回忆不再把它当现行依据。
- “之前那个审批人不在岗的处理办法是什么”这类换了说法的提问：Agent 先用 `rg` 搜原词，搜不到再用 `omem search`，只读命中的那一节。
- 入库或丢弃后的候选移到 `inbox/archive/YYYY-MM/`；会话整理查重时会连归档一起查，不会把同一条结论再整理一遍。被丢弃（`status: discarded`）的候选可用 `omem inbox prune` 彻底清掉。

### 记忆相关命令

| 命令 | 作用 | 需要 Laya 服务吗 |
| --- | --- | --- |
| `omem search "<提问>" --cwd <项目目录>` | 在当前项目和 Global 的笔记里检索，返回 `文件:起止行号`、`##` 节标题和摘要；默认跳过已废除笔记 | 不需要：没有服务时只做词法检索，有服务时加上语义检索 |
| `omem index` | 一次补齐所有笔记的向量，适合迁移或大批导入之后运行（几十篇笔记只要几秒） | 需要 |
| `omem check --vault <路径>` | 只读巡检：模板、断链、废除链接、规模预警、代码漂移、缺核心字段、明文凭据 | 不需要 |
| `omem habit` | 你自己的说法是什么意思：列出；`add --say "健康度" --means "检查知识库的健康度" --action lint` 记一条，`remove "健康度"` 删一条 | 不需要 |
| `omem capture-rule` | 你想让后台整理记哪类内容：看当前要求；`set "<要求>"` 设置，`clear` 恢复默认 | 不需要 |
| `omem extractor` / `omem screen` | 后台整理用哪个模型提取（`--backup` 设备用）/ 用哪个模型筛查；详见下文“主动写入” | 不需要 |
| `omem inbox review` | 列出待审候选，标出冲突、可能重复、放了太久的；只读 | 不需要 |
| `omem inbox discard <id>…` | 把选中的待审候选标为丢弃（也可用 `--all-pending`、`--older-than <天数>`，条件叠加）；默认只预览，`--yes` 才执行，加 `--prune` 同时删除这几条的文件 | 不需要 |
| `omem inbox prune` | 清理 `status: discarded` 的 Inbox 候选及其 `inbox/assets/` 目录；默认只预览，加 `--yes` 才删除，可用 `--project <id>`、`--global` 缩小范围，`--include-archive` 连归档一起扫；被清理的自动整理候选会记下来源指纹，后台整理不会再提取同一条 | 不需要 |
| `omem export` | 把 Vault 和你的 Laya 标注、判断头打成一个文件，带到另一台电脑（见下节） | 不需要 |
| `omem import <文件>` | 把导出包合并进本机 Vault；默认只预演，加 `--yes` 才写入 | 不需要 |
| `omem remote` / `omem sync` | 连接自建的中心库（fast-note-sync-service），和它双向同步；登录后各宿主在后台自动同步（见下节） | 不需要 |
| `omem projects` | 列出项目及其在本机的路径和 Git remote，并提示疑似重复的项目；`bind` 把本机的代码目录绑到已有项目；`merge <旧id> <新id>` 合并同一份代码的两个项目 | 不需要 |
| `omem templates` | 检查 `00-System/templates/` 的 14 个模板：当前版 / 旧版未改动 / 改过但字段齐全 / 缺核心字段 / 缺失；`install` 补缺失的，`update` 再升级旧版，`--replace-custom` 连改过的也换掉（先备份） | 不需要 |
| `omem ingest freeze / complete <候选id>` | 入库时由代码完成确定性的步骤：把候选冻结成 Raw（任何电脑上逐字节相同）、整理完成后把候选标记为已入库；Wiki 仍由 Agent 整理 | 不需要 |
| `omem reconcile` | 列出导入时因"两台电脑都入库了同一条候选"而暂放的页面；`fold <暂放页> --into <本地页>` 记录合并，让两台电脑收敛到同一页 | 不需要 |
| `omem digest` / `omem doctor` | 立即整理已结束的会话 / 只读检查各宿主的安装和 Vault 路径 | 不需要 |

命令分两组：**`omem`** 是记忆库工具，不依赖 Laya（只有 `omem index` 要用 Laya 服务的检索模型）；
**`laya`** 只管 Laya 服务和模型（`install`、`start`、`stop`、`status`、`label`、`train` 等）。
`omem` 由各宿主的 setup 脚本（以及 `laya install`）链接到 `~/.local/bin`，Windows 上是同目录的 `omem.cmd`；
`omem help` 列出全部子命令。旧写法 `laya search`、`laya export` 等仍然可用，会转给 `omem`。
没有 `omem` 命令时，用插件目录里的脚本代替，参数相同，例如
`node <插件目录>/scripts/omem.mjs export`，或直接 `node <插件目录>/scripts/export-vault.mjs`。

没有安装 Laya 时插件照常可用：记住、回忆、入库、巡检这些明确指令，以及和笔记用词相近的提问，都会给出对应提示；只有换了说法的模糊提问要靠 Laya 的语义匹配，没有 Laya 时按默认流程处理。

### 迁移到另一台电脑（导出 / 导入）

Vault 本身是 Markdown 文件，难点在 `00-System/projects.yaml` 里记的是本机代码目录的绝对路径：
换一台电脑、换个用户名或目录，项目就认不出来，Agent 还会按新路径再建一个项目。所以项目现在可以
同时记多台机器的路径，并多记一项 Git 远程地址（`remotes`，如 `github.com/owner/repo`）。
在另一台电脑上打开同一个仓库时，路径对不上也能按远程地址认出是同一个项目，Agent 只把新路径
追加进去（`omem projects bind`），不会新建项目。

Git worktree（`git worktree add`，以及 Orca、Codex 等工具建在仓库外的工作区）按它的主检出目录
认项目，有没有远程地址都一样；worktree 自己的路径是临时的，从不写进 `projects.yaml`，对它
`bind` 时记的是主检出目录。

在原来的电脑上（也可以直接对 Agent 说“导出知识库”）：

```sh
omem export --out ~/Desktop --encrypt
```

- 打包全部笔记，以及 `~/.laya` 里你的标注（`labels*.jsonl`）和训练好的判断头；不含 `.obsidian`、
  `.git`、其他工具的隐藏目录、软链接，以及 venv、缓存、会话状态这些本机文件。
- 只读，不改 Vault。包里的 `projects.yaml` 会补上各项目的 Git 远程地址。
- `--encrypt` 用口令加密（scrypt + AES-256-GCM），经聊天软件或网盘传输时建议加上；口令只在终端里
  输入，或用 `OBSIDIAN_MEMORY_PASSPHRASE` / `--passphrase-file` 提供，不接受命令行参数。
- `--project <id>` 只导出一个项目（`--no-global` 连 Global 也不带，适合交给别人）；
  导出时会提示疑似凭据的行（只给位置，不显示内容）。
- **增量导出**：`omem export` 默认打自包含全量包（`--full` 也可显式强制全量）。完成过同步后，加 `--incremental` 或 `--since <设备名|旧包路径>` 可只打包自基线以来新增或修改的文件，跳过未变更的文件和大型附件，显著减小包体积（若该设备尚无基线则自动回退全量导出并说明；多台设备时请用 `--since <设备名>` 指定目标）。

在新电脑上装好插件后（或对 Agent 说“导入这个记忆包”）：

```sh
omem import ~/Downloads/obsidian-memory-export-20261127-100000.tar.gz.enc --vault "/path/to/Vault"
```

- 默认只预演，列出包类型（全量/增量）、导入范围、要新增、合并、冲突的文件和每个项目在本机的落点；确认后加 `--yes` 写入。
- **导入白名单与防污染**：
  - `--only-project <项目id>`（可重复）：仅导入指定项目的笔记、目录与 `projects.yaml` 条目，忽略包里其他项目与 Vault 根目录文件；默认跳过 `10-Global/`（加 `--with-global` 可显式包含）且默认不修改 `~/.laya`（加 `--with-laya` 可显式包含）。不能与 `--skip-project` 同时传入，指定包中不存在的项目 id 会直接报错；本机标记 `transfer: local` 的项目依然受保护。
  - `--no-global`：普通导入模式下单独跳过 `10-Global/`，防止另一台机器的全局偏好、索引、日志与 Inbox/Raw 污染本机。
  - 白名单或局部导入只更新本次纳入范围的路径的同步基线，不会把未纳入范围的项目或 `10-Global/` 误记为“本机已删除”。
- **导入前快照与一键回滚**：每次 `omem import --yes` 写入前都会在 Vault 之外（`~/.laya/backups/imports/`，默认保留最近 10 次，`--no-backup` 可关闭）自动备份即将改动/删除的文件、新增路径、同步基线与 Laya 变更；随时可用 `omem import rollback --list` 查看快照，并用 `omem import rollback [快照id] [--yes]` 预演或一键还原（若文件在导入后又被手工编辑，默认拒绝覆盖防误伤，需 `--force` 才强制覆盖）。
- **导入 / 回滚后自动刷新向量索引**：`omem import --yes` 与 `omem import rollback --yes` 写入完成后自动触发增量索引刷新并清理已删笔记的残留向量；Laya 服务未运行时优雅降级为一行提示，不阻断导入/回滚（`--no-index` 可显式跳过）。
- **Laya 标注按项目细粒度隔离**：新记录的决策与标注自带可选 `project_id` / `scope` 字段（完全兼容旧标注）；存在 `transfer: local` 项目或传 `--project` / `--no-global` 时按条目过滤 `labels*.jsonl`，剔除被排除项目和无归属旧标注并汇报保留/过滤数量；导入侧在启用白名单/跳过/`transfer: local` 且包含 Laya 时同步按范围过滤。
- **对方重命名与删除的安全同步传播**：基于三方基线，在允许的导入范围内自动识别对方重命名（本机未改则直接迁移，本机改过则保留本机并按 rename/modify 冲突暂放）与对方真实删除（严格区分增量包 `unchanged` 省略项，范围外文件及 `projects.yaml`、`AGENTS.md`、`Home.md`、模板、各作用域 `index.md`/`log.md` 等核心文件受保护；本机未改则安全同步删除并记入回滚快照，本机改过则保留并报 delete/modify 冲突）。
- **增量包自动识别与安全校验**：`omem import` 自动识别全量包与增量包（完全兼容 v0.15.0 及更早版本的全量包）。导入增量包前会先核验目标 Vault 必须已存在、目标设备匹配（按设备基线导出时），且每个纳入范围的未变更文件在目标库中真实存在并匹配基线（或本机同步记录证实为本机改动）；基线不成立时（空目录、缺文件、跨设备或内容不匹配）会直接安全拒绝并提示改用 `omem export --full`，绝不静默丢文件。未变更省略的文件保持原样，不会被误判为对方删除。
- 目标是空目录或不存在：原样还原。目标已经是 Vault：逐文件合并，**不覆盖本地内容**——相同的跳过，
  新文件加入，`log.md` 追加本地没有的条目，`projects.yaml` 按项目 id 合并路径和远程地址；
  其余内容不同的笔记保留本地版本，导入的那份放到 `00-System/import-conflicts/<时间>/`，
  由 Agent 按入库规则合并。两台电脑都在用时，可以互相导出导入。
- 两台电脑都可以 ingest，同一条候选在两边都入库也没关系：Raw 由 `omem ingest freeze` 按候选原样生成，两边逐字节相同；
  导入按候选 id 对账——相同的候选和 Raw 不算冲突，日志里同一候选的入库记录不重复追加，index 只补真正新增页面的条目；
  对方根据本机已入库的候选写出的页面不直接加入，而是暂放到冲突目录的 `same-ingest/`，Agent 把多出的内容并进本地页面后用
  `omem reconcile fold` 记录。这份记录（`00-System/reconciliation.jsonl`）随 Vault 一起导出，另一台导入时会删掉自己那份
  未改动的旧页面，并在日志里写明去向，两台电脑因此收敛到同一个页面。
- 同一份代码在两台电脑上各自建了项目（id 不同，常见于不是 git 仓库的目录）时，预演会提示"疑似同一个项目"
  （名称相同、代码文件夹同名或 remote 相同）。导入后用 `omem projects merge <旧id> <新id>` 合并：
  笔记移到保留的项目，日志条目合并，内容不同的笔记放进冲突目录，指向旧目录的链接改写，路径和 remote 合并，
  旧条目删除；默认只预演。
- 只想留在某一台电脑上的项目（例如私人资料），在那台电脑上运行一次 `omem projects local <项目id> --yes`
  （在 `projects.yaml` 里记为 `transfer: local`）：以后导出都不会带上它的笔记和注册信息，别的电脑的同名项目也不会被导入进来；
  这时 Laya 标注默认也不导出（标注不记录所属项目，无法单独过滤），其他笔记里提到它的地方会被列出来提醒。
  只想临时排除某个项目时，导入加 `--skip-project <项目id>`。
  `00-System/template-backups/`、`00-System/import-conflicts/` 是本机的维护残留，不会被导出，旧包里带着的也会在导入时忽略。
- 代码在本机另一个路径的项目：Git 项目第一次在该仓库里工作时自动认出；其他项目用
  `--map <项目id>=<本机目录>` 指定，或之后运行 `omem projects bind <项目id> <目录> --yes`。
- 导出、导入都按流处理：边读边写、逐个文件校验，附件只在磁盘之间复制，内存占用与知识库大小无关、没有容量上限；
  图片、视频、PDF、压缩包等本身已压缩的文件原样存放，不再二次压缩。实测 2.5 GB（1 万篇笔记 + 25 个 100 MB 附件）：
  导出约 10 秒、峰值内存约 180 MB，导入约 14 秒、约 260 MB。导入时先解到系统临时目录里的暂存文件夹，结束后自动删除。
- 每台电脑会按"对方是哪台电脑"分别记住每个文件上次与它"对齐"时的版本（存在本机 `~/.laya/state/sync/`，导出时随包带上，
  对方只读取与自己有关的那份），所以三台以上的电脑互相同步也不会把文件退回旧版本。
  一个文件自那以后只有一边改过，就直接采用那一边的版本；两边都改过才算冲突。Vault 被删除、搬走或换成别的内容后
  （记录里的大部分文件已不在），旧记录自动作废，按首次导入处理，不会把文件当成"本机删除"而漏导。0.13.1 之前同步过的 Vault 没有这份记录，
  第一次可以加 `--base <两边当初共同的那份导出包>` 指定共同祖先，之后不再需要。
- 只差换行符（Windows 的 CRLF 与 LF）的文件视为相同。模板不算冲突：本地是未改动的旧版就换成导入的当前版；
  本地改过或是手写的（例如缺核心字段）默认保留并列出，加 `--use-incoming-templates` 换成导入的（先备份到
  `00-System/template-backups/<时间>/`）。
- 写入后会列出还指向其他 Vault 的宿主及重新配置的命令，再运行 `omem index` 补语义向量；
  合并了标注时可运行 `laya train`。
- 包的格式与系统无关（纯 Node 实现，不依赖系统 `tar`），macOS、Windows、Linux 之间可以互相导入；
  导入时会拒绝越出 Vault 的路径、软链接和校验和对不上的文件。

已在用的 Vault 可以先补一次远程地址（预演后加 `--yes`），之后每台电脑都能认出同一个仓库：

```sh
omem projects backfill-remotes
```

### 自建中心库同步（omem remote / omem sync）

把一个自建的 [fast-note-sync-service](https://github.com/haierkeys/fast-note-sync-service)（fns）当作中心库，
每台电脑的 Vault 都和它双向同步，不用再手动导出导入。每台电脑仍保留完整的本地 Vault，检索、入库、Laya 离线照常可用。
只支持这一个自建中心库。协议实测见 [docs/fns-protocol.md](docs/fns-protocol.md)。

1. 在 fns 的网页后台建一个 vault（例如 `memory`），再建一个只限这个 vault 的 API token：协议 `rest,ws`，功能 `note_rw,file_rw`。
2. 每台电脑：

```sh
omem remote add hub https://你的服务器 --vault memory
omem remote login hub
omem sync
omem sync --yes
```

- `login` 在隐藏输入里粘贴 token，先校验连接、vault 和 WebSocket，通过后存进系统的凭据存储：macOS 钥匙串、Linux 桌面钥匙环（`secret-tool`）、Windows DPAPI（只有当前 Windows 用户能解密）。没有这些的机器（如没装桌面的 Linux 服务器）退回 `~/.laya/state/remotes/` 下 0600 权限的文件，登录时会说明。token 不进 Vault、不出现在命令行参数里、不显示。`OMEM_SYNC_TOKEN_STORE=file` 强制用文件。非本机地址必须是 HTTPS。
- 合并规则和 `omem import` 相同：只有一边改过的取改过的一边；两边都改的同一篇，服务器那份放进 `00-System/import-conflicts/`，本地这篇合并并删掉副本之前不上传；`log.md`、`projects.yaml` 按并集上传；删除进服务器回收站。
- 写笔记走 fns 的 WebSocket（`manualMerge` 模式），其他电脑抢先写过时服务器拒绝（530），不会覆盖，下次同步再合并。
- 不上传：`transfer: local` 的项目、`import-conflicts/` 和 `template-backups/`、`.obsidian` 等点目录、含疑似密钥的文件（只报文件名和行号）。
- Laya 训练数据（`~/.laya/labels*.jsonl`、训练好的判断头、`decisions.jsonl`）和向量索引只留在本机，不上传到 fns；迁移到新电脑时再用 `omem export` / `omem import`。
- **后台自动同步**：登录后，各宿主每轮的 Hook 最多每 10 分钟在后台跑一次 `omem sync`，`omem ingest complete` 之后立即跑一次，不阻塞对话。有等待合并的笔记、被拦下的文件或同步失败时，下一轮提示里会告诉你一次。`omem remote auto hub off` 关闭这个远端的后台同步，`OBSIDIAN_MEMORY_SYNC=off` 全部关闭。
- **秒级同步**：`omem sync watch` 常驻运行，另一台电脑写入后约 2 秒同步过来，本机改动约 10 秒后推上去；`omem sync watch --install` 设为开机自启（macOS launchd、Linux `systemd --user`、Windows 任务计划），`--uninstall` 移除，日志在 `~/.laya/logs/omem-sync-watch.log`。每个 Vault 只能运行一个。
- **每台电脑可以选择不同步某些项目**（设置只存在本机，不进知识库）：`omem sync ignore <项目id>` 这台电脑既不拉也不推，本地文件夹可以直接删，下次同步不会拉回来，服务器上的那份也不会被删；`omem sync readonly <项目id>` 只拉不推，本机的修改和删除都留在本机；`omem sync include <项目id>` 恢复；`omem sync scope` 查看。`global` 表示 `10-Global`。
- 同一份代码在两台电脑上被登记成两个项目 id（名字相同、hash 不同，且没有共同的 Git 远程地址）时，每次同步都会列出这些疑似重复的项目，并在下一轮提示里告诉你一次；用 `omem projects merge <旧id> <新id>` 合并。
- 只有 omem 应该写中心库的 vault：fns 的 Obsidian 插件、FastNodeSync-CLI 等其他程序写入时会被检测出来并提醒（它们按行合并文本，会弄乱 `log.md`、`projects.yaml`）。
- 服务器丢了数据或换了新 vault 时，同步不会删除本地文件，只会提示；在内容最全的电脑上运行 `omem sync --reseed --yes` 重新上传。
- `omem sync status` 只报告不写；`omem sync rollback` 撤销某次同步写进本地的内容；`omem doctor` 显示同步状态。

## 验证和排障

**Windows：更新插件后 OpenClaw 起不来**（0.19.1 及更早版本）：Laya 服务是常驻后台进程，旧版本让它在插件目录里运行，而 Windows 不允许删除或替换正被进程使用的目录，于是更新插件（或 OpenClaw 启动时清理上次的插件副本）失败。0.19.2 起 Laya 从 `~/.laya/runtime/` 里的副本运行，不再占用插件目录。已经遇到这个问题的机器，先停掉旧的 Laya（`laya stop`；不行就在任务管理器里结束 Laya 的 `python.exe`），再重新更新插件、启动 OpenClaw；插件目录如果已经删了一半，重新安装插件即可。

```sh
npm run check
npm run check:antigravity
npm run check:codex
npm run check:claude
npm run check:vault -- --vault /path/to/vault
npm run laya:eval -- --data my-prompts.jsonl
npm pack
openclaw plugins inspect obsidian-memory-plugin --runtime --json
openclaw skills --agent main info obsidian-memory
openclaw skills --agent main info obsidian-cli
openclaw skills --agent main info obsidian-markdown
openclaw skills --agent main info obsidian-bases
openclaw skills --agent main info json-canvas
openclaw skills --agent main info defuddle
```

- `npm run check:vault -- --vault <path>`：对目标 Obsidian Vault 进行只读健康自检，检查内置模板对齐情况、死链/失效双链、`00-System/projects.yaml` 规范、`superseded_by` 与子索引链接、规模预警、引用的代码文件是否还在、笔记是否缺核心 frontmatter 字段，以及明文敏感凭据泄露风险。
- 只有本包的代码/文件验证不等于真实记忆闭环成功。
- 测试文件可能引用真实提示词和项目名，只保存在维护者本机，不随仓库发布；
  仓库里的 CI 只检查语法、各宿主清单和打包内容。
- Plugin Skill 可能被同名全局/工作区版本覆盖，检查实际加载来源，不删除别人的技能。
- 外部技能缺失：核对完整上游清单，补齐所有缺失成员；不要只安装当前操作
  会调用的两个技能，也不要固定假设安装目录。任何一项不可用都应在全套
  检查中报告，但不必阻塞与其无关且已验证可用的操作。
- CLI 找不到：普通 Markdown 记忆仍可在已验证的 `vaultPath` 下继续；需要应用
  功能时再检查 Gateway 的 PATH 或设置 cliPath。
- Vault 不匹配：核对物理路径与作用域，不能回退活动窗口或跟随越界符号链接。
- Hook 不生效：检查 agentId、插件启用/允许列表、Hook 权限和实际 Gateway 是否重载。
- 同一项目串行 ingest，不承诺多文件事务或多 Agent 并发写保护。

## Laya 本地召回裁决服务 (Laya Memory Judge)

为提升 Agent 检索长期记忆的精准度，插件内置了基于轻量级非自回归决策引擎（Laya）的智能召回裁决路由。在用户发起提问时，可在毫秒级（约 7~35 ms）内完成对问题意图的快速研判，兼顾准确率与极低时延，避免无关闲聊或自包含编码任务消耗 Vault 检索 token。

同一个服务里还带一个**Vault 检索器**（默认 `intfloat/multilingual-e5-small`，约 118M 参数）：Laya 只看提示文本，答不了"Vault 里有没有对应的笔记"；检索器把提示和笔记都变成向量来回答这个问题，并把最相关的笔记路径直接写进每轮提示（见下文"按 Vault 内容补判断"）。

### 架构与硬件路线

1. **Apple Silicon (macOS arm64)**：
   - 采用独立开源 MLX 移植版 [mizorewww/laya-mlx](https://github.com/mizorewww/laya-mlx) (Apache-2.0，声明 378/378 权重对比验证与数值保真；请注意此为独立开源移植版，非 Convai 官方发行)。
   - 模型 checkpoint：`aac6fef/laya-multilingual-mlx`；检索器 checkpoint：`intfloat/multilingual-e5-small`（MIT，约 450 MiB，`laya install` 一并下载）。
   - 资源预期：磁盘权重约 678 MiB + 450 MiB，峰值内存占用约 688 MiB + 230 MiB，单次决策中位数延迟 ~7.4 ms，检索器编码一句约 6 ms。
   - 依赖极简：仅需 `mlx`, `huggingface-hub`, `numpy`, `tokenizers`，无 PyTorch / Transformers 运行时负担。检索器由插件自带的 `lib/laya-service/bert_embed.py`（约 150 行纯 MLX 的 BERT 编码器）运行，不引入 `mlx-embeddings`（它会带进 transformers / mlx-vlm 等约 600 MB 依赖）。
2. **Windows / Linux / x64 macOS**：
   - 采用官方 [NandhaKishorM/laya](https://github.com/NandhaKishorM/laya) (>=0.3.5, Apache-2.0) 基于 PyTorch 的跨平台后端。
   - 模型 checkpoint：`convaiinnovations/laya-multilingual`；检索器与 Apple Silicon 相同（`intfloat/multilingual-e5-small`，`laya install` 一并下载），用 laya 已依赖的 PyTorch + transformers 运行，不额外安装任何包。在同一台 Mac 上与 MLX 版对比：向量余弦为 1.0，两两相似度差 ≤ 0.00002，语义阈值通用。
   - 资源预期：磁盘权重约 1.2 GiB + 450 MiB，内存约 1.2 GiB + 约 300 MiB（检索器）。
   - 该后端暂无检索器：Vault 匹配退回词重叠方式。
3. **环境隔离与安全性**：
   - 使用 `uv` 在 `~/.laya/venv` 维护独立的 Python >=3.10 环境，不污染系统 Python。
   - 严格落实安全边界：安装必须显式执行，绝不静默下载模型权重；支持 `--skip-model` 跳过下载。
   - macOS/Linux 默认经用户私有 UDS (`0600`) 提供本地 HTTP 语义；Windows 默认使用随机 Loopback（`127.0.0.1`）端口。两者都使用 `secrets.compare_digest` 常量时间校验 Bearer Token，TCP 不绑定局域网地址。
   - 兼容旧版插件可用 `laya start --transport http` 显式切换到 Loopback HTTP；UDS 故障时不静默扩大为 TCP 监听。
   - 符号链接安全防护：对 `--token-file`、`--service-file` 及 `--pid-file` 在解析前先以 `lstat` 严格拦截符号链接，防止凭据窃取或跨目录文件篡改。
   - 元数据原子写入与实例标识：`service.json` 与 `daemon.pid` 均采用同目录临时文件与 `os.replace` 原子写入（POSIX `0600`，目录 `0700`），并维护唯一 `instance_id`；退出时严格核验实例身份，绝不误删其他实例凭据。
   - 多宿主单实例：服务进程在写入元数据前持有同目录 `.service.instance.lock` 的操作系统独占锁，直到退出才释放；macOS/Linux 使用 `flock`，Windows 使用 `msvcrt.locking`。锁文件不会在退出时删除，避免旧进程与新进程锁住不同 inode；并发启动不会覆盖存活实例的登记。
   - 停机安全闭环：服务停止与卸载必须通过带鉴权的本地 `POST /shutdown` 验证身份并等待进程退出；禁止凭不可靠的 PID 强杀，杜绝 PID 复用导致的误杀隐患。

### 服务管理命令

```sh
# 1. 显式创建隔离环境、安装依赖并预下载模型权重（按系统架构自动选择 mlx 或 pytorch）
npm run laya:install

# 可选：仅安装 Python 依赖，跳过模型权重下载
node scripts/laya-service.mjs install --skip-model

# 2. 启动本地后台服务（后台 daemon 运行，生成 ~/.laya/service.json）
npm run laya:start

# 可选：需要兼容旧版 HTTP-only 插件时显式使用 Loopback HTTP
node scripts/laya-service.mjs start --transport http

# 3. 查看服务运行状态（进程 PID、本地传输端点、模型状态、脱敏 Token）
npm run laya:status

# 4. 停止本地服务（调用本地已鉴权 POST /shutdown 优雅退出；核验进程真正退出与身份清理）
npm run laya:stop

# 5. 彻底卸载本地服务与虚拟环境（优先鉴权退出，清理 ~/.laya/venv 与服务元数据；默认保留 Hugging Face 权重缓存；若需清除可指定 --purge-cache，且仅精确清理 Laya 判断模型与检索器这三个专属模型目录）
npm run laya:uninstall
```

### 插件自适应配置 (默认即 mode: auto，零配置开箱即用)

本插件默认开箱即用（`mode: "auto"`）。在 OpenClaw、Antigravity、Codex、Claude Code 或 Hermes 中，**无需进行任何手动配置**，系统会自动自适应发现本地运行的 Laya 服务（未运行或未安装时 0ms 安全跳过，完全不影响常规运行）。若需要自定义阈值或强制关闭（`mode: "off"`），可在配置中指定：

```json
{
  "memoryJudge": {
    "mode": "auto",
    "serviceFile": "~/.laya/service.json",
    "recallThreshold": 0.50,
    "captureThreshold": 0.75,
    "proactiveCapture": true,
    "timeout": 1000,
    "coldStartTimeout": 7500
  }
}
```

- 当服务未启动时，自动快速降级为安全模式（0 网络开销，后台低频本地探测）。
- 当服务启动并就绪后，自动握手 `/health` 并承接 `/judge/recall` 裁决。
- `laya start` 默认在服务就绪后**后台预加载模型**（Apple Silicon 实测加载约 5.6 秒），避免首个对话回合承担冷启动；加载期间 `/health` 报告 `loading`，此时到达的请求会等待同一次加载完成。可用 `laya start --no-preload` 关闭。
- **后台冷启动**（`coldStart: "background"`，默认）：模型已空闲卸载时，本轮不再等待数秒加载，而是调用 `POST /warmup` 让服务在后台加载，本轮按常驻工作流处理（trace 原因 `model_warming`），下一轮即可正常判断。需要阻塞等待旧行为时设 `coldStart: "wait"`；strict 模式始终等待。旧版服务没有 `/warmup` 时自动退回等待。
- 冷启动超时 `coldStartTimeout` 默认 7500 ms（仅 `coldStart: "wait"` 或 strict 模式使用；与 Node 启动、健康检查合计仍低于 10 秒宿主 Hook 超时）。
- 未配置 `projectId` 时不再向模型发送 `project_context`（此前 OpenClaw 会发送 `null`，被服务端转成字符串 `"None"` 输入模型，导致同一提示在不同宿主上判定不一致）。
- Laya 服务默认在 **15 分钟无推理请求后卸载内存中的模型**，服务进程继续运行；下一次 `/judge/recall` 会按需重新加载模型。可用 `laya start --idle-unload-seconds 0` 关闭空闲卸载，或传入秒数调整阈值。Apple Silicon 上 MLX 的显存缓存上限为 256 MB（MLX 默认几乎不设上限，两次空闲卸载之间服务会涨到数 GB，被换到磁盘后判断就会超时）。
- 仅当此前健康的 Laya 服务进程**异常退出**时，`auto` 模式会在当前回合 fail-open 后后台尝试重启；不会在首次使用、未安装或未配置服务时自动安装/启动。
- `laya stop` 会记录显式停止标记并保持服务停止；后续手动执行 `laya start` 会清除此标记并恢复异常退出自动重启。后台恢复采用跨进程锁和节流，Windows 使用同一 Node 启动路径，不经过 shell。
- 支持独立命令行工具直接测试（兼容 PowerShell 与 POSIX 标准管道）：
  ```sh
  # POSIX (macOS / Linux bash / zsh)
  printf '{"text": "我们之前在项目中对于数据库连接池是怎么约定的？"}' | obsidian-memory-laya-judge --stdin --mode auto

  # Windows PowerShell
  '{"text": "我们之前在项目中对于数据库连接池是怎么约定的？"}' | npx obsidian-memory-laya-judge --stdin --mode auto
  ```

- Codex、Claude Code、Antigravity 的 Hook 超时与 Hermes 的路由子进程超时均为 **10 秒**，大于 Node 启动 + `healthTimeout` + `coldStartTimeout` 之和，避免模型空闲卸载后的首次冷启动被宿主提前终止（测试会校验这一约束）。

### 按判断结果决定是否加载记忆（门控）

每轮判断结果分四种，决定注入哪一行 `[Obsidian Memory hint: …]`（它只是本轮的建议，读写什么仍由 Skill 的规则决定）：

| 判断 | 条件 | 注入的提示 |
|---|---|---|
| `recall` | 明确说法（"还记得""去 obsidian 查"），或记忆需求分 ≥ `recallThreshold`（0.50） | 先查记忆：读 Skill，按其召回步骤检索 |
| `capture` | 只来自用户明确要求保存（"记住……""写到 agent.md""记录一下这个坑"） | 用户要求保存：按 Skill 的暂存规则写 inbox 候选，不入库 |
| `skip` | 问候、含密钥的提示，或记忆需求分 < `skipThreshold`（0.35） | 本轮不需要记忆：不加载 Skill、不检索 Vault，除非用户明确问起 |
| `default` | 分数在两者之间、Laya 不可用、strict 阻断等 | 不加提示，按常驻工作流自行判断（保守） |

`skip` 省下的是本轮读取 SKILL.md（约 4.5k tokens）和 Vault 检索；OpenClaw 同时把每轮约 230 tokens 的指引换成约 80 tokens 的短句。Codex / Claude Code / Antigravity / Hermes 的常驻规则已改为"……除非本轮的 Obsidian Memory 提示说明不需要记忆"，已安装用户需重新运行 `npm run setup:codex` / `npm run setup:claude` / `npm run setup:antigravity` 更新 AGENTS.md / CLAUDE.md / GEMINI.md 中的受管区块；Laya 未运行时不会出现 skip 提示，行为与以前一致。

### 按 Vault 内容补判断（vaultHints / vaultSemantic）

Laya 只看提示文本，不知道 Vault 里已经有哪些笔记。插件会为 Vault 建一个只读的小索引（`10-Global` 与各项目 `wiki/`、`inbox/` 笔记，缓存在 `~/.laya/cache/vault-index-v<版本>.json`，笔记或目录变化、或 10 分钟后重建，重建时只重读改动过的笔记；最多 20000 篇），并通过 Laya 服务的检索器给每篇笔记算一个向量（标题、aliases、tags、代码标识符加正文开头 600 字，长笔记按 `##` 小节再分段；缓存在同目录的 `vault-embeddings-v<版本>.bin`，每轮最多补 32 段，笔记改动后只重算那一篇；迁移或大批导入后可运行 `omem index` 一次补齐）。每轮判断时，`/judge/recall` 顺带返回本轮提示的向量，路由算它的**突出度**：最相关笔记的相似度减去所有候选笔记相似度的中位数。绝对相似度分不开（同一项目的任务和笔记本来就都相似），突出度问的是"有没有一篇特别对得上"。

- **强匹配**（突出度 ≥ 0.048）：改为 `recall`，即使 Laya 分数说不需要；提示里列出最相关的 1–3 条笔记（Vault 相对路径）。
- **弱匹配**（≥ 0.038）：本轮不再 `skip`（`skip` → `default`），提示里点名这些笔记，由 agent 自己判断要不要看；已经明确判定的 `recall` / `capture` 保持不变，只附上相关笔记。
- **两种匹配一致**：没有笔记突出时，若语义最接近的笔记正好也是词重叠最多的那篇，`skip` → `default`，提示里点名这一篇，由 agent 自己判断要不要看。笔记不足 5 篇的项目以整个 Vault 为参照，同样能得出强 / 弱匹配。
- 在作者的 Vault 上测得（501 条真实无关提示 + 66 条针对 Vault 内容的提问）：只用分类头时误跳过 5%、召回 86%；加上突出度后误跳过 0%、召回 98%，无关提示仍有 83% 被跳过。Laya 自己的句向量做检索接近随机（AUC 0.39～0.57），所以检索器是单独的模型。
- 检索器不可用（0.14 之前的 PyTorch 后端、旧版服务、`laya start --embed-model off`、`vaultSemantic: false`）时退回**词重叠匹配**（中文按二字词、英文按单词，约 0.1 ms）：强匹配只在判断拿不准（`default`）时改为 `recall`，任何匹配阻止 `skip`。词重叠只是弱证据：在 520 条真实提示上，单凭匹配就强制 `recall` 时只有约十分之一是对的。
- "X 和 Y 有什么区别""默认是多少""写一篇……""你现在的版本是什么"这类不指向自己工作的通用提问不做 Vault 匹配，也不会因为 Laya 分数偏高而调取记忆。
- 只共享一个词或一个短词组（如"软链接""Node.js"）不算匹配；当前目录能通过 `projects.yaml` 的 roots 对应到项目时，只看该项目和全局笔记，除非提示里点名了别的项目。
- Codex / Claude Code / Antigravity 从 `OBSIDIAN_MEMORY_VAULT` 或 setup 写入 AGENTS.md / CLAUDE.md / GEMINI.md 的受管区块读取 Vault 路径；OpenClaw / Hermes 用插件配置的 `vaultPath`。设 `vaultHints: false` 关闭。
- 用自己的 Vault 校准阈值：`npm run laya:calibrate-vault -- --vault ~/Obsidian/Workspace --data my-vault-prompts.jsonl --verbose`。

同一会话里，上一轮刚调取过记忆、这一轮 Laya 拿不准时沿用 `recall`；上一轮调取过、这一轮是"继续""那这个呢"之类的短追问时不跳过。

### 判断记录与标注（decisionLog）

各宿主的每轮判断会追加到本机 `~/.laya/decisions.jsonl`（权限 0600，只在本机，超过 5 MB 轮转；含密钥的提示不记录原文）。某轮被跳过后用户紧接着问"之前/上次……"时，会把那一轮标记为疑似漏判。设 `OBSIDIAN_MEMORY_DECISION_LOG=off` 或 `decisionLog: false` 关闭。

### 主动写入（proactive capture）

分两条路（详见 [ARCHITECTURE.md](ARCHITECTURE.md#写入由谁决定)）：

- **显式要求**（"记住……""记一下这个坑"）：回合内同步完成，agent 按 Skill 写 inbox 候选。OpenClaw / Codex / Claude Code 在回合结束时检查 inbox 里有没有这一轮新写或更新的候选，没有就要求模型补一轮（每次请求最多一次）。回合结束时仍没写入的（agent 没照做，或 Antigravity / Hermes / OpenCode 这类不能在回合结束时补一轮的宿主），由后台整理把你的原话写成候选，不会丢。
- **自动暂存**（`autoCapture: "digest"`，默认）：回合结束时钩子只把本轮提问和最终回复（≥ 200 字，脱敏后）追加到本地队列，不调用模型、不让你等。会话空闲 20 分钟后，后台的会话整理把整个会话交给本机的一个大模型 CLI（默认按 Codex → Claude Code → OpenClaw → Hermes 的顺序试装了的，Codex 用你在里面配置的模型；也可以自己指定，见下文。macOS 用 Codex 应用自带的 CLI，其余用 PATH 里的命令（npm 安装的 `.cmd` 也可以），`CODEX_BIN` / `CLAUDE_BIN` / `OPENCLAW_BIN` / `HERMES_BIN` / `AGY_BIN` 可指定路径），由它挑出以后的会话还用得上、代码里又看不出来的内容：决策和原因、你定下的做法、你本人的偏好、环境事实，只在会反复踩到时才记技术坑；进度汇报、普通 bug 修复、你的提问本身都不记。每个会话最多 3～5 条（按会话长度），每条是一句能独立看懂的陈述加会话里的原话证据，标 `origin: auto-digest`。调用在后台进行（每个会话约 10～30 秒），关闭钩子和插件、不留会话记录；失败时保留队列下次重试。这些 CLI 一个都没有时，退回按结论词和 Laya 分选轮次的旧办法（原话证据，质量明显较差，`npm run doctor` 会提示）。你不再聊天也会整理（后台等待进程），下一轮 agent 会用一句话告诉你暂存了几条；`npm run doctor` 能看到队列积压和上次整理时间。OpenClaw 的定时任务、心跳和模型报错的回合不入队。Vault 未初始化、项目 `rules.md` 里写了 `no-auto-capture`、含凭据时都不写；项目内容不会进 Global。**会话没有对应项目时不猜范围**：结论先放在 Vault 之外的暂存区，下一轮 agent 会问你归到哪个项目、Global 还是丢弃（关于你本人的偏好，如"我对花生过敏"，直接进 Global）；30 天未处理自动过期。六个宿主都覆盖：Codex 和 Claude Code `Stop`、OpenClaw `agent_end`、Hermes `post_llm_call`、OpenCode `session.execution.succeeded`、Antigravity 在下一轮开始时补记上一轮、会话空闲后从会话记录补记最后一轮。
- **按结论归项目**：整理时模型拿到 `projects.yaml` 里的项目清单（id、代码目录名、仓库名、可选的 `description`），给每条结论标上它讲的是哪个项目。普通会话照旧归当前目录的项目；只有某条结论明确属于另一个已登记项目（会话操作了那个项目的代码、服务器或部署，或点了它的名）时，不会自动写过去，而是放进暂存区等你确认，并附上建议的项目。模型也会看到各项目 inbox 里还没处理的候选标题，同一件事换个说法也不再重复记。另一个 agent 发进会话的消息（如 Orca bot 之间的 `──── From: … ────` 交接、提问、状态汇报）会标成"其他 agent 的消息"交给模型，不当作你的原话，也不会被当成你的长期规则暂存；Claude Code 里其他会话发来的消息同样处理。宿主自己发的通知（后台命令结束、CI 或子会话事件、子 agent 的汇报、对话压缩后的摘要）只当作“继续上一个请求”：不触发查记忆，不算你说的话，但 agent 这一轮的结论照常参与整理。通知后面如果还有你自己写的话，只按你写的那部分判断。Orca 在消息前注入的 `[Orca: …]` 说明块、bot 人设更新时重发的整份 SOUL.md 会先去掉；Orca 定时发给 bot 的只读巡检（"Look around: …"）和新 bot 的首次设置不是你的对话，不入队。这些识别靠匹配宿主固定的写法，所以有两层兜底：整理模型被告知夹在消息里的人设、配置和宿主说明不是你的话；剥完后行首仍留着这类痕迹（如 `[Orca: `）时只记下标记和时间（不记内容），`npm run doctor` 会提示"宿主可能改了格式"。"暂存了几条""有几条等你决定"这类提醒只说一次，所以只在你自己发的消息里带出，不会被 bot 之间的交接消息领走。
- **只记长期记忆，不当记事本**：三条规则和接了多少个 bot 无关。① 你一句话都没说的会话（只有 bot 之间交接、自动任务）只可能留下一条会反复踩到的坑；你的决定在你说话的那场会话里已经记过，转述不再重复记。② inbox 不设上限，不会因为积压丢掉内容；某个 inbox 待审满 20 条时，agent 会在回复末尾告诉你哪里积压了多少条，并提出陪你逐条筛选入库或丢弃（每个 inbox 每天最多提醒一次）。③ 模型能看到相关项目 wiki 里已有的页面标题，已经写进知识库的不再提。④ 提取出来的结果还要过一遍**默认拒绝的筛查**：说不清"忘了会出什么错"的不写（只在日志里计数）；做了什么、做成什么样、只跟眼前这件事有关的都不算记忆。提取和筛查用同一套默认标准（`MEMORY_RULES`），只讲通用原则，不针对某个行业、项目或个人。和某条待审候选同一主题的，追加到那一条里（以较新的说法为准），不另开新条目。

  筛查用哪个模型由你定，设一次，所有宿主的整理都读它：

  ```bash
  omem screen                  # 看当前设置和本机可用的 CLI
  omem screen claude:haiku     # 宿主 CLI（codex / claude / openclaw / hermes / antigravity），可带模型名
  omem screen same             # 默认：和提取用同一个模型
  omem screen off              # 不筛查
  ```

  装好（或升级）后会问你一次用哪个模型：终端里跑安装脚本时直接问，回车就用默认；从插件市场安装的，在第一次对话结束时由 agent 问一句。不指定就用提取记忆的那个模型，之后不再问。

  调用走那个 CLI 自己的登录，插件不存任何密钥。指定的模型用不了时，会话留在队列里稍后重试并提醒你；只有你自己设了备用，才会换成备用模型。

  提取记忆用哪个模型、它不行时换谁，也由你定，同样设一次，所有宿主共用：

  ```bash
  omem extractor                               # 看当前的主用、备用和本机可用的 CLI
  omem extractor hermes                        # 主用：某个宿主 CLI（可带模型名），或 auto（默认）/ off
  omem extractor --backup codex,claude:haiku   # 备用，按顺序试；提取和筛查都管
  omem extractor --backup none                 # 不用备用
  omem extractor --check                       # 用一段编造的对话试一遍，看选的模型能不能答
  ```

  默认 `auto`：本机装了的 CLI 轮着用，一个失败就换下一个，不需要另设备用。选定一个主用后，默认没有备用，失败就留在队列里重试；设了备用，主用失败（额度用完、欠费、连不上、超时）时才由它顶上。每次整理都先试主用；同一次整理里主用已经失败过，后面的会话就直接用备用，不再逐个等它超时。注意：备用会用掉那个 CLI 的额度，会话内容也会发给它的模型服务。`omem doctor` 会显示备用顶上了几次和原因。

  Antigravity 也可以选（`antigravity:<模型>`，模型名见 `agy models`），但不在 `auto` 里：它每次调用会额外带约 2 万 token 自己的上下文，额度又常和你的 agent 共用。插件调用它时禁止执行命令、读写文件和用 MCP，用完删掉这次调用留下的会话记录；它的网页搜索关不掉。

  每个人想记的东西不一样，可以另外写一条自己的要求，筛查时优先按它来：

  ```bash
  omem capture-rule            # 看当前要求（默认没有，只用通用标准）
  omem capture-rule set "只记我希望以后怎么做事的规矩和偏好。某个产品、功能或机器现在是什么样的，不记。"
  omem capture-rule clear      # 恢复默认
  ```

  它存在你的 Vault（`00-System/capture.yaml`，可以手改），所有宿主共用，不影响别的用户。你明说"记住"的内容不经过筛查，照样会记。写法上，说清"按内容讲的是什么来区分"最有效；只写"以后会变的不记"基本没用，模型判断不了什么会变。关掉筛查（`omem screen off`）后这条要求不起作用。
- **多项目入口**（`hubs`）：Orca 这类 agent 团队里，每个 bot 都在自己的文件夹里启动，却要处理各个项目。把这个目录写进团队项目的 `hubs` 后，从这里启动的会话不再整个归到团队项目：每条结论按它讲的项目分别写入，讲团队本身的（bot、分工、配置）才进团队项目，判断不出的暂存问你。在这里查记忆时，问题里点名了恰好一个项目，就按那个项目查。点名可以用项目 id、代码目录名、仓库名，或在 `aliases` 里登记的别名（如"示例商店""Relay"）；普通会话里点名别的项目，也会顺带查那个项目。

  ```yaml
  - id: agent-team-1a2b3c4d
    roots:
      - /Users/me/.orca
    hubs:
      - /Users/me/.orca/bots
    description: Orca 多 bot 团队本身（bot 设定、分工、模型路由）
    scope: private
  - id: demo-shop-lite-5e6f7a8b
    roots:
      - /Users/me/code/demo-shop-lite
    aliases: [示例商店]
    scope: private
  ```

```sh
omem digest              # 立即整理已空闲的会话
omem digest --now        # 包括还没空闲的会话
omem digest --held       # 暂存待你决定的发现（会话没有项目、多项目入口里判断不出、或像是另一个项目的），附建议项目；--file <id>（按建议项目）/ --file <id> --project <id>（或 --global）/ --discard <id>
omem digest --stats      # 候选最后的去向：待审 / 已 ingest / 被删（保留率）
omem digest --dry-run    # 只报告会写什么
```

| 模式 | 回合内等待 | 额外大模型调用 | 适合 |
|---|---|---|---|
| `digest`（默认） | 钩子毫秒级 | 会话空闲后在后台每个会话一次（Codex / Claude Code / OpenClaw / Hermes CLI，见 `OBSIDIAN_MEMORY_DIGEST_EXTRACTOR`） | 多进 inbox、自己整理 |
| `revise` | 触发时 4～66 秒，平均每回合约 15～20 秒 | 约 45% 的回合一次 | 希望候选当场由模型整理好 |
| `remind` | 无 | 无 | 只提醒，下一轮由 agent 决定 |
| `off` | 无 | 无 | 只保留显式要求 |

OpenClaw 在 `memoryJudge.autoCapture` 设置；Hermes 在插件设置 `auto_capture`；Codex / Claude Code / Antigravity（以及后台整理）读同一组环境变量：

| 环境变量 | 对应 `memoryJudge` 选项 | 取值 |
|---|---|---|
| `OBSIDIAN_MEMORY_JUDGE_MODE`（Hermes 旧名 `OBSIDIAN_MEMORY_ROUTER_MODE` 同样有效） | `mode` | `off` / `auto` / `strict` / `manual` |
| `OBSIDIAN_MEMORY_AUTO_CAPTURE` | `autoCapture` | `digest` / `revise` / `remind` / `off` |
| `OBSIDIAN_MEMORY_DIGEST_EXTRACTOR`（仅后台整理） | — | `auto`（默认：本机装了的宿主依次为 Codex → Claude Code → OpenClaw → Hermes，一个调用失败就换下一个，并记住能用的那个）/ `codex` / `claude` / `openclaw` / `hermes` / `antigravity`（只用这一个，可带 `:<model>`；备用见下一行）/ `off`（用结论词选轮次）。覆盖 `omem extractor` 的主用设置 |
| `OBSIDIAN_MEMORY_DIGEST_BACKUP`（仅后台整理） | — | 覆盖 `omem extractor --backup` 的设置：逗号分隔的 `<cli>[:<model>]`，或 `none` |
| `OBSIDIAN_MEMORY_DIGEST_SCREEN`（仅后台整理） | — | 覆盖 `omem screen` 的设置：`same`（默认）/ `<cli>[:<model>]` / `off` |
| `OBSIDIAN_MEMORY_DIGEST_MODEL`（仅后台整理） | — | 固定 Codex 提取用的模型。默认用 `~/.codex/config.toml` 的模型；命令行不支持它时（如 ChatGPT 登录下仅 App 可用的模型），自动改用 Codex 缓存列表里命令行能用的模型并记住。一次运行提取失败后暂停提取 30 分钟起、翻倍、最长 12 小时，改模型或改 Codex 配置立即恢复 |
| `OBSIDIAN_MEMORY_PROACTIVE_CAPTURE` | `proactiveCapture` | `1` / `0`（也接受 on/off、true/false） |
| `OBSIDIAN_MEMORY_VAULT_HINTS`、`OBSIDIAN_MEMORY_VAULT_SEMANTIC` | `vaultHints`、`vaultSemantic` | 同上 |
| `OBSIDIAN_MEMORY_DECISION_LOG` | `decisionLog` | 同上 |
| `OBSIDIAN_MEMORY_ENDPOINT`、`OBSIDIAN_MEMORY_SERVICE_FILE` | `endpoint`、`serviceFile` | 服务地址 / 服务文件（默认 `$LAYA_HOME/.laya/service.json`，未设 `LAYA_HOME` 时为 `~/.laya/service.json`） |

无效的值会让钩子按严格模式的约定失败（strict 时拦截，其余放行），不会悄悄换成别的设置。`proactiveCapture: false` 关闭全部主动信号（不入队、不整理、不提示）。候选是否有用取决于你整理时留下多少：`omem digest --stats` 统计保留率，`~/.laya/digest-log.jsonl` 记录每次整理写了什么、跳过了什么。

### 本机文件都在 `~/.laya`

插件在本机的所有文件都放在 `~/.laya` 这一个文件夹里（和 Laya 服务共用）：

```text
~/.laya/
├── service.json, venv/ …        Laya 服务
├── recall-head.json             用你的标注训练的召回判断头
├── durable-head.json            用你的标注训练的长期规则判断头
├── labels*.jsonl                标注
├── decisions.jsonl              每轮判断日志（laya label 用）
├── digest.json                  会话整理用哪个模型（omem extractor / omem screen）
├── digest-log.jsonl             会话整理写了什么、跳过了什么
├── capture-queue/               等待整理的回合（整理后自动删除）
├── state/                       运行状态，可删，会重建
└── cache/                       Vault 索引和笔记向量，可删，会重建
```

旧版本放在 `~/.cache/obsidian-memory-plugin` 的文件会在插件第一次运行时自动搬到这里，旧文件夹清空后删除。完整说明见 [ARCHITECTURE.md](ARCHITECTURE.md#本机文件)。

长期规则陈述由 Laya 持久性判断头识别（作者的 520 条真实提示上折外精确率约 60%、召回约 40%）。想让它更准：`laya label` 时用 `d` 标出陈述长期规则的提示，然后 `npm run laya:train -- --target durable`。

日常只需两步：`laya label` 标注新积累的提示，`laya train` 重新训练并自动重启服务（`laya help` 列出 Laya 的全部子命令；对应的 `npm run laya:*` 仍可用）。`omem doctor`（或 `npm run doctor`）只读地列出各宿主的插件版本、安装方式和 Vault 路径，路径不一致、插件落后、软链接到开发目录、Codex 钩子重复注册都会标出来。

```sh
npm run laya:label -- --stats   # 统计：各判断数量、补判断次数、疑似漏判（标注时 d = 这句话陈述了长期规则）
npm run laya:label -- --review  # 校对已有标注（~/.laya/labels-bootstrap.jsonl，回车 = 标注正确，模型意见不同的排最前）
npm run laya:label              # 逐条标注（疑似漏判排在最前），写入 ~/.laya/labels.jsonl
npm run laya:eval -- --data ~/.laya/labels.jsonl --vault ~/Obsidian/Workspace   # 用自己的真实提示评估
```

### 训练召回分类头（recall head）

Laya 的零样本提问分不清"通用问题"和"关于你自己工作的问题"（两者用词往往相同）。`npm run laya:train` 在同一个 Laya 编码器上训练一个小的逻辑回归层（句向量 + 零样本分数），用分层交叉验证选正则强度，报告的都是未参与拟合的折外指标；服务启动时加载它来替代零样本分数，推理只多一次向量计算。

- 加载顺序：`LAYA_RECALL_HEAD` → `~/.laya/recall-head.json`（用你自己的标注训练）→ 插件自带的 `lib/laya-service/recall-head.json`（用维护者本机的标注集训练，文件里只有权重，不含提示词）。设 `LAYA_RECALL_HEAD=off` 回到零样本；模型不匹配或文件损坏时自动回退。`laya status` 显示当前使用的是哪个。
- 训练数据：`~/.laya/labels*.jsonl`（`npm run laya:label` 的标注），也可以用 `--data` 另外指定；至少需要 40 条，其中两类各 10 条。有真实标注时，阈值按真实提示的分布选择（真实流量里需要记忆的提示通常只有百分之几）。
- 训练后重启服务：`laya stop && laya start`。

```sh
npm run laya:train -- --dry-run                     # 只看交叉验证结果
npm run laya:train                                  # 写入 ~/.laya/recall-head.json（0600）
npm run laya:train -- --test blind.jsonl            # 另附一份从未参与训练的盲测集
npm run laya:train -- --target durable              # 训练持久性判断头（主动写入用）
```

在作者 589 条未参与训练的真实提示上（其中只有 11 条需要用到记忆；两条 Fast-Path 规则参考过其中的误判，数字略偏乐观；真实服务、完整链路 Fast-Path → 分类头 → Vault 提示）：

| | 召回 | 精确率 | 需要记忆却被跳过 | 加载记忆的轮次 |
|---|---|---|---|---|
| 零样本 | 82% | 4% | 1 条 | 39% |
| 插件自带分类头 | 82% | 6% | 1 条 | 24% |
| 用自己的标注训练的分类头 | 73% | 20% | 2 条 | 7% |

正例很少，这些数字的误差仍然很大（差一条就是 9 个百分点）。插件自带的分类头只用通用 fixtures 训练，效果有限；用自己的标注再训练一次收益最大。

建议的维护节奏：平时照常使用；每一两周运行一次 `npm run laya:label` 标注新积累的提示（`--stats` 可先看数量），然后 `npm run laya:train && laya stop && laya start`。想确认改动没有变差，可以把一份从不参与训练的标注集放在 `~/.laya/testsets/`（不会被 `labels*.jsonl` 读入），用 `npm run laya:eval -- --data <文件> --vault <Vault> --errors` 对比。

标注口径（四类，按键 y / c / n / x）：

- `y` recall：需要先查长期记忆——过去的决定和理由、约定的规范、你的偏好、项目里记录过的事实。
- `c` capture：要求保存规则、偏好或经验（"记住……""写到 agent.md"）。
- `n` none：当前对话、给出的文件、代码或 git 历史就够了。"改回之前的样式""继续上面的"依赖上文，不等于依赖长期记忆。
- `x` context：仅凭这一句无法判断，不参与训练和评估。

分类头只学 `recall` 对 `none`；`capture` 由 Fast-Path 处理，评估时算作"用到记忆"。

### 评估 Laya 召回准确率

召回判断使用经 `npm run laya:tune` 在真实 MLX 模型上选出的三选一提问（需要项目历史 / 自成一体的请求 / 闲聊），单独提问、只看原始文本；默认 `recallThreshold` 为 0.50。在 40 条未参与调优的提示上，误判为"需要查 Vault"的比例从旧提问的 70% 降到 5%，召回约 60%。"照老规矩""和上次一样""the way we agreed"等明确引用过往约定的说法由 Fast-Path 直接判定。换模型或换提问后请重新运行 `npm run laya:tune` 校准。每轮的 capture 提示只来自用户明确要求（Fast-Path）；模型按分类自行建议 capture 已移除：在 735 条未见过的真实提示上它触发 40 次，没有一次是真的要保存内容（旧配置里的 `layaCapture` 仍被接受但不起作用）。`captureThreshold` 用于 `obsidian-memory-laya-judge --capture` 和 `revise` / `remind` 模式下的长期规则提示；默认 `digest` 模式下长期规则分 ≥ 0.5 即入队（在作者 520 条真实提问上折外精确率约 0.53、召回约 0.47，由你在 ingest 时把关）。启动 Laya 服务后运行：

```sh
npm run laya:eval
# 使用自己标注的提示（JSON Lines：{"text": "...", "recall": true|false}）
node scripts/eval-laya.mjs --data my-prompts.jsonl --json
```

完整的端到端验证与性能基准（服务启动、首次加载、热推理、空闲卸载后重载、Codex、Antigravity、Hermes、OpenClaw 适配层 off/auto 对比、有无 Laya 的准确率）：

```sh
npm run laya:bench -- --data my-prompts.jsonl   # 真实模型；启动一个独立的临时实例，不影响 ~/.laya 下正在运行的服务
node scripts/bench-laya.mjs --data my-prompts.jsonl --idle 20 --warm 20 --json
node scripts/bench-laya.mjs --data my-prompts.jsonl --backend mock --mock-load-delay 1.5   # 无模型，仅验证机制
```

脚本只把提示发给本机 Laya 服务，输出 Fast-Path / Laya / 降级各自的数量、端到端 precision / recall / F1，以及 Laya 单独的阈值扫描和最佳 F1 阈值。仓库不附带标注集，用 `--data` 指定自己标注的提示（JSON Lines，每行 `{"text": "...", "recall": true}`）。Laya 未应答时脚本以退出码 2 结束。

### 各宿主的前置 Hook 与降级支持

为了实现彻底脱离“依赖大模型概率性遵循 Prompt”的确定性拦截，插件在六个宿主都接入了原生的前置 Hook：

1. **“100% 前置代码路由”的精确工程定义**：
   - **能保证**：100% 的合格用户回合在调用主大模型前，**必然经过宿主底层原生代码 Hook 拦截与路由判定**（由宿主底层进程执行，而非提示词）。“合格用户回合”的前提是插件处于启用状态且其原生 Hook 已通过宿主信任与审核（在 Codex 中，未受信任的插件 Hook 会被宿主跳过）。
   - **不承诺**：Laya 神经网络服务永远 100% 在线或推理永远成功。
2. **三模式控制矩阵（`off` / `auto` / `strict`）**：
   - `off`：彻底关闭路由与网络探测，零延迟放行；不写任何本机文件（不建会话状态、Vault 索引、判断日志、整理队列，也不做会话整理），行为与没有路由时一致。显式"记住"仍由 agent 按 Skill 写进 Obsidian。
   - `auto`（默认）：原生 Hook 硬路由 + 优雅降级（Fail-Open）。先 Fast-Path（敏感词/问候/显式意图），必要时调用 Laya；Laya 服务未就绪、异常或超时时不卡死对话，安全降级放行。
   - `strict`：强一致性硬阻断（Fail-Closed）。要求必须具备有效判定；但各宿主阻断能力受宿主原生架构严格限制：

| 宿主 (Host) | 原生 Hook 事件 | 声明与加载位置 | `auto` 模式行为 | `strict` 模式阻断能力与降级机制 |
|---|---|---|---|---|
| **Codex** | `UserPromptSubmit` | `hooks/hooks.json` (由 `.codex-plugin/plugin.json` 的 `hooks` 字段显式指向) | Fast-Path + Laya 注入 `additionalContext`；Laya 异常时 fail-open 放行 | **真正硬阻断 (True Fail-Closed)**：返回 `{"decision": "block", "reason": "..."}`，宿主底层直接阻断 Prompt 提交给模型 |
| **Claude Code** | `UserPromptSubmit` | `hooks/hooks.json`（与 Codex 共用同一份，由 `.claude-plugin/plugin.json` 加载） | 同 Codex：Fast-Path + Laya 注入 `additionalContext`；Laya 异常时 fail-open 放行 | **真正硬阻断 (True Fail-Closed)**：与 Codex 共用 `scripts/codex-hook.mjs`，返回 `{"decision": "block", "reason": "..."}` 阻断 Prompt 提交 |
| **OpenClaw** | `before_prompt_build` + `before_agent_run` | `index.js` 原生插件注册 | Fast-Path + Laya 注入 `prependContext`；Laya 异常时 fail-open 放行 | **原生嵌入/CLI runner 真阻断**：在 OpenClaw `>=2026.9.2` 下通过 `before_agent_run` 返回 `{ outcome: "block", reason, message }` 阻断运行。真实顺序为 `before_prompt_build` 先计算/注入并写入单次判定缓存，`before_agent_run` 随后消费并清理；若前置缓存缺失则 gatekeeper 独立评估以保持 fail-closed。严格硬阻断仅在 OpenClaw 原生嵌入/CLI runner 生效，其它 runner（如 Codex/Copilot runner）仅能保证上下文注入或降级，不可虚假宣称全环境 hard block。不兼容宿主在 strict 模式下拒绝加载。 |
| **Antigravity** | `PreInvocation` | `hooks.json` (或由安装器写入 `.gemini/hooks.json`) | Fast-Path + Laya 注入 `ephemeralMessage`；Laya 异常时 fail-open 放行 | **不支持阻断 (Strict Unsupported)**：宿主 `PreInvocation` 仅具备上下文注入能力，无模型调用中止契约；显式标记 `strict_unsupported` 并安全退化为 `auto` (fail-open)，严禁伪称阻断 |
| **Hermes** | `pre_llm_call` | `__init__.py` 注册原生钩子 | Fast-Path + Laya 注入 `{"context": "..."}` 到用户消息；Laya 异常时 fail-open 放行 | **不支持阻断 (Strict Unsupported)**：宿主钩子调用循环捕获并吞没异常，无模型调用中止契约；显式标记 `strict_unsupported` 并安全退化为 `auto` (fail-open)，严禁伪称阻断 |
| **OpenCode 2** | `context` | `opencode/plugin.js`（加载文件由 `npm run setup:opencode` 写到 `~/.config/opencode/plugins/`） | Fast-Path + Laya，提示附在当条用户消息后面；判断在单独的 Node 进程里做，超过 4 秒或出错就放行 | **不支持阻断 (Strict Unsupported)**：会话 Hook 抛错会让整个回合失败，没有单独的阻断方式；`strict` 同样放行 |

3. **结构化审计 Trace 输出到 stderr**：
   在 Codex、Claude Code 和 Antigravity 命令行 Hook 中，为保证标准输出（stdout）严格遵守宿主 JSON 协议，结构化审计日志（`trace`）通过 `stderr` 独立输出，并在输出前完成严格脱敏（严禁包含任何 Prompt 内容或 Token 凭证）：
   ```json
   {
     "route": "laya | fast_path | fallback",
     "decision": "recall | capture | none | block",
     "reason": "explicit_recall_intent | circuit_breaker_open | ...",
     "hookExecuted": true,
     "layaAttempted": false,
     "hostCapability": "codex_user_prompt_submit | openclaw_before_agent_run | antigravity_pre_invocation_strict_unsupported | hermes_pre_llm_call_strict_unsupported",
     "strictDegraded": true
   }
   ```
   > **审计准则**：`hookExecuted` 字段在底层通用 router 与 CLI 中默认为 `false`，必须且仅由真实宿主原生 Hook 适配层在实际拦截时置为 `true`，杜绝虚假审计标记。同时 stdout 保持单一合法宿主 JSON，绝不污染。

4. **安装器防重复执行与 Hook 发现机制**：
   - **Codex**：插件自带的 `hooks/hooks.json`（由 `.codex-plugin/plugin.json` 的 `hooks` 字段指向，含 `UserPromptSubmit` 与 `Stop`）是唯一来源。安装后需要批准一次：在 Codex 应用里打开 插件 > Obsidian Memory，在"Hooks"一栏点 **Trust all**（或在 Codex 终端界面运行 `/hooks`）；插件不会代替你写信任记录，`npm run setup:codex` 结束时和 `npm run doctor` 都会提示这一步。注意根目录 `plugin.json` 不能声明 Agent Plugins 的 `$schema`：当前 Codex 会优先按 Agent Plugins 清单读取它并忽略钩子（2026-09-28 在 Codex 0.158 上验证）。`setup-codex.mjs --hooks` 可把两个钩子另写进 `~/.codex/hooks.json`，只用于不加载插件钩子的 Codex，与插件钩子同时存在会执行两次。
   - **Claude Code**：与 Codex 共用 `hooks/hooks.json`（含 `UserPromptSubmit` 与 `Stop`），由 `.claude-plugin/plugin.json` 加载，启用插件后直接生效，无需像 Codex 那样再点 Trust all；`npm run setup:claude` 只写 `~/.claude/CLAUDE.md` 的受管区块，不另写 hook。
   - **Antigravity**：插件内置的 `hooks.json` 是首要来源，`scripts/setup-antigravity.mjs` 默认不向全局配置重复注册，只有显式 `--hooks` 才写。


## 禁用与卸载

```sh
openclaw plugins disable obsidian-memory-plugin
openclaw plugins uninstall obsidian-memory-plugin
```

不删除 Vault，不删除宿主独立安装的 obsidian-skills，不修改其他记忆插件。
本项目以 MIT License 公开发布；来源与第三方依赖说明见 [SOURCES.md](SOURCES.md)。

接口参考：[OpenClaw Skills](https://docs.openclaw.ai/tools/skills)、
[Plugin hooks](https://docs.openclaw.ai/plugins/hooks)、
[Obsidian CLI](https://help.obsidian.md/cli)。
