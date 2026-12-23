import type { MultipartUploadRef, RetentionStoragePort } from "@/lib/storage";

/** The only prefix the sweep may delete under: one draft's raw intake media. */
const DRAFT_PREFIX = /^private\/drafts\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/$/;

/** `code` is stored on the task, so it never contains a key or a message. */
export class RetentionObjectError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "RetentionObjectError";
  }
}

export interface PurgeDraftObjectsInput {
  storage: RetentionStoragePort;
  bucket: string;
  prefix: string;
  /** Every key the database has reserved under the prefix. */
  assetKeys: readonly string[];
  signal: AbortSignal;
}

/**
 * Aborts every incomplete upload and deletes every object, version and delete marker under
 * the prefix, one page at a time and without reading a body. Returns only after a full
 * round found nothing. Safe to repeat: whatever is already gone is not listed.
 */
export async function purgeDraftObjects(
  input: PurgeDraftObjectsInput,
): Promise<{ objectsDeleted: number; uploadsAborted: number }> {
  const { storage, bucket, prefix, signal } = input;
  if (!DRAFT_PREFIX.test(prefix)) throw new RetentionObjectError("invalid_prefix");
  const assertOwned = (key: string) => {
    if (!key.startsWith(prefix)) throw new RetentionObjectError("key_outside_prefix");
  };
  input.assetKeys.forEach(assertOwned);

  let objectsDeleted = 0;
  let uploadsAborted = 0;
  let previous = "";

  for (;;) {
    signal.throwIfAborted();

    // MinIO (checked on 2025-10-15) lists incomplete uploads only for a complete key, so ask
    // for every reserved key too. Keys are reserved in the database before an upload starts.
    const uploads = new Map<string, MultipartUploadRef>();
    for (const p of [prefix, ...input.assetKeys]) {
      for (const upload of await storage.listMultipartUploads({ bucket, prefix: p, signal })) {
        assertOwned(upload.key);
        uploads.set(upload.uploadId, upload);
      }
    }
    for (const upload of uploads.values()) {
      signal.throwIfAborted();
      await storage.abortMultipartUpload({ bucket, ...upload, signal });
      uploadsAborted += 1;
    }

    let objects = await storage.listObjectVersions({ bucket, prefix, signal });
    if (objects.length === 0) objects = await storage.listObjectsByPrefix({ bucket, prefix, signal });
    if (uploads.size === 0 && objects.length === 0) return { objectsDeleted, uploadsAborted };

    // The same first page twice means the store accepted a delete and did not perform it.
    const page = JSON.stringify([[...uploads.keys()], objects]);
    if (page === previous) throw new RetentionObjectError("delete_not_effective");
    previous = page;

    if (objects.length > 0) {
      objects.forEach((o) => assertOwned(o.key));
      const { errors } = await storage.deleteObjectsBatch({ bucket, objects, signal });
      if (errors[0]) throw new RetentionObjectError(`delete_failed:${errors[0].code}`);
      objectsDeleted += objects.length;
    }
  }
}
