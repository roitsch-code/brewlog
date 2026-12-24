// The diary has no window, the wait has one (owner, 2026-12: "Die Zähler können
// ja bis unendlich gehen aber die Auswirkungen beschränken, weil es sonst zu
// viel Delay gibt"). Every brew is counted; the text a model reads and the
// bytes the phone loads stop growing.
//
//   node --test tests/dataflow/unbounded-diary.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { mkdtemp, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const CACHE = path.join(ROOT, "node_modules", ".cache", "brewlog-tests");
await mkdir(CACHE, { recursive: true });
const out = path.join(await mkdtemp(path.join(CACHE, "diary-")), "m.mjs");
const src = (p) => JSON.stringify(path.join(ROOT, "src", p));
await build({
  stdin: {
    contents: `
export { buildCoachUserMessage, COACH_BREW_LINES } from ${src("lib/claude/insights.ts")};
export { generateRecommendation } from ${src("lib/claude/recommend.ts")};
export { computeTasteStats } from ${src("lib/taste/tasteStats.ts")};
export { buildContextInsights } from ${src("lib/taste/brewContextInsights.ts")};
export { buildBrewableLibrary } from ${src("lib/storage/brewable.ts")};
export * as stub from "recommend-stub";
`,
    resolveDir: ROOT, loader: "ts",
  },
  bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "silent",
  alias: { "@": path.join(ROOT, "src") },
  external: ["pg", "pg-native", "drizzle-orm", "drizzle-orm/*", "@anthropic-ai/sdk"],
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
process.env.ANTHROPIC_API_KEY ??= "test";
const M = await import(pathToFileURL(out).href);

const METHODS = ["V60", "Orea Fast", "Orea Classic", "Clever Dripper", "Kalita Wave", "Chemex"];
const ORIGINS = ["Ethiopia", "Kenya", "Colombia", "Brazil"];
const PROCESSES = ["Washed", "Natural", "Honey"];
const NOW = Date.UTC(2026, 11, 24, 9);
const recipe = (i) => ({
  doseGrams: 22, waterGrams: 350, waterTempC: 92 + (i % 4), grindSize: `${385 + (i * 7) % 20}`, targetTimeSec: 200,
  pourSteps: [
    { label: "Bloom", action: "bloom", waterGramsAtEnd: 60, durationSec: 12 },
    { label: "Wait", action: "wait", durationSec: 30 },
    { label: "Final pour", action: "final", waterGramsAtEnd: 350, durationSec: 60 },
  ],
});
/** i = 0 is the newest brew. One bag every 4 brews, like a real log. */
const brew = (i) => {
  const bag = Math.floor(i / 4);
  const method = METHODS[i % METHODS.length];
  return {
    id: `s${i}`, type: "coffee", mode: "home", createdAt: new Date(NOW - i * 12 * 3600_000).toISOString(),
    coffee: { coffeeId: `bag-${bag}`, roaster: `Roaster ${bag % 40}`, name: `Bag ${bag}`, origin: ORIGINS[bag % 4], process: PROCESSES[bag % 3], roastLevel: "Light", aiExtracted: false },
    context: { occasion: ["morning-ritual", "exploring"][i % 2], waterSource: "daily" },
    recommendation: { reasoning: "x", generatedAt: "", primaryMethod: method, primaryRecipe: recipe(i),
      candidates: [{ method, title: `Try ${i}`, basedOn: "Own experiment", recipe: recipe(i) }, { method: "V60", title: "Other", basedOn: "Own experiment", recipe: recipe(i + 1) }] },
    brew: { methodUsed: method, selectedCandidateIdx: 0, actualTimeSec: 190 + (i % 50), grindSettingUsed: `${385 + (i * 7) % 20}`, timing: "as-expected", doneAtDryBed: i % 3 === 0,
      flowAnalysis: { totalTimeSec: 200, targetTimeSec: 200, finalGrams: 350, perPour: [], avgPourRateGPS: 4 + (i % 3), pourSteadiness: 0.2, derivedFlow: "perfect" } },
    result: { rating: [5, 4, 3, 4.5, 2.5][i % 5], flavorNotes: ["citrus", "peach"], body: "medium", acidity: "medium", sweetness: "high", craft: i % 7 ? "good" : "off", fit: "my-kind", wouldBrewAgain: i % 5 !== 0, freeNotes: `Note ${i}` },
  };
};
const diary = (n) => Array.from({ length: n }, (_, i) => brew(i));
const small = diary(600), big = diary(5000);

test("the coach counts every brew but reads only the newest ones line by line", () => {
  const msg = M.buildCoachUserMessage(big, []);
  assert.equal(M.COACH_BREW_LINES, 150);
  assert.match(msg, /5000 rated sessions in total\. The newest 150 are listed/);
  assert.match(msg, /Sessions analysed: 5000/);
  assert.match(msg, /Scale-measured brews: 5000 of 5000/);
  assert.equal((msg.match(/note="Note \d+"/g) ?? []).length, 150);
  assert.ok(msg.includes('note="Note 0"') && msg.includes('note="Note 149"') && !msg.includes('note="Note 150"'));
});

test("the coach prompt stops growing with the diary", () => {
  const a = M.buildCoachUserMessage(small, []).length, b = M.buildCoachUserMessage(big, []).length;
  console.log(`    coach prompt: ${a} chars at 600 brews, ${b} at 5000`);
  assert.ok(b < a * 1.1, `${a} → ${b}`);
});

test("a short log is described as before", () => {
  assert.match(M.buildCoachUserMessage(diary(20), []), /^Brew log — 20 rated sessions, most recent first\./);
});

test("/recommend reads the whole diary into a prompt of the same size, without a wait", async () => {
  const cand = (method) => ({ method, title: method, role: "anchor", basedOn: "Own experiment", whyChosen: "fit", confidence: "high", experiment: "x", recipe: recipe(0) });
  const run = async (sessions) => {
    M.stub.calls.length = 0;
    M.stub.queue.splice(0, 9, { candidates: [cand("V60"), cand("Orea Fast")] });
    const t = performance.now();
    await M.generateRecommendation(big[0].coffee, { occasion: "morning-ritual", amount: "small", timeAvailable: "normal", moodPreference: "balanced", intent: "balanced" },
      { equipment: ["V60"], grinder: "Niche Zero", tasteProfile: {} }, sessions);
    return { chars: M.stub.calls[0].length, ms: performance.now() - t };
  };
  await run(diary(50)); // warm-up
  const a = await run(small), b = await run(big);
  console.log(`    recommend prompt: ${a.chars} chars / ${a.ms.toFixed(0)} ms at 600 brews, ${b.chars} / ${b.ms.toFixed(0)} ms at 5000`);
  assert.ok(b.chars < a.chars * 1.15, `${a.chars} → ${b.chars}`);
  assert.ok(b.ms < 2000, `${b.ms} ms of our own work before the model is asked`);
});

test("/taste counts all of them and answers in a few KB", () => {
  const answer = { stats: M.computeTasteStats(big), context: M.buildContextInsights(big) };
  assert.equal(answer.stats.totalSessions, 5000);
  assert.ok(JSON.stringify(answer).length < 8000);
});

test("a brew late in the evening of the last day counts for his month, not UTC's", () => {
  const s = [{ ...brew(0), createdAt: "2026-11-30T23:30:00Z" }]; // 00:30 on 1 December in Düsseldorf
  assert.deepEqual(M.computeTasteStats(s).ratingTrend.map((t) => t.label), ["Dec 26"]);
});

test("the offline library keeps at most two recipes per coffee, from the oldest brews too", () => {
  const ids = big.slice(4900).map((s) => s.id);
  const [rec] = M.buildBrewableLibrary([{ id: "old", roaster: "R", name: "N", origin: "", process: "", sessionCount: ids.length, sessionIds: ids, firstSeenAt: "" }], big);
  assert.equal(rec.recipes.length, 2);
  assert.equal(rec.recipes[0].rating, 5);
});

test("nothing that calculates reads a window, no screen downloads the diary", async () => {
  const read = (f) => readFile(path.join(ROOT, "src", f), "utf8");
  for (const f of ["lib/recommend/run.ts", "app/api/greeting/route.ts", "app/api/explore-agent/route.ts"]) {
    assert.match(await read(f), /await loadDiary\(\)|loadDiary\(\),/, f);
  }
  assert.match(await read("lib/claude/insights.ts"), /await queryDiary\(\)/);
  for (const f of ["app/(light)/taste/page.tsx", "app/(light)/coffees/page.tsx"]) {
    assert.doesNotMatch(await read(f), /api\/sessions\?(all|limit)/, f);
  }
});
