import type { Pool, PoolClient } from "pg";
import type { RetentionStoragePort } from "@/lib/storage";
import { purgeDraftObjects, RetentionObjectError } from "./objects";
import {
  claimTasks,
  RETENTION_CLASSES,
  startRun,
  summarize,
  type RetentionClass,
  type RetentionRun,
  type RetentionSummary,
  type RetentionTask,
} from "./planner";

/** Session lock: one sweep at a time across every app process. */
const SWEEP_LOCK_KEY = "7020261222020";
const MAX_TASKS_PER_TICK = 200;
/** Small claims, so a stopped sweep leaves few leases behind. */
const CLAIM_BATCH = 10;
/** Storage stops here; the rest of the 60 seconds is for the last commit and the run row. */
const WORK_BUDGET_MS = 45_000;

type TaskOutcome = "done" | "cancelled" | "held" | "failed" | "yielded";

export interface ClassReport extends RetentionSummary {
  results?: Partial<Record<TaskOutcome, number>>;
  error?: string;
}

export type RetentionSweepResult =
  | { status: "already_running" }
  | {
      status: "completed";
      runId: string;
      mode: RetentionRun["mode"];
      /** True when the tick stopped on its limits with claims still available. */
      moreWork: boolean;
      classes: Record<string, ClassReport>;
    };

export interface RetentionSweepOptions {
  pool: Pool;
  storage: RetentionStoragePort;
  privateBucket: string;
  maxTasks?: number;
  workBudgetMs?: number;
}

/** A short code for task and run rows: never a key, a message or a row value. */
export function errorCode(error: unknown): string {
  const e = error as { code?: unknown; name?: unknown } | null;
  const raw =
    error instanceof RetentionObjectError
      ? `storage:${error.code}`
      : typeof e?.code === "string"
        ? `code:${e.code}`
        : `error:${typeof e?.name === "string" ? e.name : "unknown"}`;
  return raw.toLowerCase().replace(/[^a-z0-9_:]/g, "_").slice(0, 120);
}

async function processTask(
  client: PoolClient,
  task: RetentionTask,
  opts: RetentionSweepOptions,
  signal: AbortSignal,
): Promise<TaskOutcome> {
  const release = (code: string | null) =>
    client.query("SELECT public.retention_release($1, $2, $3)", [task.id, task.claimId, code]);
  try {
    if (task.needsObjects && task.objectPrefix) {
      signal.throwIfAborted();
      const draftId = task.objectPrefix.split("/")[2];
      const assets = await client.query<{ s3_key: string }>(
        "SELECT s3_key FROM public.media_assets WHERE draft_id = $1",
        [draftId],
      );
      const purged = await purgeDraftObjects({
        storage: opts.storage,
        bucket: opts.privateBucket,
        prefix: task.objectPrefix,
        assetKeys: assets.rows.map((a) => a.s3_key),
        signal,
      });
      await client.query("SELECT public.retention_objects_done($1, $2, $3, $4)", [
        task.id,
        task.claimId,
        purged.objectsDeleted,
        purged.uploadsAborted,
      ]);
    }
    const res = await client.query<{ outcome: string }>(
      "SELECT public.retention_commit($1, $2) AS outcome",
      [task.id, task.claimId],
    );
    switch (res.rows[0]?.outcome) {
      case "done":
        return "done";
      case "cancelled":
        return "cancelled";
      case "held":
        return "held";
      case "disabled":
        return "yielded";
      default:
        await release("claim_lost"); // no-op unless the claim is still ours
        return "failed";
    }
  } catch (error) {
    // Running out of time is not a failure; the next tick resumes the task.
    if (signal.aborted) {
      await release(null);
      return "yielded";
    }
    await release(errorCode(error));
    return "failed";
  }
}

/**
 * One bounded tick. A dry-run class is only counted. An enforced class is claimed and
 * fenced, its objects are deleted and verified gone, then its rows are cleaned up.
 */
export async function runRetentionSweep(opts: RetentionSweepOptions): Promise<RetentionSweepResult> {
  const signal = AbortSignal.timeout(opts.workBudgetMs ?? WORK_BUDGET_MS);
  const maxTasks = Math.min(opts.maxTasks ?? MAX_TASKS_PER_TICK, MAX_TASKS_PER_TICK);
  const client = await opts.pool.connect();
  let reusable = false;
  try {
    await client.query("SET statement_timeout = '6s'; SET lock_timeout = '2s'");
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1::bigint) AS locked",
      [SWEEP_LOCK_KEY],
    );
    if (!lock.rows[0]?.locked) {
      await client.query("RESET statement_timeout; RESET lock_timeout");
      reusable = true;
      return { status: "already_running" };
    }

    const run = await startRun(client);
    let classes: Record<string, ClassReport> = {};
    let runError: string | null = null;
    let moreWork = false;
    try {
      classes = await summarize(client, run.id);

      // One batch per class in turn, so a large backlog cannot starve the others.
      let open: RetentionClass[] = RETENTION_CLASSES.filter((c) => run.classModes[c] === "enforce");
      let tasksLeft = maxTasks;
      while (open.length > 0) {
        for (const cls of open) {
          if (tasksLeft <= 0 || signal.aborted) break;
          const report = classes[cls]!;
          const results = (report.results ??= {});
          let tasks: RetentionTask[];
          try {
            tasks = await claimTasks(client, run.id, cls, Math.min(CLAIM_BATCH, tasksLeft));
          } catch (error) {
            report.error = errorCode(error);
            open = open.filter((c) => c !== cls);
            continue;
          }
          if (tasks.length === 0) open = open.filter((c) => c !== cls);
          for (const task of tasks) {
            tasksLeft -= 1;
            const outcome = await processTask(client, task, opts, signal);
            results[outcome] = (results[outcome] ?? 0) + 1;
          }
        }
        if (tasksLeft <= 0 || signal.aborted) {
          moreWork = open.length > 0;
          break;
        }
      }
      const failedClasses = Object.keys(classes).filter((c) => classes[c]!.error);
      if (failedClasses.length > 0) runError = `class_error:${failedClasses.join(",")}`;
    } catch (error) {
      await client
        .query("SELECT public.retention_run_finish($1, NULL, $2)", [run.id, errorCode(error)])
        .catch(() => undefined);
      throw error;
    }
    await client.query("SELECT public.retention_run_finish($1, $2::jsonb, $3)", [
      run.id,
      JSON.stringify(classes),
      runError,
    ]);
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [SWEEP_LOCK_KEY]);
    await client.query("RESET statement_timeout; RESET lock_timeout");
    reusable = true;
    return { status: "completed", runId: run.id, mode: run.mode, moreWork, classes };
  } finally {
    // Destroying the connection releases the session lock on every error path.
    client.release(!reusable);
  }
}
