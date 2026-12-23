import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { handleQuestionReplyPost } from "@/lib/questions/service";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleQuestionReplyPost(request, {
    resolveSession: (req) => resolveAuthSessionFromHeaders(req.headers),
  });
}
