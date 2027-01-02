import { randomBytes } from "node:crypto";
import { hashExternalAccountRef, issueAccountClaim } from "@anka-ventures/expert-atum/claims";
import { atumFetch, type AtumLinkConfig } from "@/lib/atum/config";

export const CLAIM_TTL_SECONDS = 300;

/** The name Atum knows an account by. The account ID itself never leaves Mirasa. */
export function accountRefHash(config: AtumLinkConfig, accountId: string): string {
  return hashExternalAccountRef({ accountId, secret: config.refKey, appId: config.appId });
}

export interface MintedClaim {
  readonly claimId: string;
  readonly refHash: string;
  readonly expiresAt: Date;
  /** Secret: hand it to Atum or to the browser once. Never store or log it. */
  readonly token: string;
  /** Atum's own confirmation page with the secret in the fragment. */
  readonly redemptionUrl: string;
}

/**
 * Asks the Atum platform for a claim on one Mirasa account. With `linkAttempt` it is an
 * `atum.claims/2` claim that only the identity of that sign-in can redeem; without, an
 * `atum.claims/1` claim that the person confirms on Atum.
 */
export async function mintAccountClaim(config: AtumLinkConfig, accountId: string, linkAttempt?: string): Promise<MintedClaim | null> {
  const refHash = accountRefHash(config, accountId);
  const result = await issueAccountClaim({
    platformOrigin: config.platformOrigin,
    credential: config.claimCredential,
    externalAccountRefHash: refHash,
    // A replay returns no secret, so every attempt is a new claim.
    idempotencyKey: `mirasa-${randomBytes(24).toString("base64url")}`,
    returnUri: config.returnUri,
    ttlSeconds: CLAIM_TTL_SECONDS,
    fetch: atumFetch(),
    ...(linkAttempt ? { linkAttempt } : {}),
  });
  if (!result.ok) {
    console.error(`[atum] claim refused: ${result.error}`);
    return null;
  }
  return {
    claimId: result.claimId,
    refHash,
    expiresAt: new Date(result.expiresAt),
    token: new URL(result.redemptionUrl).hash.slice(1),
    redemptionUrl: result.redemptionUrl,
  };
}
