// End-to-end: /taste says "All time", so it must count EVERY rated brew.
// It fetched the newest 300 sessions and the counter froze at 300 (2026-12-24).
//
//   BASE_URL=http://localhost:3000 AUTH_PIN=1234 DATABASE_URL=postgresql://… \
//   node tests/smoke/taste-count-e2e.mjs
//
// Needs the app running against a THROWAWAY Postgres with every migration
// applied (the CI screenshots job). Seeds 320 rated brews straight into the DB
// and removes them again.

import { chromium } from "playwright";
import assert from "node:assert/strict";
import pg from "pg";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const PIN = process.env.AUTH_PIN || "1234";
const N = 320;

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
);
try {
  // mode "external" keeps the seed out of every home-brew reader.
  await db.query(
    `INSERT INTO sessions (id, type, mode, created_at, created_at_ms, coffee, result)
     SELECT 'e2e-count-' || i, 'coffee', 'external', now(), 1700000000000 + i,
            '{"roaster":"E2E","name":"Count","origin":"","process":"","aiExtracted":false}'::jsonb,
            '{"rating":4,"flavorNotes":[]}'::jsonb
     FROM generate_series(1, $1) i`,
    [N],
  );
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM sessions WHERE (result->>'rating')::numeric > 0`,
  );
  const expected = rows[0].n;
  assert.ok(expected >= N);

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const login = await ctx.request.post(`${BASE}/api/auth/login`, { data: { type: "pin", pin: PIN } });
  assert.ok(login.ok(), `PIN login failed: ${login.status()}`);

  const page = await ctx.newPage();
  await page.goto(`${BASE}/taste`, { waitUntil: "domcontentloaded" });
  const label = page.getByText("Rated Brews", { exact: true });
  await label.waitFor({ timeout: 60000 });
  const shown = Number(await label.locator("xpath=preceding-sibling::p").innerText());
  assert.equal(shown, expected, `/taste shows ${shown} rated brews, the DB holds ${expected}`);
  console.log(`  ✓ /taste counts all ${expected} rated brews`);
} finally {
  await db.query(`DELETE FROM sessions WHERE id LIKE 'e2e-count-%'`);
  await db.end();
  await browser.close();
}
