import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Run a media handler on Node's own request and response.
 *
 * Next removes Content-Encoding and Content-Length from everything an App Router route
 * returns (next/dist/server/send-response.js) and adds its own names to Vary. A stored Brotli
 * file would then arrive as unlabelled bytes. Pages API routes write to the raw response, so
 * tours and the engine are served from `src/pages/api/{media,engine}`.
 */
export async function sendFromHandler(
  req: IncomingMessage,
  res: ServerResponse,
  handle: (request: Request) => Promise<Response>,
): Promise<void> {
  let response: Response;
  try {
    const headers = new Headers();
    for (const name in req.headers) {
      const value = req.headers[name];
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    // Only the path matters here. Handlers read the host from its header.
    response = await handle(new Request(`http://localhost${req.url}`, { method: req.method, headers }));
  } catch (err) {
    console.error("[delivery] request failed", err);
    const policy = req.url?.startsWith("/engine/") ? "no-store" : "private, no-store";
    response = new Response(null, { status: 500, headers: { "Cache-Control": policy } });
  }

  // Client disconnected while headers/storage were resolving: tear down upstream body immediately.
  if (res.destroyed || res.writableEnded) {
    await response.body?.cancel().catch(() => undefined);
    return;
  }

  res.statusCode = response.status;
  response.headers.forEach((value, name) => res.setHeader(name, value));
  if (!response.body || req.method === "HEAD") {
    await response.body?.cancel().catch(() => undefined);
    res.end();
    return;
  }

  const upstream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
  const onClose = () => {
    if (!res.writableFinished && !upstream.destroyed) upstream.destroy();
  };
  res.once("close", onClose);
  try {
    await pipeline(upstream, res);
  } catch (err) {
    // The visitor left, or storage failed half way. The socket is closed either way, so a
    // short body cannot pass for a whole one.
    if ((err as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") {
      console.error("[delivery] stream failed", err);
    }
  } finally {
    res.off("close", onClose);
    if (!upstream.destroyed) upstream.destroy();
  }
}
