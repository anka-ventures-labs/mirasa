import { handleRetentionCronPost } from "@/lib/retention/cron-handler";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleRetentionCronPost(request);
}
