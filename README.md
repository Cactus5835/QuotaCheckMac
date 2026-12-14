# QuotaCheck

Cross-platform AI subscription quota monitor modeled after [**cc-bar**](https://github.com/nanvon/cc-bar), built with **Electron + React + TypeScript + Vite** for **macOS, Windows, and Linux**.

## Highlights

- **macOS Status Bar & Cross-Platform System Tray**: Renders crisp `@2x` Retina monochrome template badges (`<logo> <remaining%>`) directly in the macOS menu bar adapting to light/dark appearances, plus tray icon, live tooltip, and anchored Popover on Windows & Linux.
- **7 Supported AI Subscription Providers**:
  - **Codex (OpenAI)** — Local `~/.codex/auth.json` (OAuth with 3-layer safe refresh / PAT) + `codex app-server` CLI fallback + In-app OpenAI PKCE OAuth
  - **Claude Code (Anthropic)** — Strictly read-only local CLI (`~/.claude/.credentials.json` / Keychain) & Claude Desktop token borrow + Independent in-app Anthropic PKCE OAuth (auto-refreshable without logging out local CLI)
  - **Antigravity (Google)** — Official `agy` CLI low-frequency reader (`agy usage --json` / `agy -p "/usage"`), never extracts Google secrets
  - **Cursor** — Cross-platform read-only `state.vscdb` (incl. safeStorage decryption) + WorkOS browser PKCE login / Cookie import
  - **GitHub Copilot** — Local `gh` CLI / `hosts.yml` / `GH_TOKEN` + GitHub OAuth Device Flow + PAT fallback
  - **Command Code** — Local 4-level scan + `cmd status --json` fallback + Encrypted manual API Key
  - **OpenCode Go** — Local OpenCode / Pi / `OPENCODE_API_KEY` scan + Encrypted manual API Key
- **Local-First, OAuth Fallback**: Defaults to `Auto (Local First)` per service, seamlessly falling back to in-app OAuth / encrypted credentials when local sign-in is absent or expired, with manual per-service override (`Auto` / `Local Only` / `OAuth Only`).
- **Unified Global Proxy**: One clean System / Manual (HTTP or SOCKS5) proxy shared by all services including Claude — no dedicated Claude proxy routing.
- **Cloud Snapshot Sync (API v13)** uploads Codex, Antigravity, Command Code and GitHub Copilot quotas. Claude Code, Cursor and OpenCode Go are opt-in. Sign in through your browser and import the dashboard Cookie or copied request into encrypted local storage. Each changed snapshot or heartbeat goes to `POST /api/quota/mac`. The app reads the latest records from `GET /api/quota` and reports equal or newer cloud timestamps separately. Signing out removes the local Cookie and leaves cloud records intact.
- **云端快照同步（API v13）** 支持七个平台，保留原有同步开关。Claude Code、Cursor 和 OpenCode Go 默认关闭。浏览器登录后可导入看板 Cookie 或复制的请求，凭据在本机加密保存。客户端仅上传额度字段及采集时间，按平台增量推送并回读最新记录。退出登录只移除本机 Cookie。
- **Desktop Floating HUD & 15-Day Quota History**: Always-on-top edge-snapping HUD pill, low-quota OS notifications (once per reset cycle), local 15-day quota timeline charts, screenshot privacy mode, bilingual `zh` / `en` UI, and redacted diagnostic logs.

## Scripts

```bash
npm install          # Install dependencies
npm run typecheck    # TypeScript check for main, preload, shared, renderer
npm test             # Run Vitest automated test suite
npm run build        # Compile main/preload + Vite renderer bundle
npm run start        # Build & launch Electron app locally
npm run dev          # Hot-reload Vite + Electron dev mode
npm run package:mac  # Package macOS DMG/ZIP via electron-builder
npm run package:win  # Package Windows installer/portable via electron-builder
npm run package:linux # Package Linux AppImage/DEB via electron-builder
```

> **Note for Node.js 26+ users**: If `electron`'s postinstall `extract-zip` step leaves `node_modules/electron/path.txt` missing on Node 26+, run `bun node_modules/electron/install.js` (or install with Node 20/22 LTS) to extract the cached Electron binary cleanly.

## Upstream & Acknowledgments

- [**cc-bar**](https://github.com/nanvon/cc-bar) — Primary upstream project (macOS native SwiftUI AI quota monitor, MIT License). QuotaCheck adapts its visual design, macOS menu bar experience, floating HUD, 15-day quota history, provider parsers, and credential safety principles into a cross-platform Electron app with Local-First + OAuth fallback support.
