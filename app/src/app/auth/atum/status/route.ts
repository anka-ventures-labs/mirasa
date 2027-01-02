import { handleStatus } from "@/lib/atum/flow";
import { notFound } from "@/lib/atum/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = () => notFound();
export const POST = (request: Request) => handleStatus(request);
