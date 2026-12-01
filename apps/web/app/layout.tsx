import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { headers } from "next/headers";
import { connection } from "next/server";
import { ToastProvider } from "@mizuhiki/ui";
import { AppLinks } from "@/lib/AppLinks";
import { AccountProvider } from "@/account/AccountProvider";
import { OwnSendConsent } from "@/account/OwnSendConsent";
import { OldWindowCloser } from "@/account/OldWindowCloser";
import { OneNodeConsent } from "@/account/OneNodeConsent";
import { CONTRAST_SCRIPT, ContrastSync } from "@/lib/contrast";
import { LateFonts } from "@/lib/LateFonts";
import { sans, mono } from "./fonts";
import latinSlices from "./fonts-jp-latin.json";
import "./fonts-jp.css";
import "./globals.css";
// The 404 page's styles. Next preloads the stylesheet of the not-found boundary on every page, and a stylesheet no page
// uses draws "preloaded but not used" in the browser console. Imported here, it travels with the layout's own CSS, which
// every page applies, so there is nothing left over to preload.
import "@/landing/notfound.module.css";

export const metadata: Metadata = {
  title: { default: "Mizuhiki · one link for everything private", template: "%s · Mizuhiki" },
  description:
    "One page for payments, messages, files, forms, rooms and more, sealed on the sender's device to the people you choose.",
  applicationName: "Mizuhiki",
};

export const viewport: Viewport = {
  themeColor: "#fff8ef",
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Every page renders per request, so Next.js can put proxy.ts's fresh CSP nonce on its own scripts.
  await connection();
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    // data-theme is set before paint by CONTRAST_SCRIPT (high-contrast mode), so it may differ from the server's.
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: CONTRAST_SCRIPT }} />
        {/* Headings and buttons use these weights first: their Latin slices load with the page. */}
        {latinSlices
          .filter((f) => f.family === "M PLUS Rounded 1c" && f.weight >= 800)
          .map((f) => (
            <link key={f.href} rel="preload" href={f.href} as="font" type="font/woff2" crossOrigin="anonymous" />
          ))}
      </head>
      <body>
        <ContrastSync />
        <LateFonts />
        <ToastProvider>
          <AppLinks>
            <AccountProvider>
              {children}
              <OwnSendConsent />
              <OldWindowCloser />
              <OneNodeConsent />
            </AccountProvider>
          </AppLinks>
        </ToastProvider>
      </body>
    </html>
  );
}
