import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  reactStrictMode: true,
  poweredByHeader: false,
  // Tour and engine routes negotiate their own encoding, with an exact length and ETag per
  // representation. Next would gzip the uncompressed ones on the way out and it has no
  // per-route switch. Caddy compresses the app host instead (infra/asus/Caddyfile.example).
  compress: false,
  // Tours and the engine need the raw response of a Pages route (src/lib/storage/node-response.ts).
  rewrites: async () => ({
    beforeFiles: [
      { source: "/tours/:path*", destination: "/api/media/tours/:path*" },
      { source: "/engine/:path*", destination: "/api/engine/:path*" },
    ],
    afterFiles: [],
    fallback: [],
  }),
  // Done in src/middleware.ts, so that a retired /p/<slug>/ gets its 301 or 410 directly.
  skipTrailingSlashRedirect: true,
  images: {
    unoptimized: true,
  },
  // Server only (its browser build throws). Left to Node with its two OpenID dependencies.
  serverExternalPackages: ["@anka-ventures/expert-atum-id"],
  transpilePackages: [
    "@anka-ventures/expert-runtime",
    "@anka-ventures/expert-react",
    "@anka-ventures/expert-consent",
    "@anka-ventures/expert-console",
    "@anka-ventures/expert-commerce",
    "@anka-ventures/expert-memory",
    "@anka-ventures/expert-atum",
    "@anka-ventures/expert-workflows",
  ],
};

export default nextConfig;
