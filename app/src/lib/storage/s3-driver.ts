import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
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
  StorageConfig,
  StoredObjectRef,
} from "./types";

const DEFAULT_PRESIGN_EXPIRY_SECONDS = 300;

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.name === "NotFound" ||
    e.name === "NoSuchKey" ||
    e.Code === "NoSuchKey" ||
    e.Code === "NotFound" ||
    e.$metadata?.httpStatusCode === 404
  );
}

function normalizeEtag(etag?: string): string {
  if (!etag) return "";
  return etag.replace(/^"+|"+$/g, "");
}

function encodeCopySource(bucket: string, key: string): string {
  const encodedKey = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${encodeURIComponent(bucket)}/${encodedKey}`;
}

function parseTotalLengthFromContentRange(
  contentRange: string | undefined,
  fallbackLength: number,
): number {
  if (!contentRange) return fallbackLength;
  const slashIdx = contentRange.lastIndexOf("/");
  if (slashIdx === -1) return fallbackLength;
  const parsed = Number.parseInt(contentRange.slice(slashIdx + 1), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallbackLength;
}

function toWebReadableStream(body: unknown): ReadableStream<Uint8Array> {
  if (!body) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  }

  const maybeSdkStream = body as {
    transformToWebStream?: () => ReadableStream<Uint8Array>;
  };
  if (typeof maybeSdkStream.transformToWebStream === "function") {
    return maybeSdkStream.transformToWebStream();
  }

  if (body instanceof ReadableStream) {
    return body as ReadableStream<Uint8Array>;
  }

  if (body instanceof Readable) {
    return Readable.toWeb(body) as ReadableStream<Uint8Array>;
  }

  throw new Error("Unsupported S3 object body stream type");
}

function buildS3Client(config: StorageConfig, endpointOverride?: string): S3Client {
  const endpoint = endpointOverride ?? config.endpoint;
  const credentials =
    config.accessKeyId && config.secretAccessKey
      ? {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey,
        }
      : undefined;

  return new S3Client({
    region: config.region,
    endpoint,
    forcePathStyle: config.forcePathStyle,
    credentials,
  });
}

/**
 * Single S3-compatible storage driver (§2.5).
 * Speaks to ASUS MinIO (`forcePathStyle: true`) on Day 1 and AWS S3 / R2 by env vars later.
 */
export class S3StorageDriver implements RetentionStoragePort {
  private readonly client: S3Client;
  private readonly presignClient: S3Client;

  constructor(config: StorageConfig) {
    this.client = buildS3Client(config, config.endpoint);
    this.presignClient =
      config.presignEndpoint && config.presignEndpoint !== config.endpoint
        ? buildS3Client(config, config.presignEndpoint)
        : this.client;
  }

  async putObject(input: PutObjectInput): Promise<PutObjectResult> {
    const bodyBuf =
      typeof input.body === "string"
        ? Buffer.from(input.body, "utf8")
        : Buffer.from(input.body);

    const out = await this.client.send(
      new PutObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
        Body: bodyBuf,
        ContentType: input.contentType,
        ContentLength: bodyBuf.byteLength,
        CacheControl: input.cacheControl,
        Metadata: input.metadata,
      }),
    );

    return {
      etag: normalizeEtag(out.ETag),
      contentLength: bodyBuf.byteLength,
    };
  }

  async headObject(input: HeadObjectInput): Promise<HeadObjectResult | null> {
    try {
      const out = await this.client.send(
        new HeadObjectCommand({
          Bucket: input.bucket,
          Key: input.key,
        }),
      );
      return {
        contentLength: out.ContentLength ?? 0,
        contentType: out.ContentType ?? "application/octet-stream",
        etag: normalizeEtag(out.ETag),
        lastModified: out.LastModified,
        cacheControl: out.CacheControl,
        metadata: out.Metadata,
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  async getObjectStream(
    input: GetObjectStreamInput,
  ): Promise<GetObjectStreamResult | null> {
    try {
      const rangeHeader = input.range
        ? `bytes=${input.range.start}-${input.range.end}`
        : undefined;

      const out = await this.client.send(
        new GetObjectCommand({
          Bucket: input.bucket,
          Key: input.key,
          Range: rangeHeader,
        }),
      );

      const contentLength = out.ContentLength ?? 0;
      const isPartial = Boolean(input.range || out.ContentRange);
      const totalLength = parseTotalLengthFromContentRange(
        out.ContentRange,
        contentLength,
      );

      return {
        body: toWebReadableStream(out.Body),
        contentLength,
        totalLength,
        contentType: out.ContentType ?? "application/octet-stream",
        etag: normalizeEtag(out.ETag),
        statusCode: isPartial ? 206 : 200,
        contentRange: out.ContentRange,
        contentEncoding: out.ContentEncoding || undefined,
        lastModified: out.LastModified,
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  async copyObject(input: CopyObjectInput): Promise<CopyObjectResult> {
    // REPLACE drops any Content-Encoding the uploader stored: published objects are raw bytes.
    const out = await this.client.send(
      new CopyObjectCommand({
        Bucket: input.destinationBucket,
        Key: input.destinationKey,
        CopySourceIfMatch: input.sourceEtag ? `"${input.sourceEtag}"` : undefined,
        CopySource: encodeCopySource(input.sourceBucket, input.sourceKey),
        ContentType: input.contentType,
        CacheControl: input.cacheControl,
        Metadata: input.metadata,
        MetadataDirective: "REPLACE",
      }),
    ).catch((err: unknown) => {
      if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412) {
        throw new SourceObjectChangedError();
      }
      throw err;
    });

    return {
      etag: normalizeEtag(out.CopyObjectResult?.ETag),
    };
  }

  async deleteObject(input: DeleteObjectInput): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: input.bucket,
        Key: input.key,
      }),
    );
  }

  async presignPutObject(
    input: PresignPutObjectInput,
  ): Promise<PresignedUrlResult> {
    const expiresInSeconds =
      input.expiresInSeconds ?? DEFAULT_PRESIGN_EXPIRY_SECONDS;
    const command = new PutObjectCommand({
      Bucket: input.bucket,
      Key: input.key,
      ContentType: input.contentType,
      ...(input.contentLength !== undefined
        ? { ContentLength: input.contentLength }
        : {}),
    });

    const url = await getSignedUrl(this.presignClient, command, {
      expiresIn: expiresInSeconds,
    });

    const headers: Record<string, string> = {
      "Content-Type": input.contentType,
    };
    if (input.contentLength !== undefined) {
      headers["Content-Length"] = String(input.contentLength);
    }

    return {
      url,
      method: "PUT",
      expiresInSeconds,
      headers,
    };
  }

  async presignPutPart(input: PresignPutPartInput): Promise<PresignedUrlResult> {
    const expiresInSeconds =
      input.expiresInSeconds ?? DEFAULT_PRESIGN_EXPIRY_SECONDS;
    const command = new UploadPartCommand({
      Bucket: input.bucket,
      Key: input.key,
      UploadId: input.uploadId,
      PartNumber: input.partNumber,
      ...(input.contentLength !== undefined
        ? { ContentLength: input.contentLength }
        : {}),
    });

    const url = await getSignedUrl(this.presignClient, command, {
      expiresIn: expiresInSeconds,
    });

    const headers: Record<string, string> = {};
    if (input.contentLength !== undefined) {
      headers["Content-Length"] = String(input.contentLength);
    }

    return {
      url,
      method: "PUT",
      expiresInSeconds,
      headers,
    };
  }

  async createMultipartUpload(
    input: CreateMultipartUploadInput,
  ): Promise<CreateMultipartUploadResult> {
    const out = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: input.bucket,
        Key: input.key,
        ContentType: input.contentType,
        Metadata: input.metadata,
      }),
    );
    if (!out.UploadId) {
      throw new Error("S3 CreateMultipartUpload returned no UploadId");
    }
    return {
      uploadId: out.UploadId,
      bucket: input.bucket,
      key: input.key,
    };
  }

  async completeMultipartUpload(
    input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult> {
    const out = await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: input.bucket,
        Key: input.key,
        UploadId: input.uploadId,
        MultipartUpload: {
          Parts: input.parts.map((part) => ({
            PartNumber: part.partNumber,
            ETag: part.etag,
          })),
        },
      }),
    );
    return {
      etag: normalizeEtag(out.ETag),
      bucket: input.bucket,
      key: input.key,
    };
  }

  async abortMultipartUpload(input: AbortMultipartUploadInput): Promise<void> {
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: input.bucket,
          Key: input.key,
          UploadId: input.uploadId,
        }),
        { abortSignal: input.signal },
      );
    } catch (err) {
      // Already completed or aborted. A missing bucket is still an error.
      if ((err as { name?: string }).name !== "NoSuchUpload") throw err;
    }
  }

  async listObjectsByPrefix(input: ListByPrefixInput): Promise<StoredObjectRef[]> {
    const out = await this.client.send(
      new ListObjectsV2Command({
        Bucket: input.bucket,
        Prefix: input.prefix,
        MaxKeys: input.maxKeys ?? 1000,
      }),
      { abortSignal: input.signal },
    );
    return (out.Contents ?? []).flatMap((o) => (o.Key ? [{ key: o.Key }] : []));
  }

  async listObjectVersions(input: ListByPrefixInput): Promise<StoredObjectRef[]> {
    const out = await this.client.send(
      new ListObjectVersionsCommand({
        Bucket: input.bucket,
        Prefix: input.prefix,
        MaxKeys: input.maxKeys ?? 1000,
      }),
      { abortSignal: input.signal },
    );
    return [...(out.Versions ?? []), ...(out.DeleteMarkers ?? [])].flatMap((v) =>
      v.Key ? [{ key: v.Key, versionId: v.VersionId }] : [],
    );
  }

  async listMultipartUploads(input: ListByPrefixInput): Promise<MultipartUploadRef[]> {
    const out = await this.client.send(
      new ListMultipartUploadsCommand({
        Bucket: input.bucket,
        Prefix: input.prefix,
        MaxUploads: input.maxKeys ?? 1000,
      }),
      { abortSignal: input.signal },
    );
    return (out.Uploads ?? []).flatMap((u) =>
      u.Key && u.UploadId ? [{ key: u.Key, uploadId: u.UploadId }] : [],
    );
  }

  async deleteObjectsBatch(input: DeleteObjectsBatchInput): Promise<DeleteObjectsBatchResult> {
    if (input.objects.length === 0) return { errors: [] };
    const out = await this.client.send(
      new DeleteObjectsCommand({
        Bucket: input.bucket,
        Delete: {
          Objects: input.objects.map((o) => ({ Key: o.key, VersionId: o.versionId })),
          Quiet: true,
        },
      }),
      { abortSignal: input.signal },
    );
    return {
      errors: (out.Errors ?? []).map((e) => ({
        key: e.Key ?? "",
        versionId: e.VersionId,
        code: e.Code ?? "Unknown",
      })),
    };
  }
}
