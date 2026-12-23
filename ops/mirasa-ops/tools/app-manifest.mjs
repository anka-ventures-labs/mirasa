/**
 * The app's manifest reader (app/src/lib/storage/bundle.ts), compiled on the fly with the
 * app's own esbuild. Nothing in ops imports the app; only tests hold the two together.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../../../app/", import.meta.url));

/** A function from a manifest to `{issues, sha256}`, or why it cannot be made here. */
export async function readManifest() {
  if (!existsSync(path.join(app, "node_modules", "esbuild"))) {
    return "app/ has no installed packages: run npm ci in app/";
  }
  const require = createRequire(path.join(app, "package.json"));
  const { outputFiles } = await require("esbuild").build({
    entryPoints: [path.join(app, "src/lib/storage/bundle.ts")],
    absWorkingDir: app,
    alias: { "@": path.join(app, "src") },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    // Its server-only marker has no meaning outside Next.
    external: ["server-only"],
  });
  const module = { exports: {} };
  const load = (name) => (name === "server-only" ? {} : require(name));
  new Function("module", "exports", "require", outputFiles[0].text)(module, module.exports, load);
  const { TourBundleManifestSchema, canonicalizeJson } = module.exports;
  const { createHash } = await import("node:crypto");
  return (manifest) => {
    const result = TourBundleManifestSchema.safeParse(manifest);
    return {
      issues: result.success ? [] : result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      sha256: createHash("sha256").update(canonicalizeJson(manifest)).digest("hex"),
    };
  };
}
