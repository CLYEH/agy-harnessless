function severityRank(severity) {
  switch (severity) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd =
    Number.isInteger(source.line_end) && source.line_end > 0 && (!lineStart || source.line_end >= lineStart)
      ? source.line_end
      : lineStart;

  return {
    severity: typeof source.severity === "string" && source.severity.trim() ? source.severity.trim() : "low",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : `Finding ${index + 1}`,
    body: typeof source.body === "string" && source.body.trim() ? source.body.trim() : "No details provided.",
    file: typeof source.file === "string" && source.file.trim() ? source.file.trim() : "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: typeof source.recommendation === "string" ? source.recommendation.trim() : ""
  };
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: data.next_steps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function isStructuredReviewStoredResult(storedJob) {
  const result = storedJob?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(result, "result") ||
    Object.prototype.hasOwnProperty.call(result, "parseError")
  );
}

function formatJobLine(job) {
  const parts = [job.id, `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(job.title);
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function formatAgyResumeCommand(job) {
  if (!job?.threadId) {
    return null;
  }
  return `agy --conversation ${job.threadId}`;
}

// agy assigns the conversation id inside the run and only reports it in the
// final JSON envelope, so an active run legitimately has no threadId yet.
function formatConversationCell(job) {
  if (job?.threadId) {
    return job.threadId;
  }
  return job?.status === "queued" || job?.status === "running" ? "pending" : "";
}

function appendActiveJobsTable(lines, jobs) {
  lines.push("Active runs:");
  lines.push("| Run | Kind | Status | Phase | Elapsed | Conversation | Summary | Actions |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/agy:runs ${job.id}`];
    if (job.status === "queued" || job.status === "running") {
      actions.push(`/agy:stop ${job.id}`);
    }
    lines.push(
      `| ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.phase ?? "")} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(formatConversationCell(job))} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  Summary: ${job.summary}`);
  }
  if (job.phase) {
    lines.push(`  Phase: ${job.phase}`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  Elapsed: ${job.elapsed}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  Duration: ${job.duration}`);
  }
  if (job.threadId) {
    lines.push(`  Antigravity conversation ID: ${job.threadId}`);
  }
  const resumeCommand = formatAgyResumeCommand(job);
  if (resumeCommand) {
    lines.push(`  Resume in Antigravity: ${resumeCommand}`);
  }
  if (job.logFile && options.showLog) {
    lines.push(`  Log: ${job.logFile}`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showCancelHint) {
    lines.push(`  Stop: /agy:stop ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  Show: /agy:show ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && job.jobClass === "task" && job.write && options.showReviewHint) {
    lines.push("  Review changes: /agy:review --wait");
    lines.push("  Stricter pass: /agy:critique --wait");
  }
  if (job.progressPreview?.length) {
    lines.push("  Progress:");
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}

function appendReasoningSection(lines, reasoningSummary) {
  if (!Array.isArray(reasoningSummary) || reasoningSummary.length === 0) {
    return;
  }

  lines.push("", "Reasoning:");
  for (const section of reasoningSummary) {
    lines.push(`- ${section}`);
  }
}

export function renderSetupReport(report) {
  const lines = [
    "# Antigravity Check",
    "",
    `Status: ${report.ready ? "ready" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${report.node.detail}`,
    `- agy: ${report.agy.detail}`,
    `- auth: ${report.auth.detail}`,
    `- session runtime: ${report.sessionRuntime.label}`,
    ""
  ];

  if (report.actionsTaken?.length > 0) {
    lines.push("Actions taken:");
    for (const action of report.actionsTaken) {
      lines.push(`- ${action}`);
    }
    lines.push("");
  }

  if (report.nextSteps?.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed) {
    const lines = [
      `# Antigravity ${meta.reviewLabel}`,
      "",
      "Antigravity did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      `# Antigravity ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      "Antigravity returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
    }

    appendReasoningSection(lines, meta.reasoningSummary ?? parsedResult.reasoningSummary);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Antigravity ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${data.verdict}`,
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push("No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${finding.severity}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderNativeReviewResult(result, meta) {
  const stdout = String(result.stdout ?? "").trim();
  const stderr = String(result.stderr ?? "").trim();
  const lines = [
    `# Antigravity ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    ""
  ];

  if (stdout) {
    lines.push(stdout);
  } else if (result.status === 0) {
    lines.push("Antigravity review completed without any stdout output.");
  } else {
    lines.push("Antigravity review failed.");
  }

  if (stderr) {
    lines.push("", "stderr:", "", "```text", stderr, "```");
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderTaskResult(parsedResult, meta) {
  const rawOutput = typeof parsedResult?.rawOutput === "string" ? parsedResult.rawOutput.trim() : "";
  const failureMessage = String(parsedResult?.failureMessage ?? "").trim();

  // The failure comes first and the model's own output stays beneath it: a run that failed
  // resume verification still carries the answer of the NEW conversation, and printing that
  // alone would tell the user "resumed" while every bit of prior context is gone.
  const sections = [failureMessage, rawOutput].filter(Boolean);
  if (sections.length === 0) {
    return "Antigravity did not return a final message.\n";
  }
  return `${sections.join("\n\n")}\n`;
}

export function renderStatusReport(report) {
  const lines = [
    "# Antigravity Runs",
    "",
    `Session runtime: ${report.sessionRuntime.label}`,
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push("Live details:");
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push("Latest finished:");
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed"
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push("Recent runs:");
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed"
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push("No runs recorded yet.", "");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job) {
  const lines = ["# Antigravity Run Status", ""];
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showCancelHint: true,
    showResultHint: true,
    showReviewHint: true
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

export function formatUnexpectedChangesWarning(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) {
    return "";
  }
  return [
    "Warning: this read-only run modified files:",
    // Detection compares the whole working tree, so a concurrent editor, watcher or second
    // delegate lands in this list too. Point the user at the diff instead of at a verdict.
    "Something else may have written them during the run; check git diff before trusting the result.",
    ...changedPaths.map((changedPath) => `- ${changedPath}`),
    "",
    ""
  ].join("\n");
}

function appendConversationFooter(output, threadId, resumeCommand) {
  const normalized = output.endsWith("\n") ? output : `${output}\n`;
  if (!threadId) {
    return normalized;
  }
  return `${normalized}\nAntigravity conversation ID: ${threadId}\nResume in Antigravity: ${resumeCommand}\n`;
}

export function renderStoredJobResult(job, storedJob) {
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  const resumeCommand = threadId ? `agy --conversation ${threadId}` : null;
  const unexpectedChanges = storedJob?.unexpectedChanges ?? job?.unexpectedChanges ?? null;
  const hasUnexpectedChanges = Array.isArray(unexpectedChanges) && unexpectedChanges.length > 0;
  const preferRendered =
    Boolean(storedJob?.rendered) &&
    (isStructuredReviewStoredResult(storedJob) || hasUnexpectedChanges || job.status === "failed");

  if (preferRendered) {
    return appendConversationFooter(storedJob.rendered, threadId, resumeCommand);
  }

  const rawOutput =
    (typeof storedJob?.result?.rawOutput === "string" && storedJob.result.rawOutput) ||
    (typeof storedJob?.result?.agy?.stdout === "string" && storedJob.result.agy.stdout) ||
    "";
  if (rawOutput) {
    const warning = hasUnexpectedChanges ? formatUnexpectedChangesWarning(unexpectedChanges) : "";
    return appendConversationFooter(`${warning}${rawOutput}`, threadId, resumeCommand);
  }

  if (storedJob?.rendered) {
    return appendConversationFooter(storedJob.rendered, threadId, resumeCommand);
  }

  const lines = [
    `# ${job.title ?? "Antigravity Result"}`,
    "",
    `Run: ${job.id}`,
    `Status: ${job.status}`
  ];

  if (threadId) {
    lines.push(`Antigravity conversation ID: ${threadId}`);
    lines.push(`Resume in Antigravity: ${resumeCommand}`);
  }

  if (job.summary) {
    lines.push(`Summary: ${job.summary}`);
  }

  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", "No captured result payload was stored for this job.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderCancelReport(job) {
  const delivered = job.cancelKill?.delivered ?? job.killDelivered;
  const lines = [
    "# Antigravity Stop",
    "",
    delivered === false
      ? `Stop requested for ${job.id}, but process kill was not confirmed.`
      : `Stopped ${job.id}.`,
    ""
  ];

  if (job.title) {
    lines.push(`- Title: ${job.title}`);
  }
  if (job.summary) {
    lines.push(`- Summary: ${job.summary}`);
  }
  if (delivered === false) {
    lines.push("- Kill delivered: false (process may still be running).");
  }
  lines.push("- Check `/agy:runs` for the updated queue.");

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderModelsReport(report) {
  const lines = ["# Antigravity Models", ""];
  if (report.query) {
    lines.push(`Filter: \`${report.query}\` (${report.matched} of ${report.total} models)`);
  } else {
    lines.push(`Available models: ${report.total}`);
  }
  lines.push("");

  if (!report.models || report.models.length === 0) {
    lines.push("No matching models found.");
    return `${lines.join("\n").trimEnd()}\n`;
  }

  lines.push("| Model Slug | Display Name |");
  lines.push("| --- | --- |");
  for (const model of report.models) {
    lines.push(`| \`${escapeMarkdownCell(model.id)}\` | ${escapeMarkdownCell(model.name)} |`);
  }
  lines.push("", "Pass `--model <slug>` to `review`, `critique`, `run`, or `import`.");
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderConversationsReport(report) {
  const lines = ["# Antigravity Conversations", ""];
  const summaryParts = [`Total saved: ${report.total}`];
  if (report.query) {
    summaryParts.push(`Query: \`${report.query}\`${report.deep ? " (title + transcript)" : " (title + ID)"}`);
    summaryParts.push(`Matched: ${report.matched}`);
  }
  if (report.status) {
    summaryParts.push(`Status: ${report.status}`);
  }
  if (report.shown < report.matched) {
    summaryParts.push(`Showing: ${report.shown} (pass \`--all\` or \`--limit 0\` for all)`);
  }
  lines.push(summaryParts.join(" | "), "");

  if (!report.conversations || report.conversations.length === 0) {
    lines.push("No matching local Antigravity conversations found.");
    if (report.query && !report.deep) {
      lines.push("", "Tip: retry with `--deep` to also search conversation transcript contents.");
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  const hasSnippets = report.conversations.some((item) => item.snippet);
  if (hasSnippets) {
    lines.push("| ID | Modified | Status | Size | Title | Match |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const item of report.conversations) {
      const matchText = item.snippet ? `[${item.matchSource}] ${item.snippet}` : (item.matchSource ?? "");
      lines.push(
        `| \`${escapeMarkdownCell(item.id)}\` | ${escapeMarkdownCell(item.modified)} | ${escapeMarkdownCell(item.status)} | ${escapeMarkdownCell(item.size)} | ${escapeMarkdownCell(item.title)} | ${escapeMarkdownCell(matchText)} |`
      );
    }
  } else {
    lines.push("| ID | Modified | Status | Size | Title |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const item of report.conversations) {
      lines.push(
        `| \`${escapeMarkdownCell(item.id)}\` | ${escapeMarkdownCell(item.modified)} | ${escapeMarkdownCell(item.status)} | ${escapeMarkdownCell(item.size)} | ${escapeMarkdownCell(item.title)} |`
      );
    }
  }

  lines.push(
    "",
    "Resume via bridge: `node scripts/agy-bridge.mjs run --conversation <id> [--cwd <repo>] [--write] \"<prompt>\"`",
    "Resume interactively: `agy --conversation <id>`"
  );
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderUsageReport(report) {
  const lines = ["# Antigravity Quota Usage", ""];
  if (!report.groups || report.groups.length === 0) {
    lines.push("No quota usage buckets reported.");
    return `${lines.join("\n").trimEnd()}\n`;
  }

  lines.push("| Group | Window | Remaining | Resets At |");
  lines.push("| --- | --- | --- | --- |");
  for (const group of report.groups) {
    for (const bucket of group.buckets ?? []) {
      const remaining = bucket.remainingPercent == null ? "n/a" : `${bucket.remainingPercent}%`;
      const reset =
        bucket.resetTime && !String(bucket.resetTime).startsWith("1970-01-01")
          ? bucket.resetTime
          : "—";
      lines.push(
        `| ${escapeMarkdownCell(group.name)} | ${escapeMarkdownCell(bucket.name || bucket.window || "")} | ${escapeMarkdownCell(remaining)} | ${escapeMarkdownCell(reset)} |`
      );
    }
  }

  const groupNotes = report.groups.filter((group) => group.description);
  if (groupNotes.length > 0) {
    lines.push("");
    for (const group of groupNotes) {
      lines.push(`- **${group.name}**: ${group.description}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderAgentsReport(report) {
  const lines = ["# Antigravity Agents", ""];
  if (!report.agents || report.agents.length === 0) {
    lines.push("No custom Antigravity agents are currently defined.");
    return `${lines.join("\n").trimEnd()}\n`;
  }

  lines.push(`Available agents: ${report.total}`, "");
  lines.push("| Agent | Description |");
  lines.push("| --- | --- |");
  for (const agent of report.agents) {
    lines.push(`| \`${escapeMarkdownCell(agent.name)}\` | ${escapeMarkdownCell(agent.description || "")} |`);
  }
  lines.push("", "Pass `--agent <name>` to `run`.");
  return `${lines.join("\n").trimEnd()}\n`;
}
