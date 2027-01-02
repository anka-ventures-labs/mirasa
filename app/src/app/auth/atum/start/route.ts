import { handleStart } from "@/lib/atum/flow";
import { availabilityFor, json } from "@/lib/atum/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What this browser may use. Always 200, no database, no cookies. */
export const GET = (request: Request) => json(availabilityFor(request));
/** `{ intent, next, locale }` -> the address on Atum to open. */
export const POST = (request: Request) => handleStart(request);
