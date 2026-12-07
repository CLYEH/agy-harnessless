import test from "node:test";
import assert from "node:assert/strict";

import { renderReviewResult, renderStatusReport, renderStoredJobResult } from "../plugins/agy/scripts/lib/render.mjs";

test("renderReviewResult degrades gracefully when JSON is missing required review fields", () => {
  // Why: a half-shaped review must never be presented as a clean verdict. The reader has to see
  // which field is missing and the raw text, or a silent "approve" gets trusted.
  const output = renderReviewResult(
    {
      parsed: {
        verdict: "approve",
        summary: "Looks fine."
      },
      rawOutput: JSON.stringify({
        verdict: "approve",
        summary: "Looks fine."
      }),
      parseError: null
    },
    {
      reviewLabel: "Critique",
      targetLabel: "working tree diff"
    }
  );

  assert.match(output, /returned JSON with an unexpected review shape\./);
  assert.match(output, /Missing array `findings`\./);
  assert.match(output, /Raw final message:/);
});

test("renderStoredJobResult prefers rendered output for structured review jobs", () => {
  // Why: `show` must print the human-readable review, not the raw JSON blob, and must hand back
  // a resume command that actually continues the same agy conversation.
  const output = renderStoredJobResult(
    {
      id: "review-123",
      status: "completed",
      title: "Antigravity Critique",
      jobClass: "review",
      threadId: "thr_123"
    },
    {
      threadId: "thr_123",
      rendered: "# Antigravity Critique\n\nTarget: working tree diff\nVerdict: needs-attention\n",
      result: {
        result: {
          verdict: "needs-attention",
          summary: "One issue.",
          findings: [],
          next_steps: []
        },
        rawOutput:
          '{"verdict":"needs-attention","summary":"One issue.","findings":[],"next_steps":[]}'
      }
    }
  );

  assert.match(output, /^# Antigravity Critique/);
  assert.doesNotMatch(output, /^\{/);
  assert.match(output, /thr_123/);
  assert.match(output, /agy --conversation thr_123/);
});

test("renderStoredJobResult omits the resume hint when the conversation id is null", () => {
  // Why: agy assigns the conversation id only after the run finishes, so threadId is null for
  // failed and in-flight runs. Printing `agy --conversation null` would send the user into a
  // brand-new conversation (an unknown id does not error, it silently starts a new thread).
  const output = renderStoredJobResult(
    {
      id: "run-1",
      status: "failed",
      title: "Antigravity Delegate",
      jobClass: "task",
      threadId: null
    },
    {
      threadId: null,
      result: { rawOutput: "Handled the requested task.\n" }
    }
  );

  assert.match(output, /Handled the requested task\./);
  assert.doesNotMatch(output, /--conversation/);
  assert.doesNotMatch(output, /null|undefined/);
});

test("renderStatusReport renders an active run whose conversation id is not known yet", () => {
  // Why: while a run is active agy has not returned a conversation_id. The runs table must show
  // that as pending/blank and must not offer a resume command built from a null id.
  const output = renderStatusReport({
    sessionRuntime: { label: "Plugin-owned runs" },
    running: [
      {
        id: "run-active",
        kindLabel: "delegate",
        status: "running",
        phase: "running",
        elapsed: "12s",
        threadId: null,
        summary: "in flight"
      }
    ],
    latestFinished: null,
    recent: []
  });

  assert.match(output, /run-active/);
  assert.doesNotMatch(output, /agy --conversation/);
  assert.doesNotMatch(output, /\bnull\b|\bundefined\b/);
});

test("renderStoredJobResult preserves read-only modification warnings for non-structured runs", () => {
  const fromRendered = renderStoredJobResult(
    {
      id: "run-rogue-1",
      status: "completed",
      title: "Antigravity Delegate",
      jobClass: "task",
      threadId: "thr_rogue",
      unexpectedChanges: ["rogue.txt"]
    },
    {
      threadId: "thr_rogue",
      unexpectedChanges: ["rogue.txt"],
      rendered:
        "Warning: this read-only run modified files:\nSomething else may have written them during the run; check git diff before trusting the result.\n- rogue.txt\n\nHandled the requested task.\n",
      result: { rawOutput: "Handled the requested task." }
    }
  );
  assert.match(fromRendered, /Warning: this read-only run modified files:/);
  assert.match(fromRendered, /- rogue\.txt/);
  assert.match(fromRendered, /Handled the requested task\./);
  assert.match(fromRendered, /agy --conversation thr_rogue/);

  // Even if storedJob.rendered is absent, unexpectedChanges must still synthesize the warning.
  const fromRawFallback = renderStoredJobResult(
    {
      id: "run-rogue-2",
      status: "completed",
      title: "Antigravity Delegate",
      jobClass: "task",
      threadId: null,
      unexpectedChanges: ["secret.txt"]
    },
    {
      threadId: null,
      unexpectedChanges: ["secret.txt"],
      result: { rawOutput: "Handled the requested task." }
    }
  );
  assert.match(fromRawFallback, /Warning: this read-only run modified files:/);
  assert.match(fromRawFallback, /- secret\.txt/);
});

test("renderStoredJobResult preserves failure diagnostics from rendered output on failed runs", () => {
  const output = renderStoredJobResult(
    {
      id: "run-failed-resume",
      status: "failed",
      title: "Antigravity Resume",
      jobClass: "task",
      threadId: null
    },
    {
      threadId: null,
      rendered: "Conversation old-id was not found; agy started new-id instead.\n\nHandled the requested task.\n",
      result: { rawOutput: "Handled the requested task." }
    }
  );
  assert.match(output, /Conversation old-id was not found/);
  assert.match(output, /Handled the requested task\./);
});
