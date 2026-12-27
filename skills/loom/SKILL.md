---
name: loom
description: 当用户询问 Loom 的使用、配置（loom.toml）、部署、CLI/IM 命令、目录结构或运维排障时使用
---

# Loom 使用与运维速查

数据目录默认 ~/.loom（可用 loom --data <dir> 覆盖）。源码 ~/code/loom，构建与测试见 AGENTS.md。

- loom.toml 常用键包括 provider、model、thinking_level、default_worker_backend、search_cli、cli_worker_timeout_ms、context_soft_cap、cache_ttl_ms、cold_cache_token_threshold、ui_lang、auth_token。数组段有 accounts、im_channels、mcp_servers、external_memories、external_skills；插件化凭证库与受管浏览器/盲填见 `[vault]` / `[[vault.providers]]`（`bitwarden` / `command` / `local`）与 `[browser]`（`cdp_url`、`chrome_bin`、`profile_dir`、`headless`、`max_fps`，默认持久化目录 `~/.loom/browser/profile/`）。
- WORKSPACE_MEMORY.md 和 spaces/<id>/MEMORY.md 保存长期记忆；HANDOVER.md 和 spaces/<id>/HANDOVER.md 保存跨代温层态势与最近 3 次热层交接纪要，更早纪要冷归档至 handovers/gen-NNNN.md 和 spaces/<id>/handovers/gen-NNNN.md（`search` 可查），交接期间的当前代快照位于 sessions/router*.handover_snapshot.md 以保持 prompt cache 稳定。会话见 sessions/*.jsonl，任务见 tasks/*.json，技能见 skills/<id>/SKILL.md。工作目录、附件和后台任务分别在 workspaces/、artifacts/、jobs/。
- 首次运行 `loom init` 或 `loom serve` 会自动探测本机 CLI/API Key 生成最小配置并默认启用 `[remote]`（`signal_url = "wss://signal.loomd.dev/v1/ws"`，可改自建 `cf-signal/`，可选 `stun_urls`、`relay_enabled`、`relay_url`、`relay_urls`、`relay_secret`、`relay_max_transfer_bytes`）。节点持有 `identity/` 与 `devices.json`，一起备份，勿复制私钥到其他在线节点。独立 HTTPS 与加密中继部署见 README / `deploy/loom-relay/`。

## 常用 CLI 与 IM 命令

```sh
loom init [--provider <claude|codex|agy|pi|grok|opencode|dsh|anthropic|openai>] [--force] [--yes] [--no-remote]
loom serve [--host 127.0.0.1] [--port 7420] [--pair] [--no-init] [--auth-token <tok>] [--hmr --ui-dir ui]
loom pair [cancel]  # 先启动服务。配对设备均可启动 Worker、修改设置和管理设备。仅给可信设备扫码，单次有效 5 分钟
loom devices [list [--json]|revoke <完整设备 ID>]  # 查看配对与在线连接状态，吊销并立即断开活跃连接
loom cloud <login|status|register|unbind|sessions|kick|logout>  # 登录 Loom Cloud、登记/解绑本机节点元数据与踢云端会话下线
loom relay serve [--listen 127.0.0.1:8443] [--ticket-secret <sec> | --ticket-pubkey <pk>] [--rate-limit-bps 1048576] [--monthly-cap-gb 500]
loom dev --source ~/code/loom [--host 127.0.0.1] [--port 7420] [--test-gate]
loom service install [--dev --source ~/code/loom --test-gate] | status | uninstall
loom chat [message...] | tasks | search <q> | show <tid> | send <tid> <msg>
loom accounts [--refresh | --probe-pi] | account login <id> [--mode <m>] | account-login <id> | wechat-login [name] [--space <space_id>]
loom jobs | job notify "<msg>" | job log <jid> | job stop <jid>
loom vault list [--provider <p>] [--host <h>] [--query <q>] | vault test | vault local <list|set|delete> ...
loom watch-ci [--repo <owner/repo>] (--pr <N> | --sha <SHA>) [--interval 30] [--timeout 1800] [--max-errors 8] [--wait-all]
loom handover [note] | skills | memory | trigger-tick
```

- **IM 零 Token 斜杠命令**（每个 IM 渠道 N:1 固定绑定到一个 Space，支持 Slack/Telegram/Discord/微信/企微/飞书/Webhook）：`/help`、`/status`、`/accounts`、`/tasks`、`/cancel <tid>`、`/bind <tid>`、`/unbind`、`/handover [note]`。

## 运维与排障速查

- **备用 HTTPS** 在节点编辑页留空保存即可停用。服务端 `[remote]` 显式设置 `fallback_url = ""` 可停用旧 `[p2p]` 的同名配置。
- **配对离线** 检查 WSS 地址、浏览器密钥存储、局域网权限与 UDP。无法打洞时保留草稿。吊销后需重新配对。

- Router 优先使用空间指定的模型和思考级别，未指定时沿用全局设置。排查模型偏差时对照 sessions/router*.meta.json 的 router_target_model 与 last_model，日志搜索 `[router-model]`。
- **模型目录**：启动时和每 15 分钟后台读取各账号的 CLI 清单或本地缓存。访问 `GET /api/models` 查看可用路由，`POST /api/accounts/refresh` 手动刷新，探测失败沿用上一次结果或内置目录。每个账号支持通过 WebUI 或 `loom.toml` 的 `enabled_models = [...]`（`[]` 为全关，省略为全开）限制可见与可调用模型。
- **Pi / Google AI Ultra**：`loom account-login <id>` 登录或续登，独立凭证位于 `<home>/pi/`。`loom accounts --probe-pi` 对每个启用的 Pi 账号发一次小请求，消耗少量额度；Pi 不返回剩余百分比。
- **服务状态与日志**：`loom service status`、`curl -s http://127.0.0.1:7420/api/health`、`~/.loom/logs/loom.stderr.log`、`~/.loom/dev_reload.json`（LaunchAgent plist：`~/Library/LaunchAgents/com.loom.agent.plist`）。
- **`cli:opencode`（OpenCode 2.x / Go）与 Space 账号隔离**：非 `machine` 账号运行在隔离 `<home>/opencode`（强制 `HOME` 与 `XDG_DATA_HOME=<home>/opencode/.local/share`，探测与登录均带 `--standalone` 防止误连宿主机后台服务）。默认推荐在 WebUI / `loom account login <id>` 使用 OpenCode 2.x **设备码 OAuth**（`opencode auth login --standalone opencode --method device`，凭证写入 `opencode.db` 并通过只读 SQLite 校验实际活跃行）；也支持 `api_key` 模式录入 `OPENCODE_API_KEY`（`0600` 存入 `.loom-auth-secret`，注入 `OPENCODE_API_KEY` + `OPENCODE_ZEN_API_KEY`，验活与模型刷新走 `GET https://opencode.ai/inference/go/v1/models`）。`spaces.json` 与空间设置（移动端全屏页 / 桌面端右侧抽屉）支持可选 `account_id` 绑定、`accounts` 账号池白名单与 `allow_machine_accounts` 宿主机开关。
- **`cli:dsh`（DeepSeek Harness）**：通过原生 `dsh --profile acp`（ACP v1 JSON-RPC stdio，`session/new` / `session/resume`，支持 stdio/HTTP MCP 注入、`reasoning_effort` 与 `usage_update`）接入；非 `machine` 账号隔离 `HOME=<home>/dsh`、`DSH_HOME=<home>/dsh/.dsh`、`DSH_AGENTS_HOME=<home>/dsh/.agents`。支持官方 `DEEPSEEK_API_KEY`（`0600` `.loom-auth-secret`，验活走 `GET https://api.deepseek.com/models`）与可选自定义 OpenAI 兼容端点（`host`/`port`/`use_tls`/`path`，如 OpenCode Go `https://opencode.ai/zen/go/v1`；启动前自动写入 `$DSH_HOME/profiles/acp/cordis.patch.yml` 挂载 `llm-pi-ai` provider 并注入 `DSH_CUSTOM_API_KEY`、`x-opencode-session`，验活走 Bearer `<baseURL>/models`）；复用 `dsh --profile web` / Desktop OAuth 登录态时请设为 `machine = true`。
- **宿主机登录态脱钩与凭证分流**：非 `machine` 隔离 Claude 账号在 macOS 自动前置 `no-keychain` `security` stub（拦截 `"Claude Code"` 返回 `exit 44`）、启动/检查前执行 `takeBack` 迁回 `.credentials.json`，并强制注入 `CLAUDE_CODE_CERT_STORE=bundled`（Codex 注入 `SSL_CERT_FILE=/etc/ssl/cert.pem`）；`acc.env` 无法覆盖核心隔离变量。非 `machine` 的 `openai`/`anthropic` 账号严禁隐式继承宿主机 `OPENAI_API_KEY`/`ANTHROPIC_API_KEY`（可显式复制到 `<home>/.loom-auth-secret`）；Codex/Claude 一次性轮换 OAuth 仅通过显式 `machine = true` 借用或隔离区独立 `login`。
- **`cli:agy` 隔离 `HOME` 与钥匙串软链**：多账号隔离时，`agy` 会话运行在 `<home>/agy` 隔离 `HOME` 下，并强制 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`（OAuth token 留在 `<isolatedHome>/.gemini`）；macOS 上自动将 `<isolatedHome>/Library/Keychains`（及 `Preferences/com.apple.security.plist`）软链到宿主机，避免子进程 `git`/`gh`/`ssh`/`security` 触发 `-60006` 找不到登录钥匙串弹窗。
- **`loom dev` 热重载**：检测到后端改动后会先编 Staging；由 `loom shim`（`~/.loom/runners/`）托管的活跃 CLI Worker 与 Router 不断活，可直接零等待热切并在新进程按 offset 无缝续接；仅在存在非 shim 阻塞操作时进入 `pending_reload`（可用 `POST /api/dev/reload` 强制切换）。
- **重启后任务续接与 `NeedsInput` 保护**：`loomd` 重启或热重载后会自动重新挂接存活的 `loom shim` 进程，并正常收口离线期间已完成的任务；仅当 `shim` 进程本身异常失联且无终态、或连续自动恢复超限时才降级为 `NeedsInput` 崩溃保护，续发消息即可通过 `cliSessionId` 恢复。
- **旧版直达连接**：401 请检查 `auth_token` 或 `LOOM_AUTH_TOKEN`。跨域还需在节点顶层设置 `allowed_web_origins = ["https://app.example.org"]`（壳的精确来源，不带尾斜杠）。
- **Office / WPS 读取失败**：依赖 `uv` 运行 `~/.loom/skills/office-docs/scripts/office_doc.py`；旧格式 `.doc`/`.xls`/`.wps`/`.et` 需本机安装 LibreOffice（`soffice`）。
