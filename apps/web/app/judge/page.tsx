import type { Metadata } from "next";
import { Judge } from "@/judge/Judge";

export const metadata: Metadata = {
  title: "Check it yourself · Mizuhiki",
  description:
    "No wallet, no account: send a sealed message and read what our server stored, make our server lie, and try a stolen key against QoreChain.",
};

export default function Page() {
  return <Judge />;
}
