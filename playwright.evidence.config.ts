// Temporary: run one evidence spec with the box's installed Chromium; not committed.
import base from "./playwright.config";
import { defineConfig } from "@playwright/test";
import os from "node:os";

const executablePath = `${os.homedir()}/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome`;
export default defineConfig({
  ...base,
  projects: base.projects!.filter((project) => project.name === "browser").map((project) => ({
    ...project,
    use: { ...project.use, launchOptions: { executablePath } },
  })),
});
