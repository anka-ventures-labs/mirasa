import { handleOpsRetentionRunsGet } from "@/lib/retention/ops-runs-handler";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleOpsRetentionRunsGet(request);
}
