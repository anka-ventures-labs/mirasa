import { handleOutboxCronPost } from "@/lib/notify/cron-handler";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleOutboxCronPost(request);
}
