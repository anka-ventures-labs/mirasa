/** A session Better Auth has already verified for this request. */
export interface VerifiedSession {
  /** Raw `ba_session.token`. A credential: SQL parameter only, never logged. */
  readonly sessionToken: string;
  /** Better Auth user id (`ba_user.id`), not the Mirasa account id. */
  readonly userId: string;
}

/** SQLSTATEs raised by the session-bound functions in migrations 012 and 018. */
export const SESSION_INVALID = "28000";
export const CONVERSATION_NOT_FOUND = "MR002";
/** Missing, not permitted, or a bad session. PostgreSQL does not say which, so neither do we. */
export const RESOURCE_NOT_FOUND = "MR010";
/** An authorized caller worked from something outdated. The message is an error code. */
export const RESOURCE_CONFLICT = "MR011";
/** An authorized caller sent something unusable. The message is an error code. */
export const REQUEST_REJECTED = "MR012";

export function hasSqlState(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

/**
 * Runs a public write as the signed-in account, or as an anonymous visitor when
 * PostgreSQL does not accept the session for an account: sign-up not finished,
 * account suspended, or signed out a moment ago. Those people could always use the
 * public forms anonymously. The retry carries no account authority.
 */
export async function withAnonymousFallback<T>(
  sessionToken: string | null,
  run: (sessionToken: string | null) => Promise<T>,
): Promise<T> {
  if (sessionToken === null) return run(null);
  try {
    return await run(sessionToken);
  } catch (error) {
    if (!hasSqlState(error, SESSION_INVALID)) throw error;
    return run(null);
  }
}
