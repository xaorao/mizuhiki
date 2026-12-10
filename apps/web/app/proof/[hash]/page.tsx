import type { Metadata } from "next";
import { Certificate } from "@/proof/Certificate";

interface Props {
  params: Promise<{ hash: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { hash } = await params;
  return {
    title: "Proof of existence",
    description: `Certificate for the document fingerprint ${hash.slice(0, 12)}…, read live from QoreChain.`,
    robots: { index: false },
  };
}

export default async function Page({ params }: Props) {
  const { hash } = await params;
  // A fingerprint copied from a log or an explorer often comes as 0x…: the same 64 hex digits.
  return <Certificate hash={decodeURIComponent(hash).trim().toLowerCase().replace(/^0x/, "")} />;
}
