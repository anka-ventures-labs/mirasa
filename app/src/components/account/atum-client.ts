import type { AtumStep } from "@/lib/atum/step";
import type { Locale } from "@/lib/listings/schema";

const UNAVAILABLE: AtumStep = { state: "message", code: "unavailable" };

/** One step of "Continue with Atum". A failed request reads as "unavailable", never as success. */
export async function atumPost(route: "start" | "status" | "decision" | "recovery", body: Record<string, unknown> = {}): Promise<AtumStep> {
  try {
    const res = await fetch(`/auth/atum/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
    });
    const data = (await res.json()) as Partial<AtumStep>;
    return typeof data.state === "string" ? (data as AtumStep) : UNAVAILABLE;
  } catch {
    return UNAVAILABLE;
  }
}

/** Opens Atum. Resolves only when it could not. */
export async function openAtum(intent: "login" | "link", next: string, locale: Locale): Promise<AtumStep> {
  const step = await atumPost("start", { intent, next, locale });
  if (step.state !== "go") return step;
  window.location.assign(step.url);
  return new Promise<AtumStep>(() => undefined);
}

export function signinPath(locale: Locale, params: Record<string, string> = {}): string {
  const query = new URLSearchParams({ ...params, ...(locale === "en" ? { lang: "en" } : {}) }).toString();
  return query ? `/signin?${query}` : "/signin";
}
