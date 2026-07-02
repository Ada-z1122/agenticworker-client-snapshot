# AgenticWorker Client — Snapshot

Archived 2026-07-02 by Ada Zhang. Personal reference only.

## What this is

A snapshot of the npm package `@agent-link/agent` (version `0.1.263`) as installed on my dev machine at
`C:/Users/ningshuzhang/AppData/Roaming/npm/node_modules/@agent-link/agent/`.

This is the **client CLI** for AgenticWorker / MSClaude — a system that lets you use Claude Code
running on your local machine from any browser (originally demoed by Kailun Shi at MS Ads
Day of Learning on 2026-04-23).

Homepage per README: `https://msclaude.ai`

## Why I saved it

- Upstream repo `github.com/yilee/agentlink` referenced in `package.json` is currently **404**
  (deleted / renamed / turned private). I want a local record of the working version I had.
- The npm registry copy is still live as of the snapshot date, so `npm install -g @agent-link/agent`
  should still work — this archive is a belt-and-suspenders backup.

## What's included

- `dist/` — compiled JavaScript (`.js` + `.d.ts` + `.js.map`) as published to npm
- `package.json` — from the npm package
- `README.md` — install / usage docs
- `SNAPSHOT_NOTES.md` — this file

## What's NOT included

- **TypeScript source** (`src/`) — never published to npm
- **Relay server code** — this is only the client; server-side (`msclaude.ai` or self-hosted
  `ws://` server) is a separate component I do not have
- `node_modules/` — regenerate via `npm install` (see below)
- Any Microsoft-internal configuration or credentials

## How to use this snapshot

**Preferred (if npm still has it):**

```bash
npm install -g @agent-link/agent
agentlink-client start
```

**From this archive (if npm ever drops the package):**

```bash
cd agenticworker-client-snapshot
npm install --production
node dist/cli.js start
```

Either path requires:
- Node.js >= 18
- A running relay server (msclaude.ai reachable, OR self-hosted `ws://` server) — not included here
- Claude Code CLI installed locally
- Some form of Claude auth (Copilot proxy inside Microsoft, or Anthropic API key at home)

## Home-use caveats

The Microsoft-internal version uses Copilot as the model provider. At home you'd need to swap the
auth path — probably to an Anthropic API key on `claude` CLI directly. Untested. If you want a
working home setup, plan to:

1. Get `claude` CLI working standalone with an Anthropic key
2. Stand up (or gain access to) a relay server
3. Point this client at that server via `agentlink-client config set server ws://...`

## Provenance

- Source: local install on CPC-nings-8MH6V
- Package version: 0.1.263
- Snapshot date: 2026-07-02
- License: MIT (per package.json)
