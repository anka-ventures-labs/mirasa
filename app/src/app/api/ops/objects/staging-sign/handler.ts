import { NextResponse } from "next/server";
import { z } from "zod";
import {
  authorizeOpsRequest,
  recordOpsAuditEvent,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { sha256Buffer } from "@/lib/security/verify";
import {
  buildStagingKey,
  buildStagingPrefix,
  canonicalizeJson,
  getStorageDriver,
  resolveStorageConfig,
  StorageKeyError,
  type StoragePort,
} from "@/lib/storage";

const MAX_OBJECT_BYTES = 256 * 1024 * 1024; // 256 MiB per staged bundle object
const DEFAULT_EXPIRY_SECONDS = 300;
const MIN_EXPIRY_SECONDS = 60;
const MAX_EXPIRY_SECONDS = 900;

const StagingObjectInputSchema = z
  .object({
    path: z.string().min(1).max(512),
    content_type: z.string().min(3).max(120),
    bytes: z.number().int().min(0).max(MAX_OBJECT_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    upload_id: z.string().min(1).max(256).optional(),
    part_number: z.number().int().min(1).max(10_000).optional(),
  })
  .strict()
  .superRefine((obj, ctx) => {
    const hasUploadId = obj.upload_id !== undefined;
    const hasPartNumber = obj.part_number !== undefined;
    if (hasUploadId !== hasPartNumber) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "upload_id and part_number must either both be provided or both omitted",
        path: ["upload_id"],
      });
    }
  });

const StagingSignRequestSchema = z
  .object({
    publication_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/),
    expires_in_seconds: z
      .number()
      .int()
      .min(MIN_EXPIRY_SECONDS)
      .max(MAX_EXPIRY_SECONDS)
      .optional(),
    objects: z.array(StagingObjectInputSchema).min(1).max(200),
    request_id: z.string().min(8).max(128).optional(),
  })
  .strict();

export interface StagingSignDeps {
  lookupToken?: OpsTokenLookup;
  storage?: StoragePort;
  privateBucket?: string;
  recordAudit?: (input: OpsAuditInput) => Promise<void>;
}

/**
 * `POST /api/ops/objects/staging-sign` handler (§7.2 step 4, §7.4).
 *
 * Protected by dual-gate ops auth (`ops.job.publish` or `ops.pilot.publish`).
 * Issues short-lived scoped presigned PUT URLs ONLY under `staging/<publication_id>/...`
 * in the private bucket. Never logs signed URLs in audit events.
 */
export async function handleStagingSignPost(
  request: Request,
  deps: StagingSignDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredAnyCapability: ["ops.job.publish", "ops.pilot.publish"],
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const parsed = StagingSignRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: "invalid_request",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const { publication_id, objects, request_id } = parsed.data;
  const expiresInSeconds =
    parsed.data.expires_in_seconds ?? DEFAULT_EXPIRY_SECONDS;
  const stagingPrefix = buildStagingPrefix(publication_id);

  // Pre-validate every object path & reject duplicates before signing anything
  const seenPaths = new Set<string>();
  const resolvedObjects: Array<{
    item: z.infer<typeof StagingObjectInputSchema>;
    key: string;
  }> = [];

  for (const item of objects) {
    let key: string;
    try {
      key = buildStagingKey(publication_id, item.path);
    } catch (err) {
      const message =
        err instanceof StorageKeyError ? err.message : "Invalid staging key";
      return NextResponse.json(
        { ok: false, error: "invalid_path", path: item.path, message },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }

    if (!key.startsWith(stagingPrefix)) {
      return NextResponse.json(
        { ok: false, error: "invalid_path", path: item.path },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }

    const dedupeKey = item.part_number
      ? `${item.path}#${item.part_number}`
      : item.path;
    if (seenPaths.has(dedupeKey)) {
      return NextResponse.json(
        { ok: false, error: "duplicate_path", path: item.path },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
    seenPaths.add(dedupeKey);
    resolvedObjects.push({ item, key });
  }

  const storage = deps.storage ?? getStorageDriver();
  const privateBucket =
    deps.privateBucket ?? resolveStorageConfig().privateBucket;

  const uploads = await Promise.all(
    resolvedObjects.map(async ({ item, key }) => {
      const signed =
        item.upload_id && item.part_number !== undefined
          ? await storage.presignPutPart({
              bucket: privateBucket,
              key,
              uploadId: item.upload_id,
              partNumber: item.part_number,
              contentLength: item.bytes,
              expiresInSeconds,
            })
          : await storage.presignPutObject({
              bucket: privateBucket,
              key,
              contentType: item.content_type,
              contentLength: item.bytes,
              expiresInSeconds,
            });

      return {
        path: item.path,
        key,
        url: signed.url,
        method: signed.method,
        expires_in_seconds: signed.expiresInSeconds,
        headers: signed.headers,
      };
    }),
  );

  const auditWriter = deps.recordAudit ?? recordOpsAuditEvent;
  await auditWriter({
    actor: auth.token.name,
    action: "ops.objects.staging_sign",
    subjectType: "staging_prefix",
    subjectId: stagingPrefix,
    requestId: request_id,
    inputDigest: sha256Buffer(
      canonicalizeJson({
        publication_id,
        paths: objects.map((o) => o.path),
      }),
    ),
    resultRef: stagingPrefix,
    detail: {
      publication_id,
      object_count: uploads.length,
      expires_in_seconds: expiresInSeconds,
    },
  });

  return NextResponse.json(
    {
      ok: true,
      bucket: privateBucket,
      staging_prefix: stagingPrefix,
      expires_in_seconds: expiresInSeconds,
      uploads,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
