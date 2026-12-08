# agy-harnessless

[![CI](https://github.com/CLYEH/agy-harnessless/actions/workflows/test.yml/badge.svg)](https://github.com/CLYEH/agy-harnessless/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D18.18-339933?logo=node.js&logoColor=white)](package.json)
[![Dependencies](https://img.shields.io/badge/dependencies-0-blue)](package.json)
[![License](https://img.shields.io/badge/license-Apache--2.0-lightgrey)](LICENSE)

![agy-harnessless demo](assets/demo.gif)

> **Unofficial community project:** Independent open-source bridge — not affiliated with, endorsed by, or sponsored by Google, Anthropic, or OpenAI. See [Terms, Safety & Disclosures](#terms-safety--disclosures).

Break the [Antigravity CLI](https://github.com/google-antigravity/antigravity-cli) (`agy`) out of harness silos — a zero-dependency bridge for **Claude Code**, **OpenAI Codex**, and **any `SKILL.md` harness** (hardened reviews, adversarial critique, multimodal audio/video/OCR/image-gen, and cross-workspace session resume).

This repository packages a dual-host marketplace plugin (`.claude-plugin/marketplace.json` for Claude Code and `.agents/plugins/marketplace.json` for Codex), six portable Agent Skills (`plugins/agy/codex-skills/`), and a zero-dependency `agy-bridge` Node CLI that shells out directly to the unmodified local `agy` binary. Run status, results, and stop are owned by the bridge (PID + log files). There is no app-server broker, proxy, or credential shim.

## Quickstart

Pick your harness (requires [Node.js `>= 18.18`](#requirements) and a logged-in [`agy` CLI](#requirements)):

```bash
# Claude Code (inside Claude Code)
/plugin marketplace add CLYEH/agy-harnessless
/plugin install agy@antigravity-cli

# OpenAI Codex
codex plugin marketplace add CLYEH/agy-harnessless
codex plugin add agy@antigravity-cli

# Cursor / Windsurf / OpenCode / Gemini CLI / Cline / Roo Code / shell
npm install -g git+https://github.com/CLYEH/agy-harnessless.git
npx skills add CLYEH/agy-harnessless/plugins/agy/codex-skills
```

## How it works

```mermaid
flowchart LR
  subgraph Harnesses["Any Coding Harness"]
    CC["Claude Code\n(/agy:* + hooks)"]
    CX["OpenAI Codex\n($agy, $agy-media, ...)"]
    SK["Cursor / Windsurf / OpenCode\nCline / Gemini CLI / Shell"]
  end

  B["agy-bridge\n(Node stdlib · 0 deps · PID/log state)"]
  A["Official local `agy` CLI\n(unmodified · stream-json · --settings RO)"]

  CC --> B
  CX --> B
  SK --> B
  B --> A
```

| Approach | Official `agy` CLI (ToS-safe) | Hardened read-only | Audio / Video / OCR / Image-gen | Cross-repo search & resume | Zero deps / no proxy |
| --- | :---: | :---: | :---: | :---: | :---: |
| Switching terminals manually | Yes | Manual | Manual copy/paste | Manual UUID lookup | Yes |
| Unofficial OAuth / model proxy | No (violates ToS) | No | Usually stripped | No | No |
| **agy-harnessless** | **Yes** | **Yes (`--settings` + diff check)** | **Yes (`$agy-media` / `--add-dir`)** | **Yes (`conversations --deep` + `-r`)** | **Yes** |

## Core capabilities

### 1. Native multimodal & `agy` ecosystem offload

Most terminal coding harnesses handle text and static images, but cannot natively transcribe audio, inspect video frame-by-frame, OCR image-only PDFs, or generate images. Because this bridge invokes the local `agy` CLI with your existing setup, any calling harness can hand off those jobs directly:

- **Audio, video, and scanned PDFs (read-only):** transcribe `.wav`/`.mp3`, describe `.mp4` clips with timestamps, or OCR image-only PDFs—optionally paired with `--json-schema` when you want structured JSON back instead of prose.
- **Image generation (`--write`):** generate or save image assets via `agy`'s `generate_image` tool directly into a target folder.
- **External media paths:** if a file sits outside the current git repository, pass `--add-dir <folder>` (repeatable) so headless `agy` can read it without copying files into your repo.
- **Installed `agy` tools:** the same delegation path also reaches tools already configured in your local `agy` (Google Grounded `search_web`, Google Workspace skills such as Docs/Drive/Sheets/Slides, Chrome DevTools, Android CLI, Firebase, etc.).

Leave `--model` unset for audio, video, and image generation—those require `agy`'s default Gemini model (non-Gemini models either reject audio or fall back to writing scripts). In Codex and other `SKILL.md` harnesses, `$agy-media` encodes these rules automatically.

```bash
agy-bridge run --add-dir ./recordings "Transcribe ./recordings/call.wav with timestamps"
agy-bridge run --add-dir ./docs --json-schema ./invoice.schema.json "Extract line items from ./docs/scan.pdf"
agy-bridge run --write "Use generate_image to create a flat checkmark icon at ./assets/check.png"
```

### 2. Hardened read-only reviews, adversarial critique & multi-repo context

Calling a second model for review is only useful if it does not edit your working tree behind your back and can actually see the right code.

- **Four-layer read-only protection:** on `agy 1.5+`, read-only runs (`review`, `critique`, `import`, and `run` without `--write`) pass ephemeral `--settings '{"permissions":{"deny":["write_file(*)","edit_file(*)"]}}'` (never saved to your global `settings.json`), which hard-blocks file-write tools at the harness layer even if your global setting is `always-proceed`. On older `agy` builds that predate `--settings`, the bridge retries automatically without it and keeps the remaining three layers: `--mode plan --sandbox`, an explicit READ-ONLY prompt preamble, and a pre/post `git status --porcelain` check that warns loudly if anything in the working tree changed.
- **Adversarial critique with enforced JSON schema:** `critique` runs a skeptical design/risk prompt against either uncommitted working-tree changes or a branch diff (`--base <ref>`) and validates output through `--json-schema` (`verdict`, severity-ordered `findings` with file paths and line ranges, `next_steps`). You can also pass `--json-schema <json-or-file>` to arbitrary `run` calls.
- **Multi-repo context:** headless `agy` ignores process `cwd` unless `--add-dir` is passed. The bridge always mounts the target workspace and accepts repeatable `--add-dir <dir>` flags so reviews and critiques can cross-check a companion backend, frontend, or shared spec repo in the same run.

```bash
agy-bridge review --wait --base main --add-dir ../api-contracts
agy-bridge critique --wait --effort xhigh "check retry idempotency and lock ordering"
```

### 3. Cross-workspace local session search & verified resume

`agy` keeps saved conversations across every directory you have worked in, not just the current repo. Instead of hunting through terminal history for a UUID:

- **Search across all directories:** `conversations` queries `agy conversations list` (sorted newest-first) and filters by title or ID. If a session was untitled or the keyword only appeared mid-thread, pass `--deep` to scan saved `transcript.jsonl` files under `AGY_HOME` and return matching snippets.
- **Resume any conversation in any workspace:** pass `--conversation <id>` (or `-r <id>`) to `run`, together with `--cwd <repo>` when the resumed thread belongs to a different directory.
- **No silent context loss:** `agy` itself does not error on an unknown `--conversation <id>`—it prints a warning and opens a brand-new thread. The bridge compares the returned conversation ID against the requested one and fails the run (without adopting the new ID) if they do not match.

```bash
agy-bridge conversations --query "floor plan"
agy-bridge conversations --query "rate limiter" --deep
agy-bridge run --conversation <id> --cwd ../other-repo --write "finish the remaining patch"
```

### 4. One zero-dependency bridge across Claude Code, Codex & any `SKILL.md` harness

The entire runtime is plain Node.js stdlib (`>= 18.18`, zero npm dependencies) with no background daemon, no HTTP broker, and no credential proxy—every command spawns the unmodified local `agy` executable directly with `shell: false`.

- **Claude Code:** native marketplace plugin (`.claude-plugin/marketplace.json`) with auto-invocable Claude Skills (`/agy:review`, `/agy:critique`, `/agy:media`, `/agy:import`, `/agy:check`, `/agy:runs`, `/agy:show` — usable both via slash commands and natural language), `/agy:delegate` + the `agy:agy-delegate` subagent, user-only `/agy:stop`, and `SessionStart`/`SessionEnd` hooks.
- **OpenAI Codex:** native marketplace plugin (`.agents/plugins/marketplace.json` + `.codex-plugin/plugin.json`) exposing 6 isolated skills under `plugins/agy/codex-skills/` without polluting Claude Code's skill list.
- **Any `SKILL.md` harness (Cursor, Windsurf, OpenCode, Gemini CLI, Cline, Roo Code) or plain shell:** the same 6 skills auto-resolve the bridge in order (`../../scripts/agy-bridge.mjs` → `AGY_BRIDGE_SCRIPT` → global `agy-bridge` on `PATH`), so standalone skill installs work without a plugin system.

### Other capabilities

- **Live streaming progress (`stream-json`):** captures `conversation_id` immediately from `agy`'s `init` event and streams active tool steps (`investigating`, `editing`, `verifying`, `reviewing`) into run logs while jobs are in flight.
- **Plugin-owned background runs & safe cancellation:** `--background` spawns a detached worker tracking both `bridgePid` and `agentPid`; `stop` terminates both process trees (Windows `taskkill` with liveness re-check; POSIX process-group `SIGTERM` → `SIGKILL`) and claims `cancelled` under a locked CAS with stale-lock recovery.
- **Quota, model & agent inspection:** built-in `usage`, `models [--query]`, and `agents` subcommands with both Markdown tables and `--json` output.
- **Full reasoning effort range:** forwards `--effort` across `low`, `medium`, `high`, `xhigh`, and `max`.
- **Custom & remote agent routing:** optional `--agent <name>`, `--remote-agent`, and `--project <id-or-name>` flags on `run`.
- **Cross-agent session & context handoff (`/agy:import` / `$agy-import`):** transfers conversations or synthesized context from Claude Code, Codex, Grok Build, Cursor, workspace files, or inline/stdin text into a fresh read-only `agy` conversation (streaming large prompts via `--input-format stream-json` stdin so Windows/POSIX command-line limits are never hit), and optionally auto-opens `agy` via `--open new-window|after-exit|current`.

## Requirements

- Node.js `>= 18.18`
- Antigravity CLI (`agy`) on `PATH`, or set `AGY_BINARY`
- A logged-in Antigravity CLI session (`agy models` succeeds)

Install the CLI with the official one-liner if you do not have it yet:

```bash
# macOS / Linux
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

```powershell
# Windows PowerShell
irm https://antigravity.google/cli/install.ps1 | iex
```

Then run `agy` once interactively to log in (SSH sessions print an authorization URL) and confirm with `agy models`.

## Install

### Claude Code

Add the marketplace in Claude Code:

```text
/plugin marketplace add CLYEH/agy-harnessless
```

Install the plugin:

```text
/plugin install agy@antigravity-cli
```

Reload plugins:

```text
/reload-plugins
```

#### Local install in Claude Code (from a clone)

From this repository root (path must be absolute):

```bash
# bash / zsh: resolve an absolute path to this clone, then add it as a local marketplace
claude plugin marketplace add "$(pwd)"
# example: claude plugin marketplace add /absolute/path/to/agy-harnessless

# Install the plugin from that marketplace
claude plugin install agy@antigravity-cli
```

```powershell
# Windows PowerShell
claude plugin marketplace add (Get-Location).Path
# example: claude plugin marketplace add C:\src\agy-harnessless

claude plugin install agy@antigravity-cli
```

Or, when Claude Code is already open, use `/plugin` and add the local marketplace path, then install `agy@antigravity-cli`.

### OpenAI Codex

Add the marketplace from GitHub and install `agy`:

```bash
codex plugin marketplace add CLYEH/agy-harnessless
codex plugin add agy@antigravity-cli
```

#### Local install in Codex (from a clone)

From this repository root:

```bash
# macOS / Linux (bash / zsh)
codex plugin marketplace add "$(pwd)"
codex plugin add agy@antigravity-cli
```

```powershell
# Windows PowerShell
codex plugin marketplace add (Get-Location).Path
codex plugin add agy@antigravity-cli
```

Restart your Codex session after installing so the bundled skills are loaded.

#### Codex skills

The Codex manifest (`plugins/agy/.codex-plugin/plugin.json`) exposes six dedicated skills from `plugins/agy/codex-skills/` that call the same Node bridge runtime (`plugins/agy/scripts/agy-bridge.mjs`):

| Skill | Purpose |
| --- | --- |
| `$agy` | Check readiness (`check`), inspect quota (`usage`), list models (`models`) and agents (`agents`), search saved local conversations (`conversations`), list/wait on runs (`runs`), inspect stored results (`show`), and stop active runs (`stop`) |
| `$agy-review` | Read-only code review of uncommitted working-tree changes or branch diffs (supports repeatable `--add-dir`) |
| `$agy-critique` | Adversarial design & risk critique with schema-validated structured findings |
| `$agy-delegate` | Delegate debugging, implementation (`--write`), cross-workspace conversation search/resume (`--conversation <id>`), structured extraction (`--json-schema`), Google Grounded search, Google Workspace, or custom/remote agents |
| `$agy-media` | Native Gemini multimodal tasks: audio transcription, video understanding, scanned PDF OCR, screenshot inspection, and image generation (`generate_image`) |
| `$agy-import` | Transfer the current session or context into a new read-only `agy` conversation (with optional `--include-tools` and `--open new-window\|after-exit\|current`) |

### Other Agent Skills Harnesses (No Plugin Support)

Any harness that supports `SKILL.md` (or plain shell tool execution) can use the exact same 6 universal skills in `plugins/agy/codex-skills/` and the full bridge runtime without a plugin system.

#### Step 1 — Make `agy-bridge` reachable

Choose one of two setups:

- **Option A — Global `agy-bridge` CLI on `PATH` (recommended for standalone skill copies):**
  ```bash
  npm install -g git+https://github.com/CLYEH/agy-harnessless.git
  # or from a local clone:
  npm link
  ```
- **Option B — Local clone without global npm install:**
  Clone the repo and either point your harness's skill directory directly at `<clone>/plugins/agy/codex-skills/` (so relative `../../scripts/agy-bridge.mjs` works automatically), or set `AGY_BRIDGE_SCRIPT` to `<clone>/plugins/agy/scripts/agy-bridge.mjs`.

#### Step 2 — Install the 6 skills into your harness

| Harness | Project-scoped skills directory | User/global skills directory |
| --- | --- | --- |
| **Universal (Agent Skills / `npx skills`)** | `.agents/skills/` | `~/.agents/skills/` |
| **Cursor** | `.cursor/skills/` | `~/.cursor/skills/` |
| **Windsurf** | `.windsurf/skills/` | `~/.codeium/windsurf/skills/` |
| **OpenCode** | `.opencode/skills/` (also reads `.agents/skills/`) | `~/.config/opencode/skills/` |
| **Gemini CLI** | `.gemini/skills/` (also reads `.agents/skills/`) | `~/.gemini/skills/` |
| **Cline** | `.cline/skills/` | `~/.cline/skills/` |
| **Roo Code** | `.roo/skills/` | `~/.roo/skills/` |

Copy all six skill folders from a clone of this repo into the target directory above:

```bash
# macOS / Linux (example: user-wide ~/.agents/skills; swap target dir for Cursor/Windsurf/etc.)
mkdir -p ~/.agents/skills
cp -R plugins/agy/codex-skills/* ~/.agents/skills/
```

```powershell
# Windows PowerShell (example: user-wide ~\.agents\skills; swap target dir for Cursor/Windsurf/etc.)
New-Item -ItemType Directory -Force "$HOME\.agents\skills" | Out-Null
Copy-Item -Recurse -Force "plugins\agy\codex-skills\*" "$HOME\.agents\skills\"
```

Or with the `skills` CLI (after Step 1 Option A):

```bash
npx skills add CLYEH/agy-harnessless/plugins/agy/codex-skills
```

Each universal `SKILL.md` resolves the bridge automatically in order: `../../scripts/agy-bridge.mjs` → `AGY_BRIDGE_SCRIPT` → `agy-bridge` on `PATH`. All core capabilities (`check`, `usage`, `models`, `agents`, `conversations`, `review`, `critique`, `run`, `runs`, `show`, `stop`) work identically across harnesses; only Claude Code's automatic `SessionStart`/`SessionEnd` lifecycle hooks are Claude-specific.

### Direct CLI / Scripts (No Agent Harness)

After `npm install -g git+https://github.com/CLYEH/agy-harnessless.git` (or running `node plugins/agy/scripts/agy-bridge.mjs` from a clone), you can drive every command directly from your terminal or CI scripts:

```bash
agy-bridge check
agy-bridge usage
agy-bridge models
agy-bridge conversations --query "auth" --deep
agy-bridge review --wait --base main
agy-bridge critique --wait --effort xhigh "focus on failure modes"
agy-bridge run --write "fix the failing test"
```

## Check readiness

```text
/agy:check
```

Ready means: Node is available and `node` is on PATH (hooks launch it by name), `agy` is available (`agy --version`), and soft auth via `agy models` succeeds.

## Commands & Skills

In Claude Code, `check`, `review`, `critique`, `media`, `import`, `runs`, and `show` are packaged as auto-invocable **Skills** (`plugins/agy/skills/<name>/SKILL.md`), so you can trigger them either explicitly via `/agy:<name>` or naturally in conversation (for example, "have agy review my changes" or "transcribe this audio file with agy"). `/agy:delegate` forwards to the `agy:agy-delegate` subagent, and `/agy:stop` stays a user-only command (`disable-model-invocation: true`) so active runs are never cancelled unexpectedly.

### `/agy:check`

Probe Node + Antigravity CLI availability and authentication. When something is missing it prints the install one-liner or the login hint (run `agy` interactively once, then verify with `agy models`).

### `/agy:review`

Read-only review of local git state:

```text
/agy:review --wait
/agy:review --background --scope working-tree
/agy:review --base main
/agy:review --wait --model gemini-3.6-flash-high --effort high
```

Runs:

```bash
agy -p <prompt> --add-dir <workspace> [--add-dir <extra>...] --output-format stream-json --mode plan --sandbox --settings '{"permissions":{"deny":["write_file(*)","edit_file(*)"]}}' --print-timeout 30m
```

The working directory is the reviewed workspace (set at spawn time; `agy` has no `--cwd` flag). Optional: pass repeatable `--add-dir <dir>` for multi-repo context, and `--model` / `--effort` (`low`|`medium`|`high`|`xhigh`|`max`). If omitted, agy chooses defaults.

### `/agy:critique`

Same target selection as review, with a design/risk critique prompt and structured JSON output enforced through `--json-schema`:

```text
/agy:critique --wait
/agy:critique --base main challenge whether this was the right caching and retry design
/agy:critique --wait --model gemini-3.6-flash-high --effort high focus on failure modes
```

Runs:

```bash
agy -p <prompt> --add-dir <workspace> [--add-dir <extra>...] --output-format stream-json --json-schema <schema> --mode plan --sandbox --settings '{"permissions":{"deny":["write_file(*)","edit_file(*)"]}}' --print-timeout 30m
```

Optional: same `--add-dir`, `--model`, and `--effort` (`low`|`medium`|`high`|`xhigh`|`max`) flags as review.

### `/agy:delegate`

Delegate investigation or implementation to Antigravity via the `agy:agy-delegate` subagent:

```text
/agy:delegate investigate the flaky test in auth
/agy:delegate --resume apply the top fix
/agy:delegate --conversation <id> continue from our earlier findings
/agy:delegate --conversation <id> --cwd /path/to/other-repo apply the remaining patch
/agy:delegate --model gemini-3.6-flash-high --effort high fix the race
```

Write policy layering:

| Layer | Default |
| --- | --- |
| Bridge `run` CLI | **Read-only (best-effort)** (`--mode plan` + `--sandbox`) unless you pass `--write` |
| Delegate agent / skill | Adds `--write` by policy (write-capable delegate) unless the user asks for read-only |

- Direct `node …/agy-bridge.mjs run "…"` is therefore read-only (best-effort) unless `--write` is passed.
- `--write` maps to `agy --dangerously-skip-permissions`. `agy` cannot hard-enforce read-only per invocation: headless runs have no approver, and the mode/sandbox flags plus the bridge's READ-ONLY prompt preamble are best-effort, not a hard boundary. The bridge also runs post-run change detection and prints `Warning: this read-only run modified files:` if a read-only run touched the working tree anyway — it never reverts the change. agy's [permissions documentation](https://antigravity.google/docs/cli/permissions) describes `permissions.deny` rules such as `write_file(<path or *>)` in `~/.gemini/antigravity-cli/settings.json`, which would apply to all of a user's agy sessions. This project has not verified those deny rules against the real CLI — test a rule yourself before relying on it for a hard guarantee.
- `--resume` / `--resume-last` continues the last stored Antigravity conversation id in this repository via `agy --conversation <id>`.
- `--conversation <id>` (alias `-r <id>`) resumes any specific local Antigravity conversation id (including sessions started outside this repository); combine with `--cwd <dir>` to scope `--add-dir` to another workspace.
- Repeatable `--add-dir <dir>` mounts additional directories (companion repositories, shared specs, or external media folders) into the headless `agy` workspace.
- `--json-schema <json-or-file>` enforces schema-validated JSON output on arbitrary `run` delegations (e.g., structured OCR, video logging, or codebase audits).
- `--agent <name>`, `--remote-agent`, and `--project <id-or-name>` route `run` to custom or remote Antigravity agents when explicitly requested.
- Inspect quota usage, models, custom agents, and saved local conversations across all directories directly via the bridge:
  ```bash
  node plugins/agy/scripts/agy-bridge.mjs usage [--json]
  node plugins/agy/scripts/agy-bridge.mjs models [--query <text>] [--json]
  node plugins/agy/scripts/agy-bridge.mjs agents [--json]
  node plugins/agy/scripts/agy-bridge.mjs conversations [--query <text>] [--deep] [--limit <n>|--all] [--json]
  ```
- Prefer bridge `--background` for long work so runs record both `bridgePid` (Node worker) and `agentPid` (agy child).
- `/agy:stop` terminates **both** process trees when present (agent then bridge/worker).
- If you do not pass `--model` or `--effort`, agy chooses its own defaults.

#### Multimodal via delegate

`/agy:delegate` is write-capable by default, so no extra flag is needed to read or generate media files — just reference the file path (or ask for an image to be generated) in the task text:

```text
/agy:delegate describe what is shown in ./screenshots/dashboard.png
/agy:delegate summarize the contents of ./docs/spec.pdf
/agy:delegate transcribe the audio in ./recordings/call.wav
/agy:delegate describe what happens in ./clips/demo.mp4
/agy:delegate generate_image a flat-style icon of a green checkmark and save it to ./assets/check.png
```

Verified on Windows with the default Gemini model: reading a PNG image, OCR of an image-only PDF, transcribing a WAV file, per-second description of a 3-second MP4, and image generation via `generate_image`. Audio and video understanding require the default Gemini model — leave `--model` unset for these tasks; other models either cannot read audio at all or fall back to writing a script instead of answering directly. Large files and longer videos were not tested.

### `/agy:media`

Dedicated Claude Code multimodal skill (matching `$agy-media` in Codex) for audio transcription, video understanding, scanned PDF OCR, screenshot inspection, and image generation (`generate_image`). Leaves `--model` unset so `agy` uses its default Gemini multimodal model, runs read-only by default, and adds `--write` for image generation:

```text
/agy:media --add-dir ./recordings "Transcribe ./recordings/call.wav with timestamps"
/agy:media --add-dir ./docs --json-schema ./invoice.schema.json "Extract line items from ./docs/scan.pdf"
/agy:media --write "Use generate_image to create a flat checkmark icon at ./assets/check.png"
```

### `/agy:import`

Transfer the current conversation or context from Claude Code, Codex, Grok Build, Cursor, a workspace file, or inline/stdin text into a new read-only Antigravity conversation — and optionally auto-open `agy`:

```bash
# Inside Claude Code
/agy:import
/agy:import --include-tools --open new-window
/agy:import --open after-exit

# From Codex, Grok Build, Cursor, or plain shell
agy-bridge import --from codex --open new-window
agy-bridge import --from codex --include-tools --open new-window
agy-bridge import --from grok --open after-exit
agy-bridge import --from cursor --context "Debugging checkout retry lock ordering in src/retry.ts" --open new-window
agy-bridge import --from file --source ./handoff.md --open current
```

- **Compact by default, `--include-tools` opt-in:** by default, the transferred digest keeps user/assistant text plus compact `[tool: <name>]` markers to stay lean and avoid dumping large tool payloads. Pass `--include-tools` when you also want compact tool call arguments and bounded tool outputs (`[tool: <name> input=...]`, `[tool_result: ...]`) included in the handoff.
- **No `ENAMETOOLONG` on large transcripts:** prompts over 8 KB are streamed automatically via `agy --input-format stream-json --output-format stream-json` on stdin, avoiding Windows' 32 KB `CreateProcessW` limit.
- **`--open` modes:**
  - `none` (default): prints the conversation ID and `agy --conversation <id>`.
  - `new-window` (`new`, `window`, `terminal`): opens a new terminal window immediately running `agy --conversation <id>` in the target repo.
  - `after-exit` (`on-exit`, `handoff`): spawns a lightweight watcher that tracks the real host agent process (`claude`, `codex`, `grok`, etc.) and opens `agy --conversation <id>` in a terminal window the moment it exits. Under Codex 0.174+, where tool commands run from a resident app-server instead of the TUI, it waits for the Codex session's thread lock instead, so agy opens about a minute after you quit Codex.
  - `current` (`here`, `same-terminal`): launches `agy --conversation <id>` directly in the current terminal when invoked from an interactive TTY; inside an agent session on Windows (Claude Code or Codex CLI launched from PowerShell, with `agy` on `PATH`), force-closes that agent session after a short delay (`taskkill /F`) and types `agy --conversation <id>` into its PowerShell so the same terminal continues in `agy` — only when the session is identified for certain (for Codex: the conversation came from the CLI and exactly one Codex CLI session is open); otherwise copies `agy --conversation <id>` to the clipboard and explains why.

### `/agy:runs`

List active and recent plugin-owned runs:

```text
/agy:runs
/agy:runs <run-id> --wait
```

The conversation id and live tool/step progress stream in real time via `--output-format stream-json`, so active background runs display their conversation id and current phase as soon as `agy` emits its `init` event.

### `/agy:show`

Show stored output for a finished run:

```text
/agy:show
/agy:show <run-id>
```

### `/agy:stop`

Stop an active run by terminating tracked process trees:

```text
/agy:stop
/agy:stop <run-id>
```

Kills every distinct pid among `agentPid` (detached agy child) and `bridgePid` / legacy `companionPid` / legacy `pid` (bridge or run-worker). Terminal status is claimed under a locked CAS so a finishing worker cannot overwrite `cancelled` with `completed`.

## Environment

| Variable | Purpose |
| --- | --- |
| `AGY_BINARY` | Optional override for the `agy` executable |
| `AGY_BRIDGE_SCRIPT` | Optional absolute path override to `agy-bridge.mjs` for standalone skill installs in non-plugin harnesses |
| `AGY_HOME` | Optional override for Antigravity CLI home directory used by `conversations --deep` (defaults to `~/.gemini/antigravity-cli`) |
| `AGY_PRINT_TIMEOUT` | Go duration passed as `--print-timeout` (default `30m`; e.g. `45m`, `1h`) |
| `AGY_CC_SESSION_ID` | Claude session id (set by SessionStart hook) |
| `AGY_CC_TRANSCRIPT_PATH` | Claude transcript path (set by SessionStart hook) |
| `CLAUDE_PLUGIN_ROOT` | Plugin install root (Claude Code host) |
| `CLAUDE_PLUGIN_DATA` | Plugin data root (Claude Code host); state lives under `.../state` |
| `AGY_PLUGIN_DATA` | Optional host-neutral plugin data root fallback (useful for Codex or direct CLI runs) when `CLAUDE_PLUGIN_DATA` is unset |
| `CLAUDE_ENV_FILE` | Host env file for session hooks |
| `CLAUDE_PROJECT_DIR` | Project directory from the host |
| `CLAUDE_CONFIG_DIR` | Honored when locating Claude transcripts (defaults to `~/.claude`) |

State fallback when both `CLAUDE_PLUGIN_DATA` and `AGY_PLUGIN_DATA` are unset: `$TMPDIR/agy-cc-runs` (Node's `os.tmpdir()`, so `%TEMP%` on Windows).

## Notes

- **Windows `--sandbox`:** `--sandbox` is accepted by `agy` on Windows as a no-op. On `agy 1.5+`, read-only runs enforce ephemeral `--settings` deny rules (`write_file(*)`, `edit_file(*)`) at the harness layer without modifying global settings; older `agy` builds automatically fall back to `--mode plan --sandbox`, the READ-ONLY preamble, and post-run change detection.
- **Leading `/` in task prompts:** Task text beginning with `/` (for example in `/agy:delegate` or `agy-bridge run`) may be interpreted by `agy` as a slash command rather than literal text. Avoid starting task text with `/` if you want it treated literally.

## Terms, Safety & Disclosures

- **Unofficial project & trademarks:** This repository is an independent, community-maintained open-source project. It is **not** affiliated with, endorsed by, or sponsored by Google (Antigravity / Gemini), Anthropic (Claude Code), or OpenAI (Codex). All product names and trademarks belong to their respective owners.
- **Google Antigravity Terms compliance:** Your use of `agy` through this bridge is governed by the [Google Antigravity Terms of Service](https://antigravity.google/terms/) and your own account quotas and rate limits.
  - This bridge only invokes the **unmodified official `agy` CLI** locally via documented flags (`-p`, `--output-format`, `--add-dir`, `--mode`, `--settings`, `--conversation`, `models`, `usage`, `agents`, `conversations list`).
  - It **never** reads OS keyrings, extracts or forwards OAuth tokens, modifies the `agy` runtime, or exposes a model-proxy API.
  - This tool is for individual local use with your own authenticated session only. Do **not** use or adapt it to share, pool, or resell individual subscription entitlements or to proxy model inference for third-party services.
- **Autonomous execution & user responsibility:** Under the Antigravity Terms, you are solely responsible for actions taken by autonomous AI agents on your machine.
  - `--write` (and `/agy:delegate` by default) passes `--dangerously-skip-permissions` to `agy`, auto-approving file edits and shell commands without interactive prompts. Run write-capable delegations only in repositories backed by version control (Git) and review `git diff` afterward.
  - Read-only runs (`review`, `critique`, `import`, and `run` without `--write`) apply ephemeral `--settings` file-write deny rules on `agy 1.5+` plus post-run working-tree change detection, but cannot guarantee prevention of every possible external side effect (such as network calls or commands outside file-write tools).
- **Data sent to Antigravity & local history disclosure:**
  - Invoking this bridge shares local repository context with your local `agy` CLI (which transmits context to Antigravity services according to your Antigravity settings): the workspace directory and any `--add-dir` directories, git diffs and small untracked text files, visible Claude conversation digests (`/agy:import`), and referenced multimodal media files. Avoid running against confidential or regulated repositories unless permitted by your organization's policies.
  - `conversations` (and especially `conversations --deep`) reads saved local conversation titles and `transcript.jsonl` snippets under `AGY_HOME` (`~/.gemini/antigravity-cli`) and returns matches to the calling agent. Be mindful if past local conversations contain secrets, tokens, or sensitive prompts.
- **No warranty:** Provided "AS IS" under the Apache-2.0 License without warranty of any kind. Maintainers are not liable for data loss, unintended file edits, quota consumption, account enforcement actions, or upstream CLI changes.

## Development

```bash
npm run validate              # validate manifests, paths, version sync, and JS syntax
npm test                      # run full test suite
npm test -- codex             # run matching test file(s)
npm run check-version         # check package.json, Claude, and Codex manifests stay in sync
node plugins/agy/scripts/agy-bridge.mjs --help
node plugins/agy/scripts/agy-bridge.mjs --version
```

Tests use Node's built-in test runner and a fake `agy` binary on `PATH`. Runtime code uses Node stdlib only.

Version: `0.3.0`.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
