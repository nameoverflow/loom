# Installing Loom

Loom ships as a **single native binary** with zero Docker, zero Node.js runtime, and zero Electron. The WebUI is embedded directly inside the binary.

> **Latest release (`v0.2.4`)**: Prebuilt binaries, desktop apps, and Android APK are published at [github.com/nameoverflow/loom/releases/tag/v0.2.4](https://github.com/nameoverflow/loom/releases/tag/v0.2.4) — `Loom-macos-arm64.dmg` / `.zip`, `loom-darwin-arm64`, `loom-linux-x86_64`, `loom-linux-arm64`, `Loom-windows-x86_64.exe`, and `Loom-android-arm64.apk` (Android 9+ / ARM64) with `SHA256SUMS`. The iOS app is available on **[Public TestFlight](https://testflight.apple.com/join/wK3v6jbJ)**.

---

## 1. One-line install (macOS Apple Silicon, Linux x86_64 / arm64)

Preview what will be downloaded without modifying your system:

```sh
curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh -s -- --dry-run
```

Install the latest release (verifies `SHA256SUMS` before moving atomically to `~/.local/bin/loom`):

```sh
curl -fsSL https://raw.githubusercontent.com/nameoverflow/loom/main/install.sh | sh
```

You can also use the mirrored URL: `curl -fsSL https://loomd.dev/install.sh | sh`.

### Installer options

| Flag / Env var | Default | Description |
| --- | --- | --- |
| `--dry-run` / `-n` | off | Print detected OS/arch, asset URL, checksum URL, and target path without downloading |
| `--dir <path>` / `LOOM_INSTALL_DIR` | `~/.local/bin` | Installation directory |
| `--version <tag>` / `LOOM_VERSION` | `latest` | Pin a release tag (e.g. `v0.2.4`) |
| `LOOM_REPO` | `nameoverflow/loom` | Override GitHub repository slug |
| `LOOM_RELEASE_BASE_URL` | GitHub Releases | Mirror or local HTTP base URL for air-gapped / CI testing |

### First run

```sh
loom init && loom serve
```

- `loom init` auto-detects installed agent CLIs (`claude`, `codex`, `agy`, `pi`, `grok`, `opencode`, `dsh`) or API keys and writes a minimal `~/.loom/loom.toml`.
- `loom serve` starts the embedded WebUI, API, IM adapters, and background trigger daemon on `http://127.0.0.1:7420`.
- Pass `--data <dir>` before any subcommand to use an isolated directory instead of `~/.loom`.

---

## 2. Build from source

Requires the [Sidra compiler](https://github.com/sidra-lang/sidra.sdr) (`~/.sidra/bin/sidra`) and OpenSSL 3.6+ (release CI links OpenSSL statically so the resulting binary has zero non-system dynamic dependencies).

### macOS (Apple Silicon)

```sh
git clone https://github.com/nameoverflow/loom.git
cd loom
sidra fetch
(cd ui && sidra fetch)
MACOSX_DEPLOYMENT_TARGET=14.0 python3 scripts/embed_ui.py --build
MACOSX_DEPLOYMENT_TARGET=14.0 sidra build --release -o build/loom
./build/loom init && ./build/loom serve
```

> Always pass `MACOSX_DEPLOYMENT_TARGET=14.0` on macOS so Mach-O `minos` stays compatible with macOS 14+. `src/ui_assets.sdr` is generated at build time (gitignored); for backend-only `sidra check` / `sidra test`, you can generate a fast placeholder with `python3 scripts/embed_ui.py --stub`.

### Linux (`x86_64` / `arm64`)

```sh
git clone https://github.com/nameoverflow/loom.git
cd loom
sidra fetch
(cd ui && sidra fetch)
python3 scripts/embed_ui.py --build
sidra build --release -o build/loom
./build/loom init && ./build/loom serve
```

### Windows (`x86_64` desktop)

The Windows native desktop client builds with MSVC + LLVM/Clang + static OpenSSL 3.6.2 via `scripts/build_windows.sh` (see `.github/workflows/release.yml` for the exact CI environment):

```sh
bash scripts/build_windows.sh dist/Loom-windows-x86_64.exe
```

### Android (`arm64-v8a` APK)

Prebuilt signed APKs (`Loom-android-arm64.apk`, Android 9+ / API 28+, 16 KB page aligned) are published on every GitHub Release. To build locally with Android SDK/NDK 27+ and build-tools 35:

```sh
(cd ios && sidra fetch)
bash android/build_apk.sh --out-apk dist/Loom-android-arm64.apk
```

---

## 3. Always-on background service

### macOS (`launchd`)

Loom includes built-in LaunchAgent management:

```sh
loom service install     # install & start ~/Library/LaunchAgents/com.loom.agent.plist
loom service status      # check running status and health endpoint
loom service uninstall   # stop and remove the LaunchAgent
```

Logs are written to `~/.loom/logs/loom.stderr.log`.

### Linux (`systemd --user`)

Create `~/.config/systemd/user/loom.service`:

```ini
[Unit]
Description=Loom personal agent runtime
After=network-online.target

[Service]
ExecStart=%h/.local/bin/loom serve --host 127.0.0.1 --port 7420
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

Then enable and start it:

```sh
systemctl --user daemon-reload
systemctl --user enable --now loom.service
```

---

## 4. Remote E2EE pairing (browser & phone)

Keep Loom bound to `127.0.0.1` — you do **not** need to expose ports to the internet.

1. Ensure `[remote]` is enabled in `~/.loom/loom.toml` (`loom init` enables it by default unless `--no-remote` is passed):

   ```toml
   [remote]
   enabled = true
   signal_url = "wss://signal.loomd.dev/v1/ws" # or self-host cf-signal/
   ```

2. With `loom serve` running, generate a single-use 5-minute invite in another terminal:

   ```sh
   loom pair
   ```

3. Scan the QR code or paste the invite code in [app.loomd.dev](https://app.loomd.dev), the native macOS app (`Loom-macos-arm64.dmg`), the native iOS app (**[Public TestFlight](https://testflight.apple.com/join/wK3v6jbJ)**), or the native Android app (**[`Loom-android-arm64.apk`](https://github.com/nameoverflow/loom/releases/latest/download/Loom-android-arm64.apk)**). Traffic flows end-to-end encrypted over WebRTC/QUIC directly between your device and your machine.

4. Manage paired devices at any time:

   ```sh
   loom devices list
   loom devices revoke <device-id>
   ```

> Every paired device has full control over your Loom node (can start workers, change settings, and manage devices). Only pair devices you trust. Back up `~/.loom/identity/` and `~/.loom/devices.json` together, and never copy the node private key to a second online machine.

### Tailscale zero-config direct connect

If both your computer and your phone/client run Tailscale, Loom requires no extra setup (pure Sidra, zero Go/`tsnet` dependency):
- `loomd` automatically discovers local Tailscale IPv4 (`100.64.0.0/10`), IPv6 (`fd7a:115c:a1e0::/48`), and `*.ts.net` MagicDNS addresses and shares them over node metadata and QUIC `endpointAnswer`.
- iOS/Apple clients race a direct QUIC connection over Tailscale using Happy Eyeballs (400 ms probe cap, labeled **Tailscale QUIC Direct** / `ts-quic`) and seamlessly fall back to LAN/P2P/Relay if Tailscale is not running.

### Tiered Cloud Relay & self-hosting

- **Official signaling worker** (Cloudflare Worker, optional): see [`cf-signal/README.md`](cf-signal/README.md).
- **Tiered Cloud Relay (`cloud.loomd.dev`)**: issues short-lived Ed25519 tickets across three tiers — `standard` (200 KiB/s account rate, 5 MiB transfer cap), `pro` (2 MiB/s account rate, 50 MiB transfer cap), and `owner` / allowlist (exempt via `--unlimited-owners` / `LOOM_RELAY_UNLIMITED_OWNERS`).
- **Self-hosted encrypted dumb relay (`loom relay serve`, accountless)**: run your own private relay with `[remote] relay_url` + `relay_secret` (`TierSelfHosted`, completely isolated from cloud quotas and 5 MiB transfer caps). See [`deploy/loom-relay/README.md`](deploy/loom-relay/README.md).

---

## 5. Verification & troubleshooting

```sh
curl -s http://127.0.0.1:7420/api/health   # daemon health check
loom accounts                              # inspect configured CLI/API accounts and isolation
loom vault list                            # list Vault metadata only (zero secret plaintext)
loom tasks                                 # list running/archived tasks and triggers
```

- **Local auth token**: set `auth_token` in `~/.loom/loom.toml` or export `LOOM_AUTH_TOKEN`.
- **Chat apps**: configure `[[im_channels]]` for Telegram, Slack, Feishu/Lark, WeCom, or webhook — or run `loom wechat-login` to pair personal WeChat via QR code (no public IP required).
- **Zero telemetry**: Loom includes zero analytics SDKs and never reads external `~/.claude.json`, `~/.codex/auth.json`, or host API keys for isolated accounts.
