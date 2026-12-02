import { fileSlug } from "@/lib/fileName";

/** The name of a results download: "<form title>-responses-<day>", the same base for CSV, XLSX and PDF. */
export function resultsFileBase(title: string, at: Date = new Date()): string {
  return `${fileSlug(title, 48, "form")}-responses-${at.toISOString().slice(0, 10)}`;
}
