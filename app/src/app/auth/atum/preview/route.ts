import { handlePreview } from "@/lib/atum/flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** `?token=` opens the founder preview in this browser, `?clear=1` closes it. */
export const GET = (request: Request) => handlePreview(request);
