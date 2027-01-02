---
name: loom
description: 当用户询问 Loom 的使用、配置（loom.toml）、部署、CLI/IM 命令、目录结构或运维排障时使用
---

# Loom 使用与运维速查

数据目录 `~/.loom`（`--data <dir>` 覆盖），源码 `~/code/loom`，构建测试见 `AGENTS.md`。

## `loom.toml`

- 顶层：`provider`, `model`, `decide_model`, `thinking_level`, `worker_model`, `worker_thinking_level`, `default_worker_backend`, `search_cli`, `cli_worker_timeout_ms`, `context_soft_cap`, `cache_ttl_ms`, `cold_cache_token_threshold`, `handover_digest_wait_ms`, `max_tool_output_bytes`, `notify_macos`, `notify_webhook`, `ui_lang`, `auth_token`, `allowed_web_origins`, `preview_origin`, `check_updates`, `auto_update_daemon`, `check_interval_hours`, `release_repo`。
- 数组段：`accounts`（`enabled_models`/`machine`/`home`/`fallback`/`priority`/`max_concurrent_sessions`/`billed_per_use`/`env`）, `im_channels`（`default_space`/`allow_all`/`allowed_chat_ids`）, `mcp_servers`, `external_memories`, `external_skills`, `usage_pricing`。
- `[vault]`（`enabled`, `default_provider`）/`[[vault.providers]]`（`bitwarden`/`command`/`local`）：`default_require_approval`, `allow_all`, `folders`/`collections`, `session_env`（`BW_SESSION`）, `session_keychain_service`, `path`, `keychain_service`, `key_env`/`key_file`。
- `[browser]`：`cdp_url`, `allow_remote_cdp`, `timeout_ms`, `chrome_bin`, `profile_dir`, `headless`, `max_fps`（env：`LOOM_BROWSER_CDP_URL`/`LOOM_CHROME_BIN`）。
- `[remote]`（默认开，`signal_url="wss://signal.loomd.dev/v1/ws"`）：`stun_urls`, `fallback_url`（`""` 停用旧 `[p2p]`）, `relay_enabled`, `relay_url(s)`, `relay_secret`, `relay_max_transfer_bytes`, `direct_urls`/`tls_cert`/`tls_key`/`bind`, `allowed_web_origins`, `max_peers`。

## `~/.loom` 目录

- 记忆/交接：`WORKSPACE_MEMORY.md`, `HANDOVER.md`, `handovers/gen-*.md`, `spaces.json`, `spaces/<id>/{MEMORY,HANDOVER}.md`, `sessions/router*.handover_snapshot.md`。
- 数据/运行：`topics/<id>.json`, `spaces/<id>/todos.json`, `tasks/<id>.json`, `sessions/*.jsonl`（含 `router*.meta.json`）, `cards.json`, `im_bindings.json`, `jobs/`, `workspaces/`, `artifacts/`, `usage/`, `notifications.jsonl`, `skills/<id>/SKILL.md`, `homes/<id>/`, `runners/`, `runtime/pair.sock`, `logs/loom.stderr.log`, `dev_reload.json`, `update_state.json`。
- 身份/凭证：`identity/{node.key,node.pq.key,node.json}`+`devices.json`（一并备份，勿拷他机在线运行）, `cloud_cli.json`, `vault/{local.enc,grants.json,policy.json}`（`0600`）, `browser/profile/`。

## CLI 与 IM 命令

全局参数：`--data <dir>` `--model <m>` `--thinking-level <lv>`。

```sh
loom init [--provider <p>] [--force] [--yes] [--no-remote]
loom serve [--host H] [--port 7420] [--pair] [--no-init] [--no-daemon] [--auth-token T] [--hmr|--dev]
loom pair [cancel] | devices [list [--json]|revoke <id>]
loom cloud <login|status|register|unbind [id]|sessions [--json]|kick <sid|others>|logout>
loom relay serve [--listen H:P] [--tls-cert P --tls-key P] [--ticket-secret S|--ticket-pubkey K]
loom dev [--source DIR] [--test-gate] | service <install [--dev --test-gate]|status|uninstall>
loom chat [msg...] | daemon [ms] | tasks | search <q> | show <tid> | send|reply <tid> <msg>
loom accounts [--refresh|--probe-pi] | account login <id> [--mode M] | wechat-login [name] [--space id]
loom jobs | job <notify <msg>|log <jid> [n]|stop <jid>> | trigger-tick | handover [note] | skills | memory
loom vault <list [--provider P --host H --query Q]|test|local <list|set|delete> ...>
loom watch-ci [--repo R] (--pr N|--sha S) [--interval 30] [--timeout 1800] [--wait-all]
loom gc [--dry-run] [--cap-mb N] | update [--check] [--from-app <path>] | version
```

IM（N:1 绑 Space）：`/help` `/status` `/accounts` `/tasks` `/cancel <tid>` `/bind <tid>` `/unbind` `/handover [note]`。

## 运维与排障

- **Vault/浏览器**：Bitwarden 无 `folder`/`collection` 须 `allow_all = true` + `default_require_approval = true`（Face ID/Touch ID/WebUI 审批，可加 `policy.json` 白名单）；隔离 Cookie（≤64 KiB）到期续写 `local.enc` 后销毁，吊销则立即销毁不回写。
- **PQ/配对/云**：Signaling v2、Relay v2、QUIC TLS 1.3 用 `ML-KEM-768+X25519`；`cloud` 不传私钥。离线查 WSS、UDP、`node.pq.key`；`relay` 支持 `LOOM_RELAY_TICKET_SECRET`/`PUBKEY` 与 `--state-file`。
- **服务/热切/更新**：`loom service status`, `/api/health`, `logs/loom.stderr.log`。`dev` 与自更新下 Router/Worker/`loom_job_start` 均由 `loom-shim` 保活、同 PID `execv` 零中断热切（连续 2 次启动失败自动回滚 `.prev`）；`loom update` 自动驱动运行中 `loomd` 热切；macOS 拖入 `/Applications/Loom.app` 打开即 0 网络自动同步本机后台（`POST /api/update/sync-local`，跳过开发软链与 `loom dev`）。非 shim 阻塞进 `pending_reload`（`POST /api/dev/reload` 强切）；仅失联转 `NeedsInput`。
- **模型/隔离**：查 `sessions/router*.meta.json`、`[router-model]`；`GET /api/models`、`POST /api/accounts/refresh`（`enabled_models=[]` 全关）。非 `machine`：`opencode` 加 `--standalone`，`dsh` 桌面 OAuth 设 `machine=true`，API key 不继承宿主机，`agy` 软链钥匙串防 `-60006`，`--probe-pi` 耗少量额度。
- **直达/文档**：401 查 `auth_token`/`LOOM_AUTH_TOKEN`，跨域配 `allowed_web_origins`。Office/WPS 依赖 `uv` + `office-docs/scripts/office_doc.py`（旧格式需 `soffice`）。
