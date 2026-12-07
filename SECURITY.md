# Security Policy

## Scope & Security Model

`agy-harnessless` is a zero-dependency local bridge (`Node.js >= 18.18` stdlib only) that invokes the unmodified official Antigravity CLI (`agy`) binary directly with `shell: false`.

- **No network calls, telemetry, or proxies:** The bridge does not make outbound HTTP requests, run an HTTP broker/daemon, harvest OAuth tokens, or inspect or forward credentials. All authentication and model traffic is handled solely by the user's locally installed `agy` CLI.
- **Four-layer read-only protection:** Read-only commands (`review`, `critique`, `import`, and `run` without `--write`) pass an ephemeral `--settings '{"permissions":{"deny":["write_file(*)","edit_file(*)"]}}'` override on `agy 1.5+`, combined with `--mode plan --sandbox`, a read-only prompt preamble, and a pre/post `git status --porcelain` diff check.
- **Strict workspace & transcript boundaries:** Claude session transfer (`import`) only reads JSONL transcripts located inside the user's resolved Claude projects directory (`CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`).
- **Privacy:** Local run logs, state files, and prompt inputs remain strictly on the local filesystem (inside the system temp/state directory). No data is sent to `agy-harnessless` maintainers or third-party servers.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.2.x` (`main`) | Yes |

## Reporting a Vulnerability

Please do **not** open public GitHub issues for suspected security vulnerabilities.

Instead, report vulnerabilities via GitHub's private Security Advisories page:

- https://github.com/CLYEH/agy-harnessless/security/advisories/new

Include reproduction steps, affected OS / Node / `agy` versions, and impact. We aim to acknowledge reports within 72 hours.
