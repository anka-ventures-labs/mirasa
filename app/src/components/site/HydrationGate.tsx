"use client";

/**
 * Starts hydration only once the whole document has arrived.
 *
 * Next 15.5 splits a large page's data over several inline scripts. When React began
 * hydrating between two of them, an element whose children were still on their way was
 * entered twice, reported as a mismatch (error 418) and the whole server page was thrown
 * away and rendered again. Waiting here is safe: the server HTML stays on screen, and
 * links and forms are native. Remove once Next ships the fix; check with ~100 cold loads
 * of `/` against a production build, counting page errors.
 */
import { use, type ReactNode } from "react";

const documentReady: Promise<void> | null =
  typeof document === "undefined"
    ? null
    : new Promise((resolve) => {
        // One task later, so data queued by the last inline script has been read.
        const done = () => setTimeout(resolve, 0);
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", done, { once: true });
        else done();
      });

export function HydrationGate({ children }: { children: ReactNode }) {
  if (documentReady) use(documentReady);
  return children;
}
