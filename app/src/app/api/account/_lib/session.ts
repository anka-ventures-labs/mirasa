import { getBetterAuth } from "@/lib/auth/better-auth";
import type { VerifiedSession } from "@/lib/auth/session-rpc";

/** The verified Better Auth user behind a request. Never built from request fields. */
export interface AuthUser {
  readonly id: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly name: string | null;
}

export type AuthUserResolver = (headers: Headers) => Promise<AuthUser | null>;

/**
 * The verified user plus the raw session token that session-bound SQL functions
 * (migration 012) take. The token is a credential: bind it as a SQL parameter only,
 * never log it, return it, or pass it to a client component. It is kept apart from
 * `AuthUser` for that reason.
 */
export interface AuthSession extends VerifiedSession {
  readonly user: AuthUser;
}

export type AuthSessionResolver = (headers: Headers) => Promise<AuthSession | null>;

/**
 * Resolves the session from the Better Auth cookie. `getSession` picks the cookie
 * name for the deployment (`__Secure-mirasa.session_token` over HTTPS,
 * `mirasa.session_token` on local HTTP), checks its signature and expiry, and
 * returns the unsigned token stored in `ba_session.token`. Any failure (no cookie,
 * expired session, auth backend unavailable) reads as signed out: callers answer
 * `{ authenticated: false }`, never a 500.
 */
export const resolveAuthSessionFromHeaders: AuthSessionResolver = async (headers) => {
  try {
    const result = await getBetterAuth().api.getSession({ headers });
    const user = result?.user;
    const sessionToken = result?.session?.token;
    if (!user?.id || typeof user.email !== "string" || !sessionToken) return null;
    return {
      sessionToken,
      userId: String(user.id),
      user: {
        id: String(user.id),
        email: user.email,
        emailVerified: user.emailVerified === true,
        name: typeof user.name === "string" && user.name.trim() ? user.name : null,
      },
    };
  } catch {
    return null;
  }
};

/** The signed-in user only, for pages and routes that need no session-bound SQL. */
export const resolveAuthUserFromHeaders: AuthUserResolver = async (headers) =>
  (await resolveAuthSessionFromHeaders(headers))?.user ?? null;
