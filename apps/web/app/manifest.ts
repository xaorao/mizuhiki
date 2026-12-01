import type { MetadataRoute } from "next";

/** Lets a phone add Mizuhiki to its home screen with the right name, colours and icon. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Mizuhiki",
    short_name: "Mizuhiki",
    description:
      "One page for payments, messages, files, forms, rooms and more, sealed on the sender's device to the people you choose.",
    start_url: "/app",
    scope: "/",
    display: "standalone",
    background_color: "#fff8ef",
    theme_color: "#fff8ef",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
    ],
  };
}
