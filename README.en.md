# Run worker

> Language: **English** · [简体中文](README.md)

<img src="assets/cover.png" alt="Run worker" width="100%" />

**A desktop agent that actually does the work. It picks the right helper, runs commands on your machine, plugs into your MCP tools, and searches your local files — without wasting tokens on small talk.**

![version](https://img.shields.io/github/v/release/LHRonline/Run-worker?label=version) ![license](https://img.shields.io/badge/license-MIT-green) ![platform](https://img.shields.io/badge/platform-Windows%2010%20%7C%2011%20x64-0078d4) ![electron](https://img.shields.io/badge/electron-33.4.11-47848f)

---

## What you get

- **A little team of agents.** The orchestrator hands things to specialists for code, images, 3D, video, computer control, research, and data.
- **Real actions, not just chat.** It reads and writes files, runs shell commands and Python, makes images, edits video, and digs through local docs. Every step is visible.
- **Your model, your call.** DeepSeek, free OpenRouter models, Groq, SiliconFlow, local Ollama — anything that speaks the OpenAI API works.
- **Free options built in.** Six provider presets, free-first mode, and Ollama for fully offline, zero-cost runs.
- **Local knowledge base.** Point it at a folder, ask questions, get answers with sources. Nothing leaves your machine.
- **It remembers.** Preferences, facts, and corrections stick around. Workspace memory stays separate so projects don't bleed into each other.
- **Scheduled runs.** Cron, intervals, or one-off jobs, with results saved back to the knowledge base.
- **Quiet, cheap updates.** Checks, downloads, verifies SHA-256, and installs with one click. Plain-number versions are stable; `a`/`b`/`c`/`d` builds go to beta.
- **Lighter on tokens.** Old history is compressed in the background, tool output is trimmed, and clear routing rules skip the extra model call.

## Screenshots

| | |
| --- | --- |
| ![First-run setup](docs/images/01-welcome.png) | ![Live reasoning](docs/images/03-thinking.png) |
| ![Settings](docs/images/05-settings.png) | ![Light theme](docs/images/07-light-theme.png) |

More in [docs/images](docs/images).

---

## Get started

**First, get one model working.** The welcome screen walks you through it: pick a preset, paste a key, hit "Test connection". If it returns `ok`, you're set. Free routes:

| Option | Where | What you get |
| --- | --- | --- |
| OpenRouter free models | <https://openrouter.ai/keys> | Models ending in `:free`, no cost |
| Groq | <https://console.groq.com/keys> | Daily free quota, very fast |
| SiliconFlow | <https://cloud.siliconflow.cn/account/ak> | Several 7B models stay free |
| Ollama | No key needed | `ollama pull qwen2.5:7b`, then fully offline |

**Turn on Free-first** under Settings → Providers if you want it to pick free models for you.

**Then just say what you want.** For example:

```
Take every .xlsx under D:\reports, put it in one table, total sales by month,
save it as summary.xlsx, and draw a trend chart.
```

The orchestrator hands that to the Data agent. It scans the folder, crunches the numbers, saves the file, draws the chart, and shows you each step.

---

## Install

Grab the latest `Run-worker-*-Windows-x64-setup.exe` from the [latest release](https://github.com/LHRonline/Run-worker/releases/latest) and double-click it. About 81 MB.

| | |
| --- | --- |
| OS | **Windows 10 / 11, 64-bit only** |
| Chip | **x64 / AMD64** (no ARM or 32-bit build) |
| Runtime | **Already included** — Electron brings Chromium and Node |
| Admin rights | Not needed |

You can pick the install folder and get a desktop shortcut. Uninstalling keeps your chats and settings. Silent-install flags live in [docs/INSTALL.md](docs/INSTALL.md).

To build from source you'll need Node.js 20+:

```bash
git clone https://github.com/LHRonline/Run-worker.git && cd Run-worker
npm install && npm run dev
```

> No official macOS, Linux, or ARM builds yet. This one is built and tested for Windows.

---

- [Get started](#get-started) · [docs/INSTALL.md](docs/INSTALL.md) for install options
- [docs/API.md](docs/API.md) for provider setup and common errors
- [docs/AGENTS.md](docs/AGENTS.md) for what each agent is good at
- [CHANGELOG.md](CHANGELOG.md) for version history

MIT © 2026 Run worker Team
