import { createHash, randomUUID } from "node:crypto";
import { SourceObjectChangedError } from "./types";
import type {
  AbortMultipartUploadInput,
  CompleteMultipartUploadInput,
  CompleteMultipartUploadResult,
  CopyObjectInput,
  CopyObjectResult,
  CreateMultipartUploadInput,
  CreateMultipartUploadResult,
  DeleteObjectInput,
  DeleteObjectsBatchInput,
  DeleteObjectsBatchResult,
  GetObjectStreamInput,
  GetObjectStreamResult,
  HeadObjectInput,
  HeadObjectResult,
  ListByPrefixInput,
  MultipartUploadRef,
  PresignPutObjectInput,
  PresignPutPartInput,
  PresignedUrlResult,
  PutObjectInput,
  PutObjectResult,
  RetentionStoragePort,
  StoredObjectRef,
} from "./types";

interface StoredObject {
  body: Buffer;
  contentType: string;
  etag: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
  lastModified: Date;
}

interface ActiveMultipartUpload {
  bucket: string;
  key: string;
  contentType: string;
  metadata?: Record<string, string>;
  parts: Map<number, { body: Buffer; etag: string }>;
}

function md5Hex(buf: Buffer): string {
  return createHash("md5").update(buf).digest("hex");
}

function objectMapKey(bucket: string, key: string): string {
  return `${bucket}\0${key}`;
}

function bufferToReadableStream(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (buf.byteLength > 0) {
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      }
      controller.close();
    },
  });
}

/**
 * In-memory fake StoragePort driver for fast, deterministic offline unit tests.
 */
export class MemoryStorageDriver implements RetentionStoragePort {
  private readonly objects = new Map<string, StoredObject>();
  private readonly uploads = new Map<string, ActiveMultipartUpload>();
  /** Newest last; `object: null` is a delete marker. Only kept for versioned buckets. */
  private readonly history = new Map<string, { versionId: string; object: StoredObject | null }[]>();
  private readonly versionedBuckets: ReadonlySet<string>;
  private readonly basePresignUrl: string;

  /** Test hook: keys whose bulk deletion fails, with the S3 error code to report. */
  readonly deleteErrors = new Map<string, string>();

  constructor(options: { basePresignUrl?: string; versionedBuckets?: readonly string[] } = {}) {
    this.versionedBuckets = new Set(options.versionedBuckets);
    this.basePresignUrl =
      options.basePresignUrl ?? "https://mirasa-uploads.test";
  }

  private write(bucket: string, key: string, object: StoredObject): void {
    const id = objectMapKey(bucket, key);
    this.objects.set(id, object);
    if (this.versionedBuckets.has(bucket)) {
      this.history.set(id, [...(this.history.get(id) ?? []), { versionId: randomUUID(), object }]);
    }
  }

  async putObject(input: PutObjectInput): Promise<PutObjectResult> {
    const body =
      typeof input.body === "string"
        ? Buffer.from(input.body, "utf8")
        : Buffer.from(input.body);
    const etag = md5Hex(body);
    this.write(input.bucket, input.key, {
      body,
      contentType: input.contentType,
      etag,
      cacheControl: input.cacheControl,
      metadata: input.metadata ? { ...input.metadata } : undefined,
      lastModified: new Date(),
    });
    return { etag, contentLength: body.byteLength };
  }

  async headObject(input: HeadObjectInput): Promise<HeadObjectResult | null> {
    const found = this.objects.get(objectMapKey(input.bucket, input.key));
    if (!found) return null;
    return {
      contentLength: found.body.byteLength,
      contentType: found.contentType,
      etag: found.etag,
      cacheControl: found.cacheControl,
      metadata: found.metadata ? { ...found.metadata } : undefined,
      lastModified: found.lastModified,
    };
  }

  async getObjectStream(
    input: GetObjectStreamInput,
  ): Promise<GetObjectStreamResult | null> {
    const found = this.objects.get(objectMapKey(input.bucket, input.key));
    if (!found) return null;

    const totalLength = found.body.byteLength;
    if (input.range) {
      const start = Math.max(0, input.range.start);
      const end = Math.min(totalLength - 1, input.range.end);
      if (start > end || start >= totalLength) {
        throw new Error(`Invalid byte range ${start}-${end} for length ${totalLength}`);
      }
      const slice = found.body.subarray(start, end + 1);
      return {
        body: bufferToReadableStream(slice),
        contentLength: slice.byteLength,
        totalLength,
        contentType: found.contentType,
        etag: found.etag,
        statusCode: 206,
        contentRange: `bytes ${start}-${end}/${totalLength}`,
        lastModified: found.lastModified,
      };
    }

    return {
      body: bufferToReadableStream(found.body),
      contentLength: totalLength,
      totalLength,
      contentType: found.contentType,
      etag: found.etag,
      statusCode: 200,
      lastModified: found.lastModified,
    };
  }

  async copyObject(input: CopyObjectInput): Promise<CopyObjectResult> {
    const src = this.objects.get(objectMapKey(input.sourceBucket, input.sourceKey));
    if (!src) {
      throw new Error(
        `Source object not found: ${input.sourceBucket}/${input.sourceKey}`,
      );
    }
    if (input.sourceEtag && src.etag !== input.sourceEtag) throw new SourceObjectChangedError();
    const copyBody = Buffer.from(src.body);
    this.write(input.destinationBucket, input.destinationKey, {
      body: copyBody,
      contentType: input.contentType,
      etag: src.etag,
      cacheControl: input.cacheControl,
      metadata: input.metadata ? { ...input.metadata } : undefined,
      lastModified: new Date(),
    });
    return { etag: src.etag };
  }

  async deleteObject(input: DeleteObjectInput): Promise<void> {
    const id = objectMapKey(input.bucket, input.key);
    this.objects.delete(id);
    if (this.versionedBuckets.has(input.bucket)) {
      this.history.set(id, [...(this.history.get(id) ?? []), { versionId: randomUUID(), object: null }]);
    }
  }

  async listObjectsByPrefix(input: ListByPrefixInput): Promise<StoredObjectRef[]> {
    input.signal?.throwIfAborted();
    return this.listKeys(input.bucket, input.prefix)
      .slice(0, input.maxKeys ?? 1000)
      .map((key) => ({ key }));
  }

  async listObjectVersions(input: ListByPrefixInput): Promise<StoredObjectRef[]> {
    input.signal?.throwIfAborted();
    const refs: StoredObjectRef[] = [];
    if (this.versionedBuckets.has(input.bucket)) {
      for (const [id, versions] of this.history) {
        const [bucket, key] = id.split("\0") as [string, string];
        if (bucket !== input.bucket || !key.startsWith(input.prefix)) continue;
        for (const v of versions) refs.push({ key, versionId: v.versionId });
      }
    } else {
      for (const key of this.listKeys(input.bucket, input.prefix)) refs.push({ key, versionId: "null" });
    }
    return refs.slice(0, input.maxKeys ?? 1000);
  }

  async listMultipartUploads(input: ListByPrefixInput): Promise<MultipartUploadRef[]> {
    input.signal?.throwIfAborted();
    // Like MinIO, which ignores a prefix that is not a complete object key.
    return this.openUploads(input.bucket, input.prefix)
      .filter((u) => u.key === input.prefix)
      .slice(0, input.maxKeys ?? 1000);
  }

  async deleteObjectsBatch(input: DeleteObjectsBatchInput): Promise<DeleteObjectsBatchResult> {
    input.signal?.throwIfAborted();
    const errors: DeleteObjectsBatchResult["errors"] = [];
    for (const ref of input.objects) {
      const code = this.deleteErrors.get(ref.key);
      if (code) {
        errors.push({ ...ref, code });
      } else if (this.versionedBuckets.has(input.bucket) && ref.versionId) {
        const id = objectMapKey(input.bucket, ref.key);
        const left = (this.history.get(id) ?? []).filter((v) => v.versionId !== ref.versionId);
        if (left.length > 0) this.history.set(id, left);
        else this.history.delete(id);
        const current = left.at(-1)?.object;
        if (current) this.objects.set(id, current);
        else this.objects.delete(id);
      } else {
        await this.deleteObject({ bucket: input.bucket, key: ref.key });
      }
    }
    return { errors };
  }

  async presignPutObject(
    input: PresignPutObjectInput,
  ): Promise<PresignedUrlResult> {
    const expiresInSeconds = input.expiresInSeconds ?? 300;
    const encodedKey = input.key
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const params = new URLSearchParams({
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Expires": String(expiresInSeconds),
      "X-Amz-Signature": md5Hex(
        Buffer.from(`${input.bucket}:${input.key}:${expiresInSeconds}`),
      ),
    });
    const headers: Record<string, string> = {
      "Content-Type": input.contentType,
    };
    if (input.contentLength !== undefined) {
      headers["Content-Length"] = String(input.contentLength);
    }
    return {
      url: `${this.basePresignUrl}/${encodeURIComponent(input.bucket)}/${encodedKey}?${params.toString()}`,
      method: "PUT",
      expiresInSeconds,
      headers,
    };
  }

  async presignPutPart(input: PresignPutPartInput): Promise<PresignedUrlResult> {
    const upload = this.uploads.get(input.uploadId);
    if (!upload || upload.bucket !== input.bucket || upload.key !== input.key) {
      throw new Error(`Unknown multipart uploadId: ${input.uploadId}`);
    }
    const expiresInSeconds = input.expiresInSeconds ?? 300;
    const encodedKey = input.key
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const params = new URLSearchParams({
      partNumber: String(input.partNumber),
      uploadId: input.uploadId,
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Expires": String(expiresInSeconds),
    });
    const headers: Record<string, string> = {};
    if (input.contentLength !== undefined) {
      headers["Content-Length"] = String(input.contentLength);
    }
    return {
      url: `${this.basePresignUrl}/${encodeURIComponent(input.bucket)}/${encodedKey}?${params.toString()}`,
      method: "PUT",
      expiresInSeconds,
      headers,
    };
  }

  async createMultipartUpload(
    input: CreateMultipartUploadInput,
  ): Promise<CreateMultipartUploadResult> {
    const uploadId = `mpu-${randomUUID()}`;
    this.uploads.set(uploadId, {
      bucket: input.bucket,
      key: input.key,
      contentType: input.contentType,
      metadata: input.metadata ? { ...input.metadata } : undefined,
      parts: new Map(),
    });
    return {
      uploadId,
      bucket: input.bucket,
      key: input.key,
    };
  }

  /**
   * Test helper: simulate uploading one part to an active multipart upload.
   */
  uploadPartSync(
    uploadId: string,
    partNumber: number,
    data: Buffer | Uint8Array | string,
  ): { etag: string } {
    const upload = this.uploads.get(uploadId);
    if (!upload) {
      throw new Error(`Unknown multipart uploadId: ${uploadId}`);
    }
    const body =
      typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    const etag = md5Hex(body);
    upload.parts.set(partNumber, { body, etag });
    return { etag };
  }

  async completeMultipartUpload(
    input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult> {
    const upload = this.uploads.get(input.uploadId);
    if (!upload || upload.bucket !== input.bucket || upload.key !== input.key) {
      throw new Error(`Unknown multipart uploadId: ${input.uploadId}`);
    }

    const sortedParts = [...input.parts].sort(
      (a, b) => a.partNumber - b.partNumber,
    );
    const buffers: Buffer[] = [];
    for (const part of sortedParts) {
      const stored = upload.parts.get(part.partNumber);
      if (!stored) {
        throw new Error(`Missing part ${part.partNumber} for upload ${input.uploadId}`);
      }
      if (stored.etag !== part.etag.replace(/^"+|"+$/g, "")) {
        throw new Error(`ETag mismatch on part ${part.partNumber}`);
      }
      buffers.push(stored.body);
    }

    const combined = Buffer.concat(buffers);
    const etag = `${md5Hex(combined)}-${sortedParts.length}`;
    this.write(input.bucket, input.key, {
      body: combined,
      contentType: upload.contentType,
      etag,
      metadata: upload.metadata,
      lastModified: new Date(),
    });
    this.uploads.delete(input.uploadId);

    return {
      etag,
      bucket: input.bucket,
      key: input.key,
    };
  }

  async abortMultipartUpload(input: AbortMultipartUploadInput): Promise<void> {
    this.uploads.delete(input.uploadId);
  }

  /** Test inspection helper: read raw Buffer stored in memory. */
  getBuffer(bucket: string, key: string): Buffer | null {
    const found = this.objects.get(objectMapKey(bucket, key));
    return found ? Buffer.from(found.body) : null;
  }

  /** Test inspection helper: list keys under a bucket and optional prefix. */
  listKeys(bucket: string, prefix = ""): string[] {
    const results: string[] = [];
    const bucketPrefix = `${bucket}\0`;
    for (const composite of this.objects.keys()) {
      if (composite.startsWith(bucketPrefix)) {
        const key = composite.slice(bucketPrefix.length);
        if (key.startsWith(prefix)) {
          results.push(key);
        }
      }
    }
    return results.sort();
  }

  /** Test inspection helper: check if multipart upload is still open. */
  hasActiveMultipartUpload(uploadId: string): boolean {
    return this.uploads.has(uploadId);
  }

  /** Test inspection helper: every open upload under a prefix. */
  openUploads(bucket: string, prefix = ""): MultipartUploadRef[] {
    return [...this.uploads]
      .filter(([, u]) => u.bucket === bucket && u.key.startsWith(prefix))
      .map(([uploadId, u]) => ({ key: u.key, uploadId }));
  }

  clear(): void {
    this.objects.clear();
    this.uploads.clear();
    this.history.clear();
    this.deleteErrors.clear();
  }
}
