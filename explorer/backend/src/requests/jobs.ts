import type { ProofDirection } from "@zk-bridge/shared";
import type { Storage } from "../storage.ts";
import { UP_TO_DATE_REASON } from "../steps/store.ts";

/** The life of a job. `queued` and `proving` are the active states: at most one job per direction is active. */
export type JobStatus = "queued" | "proving" | "published" | "on-chain" | "failed";

/** The states in which a job still works. */
export const ACTIVE_STATUSES = ["queued", "proving"] as const satisfies readonly JobStatus[];

/** One proving job. Times are milliseconds since 1970. Slots are decimal text, because a slot is a 64 bit number. */
export type Job = {
  readonly id: string;
  readonly direction: ProofDirection;
  readonly status: JobStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startSlot: string | null;
  readonly newSlot: string | null;
  readonly error: string | null;
};

/** Why a request was made. `finality` is the backend's own: the watcher saw the finality that makes a proof due. */
export type RequestReason = "message" | "keep-alive" | "user" | "finality";

/** One stored request. */
export type StoredRequest = {
  readonly id: string;
  readonly jobId: string;
  readonly pair: string;
  readonly direction: ProofDirection;
  readonly reason: RequestReason;
  readonly messageId: string | null;
  readonly createdAt: number;
};

type JobRow = {
  planned_start_slot?: string | null;
  planned_new_slot?: string | null;
  id: string;
  direction: ProofDirection;
  status: JobStatus;
  created_at: number;
  updated_at: number;
  start_slot: string | null;
  new_slot: string | null;
  error: string | null;
};

type RequestRow = {
  id: string;
  job_id: string;
  pair: string;
  direction: ProofDirection;
  reason: RequestReason;
  message_id: string | null;
  created_at: number;
};

const ACTIVE_LIST = ACTIVE_STATUSES.map((status) => `'${status}'`).join(", ");

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    direction: row.direction,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startSlot: row.start_slot,
    newSlot: row.new_slot,
    error: row.error,
  };
}

/** The job with this identifier, or null. */
export function getJob(storage: Storage, id: string): Job | null {
  const row = storage.database.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
  return row === undefined ? null : toJob(row);
}

/** The queued or proving job of a direction, or null. */
export function findActiveJob(storage: Storage, direction: ProofDirection): Job | null {
  const row = storage.database.prepare(`SELECT * FROM jobs WHERE direction = ? AND status IN (${ACTIVE_LIST})`).get(direction) as JobRow | undefined;
  return row === undefined ? null : toJob(row);
}

/** The newest job of a direction, or null. */
export function findLatestJob(storage: Storage, direction: ProofDirection): Job | null {
  const row = storage.database.prepare("SELECT * FROM jobs WHERE direction = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(direction) as JobRow | undefined;
  return row === undefined ? null : toJob(row);
}

/**
 * Whether the newest finished job of a direction failed. Queued and proving jobs are not finished and are skipped. False
 * when the direction has no finished job.
 */
export function latestFinishedJobFailed(storage: Storage, direction: ProofDirection): boolean {
  const row = storage.database
    .prepare(`SELECT status FROM jobs WHERE direction = ? AND status NOT IN (${ACTIVE_LIST}) ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(direction) as { status: JobStatus } | undefined;
  return row?.status === "failed";
}

/**
 * When the newest proof job of a direction started (milliseconds since 1970), whatever asked for it: a message, a
 * handoff, a keep-alive, a user. A job that failed, or that found the chain up to date and ended on chain without a
 * proof, made no proof and is left out. Null when the direction has none. The watcher's minimum interval counts from it.
 */
export function lastProofStartedAt(storage: Storage, direction: ProofDirection): number | null {
  const row = storage.database
    .prepare("SELECT max(created_at) AS latest FROM jobs WHERE direction = ? AND status <> 'failed' AND NOT (status = 'on-chain' AND new_slot IS NULL)")
    .get(direction) as { latest: number | null };
  return row.latest;
}

/**
 * The jobs of a direction made after `since` that may have paid for a proof, and the time of the oldest. A job that
 * found the chain up to date ended on chain without a proof and is left out.
 */
export function recentCostlyJobs(storage: Storage, direction: ProofDirection, since: number): { count: number; oldest: number | null } {
  const row = storage.database
    .prepare("SELECT count(*) AS total, min(created_at) AS oldest FROM jobs WHERE direction = ? AND created_at > ? AND NOT (status = 'on-chain' AND new_slot IS NULL)")
    .get(direction, since) as { total: number; oldest: number | null };
  return { count: row.total, oldest: row.oldest };
}

/**
 * The newest finalized slot a job of the direction proves to, or null for none: the slot the prover reported, else the
 * one planned for it. A failed job is left out (it proved nothing; the retry wait after a failure applies instead).
 * A new job must be for a newer finality: one job per finality and direction.
 */
export function lastJobTargetSlot(storage: Storage, direction: ProofDirection): number | null {
  const row = storage.database
    .prepare("SELECT max(max(coalesce(CAST(new_slot AS INTEGER), -1), coalesce(CAST(planned_new_slot AS INTEGER), -1))) AS slot FROM jobs WHERE direction = ? AND status <> 'failed'")
    .get(direction) as { slot: number | null };
  return row.slot === null || row.slot < 0 ? null : row.slot;
}

/**
 * The worker seconds of each job of the direction whose proof came back (or that failed) after `since`: the request on the worker
 * (`worker_total_ms`, else `remote_ms`, else from the job's start to its proof) and, for a job that met a cold worker,
 * its wait for the worker. A job that failed without a timing row (the prover errored, or ran past its limit) is
 * charged from its creation to its failure: the jobs table keeps no later start (a status change overwrites
 * `updated_at`, and no other column records when the job went to the prover), so the queue wait is counted too, which
 * errs on the side of the budget. A fork registry's light client update that failed (a `step_jobs` row with its
 * direction, run by the step service under the same budget) is charged from its start, which is taken just before the
 * prover is called, to its failure; one that found the chain up to date ran no GPU and is left out. They price the GPU budget.
 */
export function recentJobSeconds(storage: Storage, direction: ProofDirection, since: number): Array<{ provedAt: number; seconds: number }> {
  type Row = { proved_at: number; started_at: number | null; worker_total_ms: number | null; remote_ms: number | null; wait_worker_ms: number | null; not_ready_count: number | null };
  const rows = storage.database
    .prepare("SELECT proved_at, started_at, worker_total_ms, remote_ms, wait_worker_ms, not_ready_count FROM job_timings WHERE direction = ? AND proved_at > ?")
    .all(direction, since) as Row[];
  const failed = storage.database
    .prepare("SELECT updated_at, created_at FROM jobs WHERE direction = ? AND status = 'failed' AND updated_at > ? AND id NOT IN (SELECT job_id FROM job_timings)")
    .all(direction, since) as Array<{ updated_at: number; created_at: number }>;
  const failedSteps = storage.database
    .prepare(
      `SELECT updated_at, started_at FROM step_jobs WHERE direction = ? AND status = 'failed' AND updated_at > ? AND error IS NOT ?
         AND NOT EXISTS (SELECT 1 FROM job_timings WHERE job_id = 'registry-' || substr(step_jobs.id, 6))`,
    )
    .all(direction, since, UP_TO_DATE_REASON) as Array<{ updated_at: number; started_at: number }>;
  const charged = [
    ...failed.map((row) => ({ provedAt: row.updated_at, seconds: Math.max(0, row.updated_at - row.created_at) / 1000 })),
    ...failedSteps.map((row) => ({ provedAt: row.updated_at, seconds: Math.max(0, row.updated_at - row.started_at) / 1000 })),
  ];
  return [...rows.map((row) => {
    const request = row.worker_total_ms ?? row.remote_ms ?? row.proved_at - (row.started_at ?? row.proved_at);
    const startUp = (row.not_ready_count ?? 0) > 0 ? (row.wait_worker_ms ?? 0) : 0;
    return { provedAt: row.proved_at, seconds: (request + startUp) / 1000 };
  }), ...charged];
}

/** A job with the slots the watcher planned for it (null for a request from outside). */
export type PlannedJob = Job & { readonly plannedStartSlot: string | null; readonly plannedNewSlot: string | null };

/** The jobs of a direction created at or after `since`, oldest first, with their planned slots. */
export function listJobsSince(storage: Storage, direction: ProofDirection, since: number): PlannedJob[] {
  const rows = storage.database.prepare("SELECT * FROM jobs WHERE direction = ? AND created_at >= ? ORDER BY created_at, rowid").all(direction, since) as JobRow[];
  return rows.map((row) => ({ ...toJob(row), plannedStartSlot: row.planned_start_slot ?? null, plannedNewSlot: row.planned_new_slot ?? null }));
}

/** All active jobs, oldest first. */
export function listActiveJobs(storage: Storage): readonly Job[] {
  const rows = storage.database.prepare(`SELECT * FROM jobs WHERE status IN (${ACTIVE_LIST}) ORDER BY created_at, rowid`).all() as JobRow[];
  return rows.map(toJob);
}

/** The number of jobs that wait for the prover. */
export function countQueuedJobs(storage: Storage): number {
  const row = storage.database.prepare("SELECT count(*) AS total FROM jobs WHERE status = 'queued'").get() as { total: number };
  return row.total;
}

/** The proof a job is planned to make: from the head `startSlot` to the finalized slot `newSlot`. */
export type JobTarget = { readonly startSlot: number; readonly newSlot: number };

/** The job of a direction planned for this target, whatever its status, or null. */
export function findJobByTarget(storage: Storage, direction: ProofDirection, target: JobTarget): Job | null {
  const row = storage.database
    .prepare("SELECT * FROM jobs WHERE direction = ? AND planned_start_slot = ? AND planned_new_slot = ?")
    .get(direction, String(target.startSlot), String(target.newSlot)) as JobRow | undefined;
  return row === undefined ? null : toJob(row);
}

/** The identifiers of the other jobs of a direction whose prover reported these slots. */
export function jobsWithSlots(storage: Storage, direction: ProofDirection, startSlot: string, newSlot: string, except: string): string[] {
  const rows = storage.database.prepare("SELECT id FROM jobs WHERE direction = ? AND start_slot = ? AND new_slot = ? AND id != ? ORDER BY created_at, rowid").all(direction, startSlot, newSlot, except) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Stores a new queued job, with its planned target when the caller names one. */
export function insertJob(storage: Storage, input: { id: string; direction: ProofDirection; now: number; target?: JobTarget }): Job {
  storage.database
    .prepare("INSERT INTO jobs (id, direction, status, created_at, updated_at, planned_start_slot, planned_new_slot) VALUES (?, ?, 'queued', ?, ?, ?, ?)")
    .run(input.id, input.direction, input.now, input.now, input.target === undefined ? null : String(input.target.startSlot), input.target === undefined ? null : String(input.target.newSlot));
  return { id: input.id, direction: input.direction, status: "queued", createdAt: input.now, updatedAt: input.now, startSlot: null, newSlot: null, error: null };
}

/** The fields that a status change can set. */
export type JobChange = {
  readonly status: JobStatus;
  readonly startSlot?: string | null;
  readonly newSlot?: string | null;
  readonly error?: string | null;
};

/**
 * Moves a job to a new status, but only while it still has one of the `expected` statuses. A late writer, such as a
 * prover that ends after its job timed out, therefore cannot bring a finished job back. A field left out keeps its value.
 *
 * @returns True when the job changed.
 */
export function updateJob(storage: Storage, id: string, change: JobChange, now: number, expected: readonly JobStatus[]): boolean {
  const result = storage.database
    .prepare(
      `UPDATE jobs SET status = ?, updated_at = ?,
         start_slot = CASE WHEN ? THEN ? ELSE start_slot END,
         new_slot = CASE WHEN ? THEN ? ELSE new_slot END,
         error = CASE WHEN ? THEN ? ELSE error END
       WHERE id = ? AND status IN (${expected.map((status) => `'${status}'`).join(", ")})`,
    )
    .run(
      change.status,
      now,
      Number(change.startSlot !== undefined),
      change.startSlot ?? null,
      Number(change.newSlot !== undefined),
      change.newSlot ?? null,
      Number(change.error !== undefined),
      change.error ?? null,
      id,
    );
  return Number(result.changes) > 0;
}

/**
 * Marks a proving job as still alive without changing anything else. The publisher calls it on each attempt to post the
 * proof of the job, so the check for lost jobs (`prover.timeoutSeconds` after the last change) does not fail a job whose
 * paid proof only waits for a slow board. A job in any other status stays as it is.
 */
export function touchProvingJob(storage: Storage, id: string, now: number): void {
  storage.database.prepare("UPDATE jobs SET updated_at = ? WHERE id = ? AND status = 'proving'").run(now, id);
}

/** Stores one request. */
export function insertRequest(
  storage: Storage,
  input: { id: string; jobId: string; pair: string; direction: ProofDirection; reason: RequestReason; messageId: string | null; caller: string; now: number },
): void {
  storage.database
    .prepare("INSERT INTO requests (id, job_id, pair, direction, reason, message_id, caller, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(input.id, input.jobId, input.pair, input.direction, input.reason, input.messageId, input.caller, input.now);
}

/** The request with this identifier, or null. */
export function getRequest(storage: Storage, id: string): StoredRequest | null {
  const row = storage.database.prepare("SELECT * FROM requests WHERE id = ?").get(id) as RequestRow | undefined;
  if (row === undefined) return null;
  return { id: row.id, jobId: row.job_id, pair: row.pair, direction: row.direction, reason: row.reason, messageId: row.message_id, createdAt: row.created_at };
}

/** How many requests the caller made since `since`, and the time of the oldest one. */
export function recentRequestsOfCaller(storage: Storage, caller: string, since: number): { count: number; oldest: number | null } {
  const row = storage.database
    .prepare("SELECT count(*) AS total, min(created_at) AS oldest FROM requests WHERE caller = ? AND created_at > ?")
    .get(caller, since) as { total: number; oldest: number | null };
  return { count: row.total, oldest: row.oldest };
}

/**
 * How many distinct callers made a request since `since`, and the earliest time at which one of them leaves the window:
 * the oldest of their newest requests. A caller counts once, however many requests it made, so a few busy callers
 * cannot fill a limit that all callers share.
 */
export function recentCallersOfAll(storage: Storage, since: number): { count: number; oldest: number | null } {
  const row = storage.database
    .prepare("SELECT count(*) AS total, min(newest) AS oldest FROM (SELECT max(created_at) AS newest FROM requests WHERE created_at > ? GROUP BY caller)")
    .get(since) as { total: number; oldest: number | null };
  return { count: row.total, oldest: row.oldest };
}

/**
 * Deletes the request rows made before `before`, except the rows of a job that is still queued or proving: a caller
 * still waits on those. Jobs stay. Returns how many rows went.
 */
export function pruneRequests(storage: Storage, before: number): number {
  const result = storage.database
    .prepare(`DELETE FROM requests WHERE created_at < ? AND job_id NOT IN (SELECT id FROM jobs WHERE status IN (${ACTIVE_LIST}))`)
    .run(before);
  return Number(result.changes);
}
