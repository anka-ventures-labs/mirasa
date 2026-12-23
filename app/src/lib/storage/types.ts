/**
 * Single S3-compatible storage port (§2.5).
 * Backed by `@aws-sdk/client-s3` (ASUS MinIO on Day 1, AWS S3 / Cloudflare R2 via env vars)
 * and an in-memory fake driver for fast offline unit tests.
 */

/** `copyObject` found other bytes at the source than the ones that were verified. */
export class SourceObjectChangedError extends Error {
  constructor() {
    super("Staged object changed");
    this.name = "SourceObjectChangedError";
  }
}

export interface StorageConfig {
  endpoint?: string;
  presignEndpoint?: string;
  region: string;
  forcePathStyle: boolean;
  privateBucket: string;
  publicBucket: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export interface ByteRange {
  start: number;
  end: number;
}

export interface PutObjectInput {
  bucket: string;
  key: string;
  body: Buffer | Uint8Array | string;
  contentType: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

export interface PutObjectResult {
  etag: string;
  contentLength: number;
}

export interface HeadObjectInput {
  bucket: string;
  key: string;
}

export interface HeadObjectResult {
  contentLength: number;
  contentType: string;
  etag: string;
  lastModified?: Date;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

export interface GetObjectStreamInput {
  bucket: string;
  key: string;
  range?: ByteRange;
}

export interface GetObjectStreamResult {
  body: ReadableStream<Uint8Array>;
  contentLength: number;
  totalLength: number;
  contentType: string;
  etag: string;
  statusCode: 200 | 206;
  /** Stored transport encoding. Published objects must not have one. */
  contentEncoding?: string;
  contentRange?: string;
  lastModified?: Date;
}

export interface CopyObjectInput {
  /** Copy only this exact object; otherwise throw `SourceObjectChangedError`. */
  sourceEtag?: string;
  sourceBucket: string;
  sourceKey: string;
  destinationBucket: string;
  destinationKey: string;
  contentType: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

export interface CopyObjectResult {
  etag: string;
}

export interface DeleteObjectInput {
  bucket: string;
  key: string;
}

export interface CreateMultipartUploadInput {
  bucket: string;
  key: string;
  contentType: string;
  metadata?: Record<string, string>;
}

export interface CreateMultipartUploadResult {
  uploadId: string;
  bucket: string;
  key: string;
}

export interface PresignPutPartInput {
  bucket: string;
  key: string;
  uploadId: string;
  partNumber: number;
  contentLength?: number;
  expiresInSeconds?: number;
}

export interface PresignPutObjectInput {
  bucket: string;
  key: string;
  contentType: string;
  contentLength?: number;
  expiresInSeconds?: number;
}

export interface PresignedUrlResult {
  url: string;
  method: "PUT";
  expiresInSeconds: number;
  headers: Record<string, string>;
}

export interface CompletedPartInput {
  partNumber: number;
  etag: string;
}

export interface CompleteMultipartUploadInput {
  bucket: string;
  key: string;
  uploadId: string;
  parts: readonly CompletedPartInput[];
}

export interface CompleteMultipartUploadResult {
  etag: string;
  bucket: string;
  key: string;
}

export interface AbortMultipartUploadInput {
  bucket: string;
  key: string;
  uploadId: string;
  signal?: AbortSignal;
}

export interface StoragePort {
  putObject(input: PutObjectInput): Promise<PutObjectResult>;
  headObject(input: HeadObjectInput): Promise<HeadObjectResult | null>;
  getObjectStream(input: GetObjectStreamInput): Promise<GetObjectStreamResult | null>;
  copyObject(input: CopyObjectInput): Promise<CopyObjectResult>;
  deleteObject(input: DeleteObjectInput): Promise<void>;
  presignPutObject(input: PresignPutObjectInput): Promise<PresignedUrlResult>;
  presignPutPart(input: PresignPutPartInput): Promise<PresignedUrlResult>;
  createMultipartUpload(
    input: CreateMultipartUploadInput,
  ): Promise<CreateMultipartUploadResult>;
  completeMultipartUpload(
    input: CompleteMultipartUploadInput,
  ): Promise<CompleteMultipartUploadResult>;
  abortMultipartUpload(input: AbortMultipartUploadInput): Promise<void>;
}

/** One page is at most 1,000 entries. */
export interface ListByPrefixInput {
  bucket: string;
  prefix: string;
  maxKeys?: number;
  signal?: AbortSignal;
}

export interface StoredObjectRef {
  key: string;
  /** Set for versions and delete markers; "null" is the version of an unversioned object. */
  versionId?: string;
}

export interface MultipartUploadRef {
  key: string;
  uploadId: string;
}

export interface DeleteObjectsBatchInput {
  bucket: string;
  objects: readonly StoredObjectRef[];
  signal?: AbortSignal;
}

export interface DeleteObjectsBatchResult {
  /** S3 answers 200 even when single keys fail, so callers must read this. */
  errors: { key: string; versionId?: string; code: string }[];
}

/**
 * Listing and bulk deletion, used only by the retention sweep. Each list call returns the
 * first page of what is there now: the sweep deletes a page and lists again until empty.
 */
export interface RetentionStoragePort extends StoragePort {
  listObjectsByPrefix(input: ListByPrefixInput): Promise<StoredObjectRef[]>;
  /** Includes noncurrent versions and delete markers. */
  listObjectVersions(input: ListByPrefixInput): Promise<StoredObjectRef[]>;
  listMultipartUploads(input: ListByPrefixInput): Promise<MultipartUploadRef[]>;
  deleteObjectsBatch(input: DeleteObjectsBatchInput): Promise<DeleteObjectsBatchResult>;
}
