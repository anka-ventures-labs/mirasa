import { NextResponse } from "next/server";
import { requireCronSecret } from "@/lib/ops/auth";
import {
  createNotifyPort,
  createPgNotificationContextResolver,
  createPgOutboxStore,
  processOutboxBatch,
  type ProcessOutboxResult,
} from "./outbox-worker";
import type {
  NotificationContextResolver,
  NotifyPort,
  OutboxStore,
} from "./types";

export interface OutboxCronOptions {
  store?: OutboxStore;
  notifyPort?: NotifyPort;
  resolver?: NotificationContextResolver;
  batchSize?: number;
  now?: () => Date;
}

export async function handleOutboxCronPost(
  request: Request,
  options: OutboxCronOptions = {},
): Promise<NextResponse> {
  const auth = requireCronSecret(request);
  if (!auth.ok) {
    return auth.response;
  }

  const store = options.store ?? createPgOutboxStore("ops");
  const notifyPort = options.notifyPort ?? createNotifyPort({ store });
  const resolver = options.resolver ?? createPgNotificationContextResolver("ops");

  let result: ProcessOutboxResult;
  try {
    result = await processOutboxBatch({
      store,
      notifyPort,
      resolver,
      batchSize: options.batchSize ?? 20,
      now: options.now,
    });
  } catch {
    return NextResponse.json(
      { ok: false, error: "outbox_worker_failed" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      ...result,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
