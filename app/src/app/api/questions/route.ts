import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { handleQuestionsPost } from "@/lib/questions/service";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleQuestionsPost(request, {
    resolveSession: (req) => resolveAuthSessionFromHeaders(req.headers),
  });
}
