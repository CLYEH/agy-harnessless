---
name: media
description: Offload multimodal media tasks to Antigravity CLI (agy) and Gemini — transcribe audio (WAV/MP3/M4A), analyze video clips (MP4/MOV) with timestamps, OCR scanned or image-only PDFs, inspect screenshots/diagrams, extract structured JSON from media, or generate/edit images (generate_image). Use whenever the user needs audio, video, scanned PDF OCR, or image generation via agy, or invokes /agy:media.
argument-hint: '[--write] [--add-dir <dir>...] [--json-schema <json-or-file>] "<media request>"'
allowed-tools: Bash(node:*)
---

Offload multimodal audio, video, scanned PDF OCR, or image-generation tasks to the local Antigravity CLI (`agy`) via the bridge.

Raw arguments (if invoked via `/agy:media`):
`$ARGUMENTS`

Core rules:
- **Leave `--model` unset** for audio, video, scanned PDF OCR, and image generation — those rely on `agy`'s default Gemini model.
- **Read-only by default** (audio transcription, video understanding, PDF OCR, screenshot inspection): invoke `run --wait` without `--write`.
- **Image generation/editing** (`generate_image`): pass `--write` so `agy` can write the output image file.
- **External media paths:** if the target file sits outside the current repository, pass repeatable `--add-dir <parent-folder>` so headless `agy` can read it without copying files into the repo.
- **Structured extraction:** pass `--json-schema <json-or-file>` when the user wants structured JSON back from a document, receipt, or recording.

Examples:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" run --wait --add-dir ./recordings "Transcribe ./recordings/call.wav with timestamps"
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" run --wait --add-dir ./docs --json-schema ./invoice.schema.json "Extract line items from ./docs/scan.pdf"
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-bridge.mjs" run --wait --write "Use generate_image to create a flat checkmark icon at ./assets/check.png"
```

Return Antigravity's output verbatim, preserving timestamps, extracted JSON, file paths, and conversation ID.
