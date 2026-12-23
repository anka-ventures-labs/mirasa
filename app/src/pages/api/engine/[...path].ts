import type { NextApiRequest, NextApiResponse } from "next";
import { handleEngineRequest } from "@/lib/storage/engine-handler";
import { sendFromHandler } from "@/lib/storage/node-response";

export const config = { api: { bodyParser: false, responseLimit: false } };

/**
 * The shared player runtime: `<TOURS_ORIGIN>/engine/<engineId>/<filename>`, rewritten here by
 * next.config.ts. A Pages route on purpose, see `sendFromHandler`.
 */
export default function handler(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  return sendFromHandler(req, res, (request) => handleEngineRequest(request));
}
