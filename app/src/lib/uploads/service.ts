import { randomUUID } from "node:crypto";
import {
  checkRateLimit,
  RATE_LIMIT_RULES,
  type RateLimitExecutor,
} from "@/lib/ratelimit";
import { isRetentionFenceError } from "@/lib/retention/fence";
import {
  getStorageDriver,
  resolveStorageConfig,
  type CompletedPartInput,
  type StoragePort,
} from "@/lib/storage";
import {
  buildDraftAssetS3Key,
  computeMultipartPlan,
  DEFAULT_UPLOAD_LIMITS,
  defaultMimeForExtension,
  extractAllowedExtension,
  inferMediaKindFromExtension,
  isValidUuid,
  parseDraftAssetS3Key,
  sanitizeOriginalFilename,
  type MediaKind,
  type UploadLimitsConfig,
} from "./constants";
import { createDiskGuard, type DiskGuard } from "./disk-guard";
import { validateUploadedMagicBytes } from "./magic-bytes";
import {
  createPgUploadStore,
  type ListingDraftRecord,
  type MediaAssetRecord,
  type UploadStore,
} from "./store";

export class UploadServiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "UploadServiceError";
    this.status = status;
    this.code = code;
  }
}

export interface UploadServiceDeps {
  readonly store?: UploadStore;
  readonly storage?: StoragePort;
  readonly privateBucket?: string;
  readonly diskGuard?: DiskGuard;
  readonly limits?: Partial<UploadLimitsConfig>;
  readonly rateLimitExecutor?: RateLimitExecutor;
  readonly rateLimitSecret?: string;
}

interface ResolvedUploadDeps {
  readonly store: UploadStore;
  readonly storage: StoragePort;
  readonly privateBucket: string;
  readonly diskGuard: DiskGuard;
  readonly limits: UploadLimitsConfig;
  readonly rateLimitExecutor?: RateLimitExecutor;
  readonly rateLimitSecret?: string;
}

function resolveDeps(deps: UploadServiceDeps = {}): ResolvedUploadDeps {
  const storageConfig = resolveStorageConfig();
  const mergedLimits: UploadLimitsConfig = {
    ...DEFAULT_UPLOAD_LIMITS,
    ...deps.limits,
    perKind: {
      photo: {
        ...DEFAULT_UPLOAD_LIMITS.perKind.photo,
        ...deps.limits?.perKind?.photo,
      },
      video: {
        ...DEFAULT_UPLOAD_LIMITS.perKind.video,
        ...deps.limits?.perKind?.video,
      },
      document: {
        ...DEFAULT_UPLOAD_LIMITS.perKind.document,
        ...deps.limits?.perKind?.document,
      },
    },
  };

  return {
    store: deps.store ?? createPgUploadStore(),
    storage: deps.storage ?? getStorageDriver(),
    privateBucket: deps.privateBucket ?? storageConfig.privateBucket,
    diskGuard: deps.diskGuard ?? createDiskGuard(),
    limits: mergedLimits,
    rateLimitExecutor: deps.rateLimitExecutor,
    rateLimitSecret: deps.rateLimitSecret,
  };
}

async function requireVerifiedAccount(
  accountId: string,
  store: UploadStore,
): Promise<void> {
  if (!isValidUuid(accountId)) {
    throw new UploadServiceError(401, "unauthenticated", "Authentication is required.");
  }
  const account = await store.findAccountById(accountId);
  if (!account) {
    throw new UploadServiceError(401, "unauthenticated", "Account not found.");
  }
  if (account.status !== "verified") {
    throw new UploadServiceError(
      403,
      "account_not_verified",
      "A verified account is required to upload listing media.",
    );
  }
}

/**
 * Drain at most `maxBytes` from a Web ReadableStream and immediately cancel
 * the stream so large uploads (e.g. 800 MB videos) are NEVER buffered in RAM.
 */
async function readBoundedHeader(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let collected = 0;

  try {
    while (collected < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - collected;
      const slice =
        value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(Buffer.from(slice));
      collected += slice.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  return collected === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, collected);
}

async function bestEffortDeleteObject(
  storage: StoragePort,
  bucket: string,
  key: string,
): Promise<void> {
  try {
    await storage.deleteObject({ bucket, key });
  } catch {
    // Cleanup failure is non-fatal; lifecycle sweeper reclaims orphans.
  }
}

/** Retention owns the rows of a fenced draft; report that as a closed draft. */
async function markAssetTerminal(
  store: UploadStore,
  assetId: string,
  status: "rejected" | "deleted",
): ReturnType<UploadStore["markAssetTerminal"]> {
  try {
    return await store.markAssetTerminal({ assetId, status });
  } catch (error) {
    if (!isRetentionFenceError(error)) throw error;
    throw new UploadServiceError(409, "draft_not_open", "Draft is no longer open for uploads.");
  }
}

async function resolveOwnedUploadAsset(
  input: {
    accountId: string;
    draftId: string;
    assetId?: string;
    uploadId: string;
    key?: string;
  },
  store: UploadStore,
): Promise<{ asset: MediaAssetRecord; draft: ListingDraftRecord }> {
  if (!isValidUuid(input.draftId)) {
    throw new UploadServiceError(400, "invalid_draft_id", "Invalid draftId.");
  }
  if (input.assetId !== undefined && !isValidUuid(input.assetId)) {
    throw new UploadServiceError(400, "invalid_asset_id", "Invalid assetId.");
  }
  if (!input.uploadId || input.uploadId.trim().length === 0) {
    throw new UploadServiceError(400, "invalid_upload_id", "uploadId is required.");
  }

  const asset = await store.findAssetForUpload({
    assetId: input.assetId,
    uploadId: input.uploadId,
  });
  if (!asset) {
    throw new UploadServiceError(404, "upload_not_found", "Upload session not found.");
  }

  // Strict cross-account and cross-draft isolation (§6.2 T21, T22, T30)
  if (asset.accountId !== input.accountId) {
    throw new UploadServiceError(
      403,
      "forbidden",
      "You do not have access to this upload session.",
    );
  }
  if (asset.draftId !== input.draftId) {
    throw new UploadServiceError(
      403,
      "cross_draft_access_denied",
      "Upload session does not belong to the specified draft.",
    );
  }
  if (!asset.uploadId || asset.uploadId !== input.uploadId) {
    throw new UploadServiceError(
      403,
      "upload_token_mismatch",
      "uploadId does not match this asset.",
    );
  }
  if (input.key !== undefined && asset.s3Key !== input.key) {
    throw new UploadServiceError(
      403,
      "key_mismatch",
      "Object key does not match this upload session.",
    );
  }

  const draft = await store.findDraftById(asset.draftId);
  if (!draft) {
    throw new UploadServiceError(404, "draft_not_found", "Draft not found.");
  }
  if (draft.accountId !== input.accountId) {
    throw new UploadServiceError(403, "forbidden", "Draft does not belong to this account.");
  }
  // Covers sign, complete (including its replay) and abort for an expired draft.
  if (draft.status === "abandoned") {
    throw new UploadServiceError(409, "draft_not_open", "Draft is no longer open for uploads.");
  }

  return { asset, draft };
}

export interface CreateMultipartUploadAssetInput {
  readonly accountId: string;
  readonly draftId?: string;
  readonly kind?: MediaKind;
  readonly filename: string;
  readonly contentType?: string;
  readonly sizeBytes: number;
}

export interface CreateMultipartUploadAssetResult {
  readonly draftId: string;
  readonly assetId: string;
  readonly uploadId: string;
  readonly key: string;
  readonly kind: MediaKind;
  readonly originalFilename: string;
  readonly declaredMime: string;
  readonly sizeBytes: number;
  readonly partSizeBytes: number;
  readonly totalParts: number;
  readonly draftTotalBytes: number;
  readonly draftRemainingBytes: number;
}

/**
 * Initialize a resumable S3/MinIO multipart upload for a verified account's draft.
 * Enforces: verified account, `upload_init` rate limit (100/hr), allowed extension/kind,
 * per-file cap, 20 GB MinIO disk guard, per-kind counts, and 2 GB whole-draft cap.
 */
export async function createMultipartUploadAsset(
  input: CreateMultipartUploadAssetInput,
  deps: UploadServiceDeps = {},
): Promise<CreateMultipartUploadAssetResult> {
  const resolved = resolveDeps(deps);
  await requireVerifiedAccount(input.accountId, resolved.store);

  // 1. Per-account upload_init rate limit (100/hr, §6.3)
  const rl = await checkRateLimit({
    rule: RATE_LIMIT_RULES.upload_init,
    identifier: input.accountId,
    executor: resolved.rateLimitExecutor,
    secret: resolved.rateLimitSecret,
  });
  if (!rl.allowed) {
    throw new UploadServiceError(
      429,
      "rate_limited",
      "Upload initialization rate limit exceeded. Please try again later.",
    );
  }

  // 2. Validate extension, kind, and file size cap (§2.5, contracts/mirasa.intake-1.schema.json)
  const ext = extractAllowedExtension(input.filename);
  if (!ext) {
    throw new UploadServiceError(
      400,
      "unsupported_file_type",
      "File extension is not allowed.",
    );
  }

  const inferredKind = inferMediaKindFromExtension(ext);
  if (!inferredKind) {
    throw new UploadServiceError(
      400,
      "unsupported_file_type",
      "File type is not allowed.",
    );
  }
  if (input.kind !== undefined && input.kind !== inferredKind) {
    throw new UploadServiceError(
      400,
      "kind_extension_mismatch",
      `Extension .${ext} does not match media kind '${input.kind}'.`,
    );
  }
  const kind: MediaKind = inferredKind;

  if (!Number.isInteger(input.sizeBytes) || input.sizeBytes <= 0) {
    throw new UploadServiceError(
      400,
      "invalid_file_size",
      "File size must be a positive integer in bytes.",
    );
  }

  const kindLimit = resolved.limits.perKind[kind];
  if (input.sizeBytes > kindLimit.maxFileBytes) {
    throw new UploadServiceError(
      413,
      "file_too_large",
      `File exceeds the maximum allowed size for ${kind} uploads (${kindLimit.maxFileBytes} bytes).`,
    );
  }

  if (input.sizeBytes > resolved.limits.maxDraftBytes) {
    throw new UploadServiceError(
      413,
      "draft_size_exceeded",
      "File exceeds the 2 GB maximum per draft.",
    );
  }

  let plan: ReturnType<typeof computeMultipartPlan>;
  try {
    plan = computeMultipartPlan(
      input.sizeBytes,
      resolved.limits.partSizeBytes,
      resolved.limits.maxPartsPerUpload,
    );
  } catch (err) {
    throw new UploadServiceError(
      400,
      "invalid_multipart_plan",
      err instanceof Error ? err.message : "Invalid upload size.",
    );
  }

  // 3. Disk guard check (20 GB safety floor on MINIO_DATA_VOLUME, §2.3 & T19)
  const pendingBytes = await resolved.store.getGlobalPendingUploadBytes();
  const diskCheck = await resolved.diskGuard.check({
    requestedBytes: input.sizeBytes,
    pendingBytes,
  });
  if (!diskCheck.allowed) {
    throw new UploadServiceError(
      507,
      diskCheck.reason,
      diskCheck.reason === "insufficient_disk_space"
        ? "Upload storage is currently at capacity. Please try again later."
        : "Upload storage capacity could not be verified.",
    );
  }

  // 4. Resolve target open draft
  let draftId: string;
  if (input.draftId !== undefined) {
    if (!isValidUuid(input.draftId)) {
      throw new UploadServiceError(400, "invalid_draft_id", "Invalid draftId.");
    }
    draftId = input.draftId.toLowerCase();
  } else {
    const draft = await resolved.store.getOrCreateOpenDraft(input.accountId);
    draftId = draft.id;
  }

  // 5. Server-generated UUID S3 key under private/drafts/<draftId>/<assetId>.<ext> (T22)
  const assetId = randomUUID();
  const s3Key = buildDraftAssetS3Key(draftId, assetId, ext);
  const originalFilename = sanitizeOriginalFilename(input.filename);
  const declaredMime =
    input.contentType?.trim() || defaultMimeForExtension(ext);

  // 6. Atomically reserve draft quota & count slot in DB (no network inside lock)
  const reserved = await resolved.store.reserveUploadAsset({
    assetId,
    draftId,
    accountId: input.accountId,
    kind,
    s3Key,
    originalFilename,
    declaredMime,
    sizeBytes: input.sizeBytes,
    limits: resolved.limits,
  });

  if (!reserved.ok) {
    switch (reserved.reason) {
      case "draft_not_found":
        throw new UploadServiceError(404, "draft_not_found", "Draft not found.");
      case "forbidden":
        throw new UploadServiceError(
          403,
          "forbidden",
          "Draft does not belong to this account.",
        );
      case "draft_not_open":
        throw new UploadServiceError(
          409,
          "draft_not_open",
          "Draft is no longer open for uploads.",
        );
      case "kind_limit_exceeded":
        throw new UploadServiceError(
          409,
          "kind_limit_exceeded",
          `Maximum number of ${kind} files (${kindLimit.maxCount}) reached for this draft.`,
        );
      case "draft_size_exceeded":
        throw new UploadServiceError(
          413,
          "draft_size_exceeded",
          "Draft would exceed the 2 GB maximum total upload size.",
        );
    }
  }

  // 7. Create S3/MinIO multipart upload via A1 StoragePort
  let uploadId: string;
  try {
    const created = await resolved.storage.createMultipartUpload({
      bucket: resolved.privateBucket,
      key: s3Key,
      contentType: declaredMime,
      metadata: {
        draft_id: draftId,
        asset_id: assetId,
        account_id: input.accountId,
        kind,
      },
    });
    uploadId = created.uploadId;
  } catch {
    await resolved.store
      .markAssetTerminal({ assetId, status: "deleted" })
      .catch(() => undefined);
    throw new UploadServiceError(
      502,
      "storage_unavailable",
      "Failed to initialize multipart upload in object storage.",
    );
  }

  const attached = await resolved.store
    .attachMultipartUploadId({ assetId, accountId: input.accountId, uploadId })
    .catch((error: unknown) => {
      if (isRetentionFenceError(error)) return null; // abort below, like any cancelled session
      throw error;
    });

  if (!attached) {
    await resolved.storage
      .abortMultipartUpload({
        bucket: resolved.privateBucket,
        key: s3Key,
        uploadId,
      })
      .catch(() => undefined);
    throw new UploadServiceError(
      409,
      "upload_not_active",
      "Upload session was cancelled before initialization completed.",
    );
  }

  return {
    draftId,
    assetId,
    uploadId,
    key: s3Key,
    kind,
    originalFilename,
    declaredMime,
    sizeBytes: input.sizeBytes,
    partSizeBytes: plan.partSizeBytes,
    totalParts: plan.totalParts,
    draftTotalBytes: reserved.draft.totalBytes,
    draftRemainingBytes: Math.max(
      0,
      resolved.limits.maxDraftBytes - reserved.activeDraftBytes,
    ),
  };
}

export interface SignMultipartUploadPartInput {
  readonly accountId: string;
  readonly draftId: string;
  readonly assetId?: string;
  readonly uploadId: string;
  readonly key?: string;
  readonly partNumber: number;
  readonly contentLength?: number;
}

export interface SignMultipartUploadPartResult {
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Record<string, string>;
  readonly expiresInSeconds: number;
  readonly partNumber: number;
  readonly contentLength: number;
}

/**
 * Issue a short-lived presigned UploadPart PUT URL bound to exact `s3_key`,
 * `uploadId`, `partNumber`, and `Content-Length` (§2.5, §6.2 T21).
 */
export async function signMultipartUploadPart(
  input: SignMultipartUploadPartInput,
  deps: UploadServiceDeps = {},
): Promise<SignMultipartUploadPartResult> {
  const resolved = resolveDeps(deps);
  await requireVerifiedAccount(input.accountId, resolved.store);

  const { asset, draft } = await resolveOwnedUploadAsset(
    {
      accountId: input.accountId,
      draftId: input.draftId,
      assetId: input.assetId,
      uploadId: input.uploadId,
      key: input.key,
    },
    resolved.store,
  );

  if (draft.status !== "open") {
    throw new UploadServiceError(
      409,
      "draft_not_open",
      "Draft is no longer open for uploads.",
    );
  }
  if (asset.status !== "uploading" || !asset.uploadId) {
    throw new UploadServiceError(
      409,
      "upload_not_active",
      "Upload session is not active.",
    );
  }

  const plan = computeMultipartPlan(
    asset.sizeBytes,
    resolved.limits.partSizeBytes,
    resolved.limits.maxPartsPerUpload,
  );

  if (
    !Number.isInteger(input.partNumber) ||
    input.partNumber < 1 ||
    input.partNumber > plan.totalParts
  ) {
    throw new UploadServiceError(
      400,
      "invalid_part_number",
      `partNumber must be an integer between 1 and ${plan.totalParts}.`,
    );
  }

  const expectedLength = plan.expectedBytesForPart(input.partNumber);

  if (input.contentLength !== undefined) {
    if (!Number.isInteger(input.contentLength) || input.contentLength <= 0) {
      throw new UploadServiceError(
        400,
        "invalid_part_length",
        "contentLength must be a positive integer.",
      );
    }
    if (input.contentLength > resolved.limits.maxPartSizeBytes) {
      throw new UploadServiceError(
        413,
        "part_too_large",
        `Part exceeds maximum allowed part size (${resolved.limits.maxPartSizeBytes} bytes).`,
      );
    }
    if (input.contentLength > expectedLength) {
      throw new UploadServiceError(
        413,
        "part_too_large",
        `Part ${input.partNumber} exceeds expected length (${expectedLength} bytes).`,
      );
    }
    if (input.contentLength !== expectedLength) {
      throw new UploadServiceError(
        400,
        "invalid_part_length",
        `Part ${input.partNumber} must be exactly ${expectedLength} bytes.`,
      );
    }
  }

  const effectiveLength = input.contentLength ?? expectedLength;
  const signed = await resolved.storage.presignPutPart({
    bucket: resolved.privateBucket,
    key: asset.s3Key,
    uploadId: asset.uploadId,
    partNumber: input.partNumber,
    contentLength: effectiveLength,
    expiresInSeconds: resolved.limits.presignExpirySeconds,
  });

  return {
    url: signed.url,
    method: signed.method,
    headers: signed.headers,
    expiresInSeconds: signed.expiresInSeconds,
    partNumber: input.partNumber,
    contentLength: effectiveLength,
  };
}

export interface CompleteMultipartUploadAssetInput {
  readonly accountId: string;
  readonly draftId: string;
  readonly assetId?: string;
  readonly uploadId: string;
  readonly key?: string;
  readonly parts: readonly CompletedPartInput[];
}

export interface CompleteMultipartUploadAssetResult {
  readonly location: string;
  readonly asset: MediaAssetRecord;
  readonly draftTotalBytes: number;
}

/**
 * Complete an S3/MinIO multipart upload, verify actual uploaded byte length via
 * `headObject`, inspect ONLY the first 64 bytes via `getObjectStream` (`0-63`)
 * for magic-byte validation, and atomically update `media_assets` & `listing_drafts`.
 */
export async function completeMultipartUploadAsset(
  input: CompleteMultipartUploadAssetInput,
  deps: UploadServiceDeps = {},
): Promise<CompleteMultipartUploadAssetResult> {
  const resolved = resolveDeps(deps);
  await requireVerifiedAccount(input.accountId, resolved.store);

  const { asset, draft } = await resolveOwnedUploadAsset(
    {
      accountId: input.accountId,
      draftId: input.draftId,
      assetId: input.assetId,
      uploadId: input.uploadId,
      key: input.key,
    },
    resolved.store,
  );

  // Idempotent replay for already-completed asset
  if (asset.status === "uploaded" || asset.status === "verified") {
    return {
      location: asset.s3Key,
      asset,
      draftTotalBytes: draft.totalBytes,
    };
  }

  if (draft.status !== "open") {
    throw new UploadServiceError(
      409,
      "draft_not_open",
      "Draft is no longer open for uploads.",
    );
  }
  if (asset.status !== "uploading" || !asset.uploadId) {
    throw new UploadServiceError(
      409,
      "upload_not_active",
      "Upload session is not active.",
    );
  }

  const plan = computeMultipartPlan(
    asset.sizeBytes,
    resolved.limits.partSizeBytes,
    resolved.limits.maxPartsPerUpload,
  );

  if (!Array.isArray(input.parts) || input.parts.length === 0) {
    throw new UploadServiceError(400, "invalid_parts", "At least one uploaded part is required.");
  }
  if (input.parts.length !== plan.totalParts) {
    throw new UploadServiceError(
      400,
      "invalid_parts",
      `Expected ${plan.totalParts} parts, received ${input.parts.length}.`,
    );
  }

  const seenParts = new Set<number>();
  const normalizedParts: CompletedPartInput[] = [];
  for (const part of input.parts) {
    if (
      !Number.isInteger(part.partNumber) ||
      part.partNumber < 1 ||
      part.partNumber > plan.totalParts
    ) {
      throw new UploadServiceError(
        400,
        "invalid_parts",
        `Part number ${part.partNumber} is out of range 1..${plan.totalParts}.`,
      );
    }
    if (seenParts.has(part.partNumber)) {
      throw new UploadServiceError(
        400,
        "invalid_parts",
        `Duplicate part number ${part.partNumber}.`,
      );
    }
    const cleanEtag = part.etag.trim();
    if (!cleanEtag) {
      throw new UploadServiceError(
        400,
        "invalid_parts",
        `Missing ETag for part ${part.partNumber}.`,
      );
    }
    seenParts.add(part.partNumber);
    normalizedParts.push({ partNumber: part.partNumber, etag: cleanEtag });
  }
  normalizedParts.sort((a, b) => a.partNumber - b.partNumber);

  // 1. Assemble multipart object server-side on MinIO/S3
  try {
    await resolved.storage.completeMultipartUpload({
      bucket: resolved.privateBucket,
      key: asset.s3Key,
      uploadId: asset.uploadId,
      parts: normalizedParts,
    });
  } catch {
    throw new UploadServiceError(
      502,
      "storage_complete_failed",
      "Failed to complete multipart upload in object storage.",
    );
  }

  // 2. Verify actual object length via headObject (rejecting & cleaning up if over cap)
  const head = await resolved.storage.headObject({
    bucket: resolved.privateBucket,
    key: asset.s3Key,
  });
  if (!head) {
    await markAssetTerminal(resolved.store, asset.id, "rejected");
    throw new UploadServiceError(
      502,
      "object_missing",
      "Completed object could not be verified in storage.",
    );
  }

  const kindLimit = resolved.limits.perKind[asset.kind];
  if (head.contentLength <= 0) {
    await bestEffortDeleteObject(resolved.storage, resolved.privateBucket, asset.s3Key);
    await markAssetTerminal(resolved.store, asset.id, "rejected");
    throw new UploadServiceError(400, "empty_upload", "Uploaded object is empty.");
  }

  if (
    head.contentLength > asset.sizeBytes ||
    head.contentLength > kindLimit.maxFileBytes ||
    head.contentLength > resolved.limits.maxDraftBytes
  ) {
    await bestEffortDeleteObject(resolved.storage, resolved.privateBucket, asset.s3Key);
    await markAssetTerminal(resolved.store, asset.id, "rejected");
    throw new UploadServiceError(
      413,
      "size_cap_exceeded",
      "Uploaded object exceeds declared or permitted size limits.",
    );
  }

  // 3. Read ONLY first 64 bytes (Range 0-63) to validate magic bytes (never buffer full video)
  const parsedKey = parseDraftAssetS3Key(asset.s3Key);
  if (!parsedKey) {
    await bestEffortDeleteObject(resolved.storage, resolved.privateBucket, asset.s3Key);
    await markAssetTerminal(resolved.store, asset.id, "rejected");
    throw new UploadServiceError(500, "invalid_storage_key", "Stored object key is invalid.");
  }

  const rangeEnd = Math.min(
    resolved.limits.magicHeaderBytes - 1,
    head.contentLength - 1,
  );
  const headerStream = await resolved.storage.getObjectStream({
    bucket: resolved.privateBucket,
    key: asset.s3Key,
    range: { start: 0, end: rangeEnd },
  });

  if (!headerStream) {
    await bestEffortDeleteObject(resolved.storage, resolved.privateBucket, asset.s3Key);
    await markAssetTerminal(resolved.store, asset.id, "rejected");
    throw new UploadServiceError(
      502,
      "header_read_failed",
      "Could not inspect uploaded file header.",
    );
  }

  const headerBytes = await readBoundedHeader(
    headerStream.body,
    resolved.limits.magicHeaderBytes,
  );
  const magic = validateUploadedMagicBytes(headerBytes, {
    kind: asset.kind,
    ext: parsedKey.ext,
  });

  if (!magic.ok) {
    await bestEffortDeleteObject(resolved.storage, resolved.privateBucket, asset.s3Key);
    await markAssetTerminal(resolved.store, asset.id, "rejected");
    throw new UploadServiceError(
      422,
      "invalid_file_signature",
      `Uploaded file content does not match allowed .${parsedKey.ext} (${asset.kind}) signature.`,
    );
  }

  // 4. Atomically mark media_assets.status = 'uploaded' and update listing_drafts.total_bytes
  const finalized = await resolved.store.finalizeUploadedAsset({
    assetId: asset.id,
    draftId: asset.draftId,
    accountId: input.accountId,
    detectedMime: magic.detection.mime,
    actualSizeBytes: head.contentLength,
    maxDraftBytes: resolved.limits.maxDraftBytes,
  });

  if (!finalized.ok) {
    if (finalized.reason === "already_completed" && finalized.asset) {
      return {
        location: finalized.asset.s3Key,
        asset: finalized.asset,
        draftTotalBytes: finalized.draftTotalBytes ?? draft.totalBytes,
      };
    }

    await bestEffortDeleteObject(resolved.storage, resolved.privateBucket, asset.s3Key);
    await resolved.store
      .markAssetTerminal({ assetId: asset.id, status: "rejected" })
      .catch(() => undefined);

    if (finalized.reason === "draft_size_exceeded") {
      throw new UploadServiceError(
        413,
        "draft_size_exceeded",
        "Draft would exceed the 2 GB maximum total upload size.",
      );
    }
    throw new UploadServiceError(
      409,
      finalized.reason,
      "Upload could not be finalized for this draft.",
    );
  }

  return {
    location: finalized.asset.s3Key,
    asset: finalized.asset,
    draftTotalBytes: finalized.draftTotalBytes,
  };
}

export interface AbortMultipartUploadAssetInput {
  readonly accountId: string;
  readonly draftId: string;
  readonly assetId?: string;
  readonly uploadId: string;
  readonly key?: string;
}

export interface AbortMultipartUploadAssetResult {
  readonly assetId: string;
  readonly draftId: string;
  readonly status: "deleted";
  readonly draftTotalBytes: number;
}

/**
 * Abort an active multipart upload and clean up S3 + DB state cleanly.
 */
export async function abortMultipartUploadAsset(
  input: AbortMultipartUploadAssetInput,
  deps: UploadServiceDeps = {},
): Promise<AbortMultipartUploadAssetResult> {
  const resolved = resolveDeps(deps);
  await requireVerifiedAccount(input.accountId, resolved.store);

  const { asset, draft } = await resolveOwnedUploadAsset(
    {
      accountId: input.accountId,
      draftId: input.draftId,
      assetId: input.assetId,
      uploadId: input.uploadId,
      key: input.key,
    },
    resolved.store,
  );

  if (asset.status === "deleted") {
    return {
      assetId: asset.id,
      draftId: asset.draftId,
      status: "deleted",
      draftTotalBytes: draft.totalBytes,
    };
  }

  if (asset.status === "uploaded" || asset.status === "verified") {
    throw new UploadServiceError(
      409,
      "upload_already_completed",
      "Completed uploads cannot be aborted.",
    );
  }

  if (asset.uploadId) {
    await resolved.storage
      .abortMultipartUpload({
        bucket: resolved.privateBucket,
        key: asset.s3Key,
        uploadId: asset.uploadId,
      })
      .catch(() => undefined);
  }

  const { draftTotalBytes } = await markAssetTerminal(resolved.store, asset.id, "deleted");

  return {
    assetId: asset.id,
    draftId: asset.draftId,
    status: "deleted",
    draftTotalBytes,
  };
}

export interface ListDraftAssetsResult {
  readonly draft: ListingDraftRecord & {
    readonly maxDraftBytes: number;
    readonly remainingBytes: number;
  };
  readonly assets: MediaAssetRecord[];
}

/**
 * List the authenticated verified user's own draft metadata and non-deleted assets.
 */
export async function listDraftAssets(
  input: { readonly accountId: string; readonly draftId: string },
  deps: UploadServiceDeps = {},
): Promise<ListDraftAssetsResult> {
  const resolved = resolveDeps(deps);
  await requireVerifiedAccount(input.accountId, resolved.store);

  if (!isValidUuid(input.draftId)) {
    throw new UploadServiceError(400, "invalid_draft_id", "Invalid draftId.");
  }

  const found = await resolved.store.listDraftWithAssets(input.draftId);
  if (!found) {
    throw new UploadServiceError(404, "draft_not_found", "Draft not found.");
  }
  if (found.draft.accountId !== input.accountId) {
    throw new UploadServiceError(
      403,
      "forbidden",
      "You do not have access to this draft.",
    );
  }
  if (found.draft.status === "abandoned") {
    throw new UploadServiceError(410, "draft_expired", "This draft expired and its files were deleted.");
  }

  return {
    draft: {
      ...found.draft,
      maxDraftBytes: resolved.limits.maxDraftBytes,
      remainingBytes: Math.max(
        0,
        resolved.limits.maxDraftBytes - found.draft.totalBytes,
      ),
    },
    assets: found.assets,
  };
}
