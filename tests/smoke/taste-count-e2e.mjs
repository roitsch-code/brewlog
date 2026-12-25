// End-to-end: /taste says "All time", so it must count EVERY rated brew.
// It fetched the newest 300 sessions and the counter froze at 300 (2026-12-24).
// Also: the OLDEST brew of 520 still reaches "last time with this coffee" and
// the offline library, and neither page downloads the diary to get there.
//
//   BASE_URL=http://localhost:3000 AUTH_PIN=1234 DATABASE_URL=postgresql://… \
//   node tests/smoke/taste-count-e2e.mjs
//
// Needs the app running against a THROWAWAY Postgres with every migration
// applied (the CI screenshots job). Seeds 520 rated brews straight into the DB
// and removes them again.

import { chromium } from "playwright";
import assert from "node:assert/strict";
import pg from "pg";

const BASE = process.env.BASE_URL || "http://localhost:3000";
const PIN = process.env.AUTH_PIN || "1234";
const N = 520;

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
const browser = await chromium.launch(
  process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
);
try {
  // The Firestore import wrote absent fields as the JSON value null, not SQL
  // NULL. One such row broke the whole diary query in production (2026-12-24).
  await db.query(
    `INSERT INTO sessions (id, type, mode, created_at, created_at_ms, coffee, place, context, recommendation, brew, result)
     VALUES ('e2e-count-import', 'coffee', 'external', '2022-12-01', 1500000000000,
             '{"roaster":"E2E","name":"Import","origin":"","process":"","aiExtracted":false}',
             'null', 'null', 'null', 'null', '{"rating":4,"flavorNotes":[]}')`,
  );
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
  let expected = rows[0].n;
  assert.ok(expected >= N);

  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const login = await ctx.request.post(`${BASE}/api/auth/login`, { data: { type: "pin", pin: PIN } });
  assert.ok(login.ok(), `PIN login failed: ${login.status()}`);

  // One home brew older than all of them.
  const recipe = { doseGrams: 15, waterGrams: 250, waterTempC: 93, grindSize: "380", targetTimeSec: 180,
    pourSteps: [{ label: "Bloom", action: "bloom", waterGramsAtEnd: 250, durationSec: 40 }] };
  await db.query(
    `INSERT INTO sessions (id, type, mode, created_at, created_at_ms, coffee, recommendation, brew, result)
     VALUES ('e2e-count-oldest', 'coffee', 'home', '2023-01-01', 1600000000000, $1, $2, $3, '{"rating":5,"flavorNotes":[]}')`,
    [{ roaster: "E2E", name: "Oldest", origin: "", process: "", coffeeId: "e2e-count-coffee", aiExtracted: false },
     { candidates: [{ method: "V60", recipe }], primaryMethod: "V60", primaryRecipe: recipe, reasoning: "", generatedAt: "", terrain: "x" },
     { methodUsed: "V60", selectedCandidateIdx: 0 }],
  );
  await db.query(
    `INSERT INTO coffees (id, roaster, name, origin, process, first_seen_at, session_count, session_ids)
     VALUES ('e2e-count-coffee', 'E2E', 'Oldest', '', '', '2023-01-01', 1, '["e2e-count-oldest"]')`,
  );
  expected += 1;
  const get = async (p) => {
    const t0 = Date.now();
    const r = await ctx.request.get(`${BASE}${p}`);
    assert.ok(r.ok(), `${p} → ${r.status()}`);
    const body = await r.text();
    console.log(`    ${p} · ${body.length} bytes · ${Date.now() - t0} ms`);
    return JSON.parse(body);
  };
  for (const q of ["coffeeId=e2e-count-coffee", "roaster=E2E&name=Oldest"]) {
    assert.equal((await get(`/api/sessions/previous?${q}`)).previous?.id, "e2e-count-oldest");
  }
  const brewable = (await get("/api/coffees/brewable")).find((c) => c.id === "e2e-count-coffee");
  assert.equal(brewable?.recipes.length, 1, "the oldest brew's recipe is missing from the offline library");
  await get("/api/taste-stats");
  console.log("  ✓ the oldest brew reaches \"last time\" and the offline library");

  const page = await ctx.newPage();
  page.on("request", (r) => assert.doesNotMatch(r.url(), /api\/sessions\?(all|limit)/));
  await page.goto(`${BASE}/taste`, { waitUntil: "domcontentloaded" });
  const label = page.getByText("Rated Brews", { exact: true });
  await label.waitFor({ timeout: 60000 });
  const shown = Number(await label.locator("xpath=preceding-sibling::p").innerText());
  assert.equal(shown, expected, `/taste shows ${shown} rated brews, the DB holds ${expected}`);
  console.log(`  ✓ /taste counts all ${expected} rated brews`);
} finally {
  await db.query(`DELETE FROM coffees WHERE id = 'e2e-count-coffee'`);
  await db.query(`DELETE FROM sessions WHERE id LIKE 'e2e-count-%'`);
  await db.end();
  await browser.close();
}
