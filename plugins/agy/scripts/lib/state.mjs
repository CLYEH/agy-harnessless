import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const AGY_PLUGIN_DATA_ENV = "AGY_PLUGIN_DATA";
const FALLBACK_STATE_ROOT_DIR = path.join(os.tmpdir(), "agy-cc-runs");
const STATE_FILE_NAME = "state.json";
const LOCK_FILE_NAME = "state.json.lock";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const LOCK_MAX_ATTEMPTS = 100;
const LOCK_RETRY_MS = 20;
const RENAME_MAX_ATTEMPTS = 5;
const RENAME_RETRY_MS = 20;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
/**
 * A lock older than this is broken even when its owner pid still looks alive. Far above any
 * real critical section (the longest is saveState pruning up to MAX_JOBS artifacts under a
 * virus scanner), so the age rule only ever fires for a lock nobody is holding.
 */
export const STALE_LOCK_MS = 60000;

function nowIso() {
  return new Date().toISOString();
}

function sleepMs(ms) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration <= 0) {
    return;
  }
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, duration);
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {},
    jobs: []
  };
}

function resolveBridgePidField(existing = {}, patch = {}) {
  if (patch.bridgePid !== undefined) {
    return patch.bridgePid;
  }
  if (patch.companionPid !== undefined) {
    return patch.companionPid;
  }
  return existing.bridgePid ?? existing.companionPid ?? null;
}

export function resolveStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = process.env[PLUGIN_DATA_ENV] || process.env[AGY_PLUGIN_DATA_ENV];
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
  return path.join(stateRoot, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  fs.writeFileSync(tempPath, content, "utf8");
  try {
    // Windows rename over an existing file can transiently throw EPERM/EBUSY when
    // an antivirus scanner or indexer inspects the target file; retry briefly.
    for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt += 1) {
      try {
        fs.renameSync(tempPath, filePath);
        return;
      } catch (error) {
        if (!RETRYABLE_RENAME_CODES.has(error?.code) || attempt === RENAME_MAX_ATTEMPTS - 1) {
          throw error;
        }
        sleepMs(RENAME_RETRY_MS * (attempt + 1));
      }
    }
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
    }
    throw error;
  }
}

function isPosixZombie(pid) {
  if (process.platform === "win32") {
    return false;
  }
  try {
    const result = spawnSync("ps", ["-p", String(pid), "-o", "stat="], {
      encoding: "utf8",
      windowsHide: true
    });
    if (result.error || result.status !== 0) {
      return false;
    }
    const stat = String(result.stdout ?? "").trim().toUpperCase();
    return Boolean(stat) && stat.includes("Z");
  } catch {
    return false;
  }
}

/** Liveness probe for the pid recorded in a lock file. EPERM/EACCES means alive; POSIX zombies are dead. */
function lockOwnerIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return !isPosixZombie(pid);
  } catch (error) {
    if (error?.code === "ESRCH") {
      return false;
    }
    return !isPosixZombie(pid);
  }
}

/**
 * A lock is stale when the process that took it is gone, or when it is older than
 * STALE_LOCK_MS. Lock contents that cannot be read or parsed (a crash between open and
 * write) fall back to the file mtime, so such a lock only ages out.
 */
function isLockStale(lockPath, now = Date.now()) {
  let record = null;
  try {
    record = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      // Already gone: nothing to wait for.
      return true;
    }
    record = null;
  }

  const pid = Number(record?.pid);
  if (Number.isInteger(pid) && pid > 0 && !lockOwnerIsAlive(pid)) {
    return true;
  }

  let createdAtMs = record?.createdAt ? Date.parse(record.createdAt) : Number.NaN;
  if (!Number.isFinite(createdAtMs)) {
    try {
      createdAtMs = fs.statSync(lockPath).mtimeMs;
    } catch (error) {
      return error?.code === "ENOENT";
    }
  }

  return Number.isFinite(createdAtMs) && now - createdAtMs > STALE_LOCK_MS;
}

/**
 * Break a stale lock atomically. Renaming it to a unique name picks a single winner: only the
 * process whose rename succeeds may retry immediately, and it is the renamed copy — never a
 * lock somebody has taken since — that gets unlinked. A plain unlink would let a second waiter
 * delete the lock a first waiter has just created, and both critical sections would then run.
 */
function breakStaleLock(lockPath) {
  const brokenPath = `${lockPath}.stale-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(lockPath, brokenPath);
  } catch {
    // ENOENT means someone else broke it first; anything else (a Windows sharing violation)
    // means the lock is still there. Either way we did not win, so fall back to waiting.
    return false;
  }
  // The rename can take a lock that another process created between our staleness check and
  // the rename (Phase 5b test-engineer reproduced this). Re-check the file we actually took;
  // a live lock is put back and we did not win.
  if (!isLockStale(brokenPath)) {
    try {
      fs.renameSync(brokenPath, lockPath);
    } catch {
    }
    return false;
  }
  try {
    fs.unlinkSync(brokenPath);
  } catch {
  }
  return true;
}

/**
 * Release the lock only while it is still ours: after a stale break the path can belong to
 * another process, and unlinking it would drop that process's mutual exclusion. Reading the
 * contents is best effort — the lock is the exclusive `wx` create, not the record — so an
 * unreadable lock is unlinked as upstream did.
 */
function releaseOwnLock(lockPath) {
  try {
    const record = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (Number(record?.pid) !== process.pid) {
      return;
    }
  } catch {
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
  }
}

export function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  const lockPath = path.join(resolveStateDir(cwd), LOCK_FILE_NAME);

  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (error) {
      if (error?.code === "EEXIST") {
        // Stale-lock recovery. `/agy:stop` kills the run-worker while it is recording its
        // terminal status under this lock; without recovery the leftover file makes every
        // later bridge command in this workspace fail with "Timed out acquiring state lock".
        // Only the process that wins the rename retries immediately; every path that made no
        // progress (a live lock, a lock someone else broke first, a lock that vanished under
        // us) sleeps, so contention cannot burn LOCK_MAX_ATTEMPTS in microseconds and fail
        // with a spurious timeout.
        if (isLockStale(lockPath) && breakStaleLock(lockPath)) {
          continue;
        }
        sleepMs(LOCK_RETRY_MS);
        continue;
      }
      if (process.platform === "win32" && (error?.code === "EPERM" || error?.code === "EACCES")) {
        // On Windows NTFS, opening a lock file with `wx` while another contender is
        // unlinking/renaming it can transiently fail with EPERM/EACCES (DELETE_PENDING)
        // instead of EEXIST. Sleep and retry as normal lock contention.
        sleepMs(LOCK_RETRY_MS);
        continue;
      }
      throw error;
    }

    try {
      // Owner identity for the staleness probe above. Best effort: the lock itself is the
      // exclusive `wx` create, not the contents.
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, createdAt: nowIso() }));
    } catch {
    }

    try {
      return fn();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
      }
      releaseOwnLock(lockPath);
    }
  }

  throw new Error(`Timed out acquiring state lock at ${lockPath}`);
}

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function isTerminalJobStatus(status) {
  return TERMINAL_STATUSES.has(status);
}

function readJobFileIfPresent(cwd, jobId) {
  const jobFile = resolveJobFile(cwd, jobId);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return readJobFile(jobFile);
}

function writeJobFileUnlocked(cwd, jobId, payload) {
  ensureStateDir(cwd);
  writeFileAtomic(resolveJobFile(cwd, jobId), `${JSON.stringify(payload, null, 2)}\n`);
}

function upsertJobInState(state, jobPatch) {
  const timestamp = nowIso();
  const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
  if (existingIndex === -1) {
    state.jobs.unshift({
      createdAt: timestamp,
      updatedAt: timestamp,
      ...jobPatch
    });
    return;
  }
  state.jobs[existingIndex] = {
    ...state.jobs[existingIndex],
    ...jobPatch,
    updatedAt: timestamp
  };
}

/** Claim terminal status for job file + index under one lock. cancelled wins. */
export function claimJobTerminal(cwd, jobId, nextStatus, patch = {}) {
  if (!isTerminalJobStatus(nextStatus)) {
    throw new Error(`claimJobTerminal requires a terminal status, got: ${nextStatus}`);
  }

  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    const existingFile = readJobFileIfPresent(cwd, jobId);
    const indexJob = state.jobs.find((job) => job.id === jobId) ?? null;
    const existing = existingFile ?? indexJob;

    if (!existing) {
      return { claimed: false, status: null, job: null, reason: "missing" };
    }

    const currentStatus = existing.status;
    if (isTerminalJobStatus(currentStatus)) {
      if (currentStatus === "cancelled" && nextStatus !== "cancelled") {
        return { claimed: false, status: "cancelled", job: existing, reason: "cancelled-wins" };
      }
      if (nextStatus === "cancelled" && currentStatus !== "cancelled") {
        return { claimed: false, status: currentStatus, job: existing, reason: "already-terminal" };
      }
      if (currentStatus === "cancelled" && nextStatus === "cancelled") {
        const merged = {
          ...existing,
          ...patch,
          id: jobId,
          status: "cancelled",
          phase: "cancelled",
          pid: null,
          agentPid: null,
          updatedAt: nowIso()
        };
        writeJobFileUnlocked(cwd, jobId, merged);
        upsertJobInState(state, {
          id: jobId,
          status: "cancelled",
          phase: "cancelled",
          summary: merged.summary ?? existing.summary,
          threadId: merged.threadId ?? existing.threadId ?? null,
          pid: null,
          agentPid: null,
          errorMessage: merged.errorMessage ?? existing.errorMessage
        });
        saveStateUnlocked(cwd, state);
        return { claimed: false, status: "cancelled", job: merged, reason: "cancelled-merge" };
      }
      return { claimed: false, status: currentStatus, job: existing, reason: "already-terminal" };
    }

    const completedAt = patch.completedAt ?? nowIso();
    const nextJob = {
      ...existing,
      ...patch,
      id: jobId,
      status: nextStatus,
      phase: patch.phase ?? (nextStatus === "completed" ? "done" : nextStatus),
      pid: patch.pid === undefined ? null : patch.pid,
      agentPid: patch.agentPid === undefined ? null : patch.agentPid,
      bridgePid: resolveBridgePidField(existing, patch),
      completedAt,
      updatedAt: nowIso()
    };
    if (nextStatus === "cancelled") {
      nextJob.cancelledAt = patch.cancelledAt ?? completedAt;
    }

    const resolvedThreadId =
      patch.threadId !== undefined ? patch.threadId : (existing.threadId ?? null);
    writeJobFileUnlocked(cwd, jobId, { ...nextJob, threadId: resolvedThreadId });
    upsertJobInState(state, {
      id: jobId,
      status: nextStatus,
      phase: nextJob.phase,
      summary: nextJob.summary ?? existing.summary,
      threadId: resolvedThreadId,
      turnId: nextJob.turnId ?? existing.turnId ?? null,
      pid: null,
      agentPid: null,
      bridgePid: nextJob.bridgePid ?? null,
      errorMessage: nextJob.errorMessage,
      // The index backs `runs`, the job file backs `show`; both must report the same
      // read-only run that touched the working tree. Null when there was nothing to report.
      unexpectedChanges: nextJob.unexpectedChanges ?? existing.unexpectedChanges ?? null,
      completedAt,
      logFile: nextJob.logFile ?? existing.logFile ?? null,
      sessionId: nextJob.sessionId ?? existing.sessionId,
      kind: nextJob.kind ?? existing.kind,
      kindLabel: nextJob.kindLabel ?? existing.kindLabel,
      title: nextJob.title ?? existing.title,
      jobClass: nextJob.jobClass ?? existing.jobClass,
      write: nextJob.write ?? existing.write
    });
    saveStateUnlocked(cwd, state);
    return { claimed: true, status: nextStatus, job: nextJob, reason: "claimed" };
  });
}

/** Patch non-terminal job under lock; no-op if missing/terminal. */
export function patchJobIfActive(cwd, jobId, patch = {}) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    const existingFile = readJobFileIfPresent(cwd, jobId);
    const indexJob = state.jobs.find((job) => job.id === jobId) ?? null;
    const existing = existingFile ?? indexJob;
    if (!existing) {
      return { patched: false, status: null, job: null, reason: "missing" };
    }
    if (isTerminalJobStatus(existing.status)) {
      return { patched: false, status: existing.status, job: existing, reason: "terminal" };
    }

    const bridgePid = resolveBridgePidField(existing, patch);
    const nextJob = {
      ...existing,
      ...patch,
      id: jobId,
      bridgePid,
      agentPid: patch.agentPid !== undefined ? patch.agentPid : (existing.agentPid ?? null),
      pid:
        patch.pid !== undefined
          ? patch.pid
          : (bridgePid ?? existing.pid ?? null),
      updatedAt: nowIso()
    };

    writeJobFileUnlocked(cwd, jobId, nextJob);
    upsertJobInState(state, {
      id: jobId,
      status: nextJob.status,
      phase: nextJob.phase,
      summary: nextJob.summary,
      threadId: nextJob.threadId,
      turnId: nextJob.turnId,
      pid: nextJob.pid,
      agentPid: nextJob.agentPid,
      bridgePid: nextJob.bridgePid,
      logFile: nextJob.logFile,
      errorMessage: nextJob.errorMessage
    });
    saveStateUnlocked(cwd, state);
    return { patched: true, status: nextJob.status, job: nextJob, reason: "patched" };
  });
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  let raw = "";
  try {
    raw = fs.readFileSync(stateFile, "utf8");
  } catch (error) {
    throw new Error(`Failed to read bridge state file ${stateFile}: ${error.message}`);
  }

  if (!raw.trim()) {
    return defaultState();
  }

  try {
    const parsed = JSON.parse(raw);
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch (error) {
    const quarantinePath = `${stateFile}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(stateFile, quarantinePath);
    } catch {
    }
    throw new Error(
      `Bridge state file is corrupt and was quarantined${quarantinePath ? ` to ${quarantinePath}` : ""}: ${error.message}`
    );
  }
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

function saveStateUnlocked(cwd, state) {
  const previousJobs = loadState(cwd).jobs;
  ensureStateDir(cwd);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  return nextState;
}

export function saveState(cwd, state) {
  return withStateLock(cwd, () => saveStateUnlocked(cwd, state));
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return saveStateUnlocked(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
