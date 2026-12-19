/**
 * Post-brew flow analysis — turns the captured weight curve into objective
 * numbers that teach: did each pour land on time, was the pour steady or jerky
 * (channeling risk), did you pour past a target, and was the whole brew too fast / too
 * slow. The total-time judgment is the classic grind signal (the scale can't
 * see drawdown rate directly — mass is conserved when you're not pouring — so
 * total time vs target is how "drawdown too slow/fast" is diagnosed).
 *
 * Pure + deterministic. Consumes the canonical BrewTimeline + a {tSec,grams}
 * curve sampled across the whole brew. `derivedFlow` populates the existing
 * BrewLog.flow field so /recommend, /api/brew-insight and brewSignature pick up
 * the MEASURED grade automatically — no self-report needed.
 */
import { expectedGramsAt, type BrewTimeline } from "@/lib/brew/timeline";
import { stepPourSec } from "@/lib/utils/pourSequence";

export interface FlowCurvePoint {
  /** Seconds since brew start. */
  tSec: number;
  grams: number;
}

export interface PourTiming {
  index: number;
  label: string;
  /** Cumulative target for this pour. */
  targetGrams: number;
  /** When the pour SHOULD have finished (start + pour duration at the intended rate). */
  targetSec: number;
  /** How long this pour was meant to take. Drift is only meaningful relative to
   *  it: 4s off a 10s bloom is a different thing from 4s off a 40s final pour. */
  intendedPourSec: number;
  /** When the curve actually reached the target, or null if never. */
  actualSec: number | null;
  /** actualSec − targetSec; positive = late. Null if never reached. */
  errorSec: number | null;
  /** When water actually started landing for this pour (the curve's rise past
   *  the previous target), or null if it never rose. */
  pourStartSec?: number | null;
  /** actualSec − pourStartSec: how long the HAND poured, rest excluded. */
  pourSec?: number | null;
}

export interface FlowAnalysis {
  totalTimeSec: number;
  targetTimeSec: number;
  finalGrams: number | null;
  perPour: PourTiming[];
  /** Mean of pourGrams ÷ (this target reached − the PREVIOUS target reached).
   *  That interval INCLUDES the rest before the pour, so this is a delivery
   *  rate over the whole cadence, NOT how fast the hand pours — reading it as
   *  a pour pace (2.35 g/s, #620, 2026-10-10) made every planned pour nearly
   *  twice as long as the owner's real 4–5 g/s. Kept for the steadiness CV
   *  and the Summary card's history; use avgPourRateGPS for the pace. */
  avgFlowRateGPS: number | null;
  /** Mean of pourGrams ÷ (target reached − the curve's rise for that pour):
   *  the HAND's pour rate, rest excluded. Null when no pour had a visible
   *  rise. Written since 2026-10-10; older sessions carry no value, and
   *  pourPace.ts deliberately ignores them. */
  avgPourRateGPS?: number | null;
  peakFlowRateGPS: number | null;
  /** Coefficient of variation of per-pour rates — lower = steadier (channeling risk when high). */
  pourSteadiness: number | null;
  /** How far the water SETTLED above a pour's target (g), the worst pour —
   *  read off the first flat stretch (≥ SETTLE_SEC, ≤ RISE_G of movement)
   *  after each target was reached, so pouring ahead of the clock or a
   *  touch on the brewer is never counted. 0 = every pour stopped on its
   *  target; null = no pour had a measurable rest. Written since 2026-10-29. */
  overPourG?: number | null;
  /** LEGACY (sessions before 2026-10-29): the most the curve ever ran ahead
   *  of the planned CLOCK — not water above a target. A faster-than-planned
   *  pour or a one-second touch read as "+35 g overshoot". No longer written
   *  and read by nothing; kept so old rows still type-check. */
  overshootG?: number | null;
  /** Measured total-time grade, replacing the self-reported flow. */
  derivedFlow: "too-fast" | "perfect" | "too-slow";
  /** Downsampled curve for storage / a sparkline. Capped. */
  samples: FlowCurvePoint[];
}

const REACH_TOL_G = 1.5; // treat the target as "reached" within this many grams
/** A pour has STARTED once the curve sits this far above the previous target —
 *  above scale noise and a settling drip, below the first second of any pour. */
const RISE_G = 3;
const MAX_STORED_POINTS = 80;
/** How long the level must sit still to count as where a pour ENDED. The
 *  capture is 2 Hz, so this is ~6 samples: a hand on the brewer, a tap or a
 *  swirl moves the reading inside any 3 s window and is never read as water. */
const SETTLE_SEC = 3;

/** The level the curve settled at after `fromSec` and before `limitSec`: the
 *  median of the first SETTLE_SEC window whose readings move ≤ RISE_G. Null
 *  when the level never sat still in that span (continuous pouring). */
function settledLevel(curve: FlowCurvePoint[], fromSec: number, limitSec: number): number | null {
  for (let i = 0; i < curve.length; i++) {
    const t0 = curve[i].tSec;
    if (t0 < fromSec) continue;
    if (t0 + SETTLE_SEC > limitSec) break;
    const win: number[] = [];
    for (let j = i; j < curve.length && curve[j].tSec <= t0 + SETTLE_SEC; j++) win.push(curve[j].grams);
    if (win.length < 2) continue;
    if (Math.max(...win) - Math.min(...win) > RISE_G) continue;
    win.sort((a, b) => a - b);
    return win[Math.floor(win.length / 2)];
  }
  return null;
}

/**
 * Max plausible POURING rate between two samples. A kettle pours ≤~10 g/s (the
 * app's own schedule plans 4 g/s — pourSequence.POUR_RATE_GPS); anything far
 * above that between two adjacent samples is not water, it's a MASS EVENT: a
 * carafe/dripper set onto the scale mid-brew, a vessel lifted off, a mid-brew
 * Tare. Those must move the baseline, never count as poured water.
 */
export const MAX_POUR_GPS = 15;
const JUMP_MARGIN_G = 4;

/** True when `deltaGrams` over `dtSec` could plausibly be water being poured. */
function plausiblePour(deltaGrams: number, dtSec: number): boolean {
  const dt = Math.min(Math.max(dtSec, 0.05), 8);
  return Math.abs(deltaGrams) <= MAX_POUR_GPS * dt + JUMP_MARGIN_G;
}

/** True when a grams delta over dtSec cannot be pouring (see MAX_POUR_GPS).
 * Only judges CLOSELY-SPACED samples (dt ≤ 3s — the live stream is 10–20 Hz,
 * the stored curve 2 Hz): across a sparse gap (BLE dropout, a downsampled
 * legacy curve) pouring and a mass event are indistinguishable, so nothing is
 * folded and the start-offset min-baseline remains the only correction.
 * Shared with the live capture path so the coach and the stored curve agree. */
export function isNonPourJump(deltaGrams: number, dtSec: number): boolean {
  return dtSec <= 3 && !plausiblePour(deltaGrams, dtSec);
}

/**
 * How long a disturbance may last and still count as a transient rather than a
 * real change in what is sitting on the scale. A swirl, a tap, a hand steadying
 * the brewer: the reading leaves the trend and comes BACK. Setting a carafe
 * down does not come back.
 *
 * This has to be a WINDOW, not a single sample (20 s since 2026-12-19: the
 * planned "settle swirl" alone is 10 s). The stored curve is ~2 Hz and
 * the earlier version only forgave a spike whose very next sample returned to
 * trend — so anything lasting longer than half a second (which is every real
 * swirl) defeated it, got folded into the baseline as a "mass event", and
 * dragged the rest of the curve with it. That is the "touching the scale still
 * reacts violently" report.
 */
const TRANSIENT_RETURN_SEC = 20;

/** How long the reading must behave like water (no impossible jump, no drop
 *  beyond RISE_G between samples) after a candidate return for it to count —
 *  a hand still letting go of the brewer fails this, a pour in progress passes. */
const RETURN_SETTLE_SEC = 1.5;

function settledAfter(curve: FlowCurvePoint[], j: number): boolean {
  for (let k = j + 1; k < curve.length; k++) {
    const dt = curve[k].tSec - curve[k - 1].tSec;
    if (curve[k].tSec - curve[j].tSec > RETURN_SETTLE_SEC) break;
    const d = curve[k].grams - curve[k - 1].grams;
    if (isNonPourJump(d, dt) || d < -RISE_G) return false;
  }
  return true;
}

/**
 * How much of the disturbance must be gone before it counts as "returned".
 * Plausibility alone is too weak a test over a long window: an 8s window
 * tolerates ~124g of pouring, so a mid-size PERMANENT change (a +60g something
 * set down) would qualify as a return and get smoothed away instead of folded
 * into the baseline. Requiring the level to come most of the way back keeps the
 * two cases apart no matter how wide the window is.
 */
const TRANSIENT_DECAY = 0.5;

/**
 * Remove disturbances that RETURN, fold the ones that HOLD.
 *
 * Two physically different things produce an impossible jump:
 *   - a transient (swirl, tap, bump, hand on the brewer): the reading spikes
 *     and comes back to where the trend left off. It is not data — the samples
 *     inside it say nothing about poured water — so they are replaced by a
 *     straight line across the gap. Interpolating rather than merely "not
 *     folding" is what keeps the spike out of the reach times and the overshoot
 *     as well, instead of each of those needing its own spike guard.
 *   - a mass event (carafe set on the scale mid-brew, vessel lifted off, a
 *     mid-brew tare): the level changes and STAYS changed. That shifts the
 *     baseline for everything after it, which is the "+296.7g overshoot"
 *     report.
 *
 * The only reliable way to tell them apart is to look ahead and see whether the
 * reading comes back — which is why this runs post-brew and never live (a live
 * stream cannot see the return yet; see the live-tare note in LightStepBrew).
 */
export function rejectNonPourJumps(curve: FlowCurvePoint[]): FlowCurvePoint[] {
  if (curve.length < 2) return curve.slice();
  const out: FlowCurvePoint[] = curve.map((p) => ({ ...p }));
  let offset = 0;

  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1];
    const delta = curve[i].grams - offset - prev.grams;
    const dt = curve[i].tSec - prev.tSec;
    if (!isNonPourJump(delta, dt)) {
      out[i] = { tSec: curve[i].tSec, grams: curve[i].grams - offset };
      continue;
    }

    // Look ahead for a return to the pre-disturbance trend — a return the
    // reading then STAYS at. A V60 lifted for a swirl is set down in two
    // moves: the dripper lands while the hand still carries ~20 g, then the
    // hand lets go. Taking the half-set-down sample as the return and folding
    // the release as a "mass event" lost 22 g at each swirl of the owner's
    // 2026-12-19 brew (real curve, recommend-logs): every target then read one
    // pour late, "+70 g over-pour", "32 s late", "2 g/s".
    let returnIdx = -1;
    for (let j = i + 1; j < curve.length; j++) {
      const ahead = curve[j].tSec - prev.tSec;
      if (ahead > TRANSIENT_RETURN_SEC) break;
      const residual = curve[j].grams - offset - prev.grams;
      if (
        plausiblePour(residual, ahead) &&
        Math.abs(residual) < Math.abs(delta) * TRANSIENT_DECAY &&
        settledAfter(curve, j)
      ) {
        returnIdx = j;
        break;
      }
    }

    if (returnIdx === -1) {
      // Never came back inside the window → the level really changed.
      offset += delta;
      out[i] = { tSec: curve[i].tSec, grams: curve[i].grams - offset };
      continue;
    }

    // Came back: straight-line across the disturbance so it contributes nothing.
    const endGrams = curve[returnIdx].grams - offset;
    const span = curve[returnIdx].tSec - prev.tSec;
    for (let k = i; k <= returnIdx; k++) {
      const frac = span > 0 ? (curve[k].tSec - prev.tSec) / span : 1;
      out[k] = {
        tSec: curve[k].tSec,
        grams: prev.grams + (endGrams - prev.grams) * frac,
      };
    }
    i = returnIdx;
  }

  return out;
}

/** Whether `curve[i]` is at/above the target AND holds there (the next point is
 * too, or it's the last point). A SINGLE-sample spike over the target — a bump,
 * a lift, a BLE glitch — fails this, so it isn't mistaken for actually reaching
 * the pour target. A real pour that arrives and stays passes. */
function heldAt(curve: FlowCurvePoint[], i: number, grams: number): boolean {
  if (curve[i].grams < grams - REACH_TOL_G) return false;
  const next = curve[i + 1];
  return next == null || next.grams >= grams - REACH_TOL_G;
}

/** First time the curve reaches `grams` and HOLDS there (within tolerance), or
 * null. Ignoring a lone spike is the whole point — those single movements were
 * what produced the phantom "hit 180g 50s early". */
function timeToReach(curve: FlowCurvePoint[], grams: number): number | null {
  for (let i = 0; i < curve.length; i++) {
    if (heldAt(curve, i, grams)) return curve[i].tSec;
  }
  return null;
}

/** Evenly downsample a curve to at most `max` points (keeps first + last). */
function downsample(curve: FlowCurvePoint[], max = MAX_STORED_POINTS): FlowCurvePoint[] {
  if (curve.length <= max) return curve.slice();
  const step = (curve.length - 1) / (max - 1);
  const out: FlowCurvePoint[] = [];
  for (let i = 0; i < max; i++) out.push(curve[Math.round(i * step)]);
  return out;
}

function gradeFromTime(totalSec: number, targetSec: number): FlowAnalysis["derivedFlow"] {
  if (targetSec <= 0) return "perfect";
  const ratio = totalSec / targetSec;
  if (ratio < 0.85) return "too-fast";
  if (ratio > 1.15) return "too-slow";
  return "perfect";
}

/**
 * Analyze a completed brew. `curve` is the whole-brew {tSec,grams} capture;
 * `actualTimeSec` is the timer's final elapsed. Returns null when there's no
 * usable grams curve (immersion / no scale / too few points).
 */
export function analyzeFlow(
  timeline: BrewTimeline | null,
  rawCurve: FlowCurvePoint[],
  actualTimeSec: number,
): FlowAnalysis | null {
  if (!timeline || !timeline.hasGramsCurve || rawCurve.length < 3) return null;

  const pours = timeline.steps.filter((s) => !s.isAgitation && s.targetCumulativeGrams != null);
  if (pours.length === 0) return null;

  // Two-stage baseline correction so the curve measures WATER POURED:
  //  1. rejectNonPourJumps folds MID-CAPTURE mass events (a carafe set on the
  //     scale after brew start, a vessel lifted off, a mid-brew Tare) into a
  //     running baseline — the min-subtraction below can't see those.
  //  2. Subtract the minimum reading — the least mass ever on the scale — so a
  //     curve that STARTED offset (un-tared vessel on from the first sample)
  //     also reads poured water. On a clean tared curve both are no-ops.
  // Without these, targets are "reached" at t≈0 → absurd flow rates (56–66 g/s)
  // and a huge phantom overshoot (+296.7g / +583g). The capture layer nets too;
  // this is a second guard that also fixes any raw/legacy curve reaching here.
  const dejumped = rejectNonPourJumps(rawCurve);
  const baseline = dejumped.reduce((m, p) => Math.min(m, p.grams), Infinity);
  const curve =
    Number.isFinite(baseline) && baseline > 0
      ? dejumped.map((p) => ({ tSec: p.tSec, grams: p.grams - baseline }))
      : dejumped;

  const finalGrams = curve.reduce((m, p) => Math.max(m, p.grams), 0);

  // Per-pour timing + observed rate.
  const perPour: PourTiming[] = [];
  const rates: number[] = [];
  const pourRates: number[] = [];
  let prevTarget = 0;
  let prevReachSec = 0;
  for (const step of pours) {
    const target = step.targetCumulativeGrams as number;
    const pourGrams = step.pourGrams != null && step.pourGrams > 0 ? step.pourGrams : target - prevTarget;
    // The pour's own authored duration when it reads as a real pour, house
    // ~4 g/s fallback otherwise — the SAME model expectedGramsAt (and the live
    // coach) use. Using the bare house rate here made errorSec and the Summary
    // drift floor disagree with the coach for fast-authored pours (Kasuya
    // pours 60g in 10s; the house rate called that a 15s pour).
    const intendedPourSec = stepPourSec({ ...step, pourGrams });
    const targetSec = step.startSec + intendedPourSec;
    const actualSec = timeToReach(curve, target);
    // Where the HAND started: after the previous target was reached, the
    // curve sits flat (the rest) until it climbs RISE_G above the level it
    // rested at; the pour began between the last flat sample and that rise,
    // and the last flat sample is taken as the start (at ~2 Hz that errs by
    // ≤0.5 s on the SLOW side — a planned pour a hair too long is safer than
    // one too short). Measured from the previous reach, not from the step's
    // planned start, so a pour the owner begins late still gets its own
    // duration, not the delay. The rest level is read off the curve (not
    // assumed = the target) so an overshot previous pour does not count as
    // an already-started next one.
    let pourStartSec: number | null = null;
    if (actualSec != null) {
      const reachIdx = Math.max(0, curve.findIndex((pt) => pt.tSec >= prevReachSec));
      const restLevel = curve[reachIdx].grams;
      let riseIdx = -1;
      for (let i = reachIdx; i < curve.length; i++) {
        if (curve[i].tSec > actualSec) break;
        if (curve[i].grams >= restLevel + RISE_G) { riseIdx = i; break; }
      }
      if (riseIdx > 0) {
        const startIdx = riseIdx - 1 >= reachIdx ? riseIdx - 1 : riseIdx;
        pourStartSec = curve[startIdx].tSec;
      }
    }
    const pourSec = pourStartSec != null && actualSec != null ? Math.max(0, actualSec - pourStartSec) : null;
    perPour.push({
      index: step.index,
      label: step.label,
      targetGrams: target,
      targetSec,
      intendedPourSec: Math.round(intendedPourSec * 10) / 10,
      actualSec,
      errorSec: actualSec != null ? Math.round((actualSec - targetSec) * 10) / 10 : null,
      pourStartSec,
      pourSec: pourSec != null ? Math.round(pourSec * 10) / 10 : null,
    });
    if (actualSec != null && actualSec > prevReachSec && pourGrams > 0) {
      const rate = pourGrams / (actualSec - prevReachSec);
      if (Number.isFinite(rate) && rate > 0) rates.push(rate);
      // The hand's rate needs a visible rise AND at least one sample interval
      // of pouring; a pour that "reached" on the very sample it rose on has no
      // measurable duration and is left out rather than read as instantaneous.
      if (pourSec != null && pourSec > 0) {
        const pr = pourGrams / pourSec;
        if (Number.isFinite(pr) && pr > 0) pourRates.push(pr);
      }
      prevReachSec = actualSec;
    }
    prevTarget = target;
  }

  const avgFlowRateGPS = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
  const avgPourRateGPS = pourRates.length ? pourRates.reduce((a, b) => a + b, 0) / pourRates.length : null;
  const peakFlowRateGPS = rates.length ? Math.max(...rates) : null;
  let pourSteadiness: number | null = null;
  if (rates.length >= 2 && avgFlowRateGPS) {
    const variance = rates.reduce((a, r) => a + (r - avgFlowRateGPS) ** 2, 0) / rates.length;
    pourSteadiness = Math.sqrt(variance) / avgFlowRateGPS; // coefficient of variation
  }

  // Over-pour = water that STAYED above a target. Per pour: the level the
  // curve settled at after the target was reached and before the next target
  // was, minus the target. Not the old "how far the curve ever ran ahead of
  // the clock" — that called a faster-than-planned pour, or a one-second
  // touch on the brewer, a "+35 g overshoot" (owner, 2026-10-29: "there
  // wasn't"). A pour with no flat stretch before the next one is skipped.
  let overPourG: number | null = null;
  perPour.forEach((p, k) => {
    if (p.actualSec == null) return;
    const nextReach = perPour.slice(k + 1).find((q) => q.actualSec != null)?.actualSec;
    const limit = nextReach ?? curve[curve.length - 1].tSec;
    const level = settledLevel(curve, p.actualSec, limit);
    if (level == null) return;
    const over = Math.max(0, level - p.targetGrams);
    if (overPourG == null || over > overPourG) overPourG = over;
  });
  if (overPourG != null) overPourG = Math.round(overPourG);

  return {
    totalTimeSec: actualTimeSec,
    targetTimeSec: timeline.targetTimeSec,
    finalGrams: Math.round(finalGrams),
    perPour,
    avgFlowRateGPS: avgFlowRateGPS != null ? Math.round(avgFlowRateGPS * 10) / 10 : null,
    avgPourRateGPS: avgPourRateGPS != null ? Math.round(avgPourRateGPS * 10) / 10 : null,
    peakFlowRateGPS: peakFlowRateGPS != null ? Math.round(peakFlowRateGPS * 10) / 10 : null,
    pourSteadiness: pourSteadiness != null ? Math.round(pourSteadiness * 100) / 100 : null,
    overPourG,
    derivedFlow: gradeFromTime(actualTimeSec, timeline.targetTimeSec),
    samples: downsample(curve),
  };
}

// Display heuristics for reading the pour-steadiness CV — NOT brewing
// parameters. pourSteadiness is the coefficient of variation of the per-pour
// rates (lower = steadier). A CV at/below EVEN_CV reads as an even pour, at/above
// UNEVEN_CV as an uneven one (a direct channeling signal); in between is left
// unlabelled so a borderline pour isn't over-claimed. An over-pour is only worth
// naming above OVERSHOOT_REPORT_G — below that it's within normal pour variance.
export const EVEN_POUR_CV = 0.15;
export const UNEVEN_POUR_CV = 0.35;
export const OVERSHOOT_REPORT_G = 15;

/**
 * Compact core summary of the MEASURED pour from a connected Acaia scale, for
 * the coach + recommend prompts. Until now this objective curve — steadiness
 * (channeling signal) and over-pour — was captured, stored, and read by NO
 * prompt: only the coarse three-way `derivedFlow` reached the model. This turns
 * the real measurement into a phrase the model can reason on ("was that
 * thinness channeling, or the bean?"). Returns "" when no curve was captured;
 * the caller adds its own label/wrapping.
 */
export function formatMeasuredPour(fa: FlowAnalysis | undefined | null): string {
  if (!fa) return "";
  const bits: string[] = [];
  if (fa.pourSteadiness != null) {
    const word =
      fa.pourSteadiness <= EVEN_POUR_CV
        ? " (even)"
        : fa.pourSteadiness >= UNEVEN_POUR_CV
          ? " (uneven — channeling risk)"
          : "";
    bits.push(`steadiness CV ${fa.pourSteadiness}${word}`);
  }
  if (fa.overPourG != null && fa.overPourG > OVERSHOOT_REPORT_G) {
    bits.push(`poured ${fa.overPourG}g past a target`);
  }
  return bits.join(", ");
}
