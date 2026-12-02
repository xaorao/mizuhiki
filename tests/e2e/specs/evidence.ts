/**
 * Screenshots kept as evidence. With SHOTS_DIR set they are written there (one folder per finding and phase, say
 * before and after a fix), named after the project; otherwise they go with the test's own output.
 */
import { join } from "node:path";
import type { Page, TestInfo } from "@playwright/test";

export async function evidence(page: Page, info: TestInfo, name: string, fullPage = false): Promise<void> {
  const dir = process.env.SHOTS_DIR;
  const file = dir ? join(dir, `${info.project.name}-${name}.png`) : info.outputPath(`${name}.png`);
  await page.screenshot({ path: file, fullPage });
}
