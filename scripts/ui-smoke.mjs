// Browser smoke test of the studio UI against a running web app + worker.
//   BASE_URL=http://localhost:3000 node scripts/ui-smoke.mjs <image> [<image> ...]
// Uploads references, generates a 20-second draft movie through the UI, follows the
// live monitor until completion and checks that the final movie plays.
import { createRequire } from "node:module";

// Uses the project dependency if installed, otherwise a globally available Playwright.
const { chromium } = createRequire(import.meta.url)("playwright");

const base = process.env.BASE_URL ?? "http://localhost:3000";
const files = process.argv.slice(2);
const shots = process.env.SHOTS_DIR;
if (!files.length) throw new Error("Pass at least one reference image");

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

await page.goto(`${base}/create`, { waitUntil: "networkidle" });
await page.getByTestId("upload-reference").setInputFiles(files);
await page.getByText(files.at(-1).split("/").pop()).first().waitFor({ timeout: 60_000 });
await page
  .getByTestId("storyline")
  .fill(
    "Elena plans a surprise anniversary dessert, but Marco is convinced the pastry chef is a rival.",
  );
await page.getByRole("button", { name: "30s" }).click();
await page.getByRole("button", { name: /Draft/ }).click();
await page.getByTestId("estimate-total").filter({ hasText: "$" }).waitFor();
if (shots) await page.screenshot({ path: `${shots}/ui-create.png` });
await page.getByTestId("generate").click();
await page.waitForURL(/\/movies\//, { timeout: 30_000 });
console.log("movie page:", page.url());

const started = Date.now();
// The movie stops at the preview: wait for every frame, then approve like a user would.
const approve = page.getByTestId("preview-approve");
await approve.waitFor({ timeout: 10 * 60_000 });
for (;;) {
  const frames = await page.getByTestId("preview-card").locator("img").count();
  const cards = await page.getByTestId("preview-card").count();
  if (cards > 0 && frames === cards && (await approve.isEnabled())) break;
  if (Date.now() - started > 10 * 60_000) throw new Error("Preview never finished");
  await page.waitForTimeout(1000);
}
console.log("preview frames:", await page.getByTestId("preview-card").count());
if (shots) await page.screenshot({ path: `${shots}/ui-preview.png` });
await approve.click();
await page.getByTestId("preview-panel").waitFor({ state: "detached", timeout: 30_000 });
let midShot = false;
for (;;) {
  const done = await page.getByTestId("stage-exporting").getAttribute("data-state");
  const status = await page.locator("text=Completed").count();
  if (!midShot && (await page.getByTestId("shot-tile").count()) > 0 && shots) {
    await page.waitForTimeout(4000);
    await page.screenshot({ path: `${shots}/ui-monitor.png` });
    midShot = true;
  }
  if (done === "done" && status > 0) break;
  if (await page.locator("text=Production stopped").count()) throw new Error("Production failed");
  if (Date.now() - started > 15 * 60_000) throw new Error("Timed out");
  await page.waitForTimeout(2000);
}
await page.getByTestId("tab-edit").click();
const player = page.getByTestId("final-player");
await player.waitFor();
const info = await player.evaluate(async (v) => {
  v.muted = true;
  await v.play();
  await new Promise((r) => setTimeout(r, 1500));
  return {
    duration: v.duration,
    time: v.currentTime,
    w: v.videoWidth,
    h: v.videoHeight,
    tracks: v.textTracks.length,
  };
});
console.log("player:", info);
if (!(info.duration > 15 && info.time > 0.5 && info.w === 1080 && info.h === 1920))
  throw new Error("Final movie did not play correctly");
if (shots) await page.screenshot({ path: `${shots}/ui-editor.png` });
if (errors.length) throw new Error(`Page errors: ${errors.join("; ")}`);
console.log(`UI smoke passed in ${Math.round((Date.now() - started) / 1000)}s`);
await browser.close();
