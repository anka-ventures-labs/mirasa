import { createHash } from "node:crypto";

async function drain(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onChunk: (chunk: Uint8Array) => void,
): Promise<number | null> {
  const reader = stream.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes;
      if (!value) continue;
      bytes += value.byteLength;
      if (bytes > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      onChunk(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/** Read a whole object into memory, or return null as soon as it exceeds `limit` bytes. */
export async function readStreamToBuffer(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  const bytes = await drain(stream, limit, (chunk) => chunks.push(chunk));
  return bytes === null ? null : Buffer.concat(chunks);
}

/** True when a stream is exactly `expected`, without holding it in memory. */
export async function streamMatches(
  stream: ReadableStream<Uint8Array>,
  expected: { bytes: number; sha256: string },
): Promise<boolean> {
  const hash = createHash("sha256");
  const bytes = await drain(stream, expected.bytes, (chunk) => hash.update(chunk));
  return bytes === expected.bytes && hash.digest("hex") === expected.sha256;
}
