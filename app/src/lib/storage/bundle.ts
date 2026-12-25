import { z } from "zod";
import { sha256Hex } from "@/lib/security/verify";
import type { ByteRange } from "./types";

const SHA256_RE = /^[0-9a-f]{64}$/;
const SITE_ID_RE = /^[a-z0-9][a-z0-9-]{2,80}$/;
const VIEW_ID_RE = /^[a-z0-9_]+$/;
const PHOTO_PATH_RE = /^godot\/photos\/[0-9a-f]{64}\.jpg$/;
const FILE_PATH_RE = /^(?!\/)(?!bundle\.json$)(?!.*\.\.)[A-Za-z0-9_./-]+$/;
const ENGINE_VERSION_RE = /^[0-9]+\.[0-9]+(\.[0-9]+)?([a-z0-9.-]+)?$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const I18nTextSchema = z
  .object({
    vi: z.string().min(1).max(240),
    en: z.string().min(1).max(240),
  })
  .strict();

const PlanSourceSchema = z
  .object({
    title: z.string().min(1).max(240).optional(),
    url: z.string().url().nullable().optional(),
    sheet: z.string().min(1).max(240).optional(),
    stack: z.string().min(1).max(32).nullable().optional(),
    checked_at: z.string().regex(ISO_DATE_RE).optional(),
  })
  .strict();

const PlanSchema = z
  .object({
    status: z.enum(["verified", "estimated"]),
    source: PlanSourceSchema.nullable().optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    if (plan.status === "verified") {
      if (!plan.source || !plan.source.title || !plan.source.checked_at) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Verified plan status requires plan.source with title and checked_at",
          path: ["source"],
        });
      }
    }
  });

const ViewSchema = z
  .object({
    id: z.string().regex(VIEW_ID_RE),
    index: z.number().int().min(0),
    label: I18nTextSchema,
  })
  .strict();

const PhotoSchema = z
  .object({
    id: z.string().regex(SHA256_RE),
    order: z.number().int().min(1),
    path: z.string().regex(PHOTO_PATH_RE),
    sha256: z.string().regex(SHA256_RE),
    bytes: z.number().int().min(1),
    width: z.number().int().min(1),
    height: z.number().int().min(1),
    label: I18nTextSchema,
    view_id: z.string().regex(VIEW_ID_RE).nullable().optional(),
    sanitized: z.literal(true),
    exif_stripped: z.literal(true),
  })
  .strict();

const PosterSchema = z
  .object({
    path: z.literal("poster.jpg"),
    sha256: z.string().regex(SHA256_RE),
    bytes: z.number().int().min(1),
    width: z.number().int().min(320),
    height: z.number().int().min(180),
  })
  .strict();

/** Taken inside the tour. The poster is always a real photo; this one is always a render. */
const StillSchema = z
  .object({
    path: z.literal("tour-still.jpg"),
    sha256: z.string().regex(SHA256_RE),
    bytes: z.number().int().min(1),
    width: z.number().int().min(960),
    height: z.number().int().min(540),
  })
  .strict();

const OgImageSchema = z
  .object({
    path: z.literal("og.jpg"),
    sha256: z.string().regex(SHA256_RE),
    bytes: z.number().int().min(1),
    width: z.literal(1200),
    height: z.literal(630),
  })
  .strict();

const VideoSchema = z
  .object({
    path: z.literal("video/walkthrough-720p.mp4"),
    sha256: z.string().regex(SHA256_RE),
    bytes: z.number().int().min(1),
    width: z.number().int().min(320).max(1920),
    height: z.number().int().min(320).max(1920),
    duration_sec: z.number().positive(),
    codec: z.literal("h264"),
    audio_stripped: z.literal(true),
    fast_start: z.literal(true),
  })
  .strict();

const FileEntrySchema = z
  .object({
    path: z.string().regex(FILE_PATH_RE),
    bytes: z.number().int().min(0),
    sha256: z.string().regex(SHA256_RE),
    content_type: z.string().min(3).max(120),
  })
  .strict();

const REQUIRED_GODOT_PATHS = [
  "godot/index.html",
  "godot/index.js",
  "godot/index.wasm",
  "godot/index.pck",
  "godot/blueprint.png",
] as const;

/** Every scene pack a player may ask for. `index.pck` is always present. */
export const SCENE_PACK_PATHS = [
  "godot/index.pck",
  "godot/unit.mobile.pck",
  "godot/unit.desktop.pck",
] as const;

const SIDECAR_SOURCES: ReadonlySet<string> = new Set(["godot/index.html", ...SCENE_PACK_PATHS]);

/** Path of the approved Brotli sibling of a file, or null when it may not have one. */
export function sidecarPathFor(path: string): string | null {
  return SIDECAR_SOURCES.has(path) ? `${path}.br` : null;
}

/** The file an approved `.br` sibling stands for, or null for every other path. */
export function sidecarSourceOf(path: string): string | null {
  const source = path.endsWith(".br") ? path.slice(0, -3) : "";
  return SIDECAR_SOURCES.has(source) ? source : null;
}

const GODOT_ROOT_FILE_RE = /^godot\/[A-Za-z0-9_.-]+\.(?:html|js|wasm|png|ico|svg)$/;
// An encoding suffix anywhere in a name, as in `index.pck.br.js`.
const ENCODED_NAME_RE = /\.(?:br|gz|zst)(?:\.|$)/i;

function isApprovedExportPath(path: string): boolean {
  if ((SCENE_PACK_PATHS as readonly string[]).includes(path)) return true;
  if (sidecarSourceOf(path)) return true;
  return PHOTO_PATH_RE.test(path) || (GODOT_ROOT_FILE_RE.test(path) && !ENCODED_NAME_RE.test(path));
}

/**
 * Strict Zod validator conforming to `contracts/mirasa.tour-bundle-1.schema.json`
 * plus cross-field integrity checks (digest/path parity, view references, no duplicate files).
 */
export const TourBundleManifestSchema = z
  .object({
    schema: z.literal("mirasa.tour-bundle/1"),
    listing_key: z.string().min(8).max(128),
    site_id: z.string().regex(SITE_ID_RE),
    bundle_version: z.number().int().min(1).optional(),
    engine: z
      .object({
        name: z.literal("godot"),
        version: z.string().regex(ENGINE_VERSION_RE),
        template_sha256: z.string().regex(SHA256_RE).optional(),
      })
      .strict(),
    bridge_protocol: z.literal("mirasa.tour/1"),
    source_commit: z.string().regex(COMMIT_RE),
    created_at: z.string().datetime({ offset: true }),
    initial_bytes: z.number().int().min(1),
    plan: PlanSchema,
    views: z.array(ViewSchema).min(1),
    photos: z.array(PhotoSchema),
    poster: PosterSchema,
    still: StillSchema.optional(),
    og_image: OgImageSchema,
    video: VideoSchema.nullable().optional(),
    files: z.array(FileEntrySchema).min(5),
  })
  .strict()
  .superRefine((bundle, ctx) => {
    const fileMap = new Map<string, z.infer<typeof FileEntrySchema>>();
    for (let i = 0; i < bundle.files.length; i += 1) {
      const f = bundle.files[i];
      if (!isApprovedExportPath(f.path) &&
          f.path !== "poster.jpg" && f.path !== "og.jpg" && f.path !== bundle.still?.path && f.path !== bundle.video?.path) {
        ctx.addIssue({ code: "custom", path: ["files", i, "path"], message: "Unexpected export file" });
      }
      if (fileMap.has(f.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate file path in manifest.files: ${f.path}`,
          path: ["files", i, "path"],
        });
      }
      if (f.path.includes("//") || f.path.includes("\\")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unsafe file path in manifest.files: ${f.path}`,
          path: ["files", i, "path"],
        });
      }
      fileMap.set(f.path, f);
    }

    for (const reqPath of REQUIRED_GODOT_PATHS) {
      if (!fileMap.has(reqPath)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Missing required Godot export file in manifest.files: ${reqPath}`,
          path: ["files"],
        });
      }
    }

    for (let i = 0; i < bundle.files.length; i += 1) {
      const f = bundle.files[i];
      const source = sidecarSourceOf(f.path);
      if (!source) continue;
      if (!fileMap.has(source)) {
        ctx.addIssue({ code: "custom", path: ["files", i, "path"], message: `Brotli sidecar without its identity file: ${f.path}` });
      }
      if (f.content_type !== "application/octet-stream" || f.bytes < 1) {
        ctx.addIssue({ code: "custom", path: ["files", i], message: `Brotli sidecar must be non-empty application/octet-stream: ${f.path}` });
      }
    }

    // The player picks one of the two at run time, so a bundle has both or neither.
    if (fileMap.has(SCENE_PACK_PATHS[1]) !== fileMap.has(SCENE_PACK_PATHS[2])) {
      ctx.addIssue({ code: "custom", path: ["files"], message: "unit.mobile.pck and unit.desktop.pck must be published together" });
    }

    const photos = new Set(bundle.photos.map((photo) => photo.path));
    for (const path of fileMap.keys()) {
      if (PHOTO_PATH_RE.test(path) && !photos.has(path)) {
        ctx.addIssue({ code: "custom", path: ["files"], message: "Gallery file absent from photos" });
      }
    }
    const viewIds = new Set(bundle.views.map((v) => v.id));

    for (let i = 0; i < bundle.photos.length; i += 1) {
      const photo = bundle.photos[i];
      if (photo.id !== photo.sha256) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Photo id must match sha256`,
          path: ["photos", i, "id"],
        });
      }
      if (photo.path !== `godot/photos/${photo.sha256}.jpg`) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Photo path must match godot/photos/<sha256>.jpg`,
          path: ["photos", i, "path"],
        });
      }
      if (photo.view_id && !viewIds.has(photo.view_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Photo references unknown view_id '${photo.view_id}'`,
          path: ["photos", i, "view_id"],
        });
      }
      const fileEntry = fileMap.get(photo.path);
      if (
        !fileEntry ||
        fileEntry.sha256 !== photo.sha256 ||
        fileEntry.bytes !== photo.bytes
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Photo '${photo.path}' missing or mismatched in manifest.files`,
          path: ["photos", i],
        });
      }
    }

    const posterFile = fileMap.get(bundle.poster.path);
    if (
      !posterFile ||
      posterFile.sha256 !== bundle.poster.sha256 ||
      posterFile.bytes !== bundle.poster.bytes
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "poster.jpg missing or mismatched in manifest.files",
        path: ["poster"],
      });
    }

    if (bundle.still) {
      const stillFile = fileMap.get(bundle.still.path);
      if (stillFile?.sha256 !== bundle.still.sha256 || stillFile.bytes !== bundle.still.bytes) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "tour-still.jpg missing or mismatched in manifest.files",
          path: ["still"],
        });
      }
      if (bundle.files.some((f) => f.path !== bundle.still!.path && f.sha256 === bundle.still!.sha256)) {
        ctx.addIssue({ code: "custom", path: ["still"], message: "tour-still.jpg is a copy of a real photo" });
      }
    }

    const ogFile = fileMap.get(bundle.og_image.path);
    if (
      !ogFile ||
      ogFile.sha256 !== bundle.og_image.sha256 ||
      ogFile.bytes !== bundle.og_image.bytes
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "og.jpg missing or mismatched in manifest.files",
        path: ["og_image"],
      });
    }

    if (bundle.video) {
      const videoFile = fileMap.get(bundle.video.path);
      if (
        !videoFile ||
        videoFile.sha256 !== bundle.video.sha256 ||
        videoFile.bytes !== bundle.video.bytes
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "video/walkthrough-720p.mp4 missing or mismatched in manifest.files",
          path: ["video"],
        });
      }
    }
  });

export type TourBundleManifest = z.infer<typeof TourBundleManifestSchema>;
export type TourBundleFileEntry = z.infer<typeof FileEntrySchema>;

/**
 * Deterministic canonical JSON serialization (recursively sorted object keys).
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`)
    .join(",")}}`;
}

/**
 * Canonical SHA-256 digest of a tour bundle manifest (`bundleSha`).
 */
export function computeBundleSha256(manifest: TourBundleManifest): string {
  return sha256Hex(canonicalizeJson(manifest));
}

/**
 * Idempotent publication key: `sha256(listingId || bundleSha)`.
 */
export function computePublicationKey(listingId: string, bundleSha: string): string {
  return sha256Hex(`${listingId}:${bundleSha}`);
}

export type ParsedRangeResult =
  | { ok: true; range: ByteRange }
  | { ok: false; reason: "malformed" | "unsatisfiable" };

/**
 * Parse a single HTTP `Range: bytes=...` header per RFC 9110 §14.1.2.
 * Rejects multi-range requests cleanly.
 */
export function parseHttpRangeHeader(
  headerValue: string,
  totalBytes: number,
): ParsedRangeResult {
  if (totalBytes <= 0) {
    return { ok: false, reason: "unsatisfiable" };
  }
  const trimmed = headerValue.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) {
    return { ok: false, reason: "malformed" };
  }
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) {
    return { ok: false, reason: "malformed" };
  }
  const dashIdx = spec.indexOf("-");
  if (dashIdx === -1) {
    return { ok: false, reason: "malformed" };
  }

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (startStr === "" && endStr === "") {
    return { ok: false, reason: "malformed" };
  }

  if (startStr === "") {
    // Suffix byte range: bytes=-<N>
    if (!/^\d+$/.test(endStr)) return { ok: false, reason: "malformed" };
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { ok: false, reason: "unsatisfiable" };
    }
    const start = Math.max(0, totalBytes - suffixLen);
    return { ok: true, range: { start, end: totalBytes - 1 } };
  }

  if (!/^\d+$/.test(startStr)) {
    return { ok: false, reason: "malformed" };
  }
  const start = Number.parseInt(startStr, 10);
  if (!Number.isSafeInteger(start) || start < 0) {
    return { ok: false, reason: "malformed" };
  }
  if (start >= totalBytes) {
    return { ok: false, reason: "unsatisfiable" };
  }

  if (endStr === "") {
    return { ok: true, range: { start, end: totalBytes - 1 } };
  }

  if (!/^\d+$/.test(endStr)) {
    return { ok: false, reason: "malformed" };
  }
  const requestedEnd = Number.parseInt(endStr, 10);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return { ok: false, reason: "unsatisfiable" };
  }

  return {
    ok: true,
    range: { start, end: Math.min(requestedEnd, totalBytes - 1) },
  };
}
