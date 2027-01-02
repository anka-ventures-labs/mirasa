import { handleCallback } from "@/lib/atum/flow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => handleCallback(request);
