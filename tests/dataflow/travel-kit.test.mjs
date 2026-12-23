// 2026-12-23 — the travel kit: "for the next 5 days I only have Clever, V60 and
// Orea V4 Wide with all 4 bottoms". Runs the REAL generateRecommendation with
// only the model stubbed and reads what the model would receive.
//
//   node --test tests/dataflow/travel-kit.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const out = path.join(await mkdtemp(path.join(tmpdir(), "kit-")), "m.mjs");
const src = (p) => JSON.stringify(path.join(ROOT, "src", p));
await build({
  stdin: {
    contents: `
export { generateRecommendation } from ${src("lib/claude/recommend.ts")};
export * as stub from "recommend-stub";
export * from ${src("lib/travel/travelKit.ts")};
export { buildRecipeShortlist } from ${src("lib/chat/agentContext.ts")};
`,
    resolveDir: ROOT,
    loader: "ts",
  },
  bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "silent",
  alias: { "@": path.join(ROOT, "src") },
  plugins: [{
    name: "stub-model",
    setup(b) {
      b.onResolve({ filter: /recommendProvider$|^recommend-stub$/ }, () => ({ path: "recommend-stub", namespace: "stub" }));
      b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
        loader: "js",
        contents: `export const calls = []; export const queue = [];
export async function callRecommendModel(m) { calls.push(m); return { text: JSON.stringify(queue.shift()), usage: { input_tokens: 1, output_tokens: 1 } }; }`,
      }));
    },
  }],
});
const M = await import(pathToFileURL(out).href);

const NOW = new Date("2026-12-23T10:00:00Z");
const KIT = { brewers: M.FIRST_KIT.brewers, grinder: "Comandante C40", untilDate: "2026-12-27" };
const COFFEE = { roaster: "Sprout", name: "Vizinhos", origin: "Brazil", process: "Natural", roastLevel: "Light", aiExtracted: false };
const PREFS = { equipment: ["V60", "Chemex", "AeroPress"], grinder: "Niche Zero", tasteProfile: { preferredBodyLevel: "medium", preferredAcidityLevel: "medium" } };
const ctx = (extra = {}) => ({ occasion: "morning-ritual", amount: "small", timeAvailable: "normal", moodPreference: "balanced", intent: "balanced", ...extra });
const cand = (title, method, extra = {}) => ({
  method, title, role: "anchor", basedOn: "Own experiment", whyChosen: "fit", confidence: "high", experiment: title,
  recipe: {
    doseGrams: 23, waterGrams: 350, waterTempC: 94, grindSize: "26", targetTimeSec: 200,
    pourSteps: [
      { label: "Bloom", action: "bloom", waterGramsAtEnd: 60, durationSec: 12 },
      { label: "Wait", action: "wait", durationSec: 30 },
      { label: "Pour 2", action: "pour", waterGramsAtEnd: 200, durationSec: 30 },
      { label: "Wait", action: "wait", durationSec: 20 },
      { label: "Final pour", action: "final", waterGramsAtEnd: 350, durationSec: 30 },
    ],
  },
  ...extra,
});
async function run(context, kit, ...answers) {
  M.stub.calls.length = 0;
  M.stub.queue.splice(0, M.stub.queue.length, ...answers);
  const res = await M.generateRecommendation(COFFEE, context, PREFS, [], undefined, undefined, undefined, undefined, { travelKit: kit });
  return { rec: res.recommendation, calls: M.stub.calls.slice() };
}
const menuNames = (msg) => {
  const block = msg.split("YOUR BREWERS TODAY (")[1].split("FULL TEXT")[0];
  return block.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(" · ")[0]);
};

test("5 days from 23 December run through the 27th and are over on the 28th, Düsseldorf time", () => {
  assert.equal(M.kitUntilDate(5, NOW), "2026-12-27");
  assert.equal(M.kitDaysLeft(KIT, NOW), 5);
  assert.ok(M.activeKit(KIT, new Date("2026-12-27T22:59:00Z")), "23:59 on the 27th still counts");
  assert.equal(M.activeKit(KIT, new Date("2026-12-27T23:01:00Z")), null, "00:01 on the 28th is over");
  assert.equal(M.activeKit({ ...KIT, ended: true }, NOW), null);
});

test("a malformed or empty row is no kit", () => {
  for (const bad of [null, {}, { brewers: [], untilDate: "2026-12-27" }, { brewers: ["toaster"], untilDate: "2026-12-27" }, { brewers: ["v60"], untilDate: "soon" }]) {
    assert.equal(M.parseTravelKit(bad), null);
  }
  assert.deepEqual(M.parseTravelKit(KIT), KIT);
});

test("the model gets exactly the six packed brewers, with recipes, and clicks", async () => {
  const { calls, rec } = await run(ctx(), KIT, { candidates: [cand("A", "V60"), cand("B", "Clever Dripper")] });
  assert.equal(calls.length, 1);
  const msg = calls[0];
  assert.deepEqual(menuNames(msg).sort(), ["Clever Dripper", "Orea Apex", "Orea Classic", "Orea Fast", "Orea Open", "V60"]);
  assert.match(msg, /TRAVEL KIT — .*ONLY these brewers with him: Clever Dripper, V60, Orea Fast, Orea Classic, Orea Apex, Orea Open\./);
  assert.match(msg, /Equipment available: Clever Dripper, V60, Orea Fast, Orea Classic, Orea Apex, Orea Open\n/);
  assert.match(msg, /Grinder: Comandante C40 → grindSize must be ONE specific click count/);
  assert.equal(rec.candidates.length, 2);
});

test("a candidate on a brewer left at home is repaired, and dropped if it comes back", async () => {
  const bad = { candidates: [cand("A", "V60"), cand("B", "Kalita Wave")] };
  const { calls, rec } = await run(ctx(), KIT, bad, bad);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /REPAIR — EXCLUDED BREWER\. He is travelling and has only Clever Dripper, V60/);
  assert.deepEqual(rec.candidates.map((c) => c.method), ["V60"]);
});

test("the grinder at home is never proposed", async () => {
  const g = { grinderSuggestion: { grinder: "Niche Zero", reason: "steadier" } };
  const { rec } = await run(ctx(), KIT, { candidates: [cand("A", "V60", g), cand("B", "Orea Fast")] });
  assert.equal(rec.candidates[0].grinderSuggestion, undefined);
});

test("a brewer he locks for this brew outranks the kit", async () => {
  const { calls, rec } = await run(ctx({ preferredMethod: "AeroPress", amount: "custom", customWaterMl: 230 }), KIT, {
    candidates: [cand("A", "AeroPress"), cand("B", "AeroPress")],
  });
  assert.equal(calls.length, 1, "no repair against his own lock");
  assert.doesNotMatch(calls[0], /TRAVEL KIT/);
  assert.equal(rec.candidates[0].method, "AeroPress");
});

test("no kit → nothing changes", async () => {
  const { calls } = await run(ctx(), null, { candidates: [cand("A", "V60"), cand("B", "Kalita Wave")] });
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0], /TRAVEL KIT/);
  assert.equal(menuNames(calls[0]).length, 12);
});

test("the chat's shortlist holds packed brewers only; his own words win", () => {
  const bag = { id: "x", roaster: "Sprout", name: "Vizinhos", origin: "Brazil", process: "Natural", inRotation: true, sessionCount: 0 };
  const atHome = M.kitExcludedTypes(KIT);
  for (let d = 0; d < 14; d++) {
    const block = M.buildRecipeShortlist([bag], 20_000 + d, atHome);
    const ids = [...block.split("### SHORTLIST")[0].matchAll(/ \[([a-z0-9-]+)\]/g)].map((m) => m[1]);
    assert.ok(ids.length > 0);
    for (const id of ids) assert.ok(!atHome.has(id), `${id} stayed at home`);
  }
  assert.equal(M.isPacked(KIT, "Orea V4 Apex"), true);
  assert.equal(M.isPacked(KIT, "Chemex"), false);
  assert.equal(M.namedByUser("Chemex", ["what about the chemex when I'm back?"]), true);
  assert.equal(M.namedByUser("Chemex", ["what should I brew?"]), false);
});

test("every surface that proposes a brewer reads the stored kit", async () => {
  for (const f of ["lib/recommend/run.ts", "app/api/explore-agent/route.ts", "app/api/greeting/route.ts", "app/api/fresh/route.ts", "app/api/sessions/previous/route.ts"]) {
    assert.match(await readFile(path.join(ROOT, "src", f), "utf8"), /loadActiveKit\(\)/, f);
  }
  assert.match(await readFile(path.join(ROOT, "src/lib/recommend/run.ts"), "utf8"), /\{ shown, userRequest, travelKit \}/);
});
