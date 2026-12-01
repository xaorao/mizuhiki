import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

/** The pages a stranger can open without a link from someone: the product, the proof and the demo pages. */
export default function sitemap(): MetadataRoute.Sitemap {
  const paths = ["/", "/judge", "/onchain", "/tour", "/proof", "/signup", "/@aria", "/@leaf.kettle"];
  const legal = ["/legal/privacy", "/legal/terms", "/legal/report"];
  return [
    ...paths.map((p) => ({
      url: `${SITE_URL}${p}`,
      changeFrequency: "weekly" as const,
      priority: p === "/" ? 1 : 0.7,
    })),
    ...legal.map((p) => ({ url: `${SITE_URL}${p}`, changeFrequency: "yearly" as const, priority: 0.2 })),
  ];
}
