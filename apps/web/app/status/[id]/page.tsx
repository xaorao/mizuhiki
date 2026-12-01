import type { Metadata } from "next";
import { StatusPage } from "@/replies/StatusPage";

export const metadata: Metadata = {
  title: "Private status · Mizuhiki",
  description:
    "The private status of something you sent sealed: a message, files or form answers. Replies open on your device with the key in your link.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <StatusPage id={id} />;
}
