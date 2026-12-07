---
name: loom
description: 当用户询问 Loom 自身的架构、功能、配置、部署、CLI/WebUI 用法、Task/Trigger/Channel/Memory/Skill 机制或排障时使用
---

# Loom 项目知识手册

Loom 是一个用纯 **Sidra (`.sdr`)** 编写的单二进制、无 Docker、**无会话（sessionless）且以 Task 为中心**的个人 Agent，内置基于 `web.sdr` + Carafe WasmGC 的纯扁平 6 视图 WebUI。

- 源码仓库根目录：`~/code/loom`（修改 Loom 代码前优先遵循仓库 `AGENTS.md` 中的构建、并发 worktree、Skill 同步与测试规范）
- 默认数据目录：`~/.loom`（可通过全局参数 `loom --data <dir> ...` 覆盖）

## 1. 源码与模块布局

- `src/main.sdr` — CLI 入口、参数解析、`service`（macOS launchd）管理、WeChat 登录、`jobs`/`job` 管理、`worker-mcp`
- `src/types.sdr` — 核心领域 ADT（`TaskStatus`、`TaskKind`/`TriggerSpec`、`WorkerBackend`、`LoomConfig`、`TurnSource`、`ImPlatform` 等）与纯状态转换
- `src/router.sdr` — Sessionless Router 循环（最多 16 步）、13 个正交工具定义与执行（含 `send_message` 卡片与 Held Post 保护、`task_update`、`skill_upsert`、`job_manage`）、Top-8 优先级任务板
- `src/worker.sdr` / `src/cli_worker.sdr` / `src/persistent_cli.sdr` / `src/mcp.sdr` / `src/worker_mcp.sdr` / `src/jobs.sdr` — 外部 CLI Worker 流式与持久双向执行引擎（含 `agy` 子代理 transcript 与 `acp.log` 存活感知、细粒度 `phaseKind` 与 `progress_text` 中间文本落盘）、内置 `loom worker-mcp` 控制面桥（12 个 `loom_*` 工具，含 `loom_wait`）、持久后台作业托管与 `loom job notify`、会话 `--resume`、MCP 配置透传、文件/目录/Office 读取封装
- `src/runtime.sdr` — 线程安全 `RuntimeHub`（按 Space/Task 的锁与队列、子进程组注册表、SSE 进度与版本、Router 中断与 coalescing wake、IM sink）
- `src/store.sdr` — 无数据库平铺持久化（`loom.toml` 读写、追加式 JSONL 会话、原子 Task JSON、全局/Space Memory 与外部只读记忆、输入框草稿 `drafts.json`、artifact 溢出、IM 绑定）
- `src/handover.sdr` — Zero-LLM Context Handover、工具闭合边界计算、`historySearch` / `historyRead`
- `src/skills.sdr` / `src/builtin_skill_assets.sdr` — Flat Markdown Skill 热加载、外部只读 Skill 目录挂载、内置 Starter Skill 释放、外部 CLI 软链投影
- `src/schedule.sdr` / `src/daemon.sdr` — 纯 Sidra 5 字段 Cron 与时区计算、后台 Trigger 调度、重启恢复、stale watchdog 与工作区惰性 GC
- `src/accounts.sdr` / `src/provider.sdr` — 多账号隔离 Home、配额探测、紧急度加权调度、429/鉴权自动 failover、`agy` 异常模型键/`AGY_ERROR` 兜底恢复；Router 模型调用（OpenAI/Anthropic/CLI/Mock）
- `src/im.sdr` / `src/im_send.sdr` — 6 平台 IM 网关收发、防重回执、零 Token 斜杠命令、chat/thread 到 Task 或 Space 绑定
- `src/dev_tools.sdr` / `src/media.sdr` — Git worktree 隔离与 diff/merge/cleanup、`http_request`、异步 webhook 通知、附件与图片安全处理
- `src/webui.sdr` / `src/ui_assets.sdr` / `src/p2p.sdr` — HTTP/SSE/Auth 中间件、REST API、Carafe WasmGC UI 静态资源与 HMR 集成，以及基于 `net.sdr` (`net.webrtc`) 的纯 Sidra WebRTC DataChannel P2P 传输层（零 FFI）
- `cf-shell/` & `scripts/deploy_cf_shell.sh` — Cloudflare Worker 外网静态壳（`loom-shell`，托管 `ui/build/web/*` 边缘直出，`/api/*` 透传原 Tunnel 作为信令与降级兜底）
- `src/dev_supervisor.sdr` — `loom dev` 全栈热重载守护（Staging 编译、排空切换、git rebase/merge 与 `ui_assets.sdr` 编译保护、启动探活与自动回滚）
- `ui/` — Carafe WasmGC 前端源码（`ui/src/*.sdr`、`ui/web/*`、`ui/tests/ui_spec.sdr`）
- `skills/` & `scripts/` — 仓库预置 Skill 模板目录；`scripts/embed_skills.py` 生成 `src/builtin_skill_assets.sdr`，`scripts/embed_ui.py` 将 `ui/build/web/*` 嵌入 `src/ui_assets.sdr`
- `tools/macos-computer-use/main.swift` — 零依赖原生 macOS Computer Use MCP 服务端

## 2. 核心架构与能力用法

### 2.1 Sessionless Router、Persistent Spaces 与 13 个正交工具
- **Persistent Spaces（隔离注意力，共享能力）**：默认保留 `"main"` Space（`sessions/router.jsonl`），可按低关联长期领域创建持久 Space（`spaces.json`）。每个 Space 独享独立 Router 对话流（`sessions/router_<id>.jsonl`）、独立并发 Actor 与锁、归属 Task/Trigger 与唤醒路由（`space_id`）、独立 Space 记忆（`spaces/<id>/MEMORY.md`）及可选默认 `workdir` / `model` / `thinking_level` / `instructions`；账号配额池、MCP、Skills、浏览器、IM 渠道、文件系统与只读跨 Space `search` 全局共享。
- 首次会话（及内容哈希变化热加载时）注入全局 Shared Workspace Memory + 外部只读记忆 + 当前 Space Memory（非 `main` 时）、所有 Spaces / IM 渠道与共享 Skills 索引；`--resume` 增量回合不再重复粘贴这些半静态上下文，仅携带当前回复渠道与活跃任务（`running` / `needs_input`），已完成/已失败任务由 Router 在派单或追问前按需通过 `search` 检索并优先用 `task_send` 复用。
- **Explicit Egress + Held Post + 一等交互卡片**：纯文本 assistant 输出仅作为内部思考，不对用户可见；所有可见回复、跨渠道推送、附件发送（`files`）与结构化决策卡片（`card: {type: "options"|"text", options: [...]}`，含 `recommended` 与零 Token `action: "close"`；可 `withdraw_card_id` 撤回旧卡片）必须通过 `send_message` 完成。思考期间有新用户消息到达时，`send_message` 返回 `held:` 令 Router 重读后再答；IM 端自动渲染为 `1/2/3` 编号快捷回复。
- **13 个 Router 工具**：
  - 交互、记忆与技能：`send_message`、`memory_update`（`scope: "space"|"global"`，`mode: "append"|"replace"`，每层软上限 4 KB）、`skill_upsert`（直接读写 `~/.loom/skills/<id>/SKILL.md`）
  - 只读直查：`read_file`（UTF-8 文件/目录/图片视觉/Office 与 WPS 文档 `.docx`/`.xlsx`/`.doc`/`.xls`/`.wps`/`.et`/`.rtf`）、`http_request`、`web_search`（通过本地 CLI `agy`/`codex --search`/`claude`）、`search`（默认查当前 Space；传 `space: "all"` 或 `space: "<id>"` 跨 Space 检索，或 `task_id`/`from_seq` 读会话记录）
  - 委派、调度与后台作业：`task_create`、`task_send`（续跑/重试 `running`/`needs_input`/`done`/`failed` 任务，保留 `--resume` 缓存）、`task_update`（改 `project`/`tags`/`model`/`thinking_level`/`archived`、暂停或编辑 Trigger、执行 `worktree_action: "diff"|"merge"|"cleanup"`）、`task_cancel`、`trigger_create`、`job_manage`（`list`/`log`/`stop`/`start`）

### 2.2 Task 状态机、协作层级与目录生命周期
- **5+1 状态 + `watching` 标志 + 归档位**：`Running` | `Waiting(reason)` | `NeedsInput(question)` | `Done` | `Failed(err)` | `Cancelled`，外加派生 `watching`（运行中 `watch` 后台作业或空闲周期 `TriggerTask`）与 `archived` 归档位（归档后隐藏并自动清理干净 git worktree）。Worker 结束本轮时若仍持有未完成 led 子任务或运行中后台作业，会自动进入 `Waiting(reason)` 而不是过早标 `Done`。
- **无缝续跑与崩溃恢复**：向 `Running`/`Waiting`/`NeedsInput`/`Done`/`Failed` 任意状态发消息（含子任务完成、后台作业事件或人工回复）均通过持久化 `cliSessionId` 续跑原 CLI 会话；仅 `Cancelled` 拒绝后续消息。服务重启时无活跃进程的 `Running` 任务自动转为 `NeedsInput` 等待安全续跑，主动 `Waiting` 任务不受重启恢复与 stale watchdog 误报影响。
- **专属 Scratch Workspace 与并发保护**：每个 Task 自动分配 `<dataDir>/workspaces/<tid>/`（`$LOOM_WORKSPACE`）；目标 Git 仓库已有其他 `Running` Task 占用时自动启用 `isolate_branch` 创建 `<dataDir>/worktrees/<tid>`（分支 `loom/<tid>`）。取消任务时终止进程组并级联停止非 `watch` 后台作业、取消子任务与清理 worktree；daemon 每小时惰性 GC 已归档或结束超 14 天的 workspace 与干净 worktree。

### 2.3 外部 CLI Worker、内置 `loom` MCP 桥与纯文件记忆
- 支持 `cli:agy`、`cli:claude`、`cli:codex` 及自定义 shell 命令（`$LOOM_TASK_PROMPT`），采用**滑动活跃超时 + Stall Watchdog**两层防卡死机制：
  - **Stall Watchdog + `agy` 子代理存活感知**：持久双向会话仅在无未返回工具调用（`openToolCalls <= 0`）、无活跃 `agy` 子代理（`activeSubagents <= 0`）且 stdout/`acp.log` 持续无输出超 `stallTimeoutMs`（Task 默认 10m、Router 默认 8m）时判卡死回收。`agy` 调用 `invoke_subagent` 后，持久层会自动巡检主/子 transcript 与 `acp.log` 活跃度，展示 `waiting_subagents` 进度（如 `等待子代理（已完成 x/y）`）并刷新心跳防止误杀，同时识别 `503`/`429` 重试并按段落实时落盘中间汇报（`progress_text`）。
  - **滑动不活跃超时（`cli_worker_timeout_ms`，默认 `1800000` 即 30m，`0` 表示禁用）**：每次流式输出、协议帧、活跃子代理/日志心跳或 steer 刷新截止时间，活跃长任务不会被固定墙钟硬杀；仅持续无输出（含工具调用期死锁）超时才回收。
- **内置 `loom` Worker MCP（`loom worker-mcp`）**：启动外部 CLI Worker 时自动注入 12 个控制面工具：
  - `loom_ask_human(question, options?, placeholder?)` — 转入 `NeedsInput` 并呈现交互卡片（子任务时转父任务拍板）
  - `loom_wait(reason, watch?)` — 转入主动 `Waiting(reason)`（或 `watch: true` 标记为监控中），记录时间线标记并结束本轮，等待子任务/后台作业唤醒（不触发 Router/IM 误报）
  - `loom_post(text, files?)` — 推送中途进度或附带图表/截图/文档到消息流（含已绑定 IM 线程）
  - `loom_search(query?, task_id?, space?, from_seq?, count?)` — 反查 Router 历史与历史 Task（默认当前 Space，传 `space: "all"` 或 `space: "<id>"` 跨 Space；无参列出任务摘要，传 `task_id` 直读具体任务记录；亦可直接读取/grep `<dataDir>/sessions/`、`tasks/`、`workspaces/` 明文文件）
  - `loom_trigger_create(...)` — 创建提醒、Cron 或零 Token `guard_cmd` 哨兵
  - `loom_job_start/list/log/stop` — 托管脱离单轮 Worker 的持久后台 shell 作业（日志 `<dataDir>/jobs/<jid>.log`；脚本内调用 `loom job notify "<msg>"` 实时唤醒汇报）
  - `loom_task_create(title, content, for?: "parent"|"router", ...)` / `loom_task_send` / `loom_task_cancel` — 跨引擎/多 worktree 子任务协作（最大嵌套深度 ≤ 2，默认 `for: "parent"` 由父任务验收不刷屏人类）
- **纯文件记忆与仓库规范（无 Worker 记忆 MCP 工具）**：单仓库的架构、构建/测试与 PR/CI 规范优先读写该仓库自带的 `AGENTS.md`；如确有跨仓库长期偏好或踩坑规律需沉淀，Worker 直接用常规文件读写编辑明文 Markdown（`~/.loom/WORKSPACE_MEMORY.md`、`~/.loom/spaces/<id>/MEMORY.md`、`~/.loom/skills/<id>/SKILL.md`），遵循高信噪比直觉过滤（拿不准就不写，严禁修改 `[read-only]` 外部文件）。
- 仅首次新建 CLI 会话（或账号切换）时注入 `[Loom Shared Context]`，`--resume` 不重复注入；超大输出超过 `max_tool_output_bytes`（默认 12288）溢出至 `<dataDir>/artifacts/`。

### 2.4 统一 Trigger 原语（`TriggerTask`）
- 一个 `trigger_create` 覆盖一次性提醒（`in_minutes`/`fire_at_ms`）、周期 Cron（5 字段或 `@hourly`/`@daily`/`@weekly`/`@monthly` + 可选 `tz`，如 `Asia/Shanghai`/`+08:00`）与固定间隔轮询（`interval_ms`）。
- 支持零 Token 守卫 `guard_cmd`（15s 超时，仅 stdout 哈希变更时唤醒；连续失败 3 次自动暂停转 `NeedsInput`）。

### 2.5 Anti-Amnesia（Handover、Memory & Skills）
- **Zero-LLM Context Handover**：不调 LLM 摘要，触及 `context_soft_cap`（`0` 自动按模型窗口 85% / Codex `model_auto_compact_token_limit` 对齐，或 `>= 8000` 显式上限）、按 Provider 差异化的冷缓存策略或切换模型（live ≥ 12k tokens）时自动推进 `generation`，完整历史永久存于 `sessions/router*.jsonl` 供 `search` 回查。
  - **按 Provider 自动冷缓存策略（`cache_ttl_ms` / `cold_cache_token_threshold`）**：`0` 表示按 Provider 自动、`< 0`（如 `-1`）显式禁用冷缓存触发、正数表示显式覆盖。Auto 默认值：`agy` 12h（`43200000` ms）且 ≥ `200000` tokens；`codex` 关闭（仅靠上下文上限与切模型触发，显式设 `cache_ttl_ms > 0` 时可启用且未设阈值兜底 `150000`）；`claude` 1h（`3600000` ms）且 ≥ `80000` tokens；`anthropic` 5m（`300000` ms）且 ≥ `50000` tokens；`openai` 1h（`3600000` ms）且 ≥ `120000` tokens；`mock` 5m（`300000` ms）且 ≥ `50000` tokens。
- **双层 Memory + 外部只读挂载**：全局 `WORKSPACE_MEMORY.md` + Space `spaces/<id>/MEMORY.md`（每层软上限 4 KB），以及 `loom.toml` 中 `[[external_memories]]`（支持 `format = "hermes"`、`exclude_contains`、`max_bytes`）只读热加载。
- **Flat Markdown Skills**：`<dataDir>/skills/<id>/SKILL.md` 每轮热加载；支持 `[[external_skills]]` 只读挂载（`max_depth`、`exclude`、跳过隐藏目录，按 `Loom 本地 > 先声明外部源 > 后声明外部源` 去重）；仅本地 Skill 软链投影至外部 CLI 原生技能目录；内置模板经 `scripts/embed_skills.py` 打包并在目标文件不存在时由 `ensureStarterSkills` 释放（不覆盖已有本地修改）。

### 2.6 多账号配额池（`[[accounts]]`）与 6 平台 IM 网关（`[[im_channels]]`）
- 多账号支持 `agy`/`claude`/`codex` 隔离 `home` 与 `openai`/`anthropic` API，按紧急度加权选路、429/鉴权失败自动冷却 failover，以及 `agy` `unknown model key`/`AGY_ERROR` 自动兜底恢复。
- IM 支持 `wechat`（个人微信 iLink 扫码，凭证存 `wechat_<name>.json`，无需公网 IP，支持 WebUI IM 页扫码或 CLI `loom wechat-login [name] [--space <space_id>]`）、`telegram`（长轮询）、`slack`（Socket Mode）、`wecom`（企微 WebSocket）、`feishu`（`/api/im/feishu/:name`）、`webhook`（`/api/im/webhook/:name`），支持白名单 `allowed_chat_ids` / `allow_all` 以及渠道级默认 Space（`default_space = "<space_id>"`，未设或 Space 删除时回退 `"main"`，可在 WebUI IM 页或 `PUT /api/im/channels/:name/space` 调整）。
- **零 Token IM 斜杠命令**：`/help`（或 `/start`）、`/status`、`/accounts`、`/spaces`（标出当前渠道 `[default]` Space）、`/space <id>`（将当前聊天/线程绑定到指定 Space）、`/tasks`、`/cancel <task_id>`、`/bind <task_id|space:id>`（持久化于 `im_bindings.json`）、`/unbind`（恢复路由到渠道默认 Space / Main Router）、`/handover [note]`。

## 3. 配置、CLI、WebUI 与 HTTP API 速查

### 3.1 `loom.toml` 常用配置与环境变量
- 顶层键：`provider`（`agy`/`claude`/`codex`/`openai`/`anthropic`/`mock`）、`model`、`decide_model`、`thinking_level`（`low`|`medium`|`high`|`xhigh`|`max`）、`default_worker_backend`、`search_cli`（`auto`|`agy`|`codex`|`claude`）、`cli_worker_timeout_ms`（1800000 滑动无活动超时，`0` 禁用或 `>= 5000`）、`context_soft_cap`（默认 `0` 自动对齐模型窗口，或 `>= 8000` 显式覆盖）、`cache_ttl_ms`（默认 `0` 按 Provider 自动，`< 0` 如 `-1` 禁用，正数显式覆盖）、`cold_cache_token_threshold`（默认 `0` 按 Provider 自动，正数显式覆盖）、`max_tool_output_bytes`（12288）、`ui_lang`、`notify_macos`、`notify_webhook`、`auth_token`。
- 数组段：`[[accounts]]`（别名 `[[profiles]]`）、`[[im_channels]]`、`[[mcp_servers]]`、`[[external_memories]]`、`[[external_skills]]`。
- 环境变量：`LOOM_AUTH_TOKEN`、`PORT`（默认 `7420`）、`SIDRA_BIN`、`MACOSX_DEPLOYMENT_TARGET=14.0`。

### 3.2 常用 CLI 命令
```sh
loom [--data <dir>] [--model <m>] [--thinking-level <low|medium|high|xhigh|max>] <command>
loom serve [--host 127.0.0.1] [--port 7420] [--auth-token <tok>] [--no-daemon] [--hmr --ui-dir ui]
loom dev --source ~/code/loom [--host 127.0.0.1] [--port 7420] [--test-gate]
loom service install [--dev --source ~/code/loom --test-gate] | status | uninstall
loom chat [message...]            # 交互 REPL 或单轮对话
loom daemon [interval_ms]         # 独立运行后台 Trigger/Watchdog 循环
loom tasks | search <q> | show <tid> | send <tid> <msg> | trigger-tick
loom jobs | job notify "<msg>" | job log <jid> | job stop <jid>
loom handover [note] | skills | memory
loom accounts [--refresh] | account-login <id> | wechat-login [name] [--space <space_id>]
```

### 3.3 WebUI 特性与主要 HTTP API
- **6 视图扁平界面**：`Router`、`All Tasks`（任务管理：状态筛选含 `等待/监控`、空间切换、关键词搜索、批量归档已完成/失败任务与单条重试/归档/删除）、`Task`、`Accounts`、`IM`、`Settings`；侧边栏、任务详情与执行历史统一区分 **运行中**（`starting`/`requesting`/`thinking`/`writing`/`tool`）、**等待子代理**（`waiting_subagents`）、**重试中**（`retrying`）、**等待中**（`waiting`）、**监控中**（`watching`）、**待回复**（`needs_input`）、**疑似卡住** 与 **失败**（纯扁平实色与 `1px` 边框，零渐变零阴影，非代码正文使用清爽无衬线排版）。
- **富文本与内联协议**：数学公式仅用 `$$...$$`（单 `$` 为货币）；支持 `mermaid`/`svg`/轻量 `viz`；Task/Trigger 引用统一用显式 Markdown 链接 `[Task Title](loom://task/<id>)` 渲染为可换行内联状态小卡片（缺失任务静默降级，IM 端自动降级为纯文本 `Title (tid)`）。
- **跨端交互**：支持粘贴/拖拽图片与文件、按 Space（`router:<spaceId>`）与 Task（`task:<taskId>`）隔离持久化的输入框草稿（含文本、已上传附件与引用条，存于 `<dataDir>/drafts.json`，经 `/api/state` 自动水合与防抖/即时 `PUT /api/drafts` 保存、发送/删除时原子清空）、桌面端双击选词/三击选整段及按词按段拖拽、移动端统一导航层级 + 120Hz 零上传 GPU Overlay Slide（侧边栏抽屉与右滑返回）+ 软键盘收起零延迟回底。
- **主要端点**：`/api/health`、`/api/p2p/status`、`/api/p2p/signal`（WebRTC DataChannel P2P 信令，搭配 `/p2p.js` 实现 `/api/*` 与 `/api/events` SSE 透明直连、断连自动回落）、`/api/state?space=<id>`（含 `drafts` 快照）、`/api/drafts`（GET/PUT/POST）、`/api/spaces`（GET/POST/DELETE）、`/api/events`（SSE）、`/api/chat`、`/api/chat/stop`、`/api/uploads`、`/api/artifacts/:name`、`/api/tasks`（GET 查询支持 `space`/`archived`/`status` 过滤、POST 新建）、`/api/tasks/archive-batch`（POST 批量归档终结态任务）、`/api/tasks/:tid`（GET 详情、DELETE 永久删除非运行态任务，及 `/diff` `/meta` `/archive` `/message` `/cancel`）、`/api/cards/:cid/answer|withdraw`、`/api/jobs`（及 `/:jid/log` `/:jid/stop`）、`/api/accounts`（及 `/refresh` `/:aid/reset`）、`/api/im`（及 `/channels/:name/space` `/bindings` `/wechat/login/*` `/webhook/:name` `/feishu/:name`）、`/api/config`、`/api/memory`、`/api/handover`、`/api/history/search`、`/api/triggers/tick`、`/api/dev/*`。

## 4. 构建测试与运维排障

```sh
# 后端检查与测试（在 Worker 中运行前先清理继承的 LOOM_* 环境变量）
MACOSX_DEPLOYMENT_TARGET=14.0 sidra check
env -u LOOM_TASK_ID -u LOOM_WORKSPACE -u LOOM_API_URL -u LOOM_API_TOKEN \
  MACOSX_DEPLOYMENT_TARGET=14.0 sidra test

# 前端 UI 回归测试
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra test)

# 重建内嵌 UI（修改 ui/ 或同步 Carafe host.js 后）
(cd ui && MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --target wasm-gc -o build/web/loom_ui.wasm)
python3 scripts/embed_ui.py

# 重建内嵌 Starter Skills（修改 repo 下 skills/ 后）
python3 scripts/embed_skills.py

# 发布二进制
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom
```

- **`loom dev` 热重载**：监控 `src/*.sdr`（排除 `ui_assets.sdr`），先编 Staging、排空活跃任务（`pending_reload`）后切换并探活回滚；如需立即切换可调用 `POST /api/dev/reload`。LaunchAgent plist 位于 `~/Library/LaunchAgents/com.loom.agent.plist`。
- **排障速查**：
  - 服务与日志：`loom service status`、`curl -s http://127.0.0.1:7420/api/health`、`~/.loom/logs/loom.stderr.log`、`~/.loom/dev_reload.json`
  - 账号限流/鉴权失败：`loom accounts --refresh`、`loom account-login <id>`；单次静默工具调用超 30m 可调大 `cli_worker_timeout_ms` 或设为 `0`（仅保留 Stall Watchdog）
  - Task 重启变 `NeedsInput`：属于崩溃保护，直接发消息即可通过 `cliSessionId` 续跑
  - 修改 `ui/` 或 `skills/` 未生效：确认已重跑 `embed_ui.py`（并刷新页面）或 `embed_skills.py`（注意 `ensureStarterSkills` 不会覆盖 `~/.loom/skills/` 已存在的同名文件）
  - Office/WPS 读取失败：依赖 `uv` 运行 `~/.loom/skills/office-docs/scripts/office_doc.py`，旧格式 `.doc`/`.xls`/`.wps`/`.et` 需安装 LibreOffice（`soffice`）
  - 非回环监听报 401：配置 `auth_token` 或 `LOOM_AUTH_TOKEN`
