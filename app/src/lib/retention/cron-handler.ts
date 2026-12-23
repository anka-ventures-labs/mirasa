import { NextResponse } from "next/server";
import { requirePool } from "@/lib/db/pool";
import { requireCronSecret } from "@/lib/ops/auth";
import { resolveStorageConfig, S3StorageDriver, type RetentionStoragePort } from "@/lib/storage";
import { errorCode, runRetentionSweep, type RetentionSweepOptions } from "./worker";

const NO_STORE = { "Cache-Control": "no-store" };

export type RetentionCronOptions = Partial<RetentionSweepOptions>;

function defaultStorage(): RetentionStoragePort {
  return new S3StorageDriver(resolveStorageConfig());
}

/** POST /api/cron/retention: one bounded sweep tick (§6.2). */
export async function handleRetentionCronPost(
  request: Request,
  options: RetentionCronOptions = {},
): Promise<NextResponse> {
  const auth = requireCronSecret(request);
  if (!auth.ok) return auth.response;

  try {
    const result = await runRetentionSweep({
      ...options,
      pool: options.pool ?? requirePool("ops"),
      storage: options.storage ?? defaultStorage(),
      privateBucket: options.privateBucket ?? resolveStorageConfig().privateBucket,
    });
    return NextResponse.json({ ok: true, ...result }, { status: 200, headers: NO_STORE });
  } catch (error) {
    console.error("[retention] sweep failed", errorCode(error));
    return NextResponse.json({ ok: false, error: "retention_sweep_failed" }, { status: 500, headers: NO_STORE });
  }
}
