import type { NextApiRequest, NextApiResponse } from "next";
import { DEFAULT_APP_ORIGIN, DEFAULT_TOURS_ORIGIN } from "@/lib/listings/config";
import { handleMediaRequest } from "@/lib/storage/media-handler";
import { sendFromHandler } from "@/lib/storage/node-response";

export const config = { api: { bodyParser: false, responseLimit: false } };

/**
 * Gated tours: `<TOURS_ORIGIN>/tours/<key>/<bundleSha>/<asset>`, rewritten here by
 * next.config.ts. A Pages route on purpose, see `sendFromHandler`. Middleware blocks both
 * `/tours/*` and `/api/media/*` on the app origin in production and strips cookies and
 * credentials on the tours origin.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  // Next rewrites are case-insensitive. Enforce the original URL and host again
  // here, even if a spelling the middleware did not recognise reached this route.
  if (process.env.NODE_ENV === "production") {
    const tours = new URL(process.env.TOURS_ORIGIN || DEFAULT_TOURS_ORIGIN).host;
    const app = new URL(process.env.APP_ORIGIN || DEFAULT_APP_ORIGIN).host;
    const path = req.url?.split("?", 1)[0] ?? "";
    if (tours === app || req.headers.host?.toLowerCase() !== tours || !path.startsWith("/tours/")) {
      res.setHeader("Cache-Control", "private, no-store");
      res.statusCode = 404;
      res.end();
      return Promise.resolve();
    }
    return sendFromHandler(req, res, (request) => handleMediaRequest(request, path.slice(1).split("/")));
  }
  return sendFromHandler(req, res, (request) => handleMediaRequest(request, [req.query.path ?? []].flat()));
}
