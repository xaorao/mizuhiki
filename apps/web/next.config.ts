import type { NextConfig } from "next";

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  typedRoutes: false,
  // Public pages live at /@name. A folder cannot start with "@" in the App
  // Router (that marks a parallel-route slot), so /@name maps to /p/name.
  // Baseline security headers. Nothing may frame Mizuhiki (clickjacking on the
  // signed-in app), except published forms and the sealed-send frame, which owners embed on their sites.
  // The page CSP lives in proxy.ts (it needs a fresh nonce per request).
  // When two rules set the same header, the later one wins (Next.js docs).
  async headers() {
    const base = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
      { key: "X-Frame-Options", value: "DENY" },
    ];
    // The Content-Security-Policy, with its per-request script nonce and frame-ancestors, is set in proxy.ts.
    const embeddable = [{ key: "X-Frame-Options", value: "" }];
    return [
      { source: "/:path*", headers: base },
      { source: "/@:name/f/:slug", headers: embeddable },
      { source: "/p/:name/f/:slug", headers: embeddable },
      // The sealed-send frame other websites open with embed/send.js (ARCHITECTURE 8p).
      { source: "/embed/send/:name", headers: embeddable },
      // The fixed version of the button script: it never changes, so a site can pin it with a Subresource Integrity hash
      // (which a browser checks only on a CORS response).
      {
        source: "/embed/send.v1.js",
        headers: [
          { key: "Access-Control-Allow-Origin", value: "*" },
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
        ],
      },
    ];
  },
  async rewrites() {
    return [
      { source: "/@:name", destination: "/p/:name" },
      { source: "/@:name/:path*", destination: "/p/:name/:path*" },
    ];
  },
};

export default config;
