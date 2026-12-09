import type { Metadata } from "next";
import { OpenPage } from "@/open/OpenPage";

export const metadata: Metadata = { title: "Collect what was sealed to your address" };

export default function Page() {
  return <OpenPage />;
}
