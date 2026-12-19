// Post-brew flow-analysis tests. Bundles the REAL flowAnalysis.ts + timeline.ts
// and asserts the measured grade, per-pour timing, overshoot, steadiness, and
// the sample cap on synthetic weight curves.
//
//   node --test tests/dataflow/brew-flow-analysis.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { pathToFileURL } from "node:url";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import path from "node:path";

const ROOT = process.cwd();
const entry = `
export { analyzeFlow } from ${JSON.stringify(path.join(ROOT, "src/lib/brew/flowAnalysis.ts"))};
export { buildBrewTimeline } from ${JSON.stringify(path.join(ROOT, "src/lib/brew/timeline.ts"))};
`;
const dir = await mkdtemp(join(tmpdir(), "flowan-"));
const out = join(dir, "fa.mjs");
await build({
  stdin: { contents: entry, resolveDir: ROOT, loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "silent",
});
const { analyzeFlow, buildBrewTimeline } = await import(pathToFileURL(out).href);

const ROAST = "2026-06-01";
const NOW = new Date("2026-06-16T08:00:00Z").getTime();

// "50 – 180 – 320 – 500" @210 → milestones at 50/180/320/500g.
const PERC = buildBrewTimeline(
  { doseGrams: 15, waterGrams: 500, waterTempC: 94, grindSize: "medium", targetTimeSec: 210, pourSequence: "50 – 180 – 320 – 500" },
  ROAST,
  NOW,
);
const IMMERSION = buildBrewTimeline(
  {
    doseGrams: 15, waterGrams: 250, waterTempC: 94, grindSize: "medium", targetTimeSec: 150,
    pourSteps: [
      { label: "Add water", action: "pour", waterGramsAtEnd: 200, durationSec: 15 },
      { label: "Steep", action: "wait", durationSec: 90 },
      { label: "Press", action: "press", durationSec: 25 },
    ],
  },
  ROAST,
  NOW,
);

// A curve that hits each cumulative target at the given times.
const CURVE = [
  { tSec: 0, grams: 0 },
  { tSec: 10, grams: 50 },
  { tSec: 70, grams: 180 },
  { tSec: 120, grams: 320 },
  { tSec: 180, grams: 500 },
];

test("derivedFlow grades total time vs target", () => {
  assert.equal(analyzeFlow(PERC, CURVE, 210).derivedFlow, "perfect");
  assert.equal(analyzeFlow(PERC, CURVE, 160).derivedFlow, "too-fast");
  assert.equal(analyzeFlow(PERC, CURVE, 260).derivedFlow, "too-slow");
});

test("per-pour timing: target reach times + error", () => {
  const a = analyzeFlow(PERC, CURVE, 210);
  assert.equal(a.perPour.length, 4);
  assert.equal(a.perPour[0].targetGrams, 50);
  assert.equal(a.perPour[0].actualSec, 10);
  assert.equal(a.perPour[3].targetGrams, 500);
  assert.equal(a.perPour[3].actualSec, 180);
  // Each errorSec is a finite number (late/early offset).
  for (const p of a.perPour) assert.equal(typeof p.errorSec, "number");
});

test("the HAND pour rate excludes the rest; avgFlowRateGPS includes it (2026-10-10)", () => {
  // Hoffmann-shaped brew: bloom, then three pours each poured at 5 g/s after
  // a long rest. avgFlowRateGPS divides by rest+pour (the #620 mistake read
  // that as "his pace"); avgPourRateGPS divides by the pour alone.
  const curve = [
    { tSec: 0, grams: 0 }, { tSec: 5, grams: 25 }, { tSec: 10, grams: 50 },
    { tSec: 30, grams: 50 }, { tSec: 50, grams: 50 },
    { tSec: 52, grams: 60 }, { tSec: 64, grams: 120 }, { tSec: 76, grams: 180 },
    { tSec: 90, grams: 180 }, { tSec: 110, grams: 180 },
    { tSec: 112, grams: 190 }, { tSec: 124, grams: 250 }, { tSec: 138, grams: 320 },
    { tSec: 150, grams: 320 }, { tSec: 160, grams: 320 },
    { tSec: 162, grams: 330 }, { tSec: 178, grams: 410 }, { tSec: 196, grams: 500 },
    { tSec: 210, grams: 500 },
  ];
  const a = analyzeFlow(PERC, curve, 240);
  assert.ok(a.avgPourRateGPS >= 4.5 && a.avgPourRateGPS <= 5.5, `hand rate ${a.avgPourRateGPS}`);
  assert.ok(a.avgFlowRateGPS < 3.5, `rest-inclusive rate ${a.avgFlowRateGPS} must be far below the hand's`);
  const p2 = a.perPour[1];
  assert.equal(p2.pourStartSec, 50, "the last flat sample before the rise (errs ≤ one sample on the slow side)");
  assert.equal(p2.pourSec, 26);
  assert.equal(a.perPour[0].pourSec, 10, "the bloom is measured from t=0");
});

test("flow-rate + steadiness are computed", () => {
  const a = analyzeFlow(PERC, CURVE, 210);
  assert.ok(a.avgFlowRateGPS > 0);
  assert.ok(a.peakFlowRateGPS >= a.avgFlowRateGPS);
  assert.ok(a.pourSteadiness != null && a.pourSteadiness >= 0);
  assert.equal(a.finalGrams, 500);
});

// A 2 Hz curve like the live capture: each pour at 5 g/s, then flat rests.
function hzCurve(segments) {
  const out = [{ tSec: 0, grams: 0 }];
  let g = 0;
  let t = 0.5;
  for (const [toGrams, untilSec] of segments) {
    while (t <= untilSec) {
      if (g < toGrams) g = Math.min(toGrams, g + 2.5);
      out.push({ tSec: t, grams: g });
      t += 0.5;
    }
  }
  return out;
}

test("pouring AHEAD of the clock but stopping on every target is NOT an over-pour (owner, 2026-10-29)", () => {
  // Each target reached early (fast hand), every rest flat on the target. The
  // old metric (max of actual − planned-at-that-instant) called this +tens of g.
  const early = hzCurve([[50, 30], [180, 60], [320, 100], [500, 200]]);
  const a = analyzeFlow(PERC, early, 210);
  assert.equal(a.overPourG, 0);
  assert.equal(a.overshootG, undefined, "the legacy clock metric is no longer written");
});

test("a touch on the brewer (+35 g for one second, then back) is NOT an over-pour", () => {
  const curve = hzCurve([[50, 30], [180, 60], [320, 100], [500, 200]]);
  // Hand on the brewer during the last rest: ramps up and back over ~1.5 s,
  // slow enough per sample that the jump filter does not see it.
  for (const p of curve) {
    if (p.tSec >= 150 && p.tSec <= 151.5) p.grams = 500 + 35 * (1 - Math.abs(p.tSec - 150.75) / 0.75);
  }
  const a = analyzeFlow(PERC, curve, 210);
  assert.equal(a.overPourG, 0);
});

test("water that STAYS above a target is reported as the over-pour", () => {
  // Pour 2 stops at 215 g instead of 180 g and sits there through the rest.
  const curve = hzCurve([[50, 30], [215, 70], [320, 110], [500, 200]]);
  const a = analyzeFlow(PERC, curve, 210);
  assert.equal(a.overPourG, 35);
});

test("a final pour that ends 12 g heavy reads +12 g", () => {
  const curve = hzCurve([[50, 30], [180, 60], [320, 100], [512, 200]]);
  const a = analyzeFlow(PERC, curve, 210);
  assert.equal(a.overPourG, 12);
});

test("samples are capped at 80", () => {
  const big = Array.from({ length: 500 }, (_, i) => ({ tSec: i * 0.4, grams: i }));
  const a = analyzeFlow(PERC, big, 200);
  assert.ok(a.samples.length <= 80);
  assert.equal(a.samples[0].tSec, 0); // keeps first
  assert.equal(a.samples[a.samples.length - 1].grams, 499); // keeps last
});

test("un-tared scale: a constant vessel offset is normalized out", () => {
  // Same brew as CURVE, but the scale was never tared — every reading carries a
  // 583g vessel/coffee baseline. The analysis must read the SAME water-poured
  // numbers as the tared curve, not treat the vessel weight as a +583g overshoot
  // that reaches every target at t≈0 (the "56 g/s / +583.5g / 133s early" bug).
  const OFFSET = 583;
  const untared = CURVE.map((p) => ({ tSec: p.tSec, grams: p.grams + OFFSET }));
  const a = analyzeFlow(PERC, untared, 210);
  const tared = analyzeFlow(PERC, CURVE, 210);
  assert.equal(a.finalGrams, tared.finalGrams); // 500, not ~1083
  assert.equal(a.overPourG, tared.overPourG); // sane, not +583
  assert.equal(a.avgFlowRateGPS, tared.avgFlowRateGPS); // ~5 g/s, not 56
  assert.equal(a.perPour[0].actualSec, 10); // reaches 50g at 10s, not t≈0
  assert.ok(a.overPourG == null || a.overPourG < 100, `over-pour should be sane, got ${a.overPourG}`);
});

test("a lone spike (bump / lift) is NOT judged as overshoot or an early reach", () => {
  // A clean gradual pour…
  const clean = [
    { tSec: 0, grams: 0 },
    { tSec: 30, grams: 50 },
    { tSec: 60, grams: 90 },
    { tSec: 95, grams: 180 },
    { tSec: 120, grams: 260 },
    { tSec: 150, grams: 320 },
    { tSec: 175, grams: 420 },
    { tSec: 200, grams: 500 },
  ];
  // …the same pour, but the scale was bumped once (a single sample spikes to
  // 330g at t=65, then drops right back). It must not manufacture a phantom
  // overshoot, and must not mark the 320g target as reached at t=65.
  const spiked = [
    { tSec: 0, grams: 0 },
    { tSec: 30, grams: 50 },
    { tSec: 60, grams: 90 },
    { tSec: 65, grams: 330 }, // ← the bump
    { tSec: 70, grams: 100 },
    { tSec: 95, grams: 180 },
    { tSec: 120, grams: 260 },
    { tSec: 150, grams: 320 },
    { tSec: 175, grams: 420 },
    { tSec: 200, grams: 500 },
  ];
  const a = analyzeFlow(PERC, clean, 210);
  const b = analyzeFlow(PERC, spiked, 210);
  // The spike doesn't inflate overshoot (without the guard b would be ~+150 more).
  assert.equal(b.overPourG, a.overPourG, `spike leaked into over-pour: ${a.overPourG} vs ${b.overPourG}`);
  // The 320g pour is still reached at 150s, not at the 65s bump.
  assert.equal(b.perPour[2].targetGrams, 320);
  assert.equal(b.perPour[2].actualSec, 150);
});

test("a carafe placed on the scale MID-BREW is a baseline shift, not poured water", () => {
  // The owner's report: brew started (tare baseline captured), then the carafe
  // was set onto the scale to brew into → every raw reading from then on
  // carries +300g the start-baseline can't see. Analysis read "+296.7g
  // overshoot / 66 g/s / Pour 3 hit 300g 106s early". The +300g step HOLDS
  // (unlike a bump), so it must fold into the baseline.
  const carafe = [
    { tSec: 0, grams: 0 },
    { tSec: 10, grams: 50 }, // bloom poured
    { tSec: 30, grams: 50 },
    { tSec: 42, grams: 50 },
    { tSec: 44, grams: 350 }, // ← carafe lands (+300) and STAYS
    { tSec: 46, grams: 350 },
    { tSec: 70, grams: 480 }, // pour 2 → 180g real water
    { tSec: 120, grams: 620 }, // pour 3 → 320g
    { tSec: 180, grams: 800 }, // final → 500g
  ];
  const a = analyzeFlow(PERC, carafe, 210);
  assert.equal(a.finalGrams, 500, "final water must be 500g, not 800g");
  assert.equal(a.perPour[3].targetGrams, 500);
  assert.equal(a.perPour[3].actualSec, 180, "final pour reached at 180s, not early");
  assert.ok(a.overPourG == null || a.overPourG < 100, `phantom over-pour: +${a.overPourG}g`);
  assert.ok(a.avgFlowRateGPS != null && a.avgFlowRateGPS < 15, `absurd flow rate: ${a.avgFlowRateGPS} g/s`);
});

test("a vessel lifted OFF the scale mid-brew (or a mid-brew Tare) also folds into the baseline", () => {
  const lifted = [
    { tSec: 0, grams: 0 },
    { tSec: 10, grams: 50 },
    { tSec: 70, grams: 180 },
    { tSec: 90, grams: 180 },
    { tSec: 92, grams: 0 }, // ← user hit Tare on the Acaia mid-brew; level HOLDS
    { tSec: 94, grams: 0 },
    { tSec: 120, grams: 140 }, // pour 3 continues → 320g cumulative real water
    { tSec: 180, grams: 320 }, // final → 500g cumulative real water
  ];
  const a = analyzeFlow(PERC, lifted, 210);
  assert.equal(a.finalGrams, 500, "cumulative water must survive a mid-brew tare");
  assert.equal(a.perPour[3].actualSec, 180);
});

test("immersion / too-few-points → null", () => {
  assert.equal(analyzeFlow(IMMERSION, CURVE, 150), null);
  assert.equal(analyzeFlow(PERC, [{ tSec: 0, grams: 0 }], 210), null);
  assert.equal(analyzeFlow(null, CURVE, 210), null);
});

test("a swirl lasting SECONDS is a transient, not a mass event", () => {
  // The owner's report: "when I touch the scale, e.g. for a swirl, it still
  // reacts violently". Every guard here was built around a spike that lasts ONE
  // sample — but lifting and rotating a brewer takes 1-3s, so at the stored
  // curve's ~2Hz a real swirl spans several samples. The old rule (transient
  // only if the very NEXT sample returns) therefore classified it as a
  // sustained mass event and folded it into the baseline, dragging the whole
  // rest of the curve with it.
  const clean = [
    { tSec: 0, grams: 0 },
    { tSec: 30, grams: 50 },
    { tSec: 60, grams: 90 },
    { tSec: 62, grams: 95 },
    { tSec: 64, grams: 100 },
    { tSec: 66, grams: 105 },
    { tSec: 95, grams: 180 },
    { tSec: 120, grams: 260 },
    { tSec: 150, grams: 320 },
    { tSec: 175, grams: 420 },
    { tSec: 200, grams: 500 },
  ];
  // Same brew, but the brewer was picked up and swirled from t=60 to t=66:
  // the reading lurches up, wanders, and settles back on the trend.
  const swirled = [
    { tSec: 0, grams: 0 },
    { tSec: 30, grams: 50 },
    { tSec: 60, grams: 90 },
    { tSec: 62, grams: 390 }, // ← lifted / pressed
    { tSec: 64, grams: 355 },
    { tSec: 66, grams: 105 }, // ← back on the trend
    { tSec: 95, grams: 180 },
    { tSec: 120, grams: 260 },
    { tSec: 150, grams: 320 },
    { tSec: 175, grams: 420 },
    { tSec: 200, grams: 500 },
  ];
  const a = analyzeFlow(PERC, clean, 210);
  const b = analyzeFlow(PERC, swirled, 210);

  // The brew is the same brew: the swirl must not change what was poured.
  assert.equal(b.finalGrams, a.finalGrams, "the swirl shifted the baseline");
  // …nor invent an overshoot…
  assert.equal(b.overPourG, a.overPourG, `swirl leaked into over-pour: ${a.overPourG} vs ${b.overPourG}`);
  // …nor make a later pour look like it was hit during the swirl.
  assert.deepEqual(
    b.perPour.map((p) => p.actualSec),
    a.perPour.map((p) => p.actualSec),
  );
});

test("a swirl that never settles back is still treated as a real change", () => {
  // The distinction has to stay physical: a disturbance that does NOT return
  // within the window is a vessel actually arriving or leaving, and must still
  // move the baseline — otherwise the carafe bug comes back.
  const held = [
    { tSec: 0, grams: 0 },
    { tSec: 30, grams: 50 },
    { tSec: 60, grams: 90 },
    { tSec: 62, grams: 390 }, // +300 and it stays
    { tSec: 64, grams: 395 },
    { tSec: 70, grams: 400 },
    { tSec: 95, grams: 480 },
    { tSec: 120, grams: 560 },
    { tSec: 150, grams: 620 },
    { tSec: 175, grams: 720 },
    { tSec: 200, grams: 800 },
  ];
  const r = analyzeFlow(PERC, held, 210);
  // 800 raw − 300 folded = 500g of actual water, same as the clean brew.
  assert.ok(Math.abs(r.finalGrams - 500) <= 5, `expected ~500g of water, got ${r.finalGrams}`);
});

test("per-pour intended duration honours the recipe's AUTHORED pour time (Kasuya-style fast pours)", () => {
  // A structured recipe authoring 60g pours in 10s each (6 g/s — a real pour
  // rate, Kasuya pours exactly this). The house ~4 g/s fallback would call
  // each of these a 15s pour and misplace targetSec by 5s — the live coach
  // and expectedGramsAt already use the authored rate; the post-brew
  // analysis must agree with them.
  const KASUYA = buildBrewTimeline(
    {
      doseGrams: 20, waterGrams: 300, waterTempC: 93, grindSize: "coarse", targetTimeSec: 210,
      pourSteps: [
        { label: "Bloom", action: "bloom", waterGramsAtEnd: 60, durationSec: 10 },
        { label: "Pour 2", action: "pour", waterGramsAtEnd: 120, durationSec: 10 },
        { label: "Pour 3", action: "pour", waterGramsAtEnd: 180, durationSec: 10 },
        { label: "Final", action: "final", waterGramsAtEnd: 300, durationSec: 30 },
      ],
    },
    ROAST,
    NOW,
  );
  const curve = [];
  for (let t = 0; t <= 210; t += 5) {
    const g = Math.min(300, t * 2);
    curve.push({ tSec: t, grams: g });
  }
  const a = analyzeFlow(KASUYA, curve);
  assert.ok(a, "expected an analysis");
  // Authored 10s, not the house-rate 60/4 = 15s.
  assert.equal(a.perPour[0].intendedPourSec, 10);
  assert.equal(a.perPour[1].intendedPourSec, 10);
  // A pour whose authored time reads as a rest (below 2 g/s) still falls back
  // to the house rate: 120g over 30s = 4 g/s is plausible, so it stays 30.
  assert.equal(a.perPour[3].intendedPourSec, 30);
});

// The owner's 2026-12-19 V60 (Fried Hats Fredy Orantes), rebuilt from its real
// stored curve (recommend-logs, 2026-12-19): five pours of ~90 g, the V60
// LIFTED for the bloom swirl and the final settle swirl, set down in two moves
// (dripper lands with the hand still carrying ~20 g, then the hand lets go).
// The half-set-down sample was taken as the return and the release folded as a
// mass event: −22 g at each swirl, every target read one pour late → "+70 g
// over-pour", "Pour 3 hit 270g 32s late", "2 g/s". He poured none of that.
test("a V60 lifted for a swirl and set down in two moves loses no water (owner, 2026-12-19)", () => {
  const plan = buildBrewTimeline(
    {
      doseGrams: 28, waterGrams: 450, waterTempC: 93, grindSize: "medium", targetTimeSec: 276,
      pourSteps: [
        { label: "Bloom", action: "bloom", waterGramsAtEnd: 90, durationSec: 20 },
        { label: "Wait", action: "wait", durationSec: 25 },
        { label: "Pour 2", action: "pour", waterGramsAtEnd: 180, durationSec: 20 },
        { label: "Wait", action: "wait", durationSec: 25 },
        { label: "Pour 3", action: "pour", waterGramsAtEnd: 270, durationSec: 20 },
        { label: "Wait", action: "wait", durationSec: 25 },
        { label: "Pour 4", action: "pour", waterGramsAtEnd: 360, durationSec: 20 },
        { label: "Wait", action: "wait", durationSec: 25 },
        { label: "Final pour", action: "pour", waterGramsAtEnd: 450, durationSec: 20 },
      ],
    },
    ROAST,
    NOW,
  );
  const level = (t) => {
    const pours = [[0, 20, 0, 90], [45, 65, 90, 180], [90, 110, 180, 270], [135, 155, 270, 360], [180, 200, 360, 450]];
    let g = 0;
    for (const [a, b, from, to] of pours) {
      if (t >= b) g = to;
      else if (t > a) g = from + ((t - a) / (b - a)) * (to - from);
    }
    return g;
  };
  const lift = (t, at) => {
    // lifted 0.5–4.5 s after `at` (jittering −310 g), half set down at +4.5 s
    // (hand still carrying 22 g), released at +5 s.
    const d = t - at;
    if (d >= 0.5 && d < 4.5) return -310 + (Math.round(t * 2) % 2 ? 4 : -4);
    if (d >= 4.5 && d < 5) return -22;
    return 0;
  };
  const curve = [];
  for (let t = 0; t <= 278; t += 0.5) curve.push({ tSec: t, grams: level(t) + lift(t, 22) + lift(t, 205) });

  const a = analyzeFlow(plan, curve, 278);
  assert.equal(a.finalGrams, 450);
  assert.ok(a.overPourG != null && a.overPourG <= 2, `phantom over-pour: +${a.overPourG}g`);
  for (const p of a.perPour) {
    assert.ok(p.actualSec != null && Math.abs(p.errorSec) <= 3, `${p.label} read ${p.errorSec}s off`);
  }
  assert.ok(a.avgPourRateGPS >= 4, `hand pace read ${a.avgPourRateGPS} g/s (he poured 4.5)`);
});
