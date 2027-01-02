import { createAtumLifecycleHandler, loadEd25519KeyRingFromEnv } from "@anka-ventures/expert-atum-id/lifecycle";
import { requirePool } from "@/lib/db/pool";

type Env = Record<string, string | undefined>;

const refuse = (error: string, status: number) =>
  Response.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

/**
 * `atum.app-lifecycle/2` receiver. The SDK checks the bearer token, size, signature,
 * issuer, audience, app and version before `apply` runs; SQL makes the event idempotent.
 * A missing setting refuses everything. A conflict throws, which the SDK answers with 503,
 * so Atum retries and then dead-letters it instead of taking it as applied.
 */
export async function handleLinkEvent(request: Request, env: Env = process.env): Promise<Response> {
  const get = (name: string) => env[name]?.trim() ?? "";
  let handler: (request: Request) => Promise<Response>;
  try {
    const publicKeys = loadEd25519KeyRingFromEnv(env, { prefix: "ATUM_LIFECYCLE", ringName: "lifecycle" });
    const bearerToken = get("ATUM_LIFECYCLE_TOKEN_CURRENT");
    const prior = get("ATUM_LIFECYCLE_TOKEN_PREVIOUS");
    if (!publicKeys.has(get("ATUM_LIFECYCLE_KEY_ID_CURRENT")) || !bearerToken ||
        !get("ATUM_PLATFORM_ISSUER") || !get("ATUM_LIFECYCLE_AUDIENCE") || !get("ATUM_APP_ID") || !get("ATUM_APP_VERSION_ID")) {
      return refuse("lifecycle_unconfigured", 503);
    }
    handler = createAtumLifecycleHandler({
      bearerToken,
      ...(prior ? { priorBearerTokens: [prior] } : {}),
      issuer: get("ATUM_PLATFORM_ISSUER"),
      audience: get("ATUM_LIFECYCLE_AUDIENCE"),
      appId: get("ATUM_APP_ID"),
      appVersionId: get("ATUM_APP_VERSION_ID"),
      // People linked through an earlier version can still disconnect.
      priorUnlinkVersions: get("ATUM_LIFECYCLE_PRIOR_APP_VERSION_IDS").split(",").map((id) => id.trim()).filter(Boolean),
      publicKeys,
      async apply({ payload, payloadSha256 }) {
        const { event } = payload;
        const { data } = event;
        try {
          const res = await requirePool("auth").query<{ outcome: "applied" | "replayed" }>(
            `SELECT outcome FROM public.atum_lifecycle_apply($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              event.event_id, event.type, payloadSha256, "claim_id" in data ? data.claim_id : null, data.pairwise_subject, data.installation_id,
              data.external_account_ref_hash, data.link_epoch, "reason" in data ? data.reason : null,
            ],
          );
          return res.rows[0]!.outcome;
        } catch (error) {
          console.error(`[atum] lifecycle event not applied: ${error instanceof Error ? error.message : "unknown"}`);
          throw error;
        }
      },
    });
  } catch {
    return refuse("lifecycle_unconfigured", 503);
  }
  return handler(request);
}
