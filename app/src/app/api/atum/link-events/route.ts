import { handleLinkEvent } from "@/lib/atum/lifecycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Signed `atum.app-lifecycle/2` events from the Atum platform. */
export const POST = (request: Request) => handleLinkEvent(request);
