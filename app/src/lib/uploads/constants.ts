/**
 * Upload allow-lists, per-kind / per-draft size caps, and opaque S3 key builders
 * strictly matching `contracts/mirasa.intake-1.schema.json` and §2.5.
 */

export type MediaKind = "photo" | "video" | "document";

export type DraftStatus = "open" | "submitted" | "abandoned";

export type MediaAssetStatus =
  | "uploading"
  | "uploaded"
  | "verified"
  | "rejected"
  | "deleted";

export const ALLOWED_EXTENSIONS_BY_KIND = {
  photo: ["jpeg", "jpg", "png", "webp", "heic", "avif"],
  video: ["mov", "mp4", "m4v", "webm"],
  document: ["pdf", "dwg", "dxf"],
} as const satisfies Record<MediaKind, readonly string[]>;

export type AllowedExtension =
  (typeof ALLOWED_EXTENSIONS_BY_KIND)[MediaKind][number];

const EXTENSION_TO_KIND = new Map<string, MediaKind>();
for (const [kind, exts] of Object.entries(ALLOWED_EXTENSIONS_BY_KIND) as Array<
  [MediaKind, readonly string[]]
>) {
  for (const ext of exts) {
    EXTENSION_TO_KIND.set(ext, kind);
  }
}

const DEFAULT_MIME_BY_EXT: Record<AllowedExtension, string> = {
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  avif: "image/avif",
  mov: "video/quicktime",
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  webm: "video/webm",
  pdf: "application/pdf",
  dwg: "image/vnd.dwg",
  dxf: "image/vnd.dxf",
};

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export interface KindUploadLimit {
  readonly maxCount: number;
  readonly maxFileBytes: number;
}

export interface UploadLimitsConfig {
  readonly maxDraftBytes: number;
  readonly partSizeBytes: number;
  readonly maxPartSizeBytes: number;
  readonly maxPartsPerUpload: number;
  readonly presignExpirySeconds: number;
  readonly magicHeaderBytes: number;
  readonly perKind: Record<MediaKind, KindUploadLimit>;
}

/**
 * Default upload limits per draft (§2.5, §6.1, T19).
 */
export const DEFAULT_UPLOAD_LIMITS: UploadLimitsConfig = {
  maxDraftBytes: 2 * GIB, // 2 GiB whole-draft cap
  partSizeBytes: 16 * MIB, // 16 MiB multipart chunk size
  maxPartSizeBytes: 16 * MIB, // Hard per-part cap
  maxPartsPerUpload: 10_000, // S3 hard ceiling
  presignExpirySeconds: 300, // Short-lived 5-minute presigned URLs (T21)
  magicHeaderBytes: 64, // Only inspect first 64 bytes via Range 0-63
  perKind: {
    photo: { maxCount: 40, maxFileBytes: 25 * MIB },
    video: { maxCount: 2, maxFileBytes: 800 * MIB },
    document: { maxCount: 5, maxFileBytes: 30 * MIB },
  },
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DRAFT_S3_KEY_RE =
  /^private\/drafts\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-z0-9]{2,5})$/i;

export function isValidUuid(value: string): boolean {
  return typeof value === "string" && UUID_RE.test(value);
}

/**
 * Extract a strictly validated, lowercase file extension (without leading dot)
 * from an untrusted filename, or null if unsupported/malformed.
 */
export function extractAllowedExtension(
  filename: string,
): AllowedExtension | null {
  if (typeof filename !== "string") return null;
  const trimmed = filename.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return null;
  const ext = base.slice(dotIdx + 1).toLowerCase();
  if (!EXTENSION_TO_KIND.has(ext)) return null;
  return ext as AllowedExtension;
}

export function inferMediaKindFromExtension(ext: string): MediaKind | null {
  return EXTENSION_TO_KIND.get(ext.toLowerCase()) ?? null;
}

export function defaultMimeForExtension(ext: AllowedExtension): string {
  return DEFAULT_MIME_BY_EXT[ext];
}

/**
 * Sanitize client filename strictly for informational metadata storage.
 * Original filenames are NEVER used in S3 keys (§2.5, T22).
 */
export function sanitizeOriginalFilename(raw: string): string {
  const withoutDirs = raw.replace(/\0/g, "").split(/[\\/]/).pop() ?? "";
  const cleaned = withoutDirs
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const safe = cleaned.length > 0 ? cleaned : "upload";
  return safe.slice(0, 255);
}

/**
 * Build a server-generated opaque S3 key under `private/drafts/<draftId>/<assetId>.<ext>`.
 * Rejects any non-UUID IDs or disallowed extensions (T22).
 */
export function buildDraftAssetS3Key(
  draftId: string,
  assetId: string,
  ext: AllowedExtension,
): string {
  if (!isValidUuid(draftId)) {
    throw new Error("Invalid draftId for draft S3 key");
  }
  if (!isValidUuid(assetId)) {
    throw new Error("Invalid assetId for draft S3 key");
  }
  const normalizedExt = ext.toLowerCase();
  if (!EXTENSION_TO_KIND.has(normalizedExt)) {
    throw new Error(`Disallowed extension for draft S3 key: ${ext}`);
  }
  return `private/drafts/${draftId.toLowerCase()}/${assetId.toLowerCase()}.${normalizedExt}`;
}

export function parseDraftAssetS3Key(s3Key: string): {
  draftId: string;
  assetId: string;
  ext: AllowedExtension;
} | null {
  if (typeof s3Key !== "string") return null;
  const match = DRAFT_S3_KEY_RE.exec(s3Key);
  if (!match) return null;
  const ext = match[3].toLowerCase();
  if (!EXTENSION_TO_KIND.has(ext)) return null;
  return {
    draftId: match[1].toLowerCase(),
    assetId: match[2].toLowerCase(),
    ext: ext as AllowedExtension,
  };
}

export interface PartPlan {
  readonly partSizeBytes: number;
  readonly totalParts: number;
  readonly lastPartBytes: number;
  expectedBytesForPart(partNumber: number): number;
}

/**
 * Compute deterministic S3 multipart bounds for a declared file size (§2.5):
 *   - part numbers: 1 .. ceil(declaredSizeBytes / partSizeBytes)
 *   - parts 1..(N-1): exact `partSizeBytes`
 *   - part N: exact remainder bytes
 */
export function computeMultipartPlan(
  declaredSizeBytes: number,
  partSizeBytes: number,
  maxPartsPerUpload = DEFAULT_UPLOAD_LIMITS.maxPartsPerUpload,
): PartPlan {
  if (!Number.isInteger(declaredSizeBytes) || declaredSizeBytes <= 0) {
    throw new Error("declaredSizeBytes must be a positive integer");
  }
  if (!Number.isInteger(partSizeBytes) || partSizeBytes <= 0) {
    throw new Error("partSizeBytes must be a positive integer");
  }
  const totalParts = Math.ceil(declaredSizeBytes / partSizeBytes);
  if (totalParts < 1 || totalParts > maxPartsPerUpload) {
    throw new Error(
      `Upload requires ${totalParts} parts which exceeds S3 limit (${maxPartsPerUpload})`,
    );
  }
  const remainder = declaredSizeBytes % partSizeBytes;
  const lastPartBytes = remainder === 0 ? partSizeBytes : remainder;

  return {
    partSizeBytes,
    totalParts,
    lastPartBytes,
    expectedBytesForPart(partNumber: number): number {
      if (
        !Number.isInteger(partNumber) ||
        partNumber < 1 ||
        partNumber > totalParts
      ) {
        throw new RangeError(
          `partNumber ${partNumber} out of range 1..${totalParts}`,
        );
      }
      return partNumber === totalParts ? lastPartBytes : partSizeBytes;
    },
  };
}
