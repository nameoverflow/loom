---
name: loom
description: 当用户询问 Loom 的使用、配置（loom.toml）、部署、CLI/IM 命令、目录结构或运维排障时使用
---

# Loom 使用与运维速查

Loom 是纯 Sidra 编写的单二进制、无会话（sessionless）、以 Task 为中心的个人 Agent，自带扁平 WebUI 与外部 CLI Worker 编排。

- **源码目录**：`~/code/loom`（修改代码、架构细节与构建/测试规范直接读 `~/code/loom/AGENTS.md` 与对应源码）
- **数据目录**：`~/.loom`（可用 `loom --data <dir>` 覆盖），全平铺明文文件，无外部数据库：
  - `loom.toml` — 主配置
  - `WORKSPACE_MEMORY.md` / `spaces.json` / `spaces/<id>/MEMORY.md` — 全局与按 Space 隔离的记忆
  - `sessions/`（`router*.jsonl`、`task_<tid>.jsonl`）与 `tasks/<tid>.json` — 对话与任务记录
  - `skills/<id>/SKILL.md` — 本地可写技能（外部只读技能通过 `[[external_skills]]` 挂载，严禁直接修改）
  - `workspaces/<tid>/`（`$LOOM_WORKSPACE`）、`worktrees/<tid>/`、`artifacts/`、`jobs/`、`logs/`

## 常用配置（`~/.loom/loom.toml`）

- 顶层常用键：`provider`（`agy`/`claude`/`codex`/`pi`/`openai`/`anthropic`/`mock`）、`model`、`thinking_level`（`low`|`medium`|`high`|`xhigh`|`max`）、`default_worker_backend`、`search_cli`、`cli_worker_timeout_ms`（滑动无活动超时，默认 30m，`0` 禁用）、`context_soft_cap` / `cache_ttl_ms` / `cold_cache_token_threshold`（`0` 按 Provider 自动，`< 0` 禁用冷缓存触发）、`ui_lang`、`auth_token`（或环境变量 `LOOM_AUTH_TOKEN`）。
- 数组配置段：`[[accounts]]`（多账号配额池）、`[[im_channels]]`（Telegram/Slack/WeCom/Feishu/Webhook；个人微信凭证存于 `wechat_<name>.json`）、`[[mcp_servers]]`、`[[external_memories]]`、`[[external_skills]]`。

## 常用 CLI 与 IM 命令

```sh
loom serve [--host 127.0.0.1] [--port 7420] [--auth-token <tok>] [--hmr --ui-dir ui]
loom dev --source ~/code/loom [--host 127.0.0.1] [--port 7420] [--test-gate]
loom service install [--dev --source ~/code/loom --test-gate] | status | uninstall
loom chat [message...] | tasks | search <q> | show <tid> | send <tid> <msg>
loom accounts [--refresh | --probe-pi] | account-login <id> | wechat-login [name] [--space <space_id>]
loom jobs | job notify "<msg>" | job log <jid> | job stop <jid>
loom handover [note] | skills | memory | trigger-tick
```

- **IM 零 Token 斜杠命令**：`/help`、`/status`、`/accounts`、`/spaces`、`/space <id>`、`/tasks`、`/cancel <tid>`、`/bind <tid|space:id>`、`/unbind`、`/handover [note]`。

## 运维与排障速查

- **Pi / Google AI Ultra**：`loom account-login <id>` 登录或续登，独立凭证位于 `<home>/pi/`。`loom accounts --probe-pi` 对每个启用的 Pi 账号发一次小请求，消耗少量额度；Pi 不返回剩余百分比。
- **服务状态与日志**：`loom service status`、`curl -s http://127.0.0.1:7420/api/health`、`~/.loom/logs/loom.stderr.log`、`~/.loom/dev_reload.json`（LaunchAgent plist：`~/Library/LaunchAgents/com.loom.agent.plist`）。
- **`loom dev` 热重载**：检测到后端改动后会先编 Staging，等待活跃任务排空（`pending_reload`）再切换并探活回滚；如需立即切换可调用 `POST /api/dev/reload`。
- **重启后任务变 `NeedsInput`**：崩溃保护机制，避免盲目重放副作用；直接向该任务续发消息即可通过 `cliSessionId` 无缝恢复。
- **修改仓库内置 Skill 未生效**：`ensureStarterSkills` 不会覆盖 `~/.loom/skills/` 下已存在的同名文件，需手动同步复制。
- **直达连接**：401 请检查 `auth_token` 或 `LOOM_AUTH_TOKEN`。跨域还需在节点顶层设置 `allowed_web_origins = ["https://app.example.org"]`（壳的精确来源，不带尾斜杠）。
- **Office / WPS 读取失败**：依赖 `uv` 运行 `~/.loom/skills/office-docs/scripts/office_doc.py`；旧格式 `.doc`/`.xls`/`.wps`/`.et` 需本机安装 LibreOffice（`soffice`）。
