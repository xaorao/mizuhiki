// Playwright is installed with the e2e package (pnpm install), not at the repo root.
import { createRequire } from "node:module";

const require = createRequire(new URL("../../../tests/e2e/package.json", import.meta.url));
export const { chromium } = require("@playwright/test");
