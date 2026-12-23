import { handleBudgetAlertCron } from "./handler";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handleBudgetAlertCron(request);
}
