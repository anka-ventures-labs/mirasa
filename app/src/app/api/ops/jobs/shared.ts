import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { NextResponse } from "next/server";
import type { Pool, PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import { recordOpsAuditEvent, type OpsAuditInput } from "@/lib/ops/auth";
import {
  resolveStorageConfig,
  type StorageConfig,
  type TourBundleManifest,
} from "@/lib/storage";

export const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;

export const OPS_REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

export const JOB_STATUSES = [
  "submitted",
  "accepted",
  "in_progress",
  "needs_info",
  "review",
  "published",
  "rejected",
  "cancelled",
] as const;

export type TourJobStatus = (typeof JOB_STATUSES)[number];

export function isValidUuid(value: string): boolean {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isValidSlug(value: string): boolean {
  return typeof value === "string" && SLUG_RE.test(value);
}

export function opsJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

export function resolveOpsPool(override?: Pool): Pool | null {
  return override ?? getPool("ops");
}

export async function runWithOpsTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function writeOpsAudit(
  input: OpsAuditInput,
  deps: { pool?: Pool; recordAudit?: (entry: OpsAuditInput) => Promise<void> } = {},
): Promise<void> {
  if (deps.recordAudit) {
    await deps.recordAudit(input);
    return;
  }
  if (deps.pool) {
    await deps.pool.query(
      `INSERT INTO public.audit_events
        (actor, action, subject_type, subject_id, request_id, input_digest, result_ref, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (request_id) DO NOTHING`,
      [
        input.actor,
        input.action,
        input.subjectType ?? null,
        input.subjectId ?? null,
        input.requestId ?? null,
        input.inputDigest ?? null,
        input.resultRef ?? null,
        input.detail ? JSON.stringify(input.detail) : null,
      ],
    );
    return;
  }
  await recordOpsAuditEvent(input);
}

export interface PresignGetObjectInput {
  bucket: string;
  key: string;
  expiresInSeconds: number;
}

export type PresignGetObjectFn = (
  input: PresignGetObjectInput,
) => Promise<string>;

let cachedPresignGetClient: { cacheKey: string; client: S3Client } | null = null;

function getS3PresignGetClient(config: StorageConfig): S3Client {
  const endpoint = config.presignEndpoint ?? config.endpoint;
  const cacheKey = JSON.stringify([
    endpoint,
    config.region,
    config.forcePathStyle,
    config.accessKeyId,
  ]);
  if (cachedPresignGetClient?.cacheKey === cacheKey) {
    return cachedPresignGetClient.client;
  }
  const credentials =
    config.accessKeyId && config.secretAccessKey
      ? {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        }
      : undefined;
  const client = new S3Client({
    region: config.region,
    endpoint,
    forcePathStyle: config.forcePathStyle,
    credentials,
  });
  cachedPresignGetClient = { cacheKey, client };
  return client;
}

/**
 * Default short-lived S3 GET presigner for private job media downloads (§2.5, §7.2).
 * Never logs signed URLs.
 */
export async function defaultPresignGetObject(
  input: PresignGetObjectInput,
): Promise<string> {
  const config = resolveStorageConfig();
  const client = getS3PresignGetClient(config);
  const command = new GetObjectCommand({
    Bucket: input.bucket,
    Key: input.key,
  });
  return getSignedUrl(client, command, {
    expiresIn: input.expiresInSeconds,
  });
}

/**
 * Build canonical `media[]` and `tour` sections for a `mirasa.listing/1` dossier
 * from a validated `mirasa.tour-bundle/1` manifest.
 */
export function buildDossierMediaAndTour(
  slug: string,
  manifest: TourBundleManifest,
  bundleSha256: string,
): {
  media: Array<Record<string, unknown>>;
  tour: Record<string, unknown>;
} {
  const media: Array<Record<string, unknown>> = manifest.photos.map((photo) => ({
    media_key: `${slug}-photo-${String(photo.order).padStart(2, "0")}`,
    media_category: "Photo",
    order: photo.order,
    short_description: photo.label.en,
    short_description_vi: photo.label.vi,
    media_type: "image/jpeg",
    image_width: photo.width,
    image_height: photo.height,
    path: photo.path,
    photo_id: photo.id,
    sha256: photo.sha256,
    ...(photo.view_id ? { view_id: photo.view_id } : {}),
  }));

  if (manifest.video) {
    media.push({
      media_key: `${slug}-video-01`,
      media_category: "Video",
      order: 1,
      short_description: "Walkthrough video (720p, silent)",
      short_description_vi: "Video đi một vòng căn hộ (720p, không âm thanh)",
      media_type: "video/mp4",
      image_width: manifest.video.width,
      image_height: manifest.video.height,
      path: manifest.video.path,
      sha256: manifest.video.sha256,
    });
  }

  media.push({
    media_key: `${slug}-tour-01`,
    media_category: "UnbrandedVirtualTour",
    order: 1,
    short_description: "Interactive 3D walkthrough",
    short_description_vi: "Tour 3D tương tác",
    media_type: "text/html",
    path: "godot/index.html",
  });

  const tour: Record<string, unknown> = {
    bundle_sha256: bundleSha256,
    initial_bytes: manifest.initial_bytes,
    ...(manifest.still ? { still: manifest.still.path } : {}),
    views: manifest.views.map((v) => ({
      id: v.id,
      label: v.label,
    })),
  };

  return { media, tour };
}
