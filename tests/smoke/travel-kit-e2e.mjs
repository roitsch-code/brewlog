// End-to-end: the travel kit on the Context step (2026-12-23).
//
//   BASE_URL=http://localhost:3000 AUTH_PIN=1234 node tests/smoke/travel-kit-e2e.mjs
//
// Real page, real /api/travel-kit, real row in `preferences`:
//   1. no kit → "All brewers", 13 methods to choose from
//   2. pack a kit with the prefilled set → active, survives a reload
//   3. the method list holds only packed brewers, the packed grinder is picked
//   4. "Back home" ends it; the next kit starts from the last one
//   5. a kit with no brewers is refused

import { chromium } from "playwright";
import assert from "node:assert/strict";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const PIN = process.env.AUTH_PIN || "1234";
const OUT = process.env.OUT_DIR;

const DRAFT = JSON.stringify({
  state: {
    step: "context",
    draft: { mode: "home", coffee: { roaster: "E2E Kit", name: "E2E Kit Coffee", origin: "Kenya", process: "Washed", aiExtracted: false }, context: {} },
    shownCandidates: [],
  },
  version: 0,
});

async function main() {
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const login = await ctx.request.post(`${BASE}/api/auth/login`, { data: { type: "pin", pin: PIN } });
  assert.ok(login.ok(), `PIN login failed: ${login.status()}`);

  const page = await ctx.newPage();
  await page.goto(`${BASE}/coffees`, { waitUntil: "domcontentloaded" });
  await page.evaluate((v) => localStorage.setItem("brew-flow", v), DRAFT);
  const open = async () => {
    await page.goto(`${BASE}/brew/new`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("travel-kit").waitFor({ timeout: 90000 });
  };
  const kit = page.getByTestId("travel-kit");
  const shot = async (name) => {
    if (!OUT) return;
    await kit.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/${name}.png` });
  };
  const methods = async () => {
    await page.getByRole("button", { name: "I’ll choose" }).click();
    return page.locator("button[aria-pressed]:has(span.font-medium)").allInnerTexts();
  };

  // 1.
  await open();
  await kit.getByText("All brewers").waitFor();
  assert.equal((await methods()).length, 13);
  console.log("  ✓ no kit → all brewers");

  // 2.
  await kit.getByRole("button", { name: "Pack a travel kit" }).click();
  assert.equal(await kit.locator('button[aria-pressed="true"]').count(), 7, "six brewers + the grinder prefilled");
  await shot("travel-kit-editor");
  await kit.getByRole("button", { name: "Use this kit" }).click();
  await kit.getByText(/^Travel kit through /).waitFor();
  await shot("travel-kit-active");
  await open();
  await kit.getByText(/^Travel kit through /).waitFor();
  const stored = (await (await ctx.request.get(`${BASE}/api/travel-kit`)).json()).kit;
  assert.deepEqual([...stored.brewers].sort(), ["clever", "orea-apex", "orea-classic", "orea-fast", "orea-open", "v60"]);
  console.log("  ✓ packed for 5 days, still there after a reload");

  // 3.
  const names = (await methods()).join("|");
  for (const m of ["V60", "Orea Fast", "Orea Apex", "Orea Classic", "Orea Open", "Clever Dripper"]) assert.ok(names.includes(m), m);
  for (const m of ["Kalita", "Origami", "Chemex", "AeroPress", "Moccamaster"]) assert.ok(!names.includes(m), `${m} is still offered`);
  assert.equal(await page.getByRole("button", { name: "Comandante C40", exact: true }).getAttribute("aria-pressed"), "true");
  console.log("  ✓ only packed brewers to choose from, Comandante picked");

  // 4.
  await kit.getByRole("button", { name: "Back home" }).click();
  await kit.getByText("All brewers").waitFor();
  await kit.getByRole("button", { name: "Pack a travel kit" }).click();
  await kit.getByRole("button", { name: "Moccamaster" }).click();
  assert.equal(await kit.locator('button[aria-pressed="true"]').count(), 8);
  await kit.getByRole("button", { name: "Cancel" }).click();
  await kit.getByText("All brewers").waitFor();
  console.log("  ✓ Back home ends it; the next kit starts from the last one");

  // 5.
  const bad = await ctx.request.put(`${BASE}/api/travel-kit`, { data: { brewers: [], days: 5 } });
  assert.equal(bad.status(), 400);
  console.log("  ✓ an empty kit is refused");

  await browser.close();
  console.log("\nTravel kit verified end to end.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
