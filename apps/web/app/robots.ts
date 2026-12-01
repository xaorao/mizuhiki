import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

/** Public pages may be indexed; private links (status, invoices, invites, purchases) and the owner app may not. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: ["/app", "/library", "/status/", "/i/", "/join/", "/recover", "/login", "/embed/"],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
