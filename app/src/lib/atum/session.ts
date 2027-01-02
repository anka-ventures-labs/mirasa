import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { z } from "zod";

/** The address Better Auth requires for an account that has no email. Nothing is ever sent to it. */
const PLACEHOLDER_EMAIL = /^atum\+[0-9a-f]{32}@identity\.invalid$/;
export const isAtumPlaceholderEmail = (email: string): boolean => PLACEHOLDER_EMAIL.test(email);

/**
 * Opens an ordinary Better Auth session for a user that Atum or a recovery code vouched
 * for. `serverOnly`: it has no URL. The caller must record the lineage and may send the
 * returned cookie only after that succeeded (`openSession` in flow.ts).
 */
export const atumSession = () =>
  ({
    id: "atum-session",
    endpoints: {
      createAtumSession: createAuthEndpoint.serverOnly(
        { method: "POST", body: z.object({ userId: z.string().min(1) }) },
        async (ctx) => {
          const user = await ctx.context.internalAdapter.findUserById(ctx.body.userId);
          if (!user) return null;
          const session = await ctx.context.internalAdapter.createSession(user.id);
          await setSessionCookie(ctx, { session, user });
          return { sessionId: session.id };
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
