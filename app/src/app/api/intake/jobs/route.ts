import { handleIntakeJobsGet } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleIntakeJobsGet(request);
}
