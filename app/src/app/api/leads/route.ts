import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { handleLeadsPost } from "@/lib/leads/service";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleLeadsPost(request, {
    resolveSession: (req) => resolveAuthSessionFromHeaders(req.headers),
  });
}
