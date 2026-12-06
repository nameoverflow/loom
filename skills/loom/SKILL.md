---
name: loom
description: 当用户询问 Loom 自身的架构、功能、配置、部署、CLI/WebUI 用法、Task/Trigger/Channel/Memory/Skill 机制或排障时使用
---
# Loom 项目知识手册

Loom 是一个用纯 **Sidra (`.sdr`)** 编写的单二进制、无 Docker、**无会话（sessionless）且以 Task 为中心**的个人 Agent，内置基于 `web.sdr` + Carafe WasmGC 的纯扁平 5 视图 WebUI。

- 源码仓库根目录：包含 `sidra.toml` 与 `src/main.sdr` 的 Loom 源码目录（常见如 `~/code/loom`）
- 默认数据目录：`~/.loom`（可通过全局参数 `loom --data <dir> ...` 覆盖）

## 1. 源码与模块布局

- `src/main.sdr` — CLI 入口、参数解析、`service`（macOS launchd）管理、WeChat 登录流程
- `src/types.sdr` — 核心领域 ADT（`TaskStatus`、`TaskKind`/`TriggerSpec`、`WorkerBackend`、`LoomConfig`、`TurnSource`、`ImPlatform` 等）与纯状态转换
- `src/router.sdr` — Sessionless Router 循环（最多 16 步）、13 个正交工具定义与执行（含 `send_message` 卡片与 Held Post 保护、`task_update`、`skill_upsert`、`job_manage`）、Top-8 优先级任务板
- `src/worker.sdr` / `src/cli_worker.sdr` / `src/mcp.sdr` / `src/worker_mcp.sdr` / `src/jobs.sdr` — 外部 CLI Worker 流式执行引擎、内置 `loom worker-mcp` 控制面桥（`loom_ask_human`/`loom_post`/`loom_search`/`loom_trigger_create`/`loom_job_*`/`loom_task_create`/`loom_task_send`/`loom_task_cancel`）、持久后台作业托管与 `loom job notify`、会话 `--resume`、MCP 配置透传、文件/目录/Office 读取封装
- `src/runtime.sdr` — 线程安全 `RuntimeHub`（按 Task 的 `MVar` 互斥锁、Task ID 锁、子进程组注册表、SSE 进度与版本、Router 中断与 coalescing wake、IM sink）
- `src/store.sdr` — 无数据库本地持久化（`loom.toml` 读写、追加式 JSONL 会话、原子 Task JSON、`WORKSPACE_MEMORY.md`、artifact 溢出、IM 绑定）
- `src/handover.sdr` — Zero-LLM Context Handover、工具闭合边界计算、`historySearch` / `historyRead`
- `src/skills.sdr` / `src/builtin_skill_assets.sdr` — Flat Markdown Skill 热加载、内置 Starter Skill 释放、外部 CLI 软链投影
- `src/schedule.sdr` / `src/daemon.sdr` — 纯 Sidra 5 字段 Cron 与时区计算、后台 Trigger 调度、重启恢复与 stale watchdog
- `src/accounts.sdr` / `src/provider.sdr` — 多账号隔离 Home、配额探测、紧急度加权调度、429/鉴权自动 failover；Router 模型调用（OpenAI/Anthropic/CLI/Mock）
- `src/im.sdr` / `src/im_send.sdr` — 6 平台 IM 网关收发、防重回执、零 Token 斜杠命令、chat/thread 到 Task 绑定
- `src/dev_tools.sdr` / `src/media.sdr` — Git worktree 隔离与 diff、`http_request`、异步 webhook 通知、Base64 与附件安全处理
- `src/webui.sdr` / `src/ui_assets.sdr` — HTTP/SSE/Auth 中间件、REST API、Carafe WasmGC UI 静态资源与 HMR 集成
- `src/dev_supervisor.sdr` — `loom dev` 全栈热重载守护（Staging 编译、排空切换、启动探活与自动回滚）
- `ui/` — Carafe WasmGC 前端源码（`ui/src/*.sdr`、`ui/web/index.html`、`ui/tests/ui_spec.sdr`）
- `skills/` — 仓库预置 Skill 模板目录；通过 `scripts/embed_skills.py` 生成 `src/builtin_skill_assets.sdr`
- `scripts/` — `embed_skills.py`（嵌入内置 skills）、`embed_ui.py`（嵌入 `ui/build/web/*` 到 `src/ui_assets.sdr`）
- `tools/macos-computer-use/main.swift` — 零依赖原生 macOS Computer Use MCP 服务端

## 2. 核心架构与运行机制

### 2.1 Sessionless Router、Persistent Spaces 与 13 个正交工具
- **克制的多域并发（Persistent Spaces — 隔离注意力，共享能力）**：默认保留 `"main"` Space（`sessions/router.jsonl`，100% 兼容既有单对话），支持按低关联长期领域创建 3–6 个持久 Space（持久化在 `<dataDir>/spaces.json`）。每个 Space 独享独立 Router 对话流（`sessions/router_<id>.jsonl`）、独立并发 Router Actor 与锁、归属 Task/Trigger 与唤醒路由（`space_id`）、独立 Space 记忆（`spaces/<id>/MEMORY.md`）及可选默认 `workdir` / `model` / `thinking_level` / `instructions`；账号配额池、MCP、Skills、浏览器、IM 渠道、文件系统与只读跨 Space `search` 全局共享。
- 每次调用注入全局 Shared Workspace Memory + 当前 Space Memory（非 `main` 时）、所有 Spaces 索引、当前 Space 的 Top-8 优先级开放任务板、最近 5 条已完成任务（`Recently Done Tasks`）和热加载的共享 Skills 索引。
- **显式出口规则（Explicit Egress）+ Held Post + 一等交互卡片**：纯文本 assistant 输出仅作为内部思考，不对 WebUI 或 IM 用户可见；所有对用户可见的回复、跨渠道推送及结构化决策卡片（`card: {type: "options"|"text", options: [...]}`，含 `recommended` 与零 Token `action: "close"`）必须通过 `send_message` 完成。若思考期间有新用户消息到达，`send_message` 自动返回 `held:` 令 Router 重读后再答；IM 端自动渲染为 `1/2/3` 编号快捷回复。
- **13 个工具**：
  - 交互、记忆与技能：`send_message`、`memory_update`（支持 `scope: "space" | "global"`，在非 `main` Space 默认写入当前 Space 记忆）、`skill_upsert`（直接读写 `~/.loom/skills/<id>/SKILL.md`，无需起 Worker）
  - 只读直查：`read_file`（支持 UTF-8 文件、目录列举、图片视觉检查及 `.docx`/`.xlsx`/`.doc`/`.xls`/`.wps`/`.et`/`.rtf` 自动提取）、`http_request`、`web_search`（通过本地 CLI `agy`/`codex --search`/`claude`）、`search`（默认检索当前 Space 历史与 Task；支持 `space: "all"` 或指定 `space: "<id>"` 跨 Space 只读检索，或按 `from_seq` 顺序读取）
  - 委派、调度与后台作业：`task_create`（自动打上 `space_id` 并继承 Space 默认 `workdir`、记录 IM 来源渠道、自动分配专属 workspace 与并发同仓库保护）、`task_send`、`task_update`（改 Task 元数据/模型/思考强度/`archived` 归档状态、暂停/编辑 Trigger、查看/合并/清理 `isolate_branch` worktree）、`task_cancel`、`trigger_create`（继承 Space `space_id` 与默认 `workdir`）、`job_manage`（`list`/`log`/`stop`/`start` 持久后台作业）
- 后台任务完成、进入 `NeedsInput` 或 Trigger 触发时，通过短窗口合并唤醒（Wake Coalescing）主动唤醒所属 Space 的 Router 汇报（Writes-First），并自动回流至原 IM 渠道；若为父任务领导的子任务（`parent_task_id` 非空），则拦截并直接唤醒父任务汇报，不刷屏 Router/IM。

### 2.2 Task 状态机、协作层级与目录资源生命周期
- **4+1 状态 + 归档位**：`Running` | `NeedsInput(question)` | `Done` | `Failed(err)` | `Cancelled`，外加 `archived` 归档标志（`task_update(archived=true)` 或 `POST /api/tasks/:tid/archive`，归档后从默认任务板与侧栏隐藏，并自动清理干净的 git worktree）。
- **无缝续跑**：向 `Running`、`NeedsInput`、`Done`、`Failed` 任意状态发送消息（`task_send` / `loom send <tid> <msg>` / WebUI / IM 绑定会话）均会重新激活任务，并通过持久化的 `cliSessionId` 恢复原 CLI 会话；仅 `Cancelled` 拒绝后续消息。
- **崩溃恢复**：服务重启时，无活跃进程对应的 `Running` JobTask 会自动转为 `NeedsInput`（不挂起也不盲目重放副作用），等待用户发消息安全续跑。
- **专属 Scratch Workspace 与并发保护**：每个 Task 创建时自动分配 `<dataDir>/workspaces/<tid>/` 并向 Worker/后台作业注入 `$LOOM_WORKSPACE`（未指定 `workdir` 时默认即落在此目录）。若目标 `workdir` 为 Git 仓库且已有其他 `Running` Task 占用，系统自动启用 `isolate_branch` 创建 `<dataDir>/worktrees/<tid>`（分支 `loom/<tid>`）避免并发写冲突。
- **级联取消与惰性回收（GC）**：取消任务时向进程组发 `SigTerm` -> `SigKill`，级联停止其名下非 `watch` 后台作业、取消未结束子任务并清理 worktree。daemon 每小时惰性执行一次工作区 GC，自动回收已归档或结束超过 14 天任务的 `workspaces/<tid>/` 与干净 `worktrees/<tid>/`（永久保留 `sessions/*.jsonl`、`tasks/*.json` 与 `artifacts/`）。

### 2.3 外部 CLI Worker、内置 `loom` MCP 桥与 MCP 透传
- 支持 `cli:agy`、`cli:claude`、`cli:codex` 及自定义 shell 命令（通过 `$LOOM_TASK_PROMPT` 注入提示词），默认超时 `cli_worker_timeout_ms = 1800000`（30 分钟）。
- **自动注入内置 `loom` Worker MCP（`loom worker-mcp`）**：启动外部 CLI Worker 时自动挂载 `loom` stdio MCP 服务（携带 `LOOM_TASK_ID` / `LOOM_WORKSPACE` / `LOOM_API_URL` / `LOOM_API_TOKEN`），赋予 Worker 完整控制面与任务协作工具：
  - `loom_ask_human(question, options?, placeholder?)`：将任务转入 `NeedsInput` 并附带交互卡片（Worker 随后退出时保留 `NeedsInput` 状态而不误标 `Done`；子任务调用时转由父任务拍板）。
  - `loom_post(text, files?)`：中途推送进度或直接附带本地图表/截图/文档到消息流（含已绑定 IM 线程）。
  - `loom_search(query?, task_id?, from_seq?, count?)`：按需反查 Router 历史与兄弟 Task 记录。
  - `loom_trigger_create(...)`：由 Worker 自主创建后续提醒、Cron 或零 Token 哨兵 Trigger。
  - `loom_job_start(command, name?, cwd?, watch?)` / `loom_job_list` / `loom_job_log(job_id, lines?)` / `loom_job_stop(job_id)`：启动脱离单轮 CLI Worker 生命周期的持久后台作业（由常驻 `loom serve` 进程组托管，日志落盘 `<dataDir>/jobs/<id>.log`）；作业脚本内调用 `loom job notify "<msg>"` 可实时推送里程碑并唤醒 Router。
  - `loom_task_create(title, content, for?: "parent"|"router", ...)` / `loom_task_send(task_id, message)` / `loom_task_cancel(task_id)`：Worker 之间互相拉起子任务（最大嵌套深度 ≤ 2，`for: "parent"` 默认由父任务领导并拦截子任务完成/失败/求助唤醒，不刷屏人类）、跨任务发协作消息（自动附 `[From Task <id>]` 来源头）以及按归属权取消自己拉起的子任务。
- 各引擎调用方式与会话恢复标识：
  - `agy`：`agy --output-format json --dangerously-skip-permissions [--resume <conversation_id>] -p <prompt>`；MCP 配置自动合并写入 `<geminiDir>/config/mcp_config.json`（保留非 Loom 项）。
  - `claude`：`claude -p --output-format stream-json --verbose --dangerously-skip-permissions [--resume <session_id>] [--mcp-config <json>] <prompt>`。
  - `codex`：`codex exec [resume <thread_id>] --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check [-c mcp_servers.<name>.* ...] <prompt>`。
- 仅在首次创建新 CLI 会话（或账号切换新建会话）时注入 `[Loom Shared Context]`（Workspace Memory + Skills 索引与读写约定）；`--resume` 续跑时不重复注入。
- 超大输出超过 `max_tool_output_bytes`（默认 12288 字节）时自动截断为头尾摘要，完整内容溢出保存至 `<dataDir>/artifacts/<taskId>_<callId>.txt`。

### 2.4 统一 Trigger 原语（`TriggerTask`）
- 一个 `trigger_create` 工具覆盖三种调度：
  1. 一次性提醒：`in_minutes` 或 `fire_at_ms`（触发后自动置为 `Done`）
  2. 周期 Cron：`cron`（5 字段或 `@hourly`/`@daily`/`@weekly`/`@monthly`）+ 可选 `tz`（如 `Asia/Shanghai`、`+08:00`、`UTC+8`）
  3. 固定间隔轮询：`interval_ms`（默认 15000ms）
- **零 Token 守卫（`guard_cmd`）**：daemon 先在本地无 LLM 消耗执行 `guard_cmd`（15s 超时），仅当 stdout 哈希（`lastDigest`）发生变化时才唤醒 Worker/Router；连续失败 3 次自动暂停并转入 `NeedsInput`。

### 2.5 Anti-Amnesia（Handover & Memory）
- **Zero-LLM Context Handover**：不调用 LLM 生成摘要，仅在达到 `context_soft_cap`（默认 120000 tokens）、切换模型（且当前 live tokens >= 12000）或手动执行 handover 时触发。推进 `generation` 并在工具闭合边界记录 `compactedThrough`，完整历史永久保留于 `sessions/router.jsonl` 供 `search` 回查。
- **Workspace Memory**：保存在 `<dataDir>/WORKSPACE_MEMORY.md`（带 `<!-- loom-memory:v=N:ts=... -->` 版本头），软上限 4 KB，支持 `append` / `replace` 模式。
- **外部只读记忆挂载（`[[external_memories]]`）**：可在 `loom.toml` 声明只读外部记忆文件（如 still.fail 的 `~/.stillfail/agent/MEMORY.md`、`people/<email>.md`，或 Hermes 的 `format = "hermes"` `§` 分隔记忆文件），支持 `~/` 展开、`exclude_contains` 条目过滤与 UTF-8 安全 `max_bytes` 截断，每轮热读并入 Router 与 Worker 上下文，不回写源文件。

### 2.6 Flat Markdown Skills 与预置/投影机制
- **文件即 Skill**：纯 Markdown 文件置于 `<dataDir>/skills/<id>/SKILL.md`，YAML frontmatter 支持 `name:` 与 `description:`（支持单行、引号去壳及 `>`/`>-`/`|`/`|-` 折叠多行），每轮自动热加载，无需重启。
- **外部只读 Skill 目录挂载（`[[external_skills]]`）**：可在 `loom.toml` 挂载外部目录（如 still.fail 与 Hermes），支持 `max_depth`（默认 4，可设为 1 防止误扫旧嵌套目录）、默认跳过 `.` 开头隐藏目录（如 `.archive`）、`*` 通配 `exclude` 过滤，以及按 `Loom 本地 > 先声明外部源 > 后声明外部源` 的优先级去重与确定性排序；仅 Loom 本地技能通过 `syncCliSkillLinks` 软链投影到外部 CLI 目录，避免污染全局 CLI 技能目录。
- **外部 CLI 软链投影**：启动 CLI Worker 时，`syncCliSkillLinks` 自动将 `<dataDir>/skills/<id>` 软链投影到对应 CLI 的原生技能目录（默认机器账号：`~/.gemini/config/skills`、`~/.claude/skills`、`~/.codex/skills`；隔离账号为其 `home` 下对应目录），严格不覆盖已有目录或手工 skill。
- **仓库预置机制**：
  - 源码模板目录：仓库内 `skills/<id>/SKILL.md`（可附带 `scripts/` 等脚本，`.py`/`.sh` 自动标记可执行）。
  - 打包嵌入：运行 `python3 scripts/embed_skills.py` 生成 `src/builtin_skill_assets.sdr`（函数 `embeddedBuiltinSkillFiles()`）。
  - 运行时释放：`loadSkills` / `syncCliSkillLinks` 调用 `ensureStarterSkills(dataDir)`，仅在目标文件**不存在**时原子写入并赋予可执行权限，永不覆盖用户已有修改。

### 2.7 多账号配额池（`[[accounts]]`）
- 在 `loom.toml` 中通过 `[[accounts]]`（或兼容别名 `[[profiles]]`）配置多个账号，支持 `agy`、`claude`、`codex`（各自通过独立 `home` 隔离配置目录：`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`agy` 独立目录）以及 `openai`、`anthropic` API 账号。
- 调度策略：`agy` 区分 `gemini` 与 `3p` 配额域；短窗口使用率 >= 80% 触发拥挤规避；按 `(activeLoad + 1) / weight` 紧急度加权选路；支持任务粘性绑定（`accountId`）、按量付费 `fallback = true`、`priority` 排序；遇到 429/配额耗尽或鉴权失败（含 `agy` exit 0 的 `⚠` 内联告警）自动冷却（默认 1h）并 failover 到下一可用账号。

### 2.8 6 平台 IM 网关（`[[im_channels]]`）
- 支持平台：`wechat`（个人微信 iLink Bot，扫码登录，凭证存 `<dataDir>/wechat_<name>.json`，启动时自动加载，无需公网 IP，仅允许 `https://*.weixin.qq.com`）、`telegram`（长轮询）、`slack`（Socket Mode）、`wecom`（企微 AI Bot WebSocket）、`feishu`（Webhook `/api/im/feishu/:name`）、`webhook`（`/api/im/webhook/:name`）。
- 支持 `allowed_chat_ids` 白名单或 `allow_all = true`，具备消息去重回执与附件下载。
- **零 Token 斜杠命令**：`/help`、`/status`、`/accounts`、`/tasks`、`/spaces`、`/space <id>`（切换/绑定当前聊天到指定 Space）、`/cancel <task_id>`、`/bind <task_id>` 或 `/bind space:<id>`（持久化于 `im_bindings.json`）、`/unbind`、`/handover [note]`。

## 3. 目录结构、配置与环境变量

### 3.1 `<dataDir>`（默认 `~/.loom`）布局
- `loom.toml` — 主配置文件（WebUI 修改顶层配置时保留注释与 `[[...]]` 段落）
- `WORKSPACE_MEMORY.md` — 版本化全局共享记忆（<= 4 KB）
- `spaces.json`、`spaces/<id>/MEMORY.md` — 持久领域 Space 配置与按 Space 隔离的领域记忆
- `sessions/router.jsonl`、`sessions/router_<id>.jsonl`、`sessions/task_<tid>.jsonl` — 追加式会话日志
- `tasks/<tid>.json` — Task/Trigger 持久化记录
- `skills/<id>/SKILL.md` — 平铺热加载 Skills
- `artifacts/` — 上传附件与大输出溢出文件
- `workspaces/<tid>/` — 每个 Task 的专属 scratch 工作目录（`$LOOM_WORKSPACE`，随归档或过期 GC 清理）
- `worktrees/<tid>/` — `isolate_branch` 或并发保护自动创建的 Git 工作树
- `jobs/` — 持久化后台作业记录与 `<jid>.log` 日志
- `notifications.jsonl`、`im_bindings.json`、`wechat_<name>.json`、`dev_reload.json`
- `logs/loom.stdout.log`、`logs/loom.stderr.log` — macOS LaunchAgent 日志

### 3.2 `loom.toml` 常用顶层键与默认值
| 键名 | 默认值 | 说明 |
|---|---|---|
| `provider` | `"mock"`（推荐 `"agy"`/`"claude"`/`"codex"`/`"openai"`/`"anthropic"`） | Router 模型提供方 |
| `model` / `decide_model` | `""` | 可选模型覆盖；留空用 CLI 默认 |
| `default_worker_backend` | 跟随 `provider`（如 `"cli:agy"`） | 默认 Task Worker 后端 |
| `search_cli` | `"auto"` | `web_search` 使用的 CLI（`auto`/`agy`/`codex`/`claude`） |
| `cli_worker_timeout_ms` | `1800000` | 外部 CLI Worker 超时（最小 5000ms） |
| `context_soft_cap` | `120000` | 自动 Handover token 软上限 |
| `max_tool_output_bytes` | `12288` | 工具/CLI 输出截断并溢出到 `artifacts/` 的阈值 |
| `notify_macos` / `notify_webhook` | `false` / `""` | macOS 系统通知与飞书/通用 Webhook 通知 |
| `auth_token` | `""` | WebUI/API 鉴权 Token（远程监听建议必配） |

### 3.3 环境变量
- `LOOM_AUTH_TOKEN` — 覆盖 `loom.toml` 中的 `auth_token`
- `PORT` — `serve` / `dev` 默认监听端口（缺省 `7420`）
- `SIDRA_BIN` — 指定 `sidra` 编译器路径（默认 `~/.sidra/bin/sidra` 或 PATH 中 `sidra`）
- `MACOSX_DEPLOYMENT_TARGET=14.0` — macOS 构建与测试必需环境变量
- `LOOM_TASK_PROMPT` / `LOOM_SEARCH_QUERY` — 自定义 CLI Worker/Search 命令的输入变量
- `LOOM_SUPERVISOR_TOKEN` / `LOOM_DEV_MODE` — `loom dev` 守护进程与子服务内部通信使用

## 4. CLI、WebUI、构建测试与部署

### 4.1 常用 CLI 命令
```sh
loom serve [--host 127.0.0.1] [--port 7420] [--auth-token <tok>] [--daemon-interval 15000 | --no-daemon] [--hmr --ui-dir ui]
loom dev --source ~/code/loom [--host 127.0.0.1] [--port 7420] [--test-gate]
loom service install [--dev --source ~/code/loom --test-gate] [--host 127.0.0.1] [--port 7420]
loom service status | uninstall
loom chat [message...]            # 无参数进入异步交互 REPL；有参数单轮对话
loom daemon [interval_ms]         # 独立运行后台 Trigger/Watchdog 循环
loom tasks | search <q> | show <tid> | send <tid> <msg> | trigger-tick
loom handover [note] | skills | memory
loom accounts [--refresh] | account-login <id> | wechat-login [name]
```

### 4.2 WebUI 与核心 HTTP API
- **5 个视图**：`Router`（主对话、Handover、Needs Input 卡片）、`Task`（独立会话、Git Diff、续跑输入）、`Accounts`、`IM`、`Settings`（含 Workspace Memory 与 Trigger 手动 tick）。
- **富文本渲染**：数学公式仅支持 `$$...$$`（单 `$` 保留给货币），支持 `mermaid`/`svg` 及轻量交互 `viz` JSON 块。
- **鉴权**：配置 `auth_token` 后，除静态资源、`/__hmr`、`/api/health`、`/api/auth/*`、`/api/im/webhook/*`、`/api/im/feishu/*` 外均需 `Authorization: Bearer <tok>` 或 `loom_token` Cookie。
- **主要端点**：`/api/spaces`（GET/POST/DELETE）、`/api/state?space=<id>`、`/api/events`（SSE）、`/api/chat`、`/api/chat/stop?space=<id>`、`/api/tasks`、`/api/tasks/:tid`、`/api/tasks/:tid/diff`、`/api/tasks/:tid/message`、`/api/tasks/:tid/cancel`、`/api/accounts/*`、`/api/im/*`、`/api/config`、`/api/memory`（支持可选 `space_id`）、`/api/handover`、`/api/history/search?q=...&space=<id|all>`、`/api/triggers/tick`、`/api/dev/status`、`/api/dev/reload`。

### 4.3 构建、测试与资源嵌入
```sh
# 后端与前端测试
MACOSX_DEPLOYMENT_TARGET=14.0 sidra test
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)

# 重建内嵌 UI（修改 ui/ 后发布单二进制前需要）
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --target wasm-gc -o build/web/loom_ui.wasm)
python3 scripts/embed_ui.py

# 重建内嵌 Starter Skills（修改 repo 下 skills/ 后需要）
python3 scripts/embed_skills.py

# 构建发布二进制
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom

# 可选：构建原生 macOS Computer Use MCP
MACOSX_DEPLOYMENT_TARGET=14.0 swiftc -O -target arm64-apple-macosx14.0 \
  tools/macos-computer-use/main.swift \
  -framework AppKit -framework ApplicationServices -framework CoreGraphics \
  -o build/loom-macos-computer-use
```

### 4.4 `loom dev` 全栈热重载与 LaunchAgent
- `loom dev` 启动受管 `loom serve --hmr --ui-dir <source>/ui`，监控 `src/*.sdr`（排除 `ui_assets.sdr`）与 `sidra.toml`/`sidra.lock`。
- 变更时先编译 `build/loom.next`（开启 `--test-gate` 时先跑 `sidra test`），若存在活跃 Router/Worker 则进入 `pending_reload` 等待排空（drain-before-swap），空闲后备份当前版本到 `build/loom.good` 再切换；启动健康检查失败或短时间连续崩溃 2 次自动回滚至 `build/loom.good`。
- macOS 常驻服务 plist：`~/Library/LaunchAgents/com.loom.agent.plist`（Label `com.loom.agent`），子进程与 supervisor 共享进程组以便 `launchctl bootout` 干净退出。

## 5. 常见运维与排障

- **检查服务与状态**：运行 `loom service status`、`curl -s http://127.0.0.1:7420/api/health`、查看 `~/.loom/logs/loom.stderr.log` 与 `~/.loom/dev_reload.json`。
- **`loom dev` 停留在 `pending_reload`**：说明有正在执行的 Router 轮次或 CLI Worker，等待其结束即自动切换；如需立即切换，可在 WebUI 触发 Force Reload 或调用 `POST /api/dev/reload`。
- **修改源码后未生效**：确认不是仅修改了 `ui/` 而未重新运行 `scripts/embed_ui.py`（仅 `serve` 无 `--hmr` 时走内嵌资源），或修改了仓库 `skills/` 而未运行 `scripts/embed_skills.py`（且注意 `ensureStarterSkills` 不会覆盖 `~/.loom/skills/` 已存在的同名文件）。
- **Task 重启后变成 `NeedsInput`**：属于崩溃保护设计，直接向该 Task 发消息即可通过 `cliSessionId` 续跑。
- **CLI Worker 频繁报错/限流/鉴权过期**：执行 `loom accounts --refresh` 检查配额与冷却状态，使用 `loom account-login <id>` 重新登录隔离账号；长任务超时可调大 `cli_worker_timeout_ms`。
- **Office/WPS 文件读取失败**：依赖 `uv` 运行 `~/.loom/skills/office-docs/scripts/office_doc.py`，旧格式 `.doc`/`.xls`/`.wps`/`.et` 需系统安装 LibreOffice（`soffice`）。
- **非本机访问报 401 或警告**：监听 `0.0.0.0` 等非回环地址时务必设置 `auth_token` 或 `LOOM_AUTH_TOKEN`。
