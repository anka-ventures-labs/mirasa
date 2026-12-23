import { handleMiraQuickPost } from "@/lib/mira/quick-handler";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleMiraQuickPost(request);
}
