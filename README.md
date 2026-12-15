# Antigravity Token Stats

**English** · [简体中文](README_CN.md)

---

A local, non-invasive token usage dashboard for **Google Antigravity 2.0** desktop client.

Seamlessly integrated into the UI (**Settings → Usage Stats**) via native app.asar integration. All metrics are parsed directly from native SQLite `gen_metadata` (Protobuf) and transcript event logs. **No rough character-based token heuristics**.

### Features

- **Subscription Quota & Value**: Live tracking of weekly/monthly quota usage, reset countdowns, collapsible per-model weekly token usage, multi-account scope attribution, and subscription capacity evaluated at official Google API rates.
- **Session & Swarm Telemetry**: Per-session rounds, steps, model/tool durations, TTFT, output speed (TPS), Swarm/subagent hierarchy rollup, and native Context Window cache hit rate integration.
- **Exact Breakdown**: Granular stats for Input, Cache Read, Thinking, and Output tokens.
- **Activity Heatmap**: GitHub-style daily calendar with single-day drilldown and streaks.
- **Optional Chinese UI Pack**: Translates Antigravity Desktop UI (including Swarm Board subframes) when enabled in the installer.
- **Local Process Proxy**: Integrated local socket proxy forwarding for Desktop and IDE. Directs traffic to local SOCKS5/HTTP without administrator rights or global TUN mode.
- **Native Integration & One-Command Rollback**: Programmatically patched into `app.asar` with automatic factory backup and clean rollback (`npm run unpatch`).
- **Local & Private**: Read-only access to `%USERPROFILE%\.gemini\antigravity`. Zero network telemetry.

### Requirements

- Windows (Windows 10/11; **no Node.js required** to run the Release `.exe` installer)
- [Google Antigravity 2.0](https://antigravity.google/)
- **From Source only**: Node.js **22.13+** (requires built-in `node:sqlite`) and .NET SDK (only when building the `.exe` installer)

### Project Structure

- `src/` — shared core: dashboard components (`components/stats/`), domain types, stats/pricing services, self i18n, and the injector↔UI contract (`injection-contract.cjs`)
- `hosts/antigravity/` — desktop adapter layer: injection entry (`standalone.tsx`), host UI translation, and desktop scripts (ASAR patcher, loader, path probing, device acceptance)
- `hosts/antigravity-ide/` — Antigravity IDE extension host: sidebar webview reusing the shared UI, its own aggregation/quota channel, and IDE scripts (see its README for the reuse/new-implementation split)
- `scripts/` — shared tooling: data aggregation engine (`aggregate-stats.cjs`), test suites, mock data generation

### Quick Start

#### Option 1: Standalone `.exe` Installer (Recommended, zero dependencies)

1. Download the latest `antigravity-token-stats-vX.Y.Z-setup.exe` from [Releases](https://github.com/1yayaye/antigravity-token-stats/releases).
2. Double-click `antigravity-token-stats-vX.Y.Z-setup.exe` (**no Node.js or extraction required**). It automatically detects your Antigravity Desktop path and active local proxy ports (with connectivity testing and manual port/protocol options), and will offer to safely close Antigravity if it is running.
3. Local process proxy is **unchecked by default**; enable it only if needed. Click **Install / Update Patch**, then launch Antigravity and open **Settings → Usage Stats**. Leaving proxy unchecked skips installation but does not remove a previously installed proxy.
> **Note**: To uninstall the patch and restore factory state at any time, open the same `.exe` installer and click **Uninstall / Restore Factory**.

#### Update notifications

The desktop client checks GitHub Releases 10 seconds after its first main-window load, then every 6 hours. A newer stable release with an uploaded installer opens an update window showing the release notes with **View Release Notes**, **Direct Download**, and **Later** actions. **View Release Notes** opens the validated GitHub Release page in your default browser, while **Direct Download** opens the matching `.exe` installer directly; run it and click **Install / Update Patch** to upgrade. **Later**, closing the window, or pressing Esc defers the reminder until the next launch. Each version is shown once per launch, in Chinese or English according to your system language.

Existing installations need one manual upgrade to a build containing this feature. Checks send no usage data or transcripts. If GitHub is unavailable or rate-limits requests, the client logs the failure and tries again at the next scheduled check.

For maintainers: increase `package.json.version` and publish the matching `vX.Y.Z` tag with `antigravity-token-stats-vX.Y.Z-setup.exe` attached to the stable Release. The release workflow rejects mismatched tags. Rebuilding the same version does not trigger an update reminder.

#### Option 2: From Source / Developer Mode

```bash
git clone https://github.com/1yayaye/antigravity-token-stats.git
cd antigravity-token-stats
npm install
npm run setup   # Builds bundle and patches app.asar (auto-configures dev-bundle redirect)
npm run launch  # Launches Antigravity client
```

Developer mode automatically configures a dev-bundle redirect pointer (`%LOCALAPPDATA%\AntiToken\dev-bundle.path`). When making code changes, simply run `npm run build:bundle` to recompile and reload immediately inside Antigravity without repacking asar.

**Open Dashboard**:
1. In-app: **Settings → Usage Stats**

### Commands

| Command | Description |
| :--- | :--- |
| `npm run setup` | Build bundle and patch Antigravity app.asar (recommended for initial dev setup) |
| `npm run patch` | Patch Antigravity app.asar with native stats & i18n |
| `npm run unpatch` | Cleanly uninstall patch and restore pristine factory app.asar (or click **Uninstall / Restore Factory** in the GUI installer) |
| `npm run package:release` | Build the standalone Release `.exe` installer (`dist-release/antigravity-token-stats-vX.Y.Z-setup.exe`, requires Node.js 22.13+ & .NET SDK) |
| `npm run launch` | Launch Antigravity 2.0 |
| `npm test` | Run complete offline regression test suites |
| `npm run proxy:status` | Check proxy status for Desktop and IDE |
| `npm run proxy:install` | Deploy local process proxy (`--target all/desktop/ide --port 7890`) |
| `npm run proxy:uninstall` | Cleanly remove local proxy files |
| `npm run proxy:test` | Test proxy connection and Google API reachability |
| `npm run proxy:diagnose` | Scan logs for location restrictions (Code 400) |
| `npm run mock:data` | Generate local mock data for non-Antigravity environments |

### Testing & Debugging

For a complete guide on testing in environments without Antigravity installed, CI/CD, and real-device workflows, see:  
👉 **[Testing & Debugging Guide (TESTING.md)](TESTING.md)**

### Disclaimer

Unofficial third-party project. Not affiliated with Google or DeepMind. Licensed under [MIT](LICENSE).
