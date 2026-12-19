"use client";
import { useState, useEffect, useCallback, useRef } from "react";
import { useFlowStore } from "@/store/flowStore";
import LightFlowShell from "@/components/ui/light/LightFlowShell";
import LightCircularTimer from "@/components/ui/light/CircularTimer";
import { formatSeconds } from "@/lib/utils/formatTime";
import { useWakeLock } from "@/hooks/useWakeLock";
import {
  isAgitationPourAction,
  poursCompleteAtSec,
  getActiveIdx,
  pourPace,
  stepPhaseAt,
  type PourStep,
  type GuideStep,
  type PourPace,
} from "@/lib/utils/pourSequence";
import { buildBrewTimeline, type BrewTimeline } from "@/lib/brew/timeline";
import type { BrewStepAction } from "@/lib/types/session";
import { basedOnReference } from "@/lib/utils/resolveRecipe";
import { useBrewStepHaptics } from "@/hooks/useBrewStepHaptics";
import { useBrewLiveActivity } from "@/hooks/useBrewLiveActivity";
import { boundariesFromTimeline } from "@/lib/native/brewNotifications";
import { ScalePanel } from "@/components/flow/ScalePanel";
import ColdBrewSteep from "@/components/flow/ColdBrewSteep";
import { useAcaiaScale } from "@/hooks/useAcaiaScale";
import { coachFlow, type WeightSample, type FlowComparison } from "@/lib/brew/flowCoach";
import { analyzeFlow, type FlowCurvePoint } from "@/lib/brew/flowAnalysis";
import { foldLiveMass, LIVE_MASS_START, type LiveMassState } from "@/lib/brew/liveMass";
import { isDripAssistMethod } from "@/lib/utils/dripAssist";

/** Whole-brew curve cap: ~12.5 min at 2 Hz (see pushSample). */
const CURVE_CAP_POINTS = 1500;

/**
 * Light System fork of /components/flow/StepBrew.tsx (the Dark original is gone).
 *
 * This is the highest daily-use-risk screen (Markus' morning brew runs on this
 * timer), so treat it with care. The active pour-over step advances on the recipe's
 * TIME schedule (`getActiveIdx`); every step shows a LIVE weight box vs its target,
 * so the card needn't wait for the pour — if you pour slow you still see what you've
 * poured against the goal. The displayed weight is the RAW live scale value (no
 * peak, no smoothing); the live coach (`coachFlow`) reads the same value and picks
 * the same time-based step, so the in-card numbers match the card. Wake lock is held
 * for the WHOLE time this screen is open (mount → unmount), not just once the timer
 * starts.
 *
 * Mounted only by /app/(light)/brew/new when step === "brew".
 */

export default function LightStepBrew() {
  const { draft, setBrew, setStep } = useFlowStore();
  const rec = draft.recommendation;
  // Read the chosen candidate by explicit index (set on the recommend screen).
  // Two candidates can share a method, so name-matching would pick the wrong
  // one — the find-by-method fallback that used to live here is the exact
  // bug PR #193 was engineered to eliminate. For legacy drafts (no idx),
  // pair method + recipe from the same primary source so they stay aligned
  // — never fall back to draft.brew.methodUsed for recipe lookup, because
  // it can point at a different brewer than primaryRecipe carries.
  const idx = draft.brew?.selectedCandidateIdx;
  const selectedCandidate = idx != null ? rec?.candidates?.[idx] : undefined;
  const recipe = selectedCandidate?.recipe ?? rec?.primaryRecipe;
  const method =
    selectedCandidate?.method ?? rec?.primaryMethod ?? draft.brew?.methodUsed ?? "Brew";

  const methodLabel = method;

  // Recipe name shown on the brew screen (the user wants to know WHAT they're
  // brewing, not just the brewer). title is the AI's per-brew name; basedOn is
  // the stable reference recipe it adapts (populated by the recommend model).
  const recipeName = selectedCandidate?.title;
  const basedOn = basedOnReference(selectedCandidate?.basedOn, selectedCandidate?.title);


  const [elapsed, setElapsed] = useState(0);
  const [started, setStarted] = useState(false);

  const { enableWakeLock, disableWakeLock } = useWakeLock();

  const handleTick = useCallback(
    (e: number) => {
      setElapsed(e);
      if (e === 1) {
        setStarted(true);
        enableWakeLock();
        brewStartMsRef.current = Date.now() - 1000; // elapsed=1 ≈ 1 s after start
      }
    },
    [enableWakeLock],
  );

  // ── Live scale (Acaia) ─────────────────────────────────────────────────────
  // The brew screen owns the scale so the live flow coach reads the SAME weight
  // + sample stream the ScalePanel shows. Downsample the ~10–20 Hz BLE stream to
  // ~5 Hz into a rolling ~6 s window — a ref, so samples never trigger renders.
  const samplesRef = useRef<WeightSample[]>([]); // ~6 s rolling window for the live coach
  const fullCurveRef = useRef<FlowCurvePoint[]>([]); // whole-brew curve for post-brew analysis
  const brewStartMsRef = useRef(0);
  // Tare baseline: the mass already on the scale the instant you press Start —
  // the dripper + carafe you set down beforehand. That becomes the zero, so an
  // un-tared scale still reads correct water-poured; if you DID tare, it's ≈0
  // and nothing changes. Every comparison (live coach + stored curve) is net of
  // this baseline.
  //
  // The baseline is captured ONCE at brew start and then stays FIXED. It
  // deliberately does NOT chase later weight changes: moving the brewer for a
  // swirl, a bump, or lifting the vessel is a transient the baseline must
  // ignore — chasing those movements is exactly what injected the phantom
  // "+296.7g overshoot" (a swirl read as a mass event, rebasing the zero). Any
  // genuine mid-brew mass event is handled AFTER the brew by rejectNonPourJumps
  // (in flowAnalysis), which — unlike a live stream — can see whether a jump
  // returns (a swirl → ignore) or holds (a real vessel change → fold). So the
  // live path never counts a movement as flow.
  const tareBaselineRef = useRef<number | null>(null);
  // Mass set onto the brewer after a pour reached its target (the Clever lid,
  // a hand) — the live coach subtracts it; see liveMass.ts. `pourDoneRef` is
  // written each render from the coach's own reading.
  const liveMassRef = useRef<LiveMassState>(LIVE_MASS_START);
  const pourDoneRef = useRef(false);
  const lastSampleMsRef = useRef(0);
  const lastCurveMsRef = useRef(0);
  const pushSample = useCallback((grams: number, atMs: number) => {
    // Capture the tare baseline from the first reading at/after brew start,
    // then leave it fixed (see the note above — no live rebasing).
    if (brewStartMsRef.current > 0 && tareBaselineRef.current == null) {
      tareBaselineRef.current = grams;
    }
    // Water poured = scale reading minus the vessel baseline. Before the brew
    // starts (baseline still null) this is the raw reading — the live coach only
    // runs once started, so pre-start values are never compared to a target.
    const net = grams - (tareBaselineRef.current ?? 0);
    if (brewStartMsRef.current > 0) {
      liveMassRef.current = foldLiveMass(liveMassRef.current, grams, atMs, pourDoneRef.current);
    }
    // Live-coach window: ~5 Hz, keep the last 6 s.
    if (atMs - lastSampleMsRef.current >= 200) {
      lastSampleMsRef.current = atMs;
      const buf = samplesRef.current;
      buf.push({ atMs, grams: net - liveMassRef.current.offset });
      const cutoff = atMs - 6000;
      while (buf.length > 0 && buf[0].atMs < cutoff) buf.shift();
    }
    // Whole-brew curve: ~2 Hz, in brew-relative seconds, for the post-brew report.
    if (brewStartMsRef.current > 0 && atMs - lastCurveMsRef.current >= 500) {
      lastCurveMsRef.current = atMs;
      const tSec = (atMs - brewStartMsRef.current) / 1000;
      // Safety cap ~12.5 min @ 2 Hz. Past it the TAIL is dropped, never the
      // start: the old 600-point cap shifted the bloom out of every brew over
      // 5 min (2026-12-15 Little Orange, 6:20: the stored curve began at 66 s,
      // final 342 g of 450, "+73 g over-pour").
      if (tSec >= 0 && fullCurveRef.current.length < CURVE_CAP_POINTS) {
        fullCurveRef.current.push({ tSec, grams: net });
      }
    }
  }, []);
  const scale = useAcaiaScale({ onSample: pushSample });

  // Clear capture on reset so a re-brew never coaches/analyses off stale pours.
  useEffect(() => {
    if (elapsed === 0) {
      samplesRef.current = [];
      fullCurveRef.current = [];
      brewStartMsRef.current = 0;
      tareBaselineRef.current = null;
      liveMassRef.current = LIVE_MASS_START;
      pourDoneRef.current = false;
      lastCurveMsRef.current = 0;
    }
  }, [elapsed]);

  // The weight fed to the coach is the live scale value minus the tare baseline —
  // i.e. water poured so far, which is what the pour targets mean. It still drops
  // and spikes naturally (a tap/swirl flickers, then settles); no peak, no median,
  // nothing to "freeze" — the step advances on time. The top ScalePanel keeps the
  // RAW reading so it mirrors the physical Acaia; the pour cards show net water.
  const progressGrams =
    scale.weight == null
      ? null
      : scale.weight - (tareBaselineRef.current ?? 0) - liveMassRef.current.offset;

  // The current timeline, in a ref, so handleDone can analyse without being
  // re-created every render (timeline is a fresh object each render).
  const timelineRef = useRef<BrewTimeline | null>(null);

  const handleDone = useCallback(
    (actualSec?: number) => {
      disableWakeLock();
      // Guard the arg: if a click event leaks in via onNext={handleDone} it is
      // truthy, so `actualSec ?? elapsed` would store the (non-serializable)
      // event as actualTimeSec — which threw inside the localStorage-persisted
      // store and left the brew stuck on this screen, unable to log (#320
      // regression). Coerce anything that isn't a finite number to elapsed.
      const finalSec =
        typeof actualSec === "number" && Number.isFinite(actualSec) ? actualSec : elapsed;
      // If a scale captured the pour, derive the objective flow analysis and let
      // it drive the flow grade (so the log screen needn't ask). Null off-scale /
      // on immersion → nothing changes.
      const analysis = analyzeFlow(timelineRef.current, fullCurveRef.current, finalSec);
      setBrew({
        ...draft.brew,
        methodUsed: method,
        followedRecipe: true,
        actualTimeSec: finalSec,
        // The timeline this brew ran against, snapshotted (2026-10-19) so a
        // later renderer change never moves this brew's measured drawdown.
        ...(recipe?.timeline ? { timeline: recipe.timeline } : {}),
        // The owner's own Done tap = the bed is dry (owner, 2026-10-18) — the
        // drawdown measurement grindSlope.ts reads. Only when the time is the
        // live elapsed clock: the cold-brew log passes a fixed steep time, and
        // the timer's stop (handleTimerComplete) never sets it.
        ...(finalSec === elapsed && !(typeof actualSec === "number" && Number.isFinite(actualSec))
          ? { doneAtDryBed: true }
          : {}),
        ...(analysis
          ? { flowAnalysis: analysis, flowSource: "measured", flow: analysis.derivedFlow }
          : {}),
      });
      setStep("log");
    },
    [draft.brew, method, elapsed, setBrew, setStep, disableWakeLock, recipe],
  );

  const handleTimerComplete = useCallback(
    (e: number) => {
      setBrew({
        ...draft.brew,
        methodUsed: method,
        followedRecipe: true,
        actualTimeSec: e,
      });
    },
    [draft.brew, method, setBrew],
  );

  const roastDate = draft.coffee?.roastDate;

  // The canonical "intended flow" for this recipe — one builder that lowers both
  // percolation and immersion into a single model (the source of truth the live
  // flow coach compares the actual pour against). It also exposes the SAME
  // renderer-ready arrays the two renderers always consumed, so the brew guide is
  // unchanged. See src/lib/brew/timeline.ts.
  const timeline = recipe ? buildBrewTimeline(recipe, roastDate, undefined, method) : null;

  // Percolation → cumulative-grams pour-over renderer; immersion → action-aware
  // step guide; prose → legacy "·"-separated string. All derived once above.
  const steps = timeline?.pourSteps ?? null;
  // When the brew is really over. Cadence-first, a recipe whose own pour plan
  // needs more time than its `targetTimeSec` claims (a chat recipe that slipped
  // the validator, or a session saved before Sep 2026) renders past the clock
  // rather than cutting a pour short — so the timer, the step cues and the Live
  // Activity all end at `finishSec`, never at a promise the pours can't keep.
  const finishSec = timeline?.finishSec ?? recipe?.targetTimeSec ?? 0;
  const guideSteps = timeline?.guideSteps ?? null;
  const proseSequence = timeline?.proseSequence ?? null;
  timelineRef.current = timeline;

  // The step cue schedule (one entry per pour + agitation step). Lock-screen
  // notifications were removed (they only ever orphaned after a force-quit — see
  // brewNotifications.ts); these boundaries now drive the foreground Taptic
  // haptics only — a 3-2-1 countdown then a strong buzz at each step, fired live
  // while the app is awake. Native-only no-op elsewhere.
  const boundaries = timeline ? boundariesFromTimeline(timeline) : [];
  // The moment each pour's time is up and its rest begins — one light tap.
  const restStarts = timeline?.shape === "percolation"
    ? timeline.steps
        .filter((s) => typeof s.pourEndSec === "number" && (s.restSec ?? 0) > 0)
        .map((s) => s.pourEndSec as number)
    : [];
  useBrewStepHaptics(boundaries, elapsed, started, restStarts);

  // Live pour-flow comparison. Off the native shell / immersion / no weight yet
  // → cue "none", so the coach UI renders nothing (no-scale path unchanged).
  // With the Drip Assist on, you pour into the disc and IT meters the bed — so
  // your hand's rate and the bed's rate are decoupled by design and a rate
  // verdict judges the wrong quantity. Grams keep coaching; the rate cues stop.
  const coach = coachFlow(
    timeline,
    elapsed,
    started,
    progressGrams,
    samplesRef.current,
    isDripAssistMethod(method),
  );
  pourDoneRef.current =
    coach.currentStepTargetG == null ||
    (coach.liveGrams != null && coach.liveGrams >= coach.currentStepTargetG - 3);
  // Live Activity — live brew timer on the lock screen / Dynamic Island. The
  // timer + progress tick natively; the step label updates on step change.
  // Native-only no-op.
  useBrewLiveActivity(
    boundaries,
    elapsed,
    started,
    recipeName ?? "Brew",
    draft.coffee?.name ?? "",
    finishSec,
  );

  // Cold brew is a long cold immersion steep (hours) — no live pour timer. When
  // the chosen recipe is a cold steep (occasion "cold-brew", or a recipe whose
  // target time is in the hours), render the steep view: recipe card + a
  // "Start steep" that schedules an iOS "ready" reminder, then hand off to log.
  // All the hooks above still run (elapsed stays 0 → they all no-op), so the
  // rules-of-hooks are respected; only the rendered output branches here.
  const isColdSteep =
    !!recipe &&
    (draft.context?.occasion === "cold-brew" || (recipe.targetTimeSec ?? 0) >= 3600);

  // Keep the screen awake for the WHOLE time the brew screen is open — not just
  // once the timer starts (`e === 1`). The user reads the recipe + sets up the
  // pour before tapping Start; the screen must not sleep in that window either.
  // Cold steep is a multi-hour wait on its own screen → don't hold the lock there.
  useEffect(() => {
    if (isColdSteep) return;
    enableWakeLock();
    return () => disableWakeLock();
  }, [isColdSteep, enableWakeLock, disableWakeLock]);

  if (isColdSteep && recipe) {
    const steepMinutes = Math.min(
      1440,
      Math.max(240, Math.round((recipe.targetTimeSec || 43200) / 60)),
    );
    return (
      <LightFlowShell>
        <ColdBrewSteep
          recipe={recipe}
          methodLabel={methodLabel}
          recipeName={recipeName}
          basedOn={basedOn}
          coffeeName={draft.coffee?.name ?? ""}
          steepMinutes={steepMinutes}
          onLog={() => handleDone(recipe.targetTimeSec || steepMinutes * 60)}
        />
      </LightFlowShell>
    );
  }

  return (
    <LightFlowShell
      onNext={() => handleDone()}
      nextLabel="Done Brewing"
    >
      <div className="flex flex-col gap-5">
        <ScalePanel {...scale} />
        {recipe && (
          <div className="rounded-3xl bg-light-card-default backdrop-blur-light-card backdrop-saturate-150 p-4">
            <div className="mb-3">
              <p className="label-eyebrow">{methodLabel}</p>
              {recipeName && (
                <p className="font-fraunces text-[18px] leading-tight text-light-foreground mt-1">
                  {recipeName}
                </p>
              )}
              {basedOn && (
                <p className="text-[11px] text-light-muted-foreground mt-0.5">based on {basedOn}</p>
              )}
            </div>
            <div className="grid grid-cols-4 gap-2 text-center">
              <MiniStat label="Dose" value={`${recipe.doseGrams}g`} />
              <MiniStat label={recipe.iceGrams ? "Hot" : "Water"} value={`${recipe.waterGrams}g`} />
              <MiniStat label="Temp" value={`${recipe.waterTempC}°`} />
              <MiniStat label="Grind" value={stripGrindPrefix(recipe.grindSize)} />
            </div>
            {recipe.iceGrams != null && recipe.iceGrams > 0 && (
              <div className="mt-2 grid grid-cols-2 gap-2 text-center border-t border-light-foreground/10 pt-2">
                <MiniStat label="Ice" value={`${recipe.iceGrams}g`} />
                <MiniStat label="Final cup" value={`${recipe.waterGrams + recipe.iceGrams}g`} />
              </div>
            )}
          </div>
        )}

        <LightCircularTimer
          targetSeconds={finishSec || recipe?.targetTimeSec}
          onComplete={handleTimerComplete}
          onTick={handleTick}
        />

        {steps && recipe && (
          <LivePourSequence
            steps={steps}
            elapsed={elapsed}
            targetTimeSec={finishSec || recipe.targetTimeSec}
            started={started}
            waterGrams={recipe.waterGrams}
            coach={coach}
          />
        )}

        {guideSteps && (
          <StepGuide steps={guideSteps} elapsed={elapsed} started={started} coach={coach} />
        )}

        {proseSequence && <StepGuide sequence={proseSequence} elapsed={elapsed} started={started} />}
      </div>
    </LightFlowShell>
  );
}

// ── LivePourSequence ── pour-over methods (V60, Orea, Kalita, Chemex) ─────

interface LivePourSequenceProps {
  steps: PourStep[];
  elapsed: number;
  targetTimeSec: number;
  started: boolean;
  /** Recipe grand-total water — shown as "total {waterGrams}g" on the pour card. */
  waterGrams: number;
  /** Live pour-flow comparison (scale connected). Null/"none" → nothing renders. */
  coach?: FlowComparison | null;
}

/** Live "pour slower / faster / keep the flow" cue on the active pour card.
 * Renders only when the scale is connected and on a grams-curve (percolation). */
function CoachCue({ coach }: { coach: FlowComparison }) {
  // Wireframe: a steady / on-track message is dark; off-track states warn amber.
  // ease-off counts as a warning even though coachFlow keeps its state "on-track".
  const warn = coach.state !== "on-track" || coach.cue === "ease-off";
  const messageColor = warn ? "text-light-accent-overtime" : "text-light-foreground";
  return (
    <div
      key={coach.cue}
      className="mt-3 rounded-2xl bg-[hsl(36_55%_96%/0.5)] px-4 py-3 animate-step-activate"
    >
      <div className="flex items-baseline justify-between gap-3">
        {/* Left: coach message + the live pour rate inline */}
        <div className="flex items-baseline gap-2 min-w-0">
          <span className={`font-fraunces text-[20px] leading-none whitespace-nowrap ${messageColor}`}>
            {coach.message}
          </span>
          {coach.liveRateGPS != null && (
            <span className="font-mono-num text-[12px] font-semibold text-light-muted-foreground shrink-0">
              {coach.liveRateGPS.toFixed(1)} g/s
            </span>
          )}
        </div>
        {/* Right: live grams on the scale + the step's cumulative target */}
        {coach.liveGrams != null && (
          <span className="shrink-0 text-light-foreground">
            <span className="font-fraunces text-[28px] leading-none tabular-nums">
              {Math.round(coach.liveGrams)}
            </span>
            <span className="font-mono-num text-[13px] text-light-muted-foreground"> g</span>
            {coach.currentStepTargetG != null && (
              <span className="font-mono-num text-[13px] text-light-muted-foreground">
                {" "}
                / {coach.currentStepTargetG}g
              </span>
            )}
          </span>
        )}
      </div>
    </div>
  );
}

/** Whether a coach result is worth surfacing on the pour card. */
function showsCoach(coach?: FlowComparison | null): coach is FlowComparison {
  return !!coach && coach.cue !== "none" && coach.cue !== "agitate";
}

/** Concrete pour-pace line for the active pour step — sits right under the
 * "+180g → 270g" grams row and turns the recipe's vague "slow pouring" into a
 * number the user can hold against the live g/s the scale shows: e.g.
 * "Slow pour · ~4.0 g/s over ~45s". Derived from the recipe's OWN timing (the
 * same intended-rate model the flow coach grades against), so it's the recipe's
 * "slow", not a generic one — and it renders whether or not a scale is connected. */
function PourPaceLine({ pace }: { pace: PourPace }) {
  // Grams-in-seconds FIRST: a person holds "55 g in 15 s", not "3.7 g/s"
  // (owner, Oct 2026). The rate and its word stay as the secondary read.
  const rate = pace.rateGPS >= 10 ? String(Math.round(pace.rateGPS)) : pace.rateGPS.toFixed(1);
  return (
    <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="font-fraunces text-[15px] leading-none text-light-foreground tabular-nums">
        {Math.round(pace.grams)} g in {pace.seconds} s
      </span>
      <span className="font-mono-num text-[12px] text-light-muted-foreground">
        ~{rate} g/s · {pace.descriptor}
      </span>
    </div>
  );
}

/** The cream weight box for the steps that don't fire a pour cue — swirl/agitation
 * and drain. Same surface as CoachCue, but a plain "Hold" readout: live g/s + the
 * big current-grams / target-grams. Keeps the current+target weight visible on
 * EVERY step (the user's "Gewicht immer da"). Rendered only when a weight streams. */
function WeightHold({
  liveGrams,
  targetG,
  rateGPS,
  label = "Hold",
}: {
  liveGrams: number;
  targetG?: number | null;
  rateGPS?: number | null;
  label?: string;
}) {
  return (
    <div className="mt-3 rounded-2xl bg-[hsl(36_55%_96%/0.5)] px-4 py-3 flex items-baseline justify-between gap-3">
      <div className="flex items-baseline gap-2 min-w-0">
        <span className="font-fraunces text-[20px] leading-none text-light-foreground">{label}</span>
        <span className="font-mono-num text-[12px] font-semibold text-light-muted-foreground shrink-0">
          {(rateGPS ?? 0).toFixed(1)} g/s
        </span>
      </div>
      <span className="shrink-0 text-light-foreground">
        <span className="font-fraunces text-[28px] leading-none tabular-nums">{Math.round(liveGrams)}</span>
        <span className="font-mono-num text-[13px] text-light-muted-foreground"> g</span>
        {targetG != null && (
          <span className="font-mono-num text-[13px] text-light-muted-foreground"> / {targetG}g</span>
        )}
      </span>
    </div>
  );
}

/** Always-on footer on the active step card: "{next} in" + a progress bar +
 * the m:ss countdown to the next step. Shared by LivePourSequence (pour +
 * agitation cards) and StepGuide. `progress` is 0..1 through the current step. */
function StepProgressFooter({
  nextLabel,
  label,
  countdownSec,
  progress,
}: {
  nextLabel?: string;
  /** Full label override ("Stop pouring in"); defaults to "{nextLabel} in". */
  label?: string;
  countdownSec: number;
  progress: number;
}) {
  const pct = Math.min(1, Math.max(0, progress)) * 100;
  return (
    <div className="mt-3 pt-3 border-t border-light-foreground/15 flex items-center gap-3">
      <span className="text-[12px] text-light-muted-foreground shrink-0">{label ?? `${nextLabel} in`}</span>
      <div className="flex-1 h-1 rounded-full bg-light-foreground/15 overflow-hidden">
        <div
          className="h-full rounded-full bg-light-foreground transition-all duration-500"
          style={{ width: `${pct}%` }}
        />
      </div>
      <span
        // key={countdownSec} so React swaps the DOM node each tick — without it the
        // infinite pulse can be mid-cycle when the digit changes (6 → 5), and iOS
        // Safari leaves the previous glyph faintly visible behind the new one.
        key={countdownSec}
        className={`font-fraunces text-[14px] tabular-nums shrink-0 ${
          countdownSec <= 5
            ? "font-bold text-light-foreground animate-countdown-pulse"
            : "text-light-muted-foreground"
        }`}
      >
        {formatSeconds(countdownSec)}
      </span>
    </div>
  );
}

/** Short SwirlButton label for an agitation step. */
function agitationButtonLabel(action: PourStep["action"]): string {
  return action === "stir" ? "Stir" : action === "tap" ? "Tap" : "Swirl";
}

function LivePourSequence({ steps, elapsed, targetTimeSec, started, waterGrams, coach }: LivePourSequenceProps) {
  // Time-based active step: the card follows the recipe's pour schedule (which already
  // gives big pours proportionally more time). The live weight box on every step shows
  // what you've actually poured vs the target, so a slow pour still reads correctly even
  // after the card advances. Never bounces, never freezes.
  const activeIdx = started ? getActiveIdx(elapsed, steps) : -1;
  const activeStep = activeIdx >= 0 ? steps[activeIdx] : null;
  const nextStep = activeIdx >= 0 && activeIdx < steps.length - 1 ? steps[activeIdx + 1] : null;
  const nextCountdown = nextStep ? Math.max(0, nextStep.startTimeSec - elapsed) : null;
  // Concrete pour pace for the active MAIN pour (pour/final), shown under the
  // grams row so "slow" becomes a rate the live g/s can be read against. The
  // bloom is excluded — its job is even saturation, not a rate (and recipes
  // author its duration inconsistently), so the coach's "Gentle" carries it.
  // The bloom shows its pour time too (Oct 2026): "55 g in 15 s" is exactly what
  // was missing when the swirl arrived mid-pour. The pace is read off the time
  // the schedule GIVES the pour (timingDurationSec), the same number the coach
  // grades against and the swirl is placed by.
  const activePace =
    activeStep && !isAgitationPourAction(activeStep.action)
      ? pourPace(activeStep.pourGrams, activeStep.timingDurationSec)
      : null;
  // Two phases per step: the ACTIVE part (pouring / swirling) and the REST
  // after it. The card says which one you're in.
  const activeEndSec = activeStep
    ? activeStep.pourEndSec ?? activeStep.startTimeSec + Math.max(1, activeStep.timingDurationSec)
    : 0;
  const resting = !!activeStep && started && stepPhaseAt(activeStep, elapsed) === "rest";
  const coachLiveGrams = coach?.liveGrams ?? null;
  const coachLiveRate = coach?.liveRateGPS ?? null;
  const nextPace =
    nextStep && !isAgitationPourAction(nextStep.action)
      ? pourPace(nextStep.pourGrams, nextStep.timingDurationSec)
      : null;
  // Draining begins a grace beyond the last step (poursCompleteAtSec covers the time to
  // physically pour it) — purely time-based, so it never waits on a weight reading.
  const drainStartSec = poursCompleteAtSec(steps, targetTimeSec);
  const allPoursDone = started && elapsed >= drainStartSec;

  const [flashKey, setFlashKey] = useState(0);
  useEffect(() => {
    if (activeIdx > 0) setFlashKey((k) => k + 1);
  }, [activeIdx]);

  // Always-on footer — shared by the pour + agitation cards. Counts down to the
  // NEXT step; on the TRAILING step (a final swirl/pour with no next) it counts down
  // to drawdown instead ("Drain in 0:08"), so every active card always carries a live
  // timer and the end-swirl never looks inert / "lost".
  const stepFooter = (() => {
    if (!activeStep) return null;
    // Active phase with a rest after it: count down the POUR, not the next step,
    // so "am I pouring too fast or too slow" has a clock to read against.
    if (!resting && (activeStep.restSec ?? 0) > 0 && elapsed < activeEndSec) {
      const span = activeEndSec - activeStep.startTimeSec;
      const progress = span > 0 ? Math.min(1, Math.max(0, (elapsed - activeStep.startTimeSec) / span)) : 0;
      const verb = isAgitationPourAction(activeStep.action) ? "Done in" : "Stop pouring in";
      return (
        <StepProgressFooter label={verb} countdownSec={Math.max(0, activeEndSec - elapsed)} progress={progress} />
      );
    }
    if (resting && nextStep && nextCountdown !== null) {
      const span = nextStep.startTimeSec - activeEndSec;
      const progress = span > 0 ? Math.min(1, Math.max(0, (elapsed - activeEndSec) / span)) : 0;
      return <StepProgressFooter nextLabel={nextStep.label} countdownSec={nextCountdown} progress={progress} />;
    }
    if (nextStep && nextCountdown !== null) {
      const span = nextStep.startTimeSec - activeStep.startTimeSec;
      const progress = span > 0 ? Math.min(1, Math.max(0, (elapsed - activeStep.startTimeSec) / span)) : 0;
      return (
        <StepProgressFooter nextLabel={nextStep.label} countdownSec={nextCountdown} progress={progress} />
      );
    }
    if (!allPoursDone) {
      const span = drainStartSec - activeStep.startTimeSec;
      const progress = span > 0 ? Math.min(1, Math.max(0, (elapsed - activeStep.startTimeSec) / span)) : 0;
      return (
        <StepProgressFooter nextLabel="Drain" countdownSec={Math.max(0, drainStartSec - elapsed)} progress={progress} />
      );
    }
    return null;
  })();

  if (!started) {
    return (
      <div className="rounded-3xl bg-light-card-default backdrop-blur-light-card backdrop-saturate-150 p-4">
        <p className="label-eyebrow mb-4">Pour Sequence</p>

        <div className="space-y-0">
          <TimelineRow
            time=""
            isFirst
            label={<span className="text-[13px] text-light-muted-foreground">Ready</span>}
            isLast={false}
          />

          {steps.map((step, i) => (
            <TimelineRow
              key={i}
              time={step.startTimeSec === 0 ? "0:00" : formatSeconds(step.startTimeSec)}
              label={
                isAgitationPourAction(step.action) ? (
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-[14px] font-medium text-light-foreground">{step.label}</span>
                    <span className="font-mono-num text-[12px] text-light-muted-foreground">
                      · {Math.max(1, step.timingDurationSec)} s
                      {(step.restSec ?? 0) > 0 && i < steps.length - 1 ? ` · ${step.restSec} s rest` : ""}
                      {(step.restSec ?? 0) > 0 && i === steps.length - 1 ? ` · drains ${step.restSec} s` : ""}
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="text-[14px] font-medium text-light-foreground">{step.label}</span>
                    <span className="font-mono-num text-[12px] font-semibold text-light-foreground">+{step.pourGrams}g</span>
                    <span className="font-mono-num text-[12px] text-light-muted-foreground">→ {step.cumulativeGrams}g</span>
                    {step.temperatureC != null && (
                      <span className="font-mono-num text-[12px] text-light-muted-foreground">· {step.temperatureC}°C</span>
                    )}
                    <span className="font-mono-num text-[12px] text-light-muted-foreground">
                      · {Math.max(1, step.timingDurationSec)} s pour
                      {(step.restSec ?? 0) > 0 && i < steps.length - 1 ? ` · ${step.restSec} s rest` : ""}
                      {(step.restSec ?? 0) > 0 && i === steps.length - 1 ? ` · drains ${step.restSec} s` : ""}
                    </span>
                  </div>
                )
              }
              isLast={i === steps.length - 1}
            />
          ))}

          <TimelineRow
            time={formatSeconds(targetTimeSec)}
            label={<span className="text-[13px] text-light-muted-foreground">Drawdown complete</span>}
            isLast={true}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {activeStep && !allPoursDone && resting && (
        // REST phase — the pour's time is up. Same place on screen, its own
        // message: nothing to pour now, here is when and what comes next.
        <div
          key={`rest-${flashKey}`}
          className="rounded-3xl bg-light-card-selected backdrop-blur-light-card backdrop-saturate-150 shadow-light-card-pressed p-4 animate-step-activate"
        >
          <p className="label-eyebrow mb-1">Now</p>
          <p className="font-fraunces text-[28px] leading-tight text-light-foreground">Wait</p>
          {nextStep && (
            <p className="mt-1.5 font-fraunces text-[18px] leading-none text-light-foreground tabular-nums">
              {nextStep.label} at {formatSeconds(nextStep.startTimeSec)}
            </p>
          )}
          {nextStep && nextStep.pourGrams > 0 && (
            <p className="font-chivo text-[13px] text-light-muted-foreground mt-2 tabular-nums">
              +{nextStep.pourGrams}g → {nextStep.cumulativeGrams}g
              {nextPace ? ` in ${nextPace.seconds} s` : ""}
            </p>
          )}
          {showsCoach(coach) ? (
            <CoachCue coach={coach} />
          ) : coachLiveGrams != null ? (
            <WeightHold liveGrams={coachLiveGrams} targetG={activeStep.cumulativeGrams} rateGPS={coachLiveRate} />
          ) : null}
          {stepFooter}
        </div>
      )}

      {activeStep && !allPoursDone && !resting && isAgitationPourAction(activeStep.action) && (
        // Agitation step — its own prominent moment (the cue the 3-2-1 buzz lands on).
        <div
          key={`step-${flashKey}`}
          className="rounded-3xl bg-light-card-selected backdrop-blur-light-card backdrop-saturate-150 shadow-light-card-pressed p-4 animate-step-activate"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex-1 min-w-0">
              <p className="label-eyebrow mb-1">Now</p>
              <p className="font-fraunces text-[24px] leading-tight text-light-foreground">
                {activeStep.label}
              </p>
              <p className="font-chivo text-[13px] text-light-muted-foreground mt-2">
                {activeStep.notes ?? defaultPourNote(activeStep.action)}
              </p>
            </div>
            <SwirlButton
              isStir={activeStep.action === "stir"}
              label={agitationButtonLabel(activeStep.action)}
              cueActive
            />
          </div>
          {coach?.liveGrams != null && (
            <WeightHold
              liveGrams={coach.liveGrams}
              targetG={activeStep.cumulativeGrams}
              rateGPS={coach.liveRateGPS}
            />
          )}
          {stepFooter}
        </div>
      )}

      {activeStep && !allPoursDone && !resting && !isAgitationPourAction(activeStep.action) && (
        // Pour step — the wireframe step widget: NOW / step name, +pour → cumulative
        // paired with the recipe total, the instruction, the live-scale coach inset,
        // then the always-on progress footer.
        <div
          key={`step-${flashKey}`}
          className="rounded-3xl bg-light-card-selected backdrop-blur-light-card backdrop-saturate-150 shadow-light-card-pressed p-4 animate-step-activate"
        >
          <p className="label-eyebrow mb-1">Now</p>
          <p className="font-fraunces text-[28px] leading-tight text-light-foreground">
            {activeStep.label}
          </p>
          <div className="mt-1.5 flex items-baseline justify-between gap-3">
            <span className="font-fraunces text-[18px] leading-none text-light-foreground tabular-nums">
              +{activeStep.pourGrams}g <span className="text-light-muted-foreground">→</span>{" "}
              {activeStep.cumulativeGrams}g
            </span>
            <span className="font-fraunces text-[18px] leading-none text-light-muted-foreground tabular-nums shrink-0">
              total {waterGrams}g
            </span>
          </div>
          {activePace && <PourPaceLine pace={activePace} />}
          <p className="font-chivo text-[13px] text-light-muted-foreground mt-2">
            {activeStep.notes ?? defaultPourNote(activeStep.action)}
            {activeStep.temperatureC != null && (
              <span className="font-mono-num text-light-foreground">
                {" "}
                · {activeStep.temperatureC}°C
              </span>
            )}
          </p>
          {showsCoach(coach) && <CoachCue coach={coach} />}
          {stepFooter}
        </div>
      )}

      {allPoursDone && (
        <div className="rounded-3xl bg-light-card-selected backdrop-blur-light-card backdrop-saturate-150 shadow-light-card-pressed p-4 animate-step-activate">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="label-eyebrow mb-1">Now</p>
              <p className="font-fraunces text-[28px] leading-tight text-light-foreground">Drain</p>
            </div>
            <span className="font-fraunces text-[18px] leading-none text-light-muted-foreground tabular-nums shrink-0">
              total {waterGrams}g
            </span>
          </div>
          <p className="font-chivo text-[13px] text-light-muted-foreground mt-2">
            No agitation now — it stalls the drain.
          </p>
          {coach?.liveGrams != null && (
            <WeightHold liveGrams={coach.liveGrams} targetG={waterGrams} rateGPS={coach.liveRateGPS} />
          )}
          <StepProgressFooter
            nextLabel="Finish"
            countdownSec={Math.max(0, targetTimeSec - elapsed)}
            progress={
              targetTimeSec - drainStartSec > 0
                ? Math.min(1, Math.max(0, (elapsed - drainStartSec) / (targetTimeSec - drainStartSec)))
                : 1
            }
          />
        </div>
      )}

      <StepDots steps={steps} activeIdx={activeIdx} allDone={allPoursDone} />
    </div>
  );
}

// ── TimelineRow ────────────────────────────────────────────────────────────

function TimelineRow({
  time,
  label,
  isLast,
  isFirst = false,
}: {
  time: string;
  label: React.ReactNode;
  isLast: boolean;
  isFirst?: boolean;
}) {
  return (
    <div className="flex items-center gap-0 min-h-[44px]">
      <div className="w-10 shrink-0 flex items-center justify-end pr-3">
        <span className="font-mono-num text-[11px] text-light-muted-foreground leading-none whitespace-nowrap">
          {time}
        </span>
      </div>
      <div className="relative flex flex-col items-center w-4 shrink-0 self-stretch">
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-10 w-2.5 h-2.5 rounded-full bg-light-foreground/40" />
        {!isLast && (
          <div className="absolute top-1/2 bottom-0 left-1/2 -translate-x-1/2 w-px bg-light-foreground/15" />
        )}
        {!isFirst && (
          <div className="absolute top-0 bottom-1/2 left-1/2 -translate-x-1/2 w-px bg-light-foreground/15" />
        )}
      </div>
      <div className="flex-1 pl-3 py-2">{label}</div>
    </div>
  );
}

// ── StepDots ─── horizontal progress track during brew ────────────────────

function StepDots({
  steps,
  activeIdx,
  allDone,
}: {
  steps: PourStep[];
  activeIdx: number;
  allDone: boolean;
}) {
  // Label each dot by its action: agitation steps get their own short tag,
  // pours are numbered among the pours only (so an interleaved swirl doesn't
  // bump the pour count).
  let pourNo = 0;
  const stepLabels = steps.map((step) => {
    if (isAgitationPourAction(step.action)) {
      return step.action === "stir" ? "Stir" : step.action === "tap" ? "Tap" : "Swirl";
    }
    pourNo += 1;
    if (step.action === "bloom") return "Bloom";
    if (step.action === "final") return "Final";
    return `P${pourNo}`;
  });
  const labels = ["Ready", ...stepLabels, "Drain"];
  const total = labels.length;
  const currentPos = allDone ? total - 1 : activeIdx === -1 ? 0 : activeIdx + 1;
  const fillPct = total > 1 ? (currentPos / (total - 1)) * 100 : 0;

  return (
    <div className="px-1">
      <div className="relative flex items-start justify-between">
        <div className="absolute top-[10px] left-[10px] right-[10px] h-px bg-light-foreground/15" />
        <div
          className="absolute top-[10px] left-[10px] h-px bg-light-foreground transition-all duration-500"
          style={{ width: `${fillPct}%` }}
        />

        {labels.map((label, pos) => {
          const isActive = pos === currentPos;
          return (
            <div key={pos} className="relative flex flex-col items-center gap-1.5 z-10">
              <div className="w-5 h-5 flex items-center justify-center">
                <div
                  className={`w-2.5 h-2.5 rounded-full transition-all duration-300 ${
                    isActive ? "bg-light-foreground scale-[1.3]" : "bg-light-foreground/30"
                  }`}
                />
              </div>
              <span
                className={`text-[10px] font-mono-num leading-none text-center ${
                  isActive ? "text-light-foreground font-medium" : "text-light-muted-foreground"
                }`}
              >
                {label}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Pour-over note fallback (LivePourSequence) ────────────────────────────

function defaultPourNote(action: PourStep["action"]): string {
  switch (action) {
    case "bloom":
      return "Pour in slow circles from centre outward";
    case "final":
      return "Last pour";
    case "swirl":
      return "Gentle swirl to even the bed";
    case "stir":
      return "Stir evenly to settle the bed";
    case "tap":
      return "Tap to settle and level the bed";
    default:
      return "Slow spiral from centre outward";
  }
}

// ── StepGuide helpers (immersion / AeroPress / staged) ────────────────────

/** Default per-step hint when a structured step has no note. */
function defaultGuideNote(action: BrewStepAction): string {
  switch (action) {
    case "wait":
      return "Let it steep — don't disturb the bed";
    case "press":
      return "Press down slowly and evenly";
    case "flip":
      return "Flip onto your cup, then press";
    case "invert":
      return "Build it inverted, filter cap off";
    case "drain":
      return "Let it drain through";
    case "bypass":
      return "Add cool water to taste";
    case "stir":
      return "Stir evenly to settle the bed";
    case "swirl":
      return "Gentle swirl to even the bed";
    case "melodrip":
      return "Pour through the Melodrip — minimal turbulence";
    case "agitate-bed":
      return "Agitate the bed to wet it evenly";
    default:
      return "Pour evenly";
  }
}

/** A short, loud tag for the decisive hand-action steps. */
function actionTag(action: BrewStepAction): string | null {
  switch (action) {
    case "flip":
      return "FLIP NOW";
    case "press":
      return "PRESS";
    case "drain":
      return "DRAIN";
    case "bypass":
      return "DILUTE";
    default:
      return null;
  }
}

const isAgitationAction = (a: BrewStepAction) => a === "stir" || a === "swirl" || a === "agitate-bed";
const isStirAction = (a: BrewStepAction) => a === "stir" || a === "agitate-bed";

function parseStepDuration(step: string): number {
  const s = step.toLowerCase();
  const mmss = s.match(/(?<!(?:at|until|by)\s{0,3})(\d+):(\d{2})(?=\s|[·,.|]|$)/);
  if (mmss) return +mmss[1] * 60 + +mmss[2];
  const mins = s.match(/(\d+)\s*min(?:ute)?s?/);
  const secs = s.match(/(\d+)\s*s(?:ec(?:ond)?s?)?(?=\s|[·,.|]|$)/);
  if (mins && secs) return +mins[1] * 60 + +secs[1];
  if (mins) return +mins[1] * 60;
  if (secs) return +secs[1];
  if (/press|plunge/.test(s)) return 25;
  if (/steep|wait|brew|rest/.test(s)) return 60;
  if (/stir|agitat|swirl|mix/.test(s)) return 10;
  if (/pour|add|fill|water/.test(s)) return 10;
  return 12;
}

function isSetupText(s: string): boolean {
  // Orientation / assembly only — NOT flip or cap-and-press, which are timed
  // hand-actions the brewer must hit at the right moment.
  return /^inverted|^assemble|^position|^set.?up|^load|^rinse|^place/i.test(s.trim());
}

/** Infer a structured action from a prose step label (legacy recommendations). */
function actionFromText(s: string): BrewStepAction {
  const t = s.toLowerCase();
  if (/plunge|press/.test(t)) return "press";
  if (/\bflip\b/.test(t)) return "flip";
  if (/invert/.test(t)) return "invert";
  if (/bypass|dilute|top.?up|top up/.test(t)) return "bypass";
  if (/drain|draw.?down|release|drip/.test(t)) return "drain";
  if (/steep|wait|brew|\brest\b/.test(t)) return "wait";
  if (/\bstir\b|agitat|mix/.test(t)) return "stir";
  if (/swirl|shake/.test(t)) return "swirl";
  return "pour";
}

/** Normalise a legacy "·"-separated prose sequence into timed GuideSteps. */
function proseToGuideSteps(sequence: string): GuideStep[] {
  const raw = sequence.split(/\s*[·|]\s*/).map((s) => s.trim()).filter(Boolean);
  const all = raw.length >= 2 ? raw : sequence.split(/\s*,\s*/).map((s) => s.trim()).filter(Boolean);
  let clock = 0;
  return all.map((label, i): GuideStep => {
    const action = actionFromText(label);
    // A drain/press/flip/bypass is a timed step even when worded "Place on carafe…".
    const setup =
      isSetupText(label) && !["drain", "press", "flip", "bypass"].includes(action);
    const durationSec = setup ? 0 : parseStepDuration(label);
    const startTimeSec = setup ? 0 : clock;
    if (!setup) clock += durationSec;
    return { index: i, label, action, startTimeSec, durationSec, isSetup: setup };
  });
}

// ── StepGuide ── immersion / AeroPress / Clever / iced / staged ───────────
// Action-aware, time-driven. Setup (invert / load) shows in a Setup card; the
// timeline auto-advances pour → stir → steep → flip/press → bypass, firing the
// same 2-tone cue + vibration as the pour-over renderer on each transition.

function StepGuide({
  steps: stepsProp,
  sequence,
  elapsed,
  started,
  coach,
}: {
  steps?: GuideStep[];
  sequence?: string;
  elapsed: number;
  started: boolean;
  /** Live scale flow comparison — shown on this view's water-pour steps when the
   * Acaia is connected (same cue the pour-over renderer uses). Null/"none" → nothing. */
  coach?: FlowComparison | null;
}) {
  const audioCtxRef = useRef<AudioContext | null>(null);
  const prevAutoIdxRef = useRef(-1);
  const [manualIdx, setManualIdx] = useState<number | null>(null);

  const allSteps = stepsProp ?? (sequence ? proseToGuideSteps(sequence) : []);
  const setupSteps = allSteps.filter((s) => s.isSetup);
  const timed = allSteps.filter((s) => !s.isSetup);

  let autoIdx = 0;
  if (started) {
    for (let i = 0; i < timed.length; i++) {
      if (elapsed >= timed[i].startTimeSec) autoIdx = i;
    }
  }

  useEffect(() => {
    if (started && autoIdx > prevAutoIdxRef.current && autoIdx > 0) {
      try {
        if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
        const ctx = audioCtxRef.current;
        const tones: [number, number, number][] = [
          [880, 0, 0.18],
          [660, 0.2, 0.14],
        ];
        tones.forEach(([freq, delay, gain]) => {
          const osc = ctx.createOscillator();
          const g = ctx.createGain();
          osc.connect(g);
          g.connect(ctx.destination);
          osc.frequency.value = freq;
          g.gain.setValueAtTime(gain, ctx.currentTime + delay);
          g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + delay + 0.22);
          osc.start(ctx.currentTime + delay);
          osc.stop(ctx.currentTime + delay + 0.25);
        });
      } catch (_e) {
        /* audio unavailable */
      }
      navigator.vibrate?.(80);
    }
    prevAutoIdxRef.current = autoIdx;
  }, [autoIdx, started]);

  const currentIdx = manualIdx !== null ? Math.max(manualIdx, autoIdx) : autoIdx;

  useEffect(() => {
    if (manualIdx !== null && autoIdx >= manualIdx) setManualIdx(null);
  }, [autoIdx, manualIdx]);

  if (timed.length === 0) return null;

  const current = timed[currentIdx];
  const isLast = currentIdx >= timed.length - 1;
  const tag = actionTag(current.action);
  const isSteep = current.action === "wait";

  // Concrete pour pace for an immersion WATER step (AeroPress/Clever "add water"):
  // this pour's size = cumulative delta from the previous water step, paced by the
  // recipe's own timing — the same intended-rate model the coach uses, so the
  // shown target and any coach cue agree.
  const isWaterPourStep =
    current.action === "pour" ||
    current.action === "final" ||
    current.action === "melodrip";
  let currentPace: PourPace | null = null;
  if (isWaterPourStep && current.cumulativeGrams != null) {
    let prevCumulative = 0;
    for (let i = currentIdx - 1; i >= 0; i--) {
      const c = timed[i].cumulativeGrams;
      if (c != null) {
        prevCumulative = c;
        break;
      }
    }
    currentPace = pourPace(current.cumulativeGrams - prevCumulative, current.durationSec);
  }

  const stepCueActive =
    started && elapsed >= current.startTimeSec && elapsed < current.startTimeSec + 10;
  const stepRemaining = started
    ? Math.max(0, current.startTimeSec + current.durationSec - elapsed)
    : current.durationSec;

  const nextStep = currentIdx < timed.length - 1 ? timed[currentIdx + 1] : null;
  const nextCountdown = nextStep && started ? Math.max(0, nextStep.startTimeSec - elapsed) : null;
  // Progress through the current step (0..1) — drives the footer bar.
  const stepProgress =
    current.durationSec > 0
      ? Math.min(1, Math.max(0, (elapsed - current.startTimeSec) / current.durationSec))
      : 0;

  return (
    <div className="space-y-3">
      {setupSteps.length > 0 && (
        <div className="rounded-3xl bg-light-card-default backdrop-blur-light-card backdrop-saturate-150 px-4 py-3">
          <p className="label-eyebrow mb-1">Setup</p>
          {setupSteps.map((s) => (
            <p key={s.index} className="text-[14px] text-light-foreground/70">
              {s.label}
            </p>
          ))}
        </div>
      )}

      <div
        key={currentIdx}
        className="rounded-3xl bg-light-card-selected backdrop-blur-light-card backdrop-saturate-150 shadow-light-card-pressed p-4 animate-step-activate"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-1">
              <p className="label-eyebrow">
                Step {currentIdx + 1} of {timed.length}
              </p>
              {tag && (
                <span className="px-2 py-0.5 rounded-full bg-light-foreground text-light-text-on-dark text-[10px] font-semibold tracking-wide">
                  {tag}
                </span>
              )}
            </div>
            <p className="font-fraunces text-[22px] leading-snug text-light-foreground">
              {current.label}
            </p>
            {(current.cumulativeGrams != null || current.temperatureC != null) && (
              <p className="font-mono-num text-[14px] mt-1 text-light-foreground">
                {current.cumulativeGrams != null && <span>→ {current.cumulativeGrams}g</span>}
                {current.cumulativeGrams != null && current.temperatureC != null && (
                  <span className="text-light-muted-foreground"> · </span>
                )}
                {current.temperatureC != null && <span>{current.temperatureC}°C water</span>}
              </p>
            )}
            {currentPace && <PourPaceLine pace={currentPace} />}
            <p className="font-chivo text-[13px] text-light-muted-foreground mt-2">
              {current.notes ?? defaultGuideNote(current.action)}
            </p>
            {isSteep ? (
              <p className="font-mono-num text-[13px] text-light-foreground mt-2">
                Steeping — {formatSeconds(stepRemaining)} left
              </p>
            ) : (
              current.durationSec > 0 && (
                <p className="font-mono-num text-[12px] text-light-muted-foreground mt-1">
                  ~{current.durationSec}s
                </p>
              )
            )}
          </div>
          {isAgitationAction(current.action) && (
            <SwirlButton
              isStir={isStirAction(current.action)}
              label={isStirAction(current.action) ? "Stir" : "Swirl"}
              cueActive={stepCueActive}
            />
          )}
        </div>

        {showsCoach(coach) && <CoachCue coach={coach} />}

        {nextStep && nextCountdown !== null && (
          <StepProgressFooter
            nextLabel={nextStep.label}
            countdownSec={nextCountdown}
            progress={stepProgress}
          />
        )}

        {!isLast && nextStep && (
          <button
            type="button"
            onClick={() => setManualIdx(currentIdx + 1)}
            className="mt-4 w-full py-2.5 rounded-2xl bg-light-card-default backdrop-blur-light-card backdrop-saturate-150 text-[14px] font-medium text-light-foreground/70 active:scale-95 transition-all text-left px-3"
          >
            <span className="text-light-muted-foreground text-[12px] mr-2">
              {isSteep ? "Done — next:" : "Next:"}
            </span>
            {nextStep.label}
          </button>
        )}
        {isLast && (
          <p className="mt-3 text-[12px] text-light-muted-foreground text-center">
            Last step — tap Done Brewing when ready
          </p>
        )}
      </div>

      <div className="rounded-3xl bg-light-card-default backdrop-blur-light-card backdrop-saturate-150 p-4">
        <div className="space-y-3">
          {timed.map((step, i) => {
            const isDone = i < currentIdx;
            const isActive = i === currentIdx;
            return (
              <div
                key={step.index}
                className={`flex items-start gap-3 transition-opacity ${i > currentIdx ? "opacity-40" : ""}`}
              >
                <div
                  className={`w-5 h-5 rounded-full shrink-0 mt-0.5 flex items-center justify-center transition-all ${
                    isDone
                      ? "bg-light-foreground/15"
                      : isActive
                        ? "border-2 border-light-foreground"
                        : "border border-light-foreground/20"
                  }`}
                >
                  {isDone ? (
                    <svg
                      className="w-3 h-3 text-light-foreground"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      aria-hidden
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                    </svg>
                  ) : (
                    <span className="font-mono-num text-[11px] text-light-muted-foreground">{i + 1}</span>
                  )}
                </div>
                <div className="flex-1">
                  <p
                    className={`text-[14px] leading-relaxed ${
                      isActive
                        ? "text-light-foreground font-medium"
                        : isDone
                          ? "text-light-muted-foreground"
                          : "text-light-foreground/70"
                    }`}
                  >
                    {step.label}
                    {step.temperatureC != null && (
                      <span className="font-mono-num text-[12px] text-light-muted-foreground"> · {step.temperatureC}°C</span>
                    )}
                  </p>
                  {!isDone && !isActive && step.startTimeSec > 0 && (
                    <p className="font-mono-num text-[12px] text-light-muted-foreground">
                      @ {formatSeconds(step.startTimeSec)}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ── SwirlButton ────────────────────────────────────────────────────────────

interface SwirlButtonProps {
  label: string;
  isStir?: boolean;
  cueActive?: boolean;
}

function SwirlButton({ label, isStir = false, cueActive = false }: SwirlButtonProps) {
  const [spinKey, setSpinKey] = useState(0);
  const [tapped, setTapped] = useState(false);

  const handleTap = () => {
    setSpinKey((k) => k + 1);
    setTapped(true);
    setTimeout(() => setTapped(false), 650);
    if (typeof navigator !== "undefined" && navigator.vibrate) {
      navigator.vibrate(isStir ? [55, 30, 55] : 55);
    }
  };

  const isHighlighted = tapped || cueActive;

  return (
    <button
      type="button"
      onClick={handleTap}
      className={`flex-shrink-0 w-16 h-16 rounded-2xl flex flex-col items-center justify-center gap-1 transition-all active:scale-90 backdrop-blur-light-card backdrop-saturate-150 ${
        isHighlighted
          ? "bg-light-card-selected shadow-light-card-pressed"
          : "bg-light-card-default"
      } ${cueActive && !tapped ? "animate-step-activate" : ""}`}
    >
      {isStir ? (
        <svg
          key={spinKey}
          className={`w-7 h-7 text-light-foreground ${tapped ? "animate-spin-once" : ""}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M4 8l-3 3 3 3" />
          <path d="M1 11h9" />
          <path d="M20 16l3-3-3-3" />
          <path d="M23 13H14" />
          <path d="M10 8h4" />
          <path d="M10 16h4" />
        </svg>
      ) : (
        <svg
          key={spinKey}
          className={`w-7 h-7 text-light-foreground ${tapped ? "animate-spin-once" : ""}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={1.75}
          aria-hidden
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99"
          />
        </svg>
      )}
      <span
        className={`text-[11px] font-medium ${isHighlighted ? "text-light-foreground" : "text-light-muted-foreground"}`}
      >
        {label}
      </span>
    </button>
  );
}

// ── MiniStat + grind prefix stripper (identical to Dark) ───────────────────

// Drops the grinder NAME so the stat cell shows the setting itself. The unit
// survives: "24 clicks" without "clicks" is ambiguous next to a "388°" cell, so
// only a name-and-unit string like "Comandante 24 clicks" collapses to "24".
// The leftover-punctuation sweep matters because the chat writes forms like
// "24 clicks (Comandante C40)" — stripping the name from the middle used to
// leave "24 clicks ()", which then overflowed the cell.
function stripGrindPrefix(raw: string): string {
  return (
    raw
      .replace(/niche(\s*(zero)?)?[\s°]*/i, "")
      .replace(/comandante(\s*(c40)?(\s*mk\s*\d)?)?[\s]*/i, "")
      .replace(/\(\s*\)/g, "")
      .replace(/\s*clicks?\s*$/i, "")
      .replace(/[\s,·/–-]+$/, "")
      .trim() || raw
  );
}

// No `truncate`: the grind cell carries the one number the user is about to
// dial in, and a Comandante value ("24 clicks") is longer than a Niche one
// ("388°") — clipping it to "24 clic…" hides the unit. Wrap instead.
function MiniStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <p className="label-eyebrow mb-0.5">{label}</p>
      <p className="font-mono-num text-light-foreground text-[14px] font-medium leading-tight [overflow-wrap:anywhere]">
        {value}
      </p>
    </div>
  );
}
