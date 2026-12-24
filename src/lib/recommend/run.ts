import { and, desc, eq, isNull, lte, ne, or, sql } from "drizzle-orm";
import { generateRecommendation, type RecommendInsight } from "@/lib/claude/recommend";
import { buildEscherTerrain } from "@/lib/claude/escher";
import { db } from "@/lib/db/client";
import { loadDiary } from "@/lib/claude/sessionCorpus";
import { coffees, preferences as preferencesTable, roasters, insights as insightsTable } from "@/lib/db/schema";
import { canonicalRoasterSlug } from "@/lib/roasters/priors";
import type { UserPreferences } from "@/lib/types/preferences";
import type { RoasterPrior } from "@/lib/roasters/priors";
import type { CoffeeIdentity, Recommendation, Session, SessionContext } from "@/lib/types/session";
import { parseShownCandidates } from "@/lib/claude/shownGuard";
import { cleanUserRequest, parseUserRequest, USER_BREWER_METHODS, type ParsedUserRequest } from "@/lib/claude/userRequest";
import { generateBrewDeck, type DeckLine } from "@/lib/recommend/brewDeck";
import { buildBrewerMenu } from "@/lib/knowledge/recipes/menu";
import { CANONICAL_EQUIPMENT, brewersAvailableFromEquipment, normaliseGoal, normaliseProcess, normaliseRoastLevel } from "@/lib/knowledge/recipes/helpers";
import { brewerRecency } from "@/lib/claude/methodRotation";
import { loadActiveKit } from "@/lib/travel/loadTravelKit";
import { kitExcludedTypes, type TravelKit } from "@/lib/travel/travelKit";

/**
 * The full recommendation pipeline minus auth/HTTP: parallel DB lookups
 * (roaster prior, Escher terrain, coffee history, coach insights) →
 * generateRecommendation. Shared by the legacy synchronous `/api/recommend`
 * POST and the background job kicked off in `/api/recommend/start`. Lives in
 * lib (not a route) so neither route imports another route's module.
 */

/**
 * Aggregated tasting history for this coffee — what the user actually tastes
 * across logged sessions, plus the AI brew memory. Both are written by the
 * weekly /api/coffees/compact cron and may be undefined for first brews or
 * coffees with <2 sessions.
 */
interface CoffeeHistory {
  commonNotes?: string[];
  writtenSummary?: string;
  /** The coffee's own coach card (coffees.coach_insight), unless rejected. */
  coachCard?: { observation: string; suggestion: string; status: string };
}

function mapCoffeeHistory(row: {
  commonNotes: unknown;
  writtenSummary: string | null;
  coachInsight?: unknown;
}): CoffeeHistory | undefined {
  const notes = Array.isArray(row.commonNotes) ? (row.commonNotes as string[]) : undefined;
  const summary = row.writtenSummary ?? undefined;
  const card = row.coachInsight as
    | { observation?: unknown; suggestion?: unknown; status?: unknown; snoozedUntil?: unknown }
    | null
    | undefined;
  const snoozeActive =
    card?.status === "snoozed" &&
    typeof card.snoozedUntil === "string" &&
    Date.parse(card.snoozedUntil) > Date.now();
  const coachCard =
    card &&
    typeof card.observation === "string" &&
    typeof card.suggestion === "string" &&
    typeof card.status === "string" &&
    card.status !== "doesnt-apply" &&
    !snoozeActive
      ? { observation: card.observation, suggestion: card.suggestion, status: card.status }
      : undefined;
  if ((!notes || notes.length === 0) && !summary && !coachCard) return undefined;
  return {
    commonNotes: notes && notes.length > 0 ? notes : undefined,
    writtenSummary: summary,
    coachCard,
  };
}

async function loadCoffeeHistory(
  coffeeId: string | undefined,
  roaster: string | undefined,
  name: string | undefined,
): Promise<CoffeeHistory | undefined> {
  try {
    if (coffeeId) {
      const direct = await db
        .select({
          commonNotes: coffees.commonNotes,
          writtenSummary: coffees.writtenSummary,
          coachInsight: coffees.coachInsight,
        })
        .from(coffees)
        .where(eq(coffees.id, coffeeId))
        .limit(1);
      if (direct.length > 0) return mapCoffeeHistory(direct[0]);
    }
    if (roaster && name) {
      const fallback = await db
        .select({
          commonNotes: coffees.commonNotes,
          writtenSummary: coffees.writtenSummary,
          coachInsight: coffees.coachInsight,
        })
        .from(coffees)
        .where(and(eq(coffees.roaster, roaster), eq(coffees.name, name)))
        .limit(1);
      if (fallback.length > 0) return mapCoffeeHistory(fallback[0]);
    }
  } catch (err) {
    console.error("loadCoffeeHistory error:", err);
  }
  return undefined;
}

/**
 * The deck's view of today's menu: the same selector /recommend uses
 * (buildBrewerMenu — roast, process, variety, goal, occasion, amount, recency),
 * without the per-turn adjustments only the model needs (the free-text
 * request, the shown-candidate exclusions). The deck talks about the brewers
 * that lead the menu and the lessons of their recipes; a one-slot difference
 * in rotation is not a wrong line.
 */
function deckMenu(coffee: CoffeeIdentity, context: SessionContext, sessions: Session[], kit: TravelKit | null) {
  const water =
    context.amount === "custom" && typeof context.customWaterMl === "number"
      ? context.customWaterMl
      : context.amount === "big"
        ? 450
        : context.amount === "small"
          ? 350
          : undefined;
  const atHome = kitExcludedTypes(kit);
  return buildBrewerMenu({
    brewersAvailable: new Set(Array.from(brewersAvailableFromEquipment(CANONICAL_EQUIPMENT)).filter((b) => !atHome.has(b))),
    roastLevel: normaliseRoastLevel(coffee.roastLevel),
    process: normaliseProcess(coffee.process),
    variety: coffee.variety,
    goal: normaliseGoal(context.intent),
    occasion: context.occasion,
    targetWaterGrams: context.occasion === "cold-brew" ? undefined : (water ?? 350),
    lastOffered: brewerRecency(sessions).lastOffered,
  });
}

export async function runRecommendation(
  body: {
    coffee: unknown;
    context: unknown;
    pastSessions?: unknown;
    shownCandidates?: unknown;
  },
  hooks: {
    /** Called once with the per-brew deck, usually long before the recipe is done. */
    onInsights?: (lines: DeckLine[]) => void;
  } = {},
): Promise<Recommendation> {
  const { coffee, context: rawContext, pastSessions } = body as {
    coffee: CoffeeIdentity;
    context: SessionContext;
    pastSessions?: Session[];
  };
  const shown = parseShownCandidates(body.shownCandidates);
  // The Context step's free text: one small Haiku parse, started now so it runs
  // alongside the DB reads below. Never throws (raw text fallback).
  const requestText = cleanUserRequest(rawContext?.userRequest);
  const userRequestPromise: Promise<ParsedUserRequest | undefined> = requestText
    ? parseUserRequest(requestText)
    : Promise.resolve(undefined);

  let preferences: UserPreferences | null = null;
  try {
    const rows = await db.select().from(preferencesTable).where(eq(preferencesTable.key, "default")).limit(1);
    if (rows.length > 0) preferences = rows[0].data as UserPreferences;
  } catch {}
  const prefs = preferences || {
    equipment: ["V60", "OreaV4", "Kalita", "Chemex", "Origami (cone)", "Origami (wave)", "CleverDripper", "AeroPress", "Moccamaster"],
    grinder: "Niche Zero",
    tasteProfile: { preferredBodyLevel: "medium", preferredAcidityLevel: "medium-high", likedOrigins: ["Ethiopia", "Brazil", "Kenya", "Costa Rica"], likedProcesses: ["Natural", "Washed", "Honey"], avoidProcesses: ["Anaerobic"] },
    defaultAmount: "small",
    onboardingComplete: true,
  };

  // Run DB roaster lookup, corpus + Escher terrain, coffee-history lookup, and
  // multivariate coach insights in parallel — saves 3–5s vs sequential.
  //
  // The corpus read belongs INSIDE this block, not in front of it: it reads
  // the whole diary, and putting it on the critical path adds its full latency
  // to every recipe the user waits for. Escher is the only consumer that needs
  // the sessions, so it chains off the same branch instead of blocking the
  // other three lookups.
  const [
    userRoasterPriorResult,
    corpus,
    coffeeHistory,
    coachInsights,
    travelKit,
  ] = await Promise.all([
    (async (): Promise<RoasterPrior | null> => {
      if (!coffee?.roaster) return null;
      try {
        const slug = canonicalRoasterSlug(coffee.roaster);
        const direct = await db.select().from(roasters).where(eq(roasters.slug, slug)).limit(1);
        if (direct.length > 0) return direct[0].data as RoasterPrior;
        const viaAlias = await db
          .select()
          .from(roasters)
          .where(sql`${roasters.aliases} @> ${JSON.stringify([slug])}::jsonb`)
          .limit(1);
        if (viaAlias.length > 0) return viaAlias[0].data as RoasterPrior;
      } catch {}
      return null;
    })(),
    // Corpus + the terrain derived from it. Read here rather than trusting the
    // client's array: the client used to POST its last 100 sessions with every
    // request, which capped what the recommender could learn from (184 brews
    // logged, 84 invisible) AND put the whole payload on the wire. Timing
    // calibration and method rotation scan this list, so there is no window:
    // the brewers used least often would lose their handful of samples first.
    // The prompt stays the same size however long the diary gets
    // (tests/dataflow/unbounded-diary.test.mjs).
    (async () => {
      const loaded = await loadDiary();
      const sessions = loaded.length > 0 ? loaded : pastSessions || [];
      const terrain =
        sessions.length >= 3
          ? await buildEscherTerrain(sessions, coffee).catch(() => "")
          : "";
      return { sessions, terrain };
    })(),
    loadCoffeeHistory(coffee?.coffeeId, coffee?.roaster, coffee?.name),
    // Coach insights — exclude doesnt-apply AND actively-snoozed at the query
    // layer. Ordered confirmed → trying → new (then newest first) BEFORE the
    // limit, and the status/source travel with each row: until 2026-10-03 this
    // query had no ORDER BY (an arbitrary 20 rows) and the mapping below dropped
    // the status, so a row the user had confirmed on /taste read exactly like a
    // fresh one — the comment here claimed a weighting that did not exist.
    db
      .select()
      .from(insightsTable)
      .where(
        and(
          ne(insightsTable.status, "doesnt-apply"),
          or(
            ne(insightsTable.status, "snoozed"),
            isNull(insightsTable.snoozedUntil),
            lte(insightsTable.snoozedUntil, new Date()),
          ),
        ),
      )
      .orderBy(
        sql`CASE ${insightsTable.status} WHEN 'confirmed' THEN 0 WHEN 'trying' THEN 1 WHEN 'new' THEN 2 ELSE 3 END`,
        desc(insightsTable.latestSessionMs),
        desc(insightsTable.createdAt),
      )
      .limit(30)
      .catch(() => []),
    loadActiveKit(),
  ]);
  const userRoasterPrior = userRoasterPriorResult;
  const { sessions, terrain } = corpus;

  const allInsights: RecommendInsight[] = Array.isArray(coachInsights)
    ? coachInsights.map((row) => ({
        observation: row.observation,
        suggestion: row.suggestion,
        citationFields: row.citationFields ?? [],
        status: row.status,
        source: row.source,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : undefined,
      }))
    : [];

  // Fold what the free text fixes about the BREW ITSELF into the context, so
  // every capacity / volume / lock path sees it: a typed water amount becomes
  // the custom target, an insisted-on brewer becomes the method lock (only when
  // the user did not already lock one by hand).
  const userRequest = await userRequestPromise;
  let context: SessionContext = rawContext;
  if (userRequest?.params.waterG && context.occasion !== "summer-time") {
    context = { ...context, amount: "custom", customWaterMl: Math.round(userRequest.params.waterG) };
  }
  if (userRequest?.requireBrewer && !context.preferredMethod) {
    context = { ...context, preferredMethod: USER_BREWER_METHODS[userRequest.requireBrewer] ?? userRequest.requireBrewer };
  }

  // The deck runs BESIDE the Opus call (brewDeck.ts): one Haiku call over the
  // bag, his history with it and the brewers leading today's menu, gated
  // line by line against its own source. It reaches the crafting screen
  // through the job store while the recipe is still being written, and is
  // persisted on the recommendation. It can never fail the recipe.
  const deckPromise: Promise<DeckLine[]> = (async () => {
    try {
      const lines = await generateBrewDeck({ coffee, menu: deckMenu(coffee, context, sessions, travelKit), pastSessions: sessions, coffeeHistory });
      if (lines.length > 0) {
        hooks.onInsights?.(lines);
        console.log(`[recommend] deck: ${lines.length} lines — ${lines.map((l) => JSON.stringify(l.text)).join(" | ")}`);
      } else {
        console.log("[recommend] deck: 0 lines passed the gate");
      }
      return lines;
    } catch (err) {
      console.warn("[recommend] deck failed (recipe unaffected):", err instanceof Error ? err.message : err);
      return [];
    }
  })();

  const [{ recommendation, usage }, deck] = await Promise.all([
    generateRecommendation(
      coffee,
      context,
      prefs,
      sessions,
      userRoasterPrior ?? undefined,
      terrain || undefined,
      coffeeHistory,
      allInsights.length > 0 ? allInsights : undefined,
      { shown, userRequest, travelKit },
    ),
    deckPromise,
  ]);
  // The one number that says how long the user waited: output tokens are the
  // latency (~70 tok/s on Opus), `calls` says whether a repair round fired.
  // recommend-logs.yml greps the `[recommend]` prefix, so this is the
  // production before/after for every output-slimming change.
  console.log(
    `[recommend] usage in=${usage.input_tokens} out=${usage.output_tokens} calls=${usage.calls} candidates=${recommendation.candidates.length}`,
  );
  // The terrain rides on the recommendation so the post-brew insight can
  // reuse it — the Summary used to make the identical Sonnet call again.
  const withTerrain = terrain ? { ...recommendation, terrain } : recommendation;
  return deck.length > 0 ? { ...withTerrain, insights: deck } : withTerrain;
}
