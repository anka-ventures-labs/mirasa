import type { ClientBase } from "pg";

/** Sweep order (§6.2): leads go last because they are the least reversible. */
export const RETENTION_CLASSES = ["R3", "R7", "R2", "R1", "R5", "R6", "R4"] as const;
export type RetentionClass = (typeof RETENTION_CLASSES)[number];
export type RetentionMode = "off" | "dry_run" | "enforce";

export interface RetentionRun {
  id: string;
  mode: RetentionMode | "mixed";
  classModes: Record<RetentionClass, RetentionMode>;
}

export interface RetentionSummary {
  mode: RetentionMode;
  candidates: number;
  held: number;
  oldest_due_at: string | null;
}

export interface RetentionTask {
  id: string;
  claimId: string;
  objectPrefix: string | null;
  needsObjects: boolean;
}

/** Closes a crashed predecessor and records the start of this run. */
export async function startRun(client: ClientBase): Promise<RetentionRun> {
  const res = await client.query<{
    run_id: string;
    mode: RetentionRun["mode"];
    class_modes: RetentionRun["classModes"];
  }>("SELECT run_id, mode, class_modes FROM public.retention_run_start()");
  const row = res.rows[0]!;
  return { id: row.run_id, mode: row.mode, classModes: row.class_modes };
}

/** Counts what is due per class and stores it on the run. Changes nothing else. */
export async function summarize(
  client: ClientBase,
  runId: string,
): Promise<Record<string, RetentionSummary>> {
  const res = await client.query<{
    class: string;
    mode: RetentionMode;
    candidates: string;
    held: string;
    oldest_due_at: Date | null;
  }>("SELECT class, mode, candidates, held, oldest_due_at FROM public.retention_dry_run_summary($1)", [runId]);
  return Object.fromEntries(
    res.rows.map((r) => [
      r.class,
      {
        mode: r.mode,
        candidates: Number(r.candidates),
        held: Number(r.held),
        oldest_due_at: r.oldest_due_at?.toISOString() ?? null,
      },
    ]),
  );
}

/** Claims and fences due subjects. Returns nothing unless the class is set to enforce. */
export async function claimTasks(
  client: ClientBase,
  runId: string,
  cls: RetentionClass,
  limit: number,
): Promise<RetentionTask[]> {
  const res = await client.query<{
    task_id: string;
    claim_id: string;
    object_prefix: string | null;
    needs_objects: boolean;
  }>("SELECT task_id, claim_id, object_prefix, needs_objects FROM public.retention_plan($1, $2, $3)", [
    runId,
    cls,
    limit,
  ]);
  return res.rows.map((r) => ({
    id: r.task_id,
    claimId: r.claim_id,
    objectPrefix: r.object_prefix,
    needsObjects: r.needs_objects,
  }));
}
