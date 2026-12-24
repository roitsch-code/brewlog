import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { randomUUID } from "crypto";
import { desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { sessions, coffees, pendingBrews } from "@/lib/db/schema";
import { rowToSession } from "@/lib/db/helpers";
import type { BrewLog, CoffeeIdentity, Session, TasteResult, RecipeTimeline } from "@/lib/types/session";
import type { FlowAnalysis } from "@/lib/brew/flowAnalysis";
import { FieldZonesSchema } from "@/lib/field/schema";
import { pushCaffeineToHealthSync } from "@/lib/health/healthsyncPush";
import { deriveIdentitySummary } from "@/lib/coffee/blend";
import { coffeeKeyFor } from "@/lib/coffee/coffeeKey";
import { getOrGenerateInsights } from "@/lib/claude/insights";

const SessionPostSchema = z.object({
  type: z.enum(["coffee", "wine"]),
  mode: z.enum(["home", "external"]),
  createdAt: z.string(),
  coffee: z.object({
    roaster: z.string().max(200).optional().default(""),
    name: z.string().max(200).optional().default(""),
    origin: z.string().max(200).optional().default(""),
    region: z.string().max(200).optional(),
    variety: z.string().max(200).optional(),
    process: z.string().max(100).optional().default(""),
    // Blend components (migration 0021). 2+ ⇒ the bag is a blend; the scalar
    // origin/region/variety/process above are then re-derived server-side as a
    // comma-joined summary of these (deriveIdentitySummary). Absent ⇒ single-origin.
    components: z
      .array(
        z.object({
          origin: z.string().max(200),
          region: z.string().max(200).optional(),
          variety: z.string().max(200).optional(),
          process: z.string().max(100).optional(),
          ratio: z.number().min(0).max(100).optional(),
        }),
      )
      .max(8)
      .optional(),
    fermentationStyle: z.string().max(200).optional(),
    roastLevel: z.string().max(100).optional().default(""),
    roastDate: z.string().optional(),
    // Tolerate a numeric string here: sessions migrated from Firestore (and
    // any coffee identity re-submitted via "Brew Again") can carry
    // cuppingScore as a string like "89". Coerce numeric strings to numbers;
    // empty/garbage becomes undefined rather than a bogus 0. Without this the
    // POST rejects with "coffee: expected number, received string".
    cuppingScore: z.preprocess((v) => {
      if (v == null || v === "") return undefined;
      if (typeof v === "string") {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      }
      return v;
    }, z.number().min(0).max(100).optional()),
    bagPhotoUrl: z.string().url().optional().or(z.literal("")),
    bagPhotoPath: z.string().max(500).optional(),
    aiExtracted: z.boolean().default(false),
    tastingNotesFromBag: z.array(z.string().max(100)).max(20).optional(),
    coffeeId: z.string().optional(),
  }).optional(),
  place: z.object({
    name: z.string().max(200),
    location: z.string().max(300).optional(),
    methodServed: z.string().max(100).optional(),
  }).optional(),
  // Both stay loose records ON PURPOSE: `context.grinder` (the grinder the brew
  // was made with, incl. an accepted Comandante proposal) and
  // `recommendation.candidates[].grinderSuggestion` (the proposal + its
  // accepted flag) ride through here untouched. Pinned by
  // tests/dataflow/grinder-suggestion.test.mjs.
  context: z.record(z.string(), z.unknown()).optional(),
  recommendation: z.record(z.string(), z.unknown()).optional(),
  brew: z.object({
    methodUsed: z.string().max(100).optional(),
    // Index of the brewed recommendation candidate. Without it every
    // downstream reader (resolveBrewedRecipe) falls back to method-name
    // matching — the exact #193 bug class — which picks the WRONG candidate
    // whenever both share a method (always true for locked-method brews).
    selectedCandidateIdx: z.number().int().min(0).max(10).optional(),
    doseGrams: z.number().min(0).max(500).optional(),
    waterGrams: z.number().min(0).max(2000).optional(),
    dripAssist: z.boolean().optional(),
    followedRecipe: z.boolean().optional(),
    modifications: z.string().max(1000).optional(),
    actualTimeSec: z.number().min(0).max(3600).optional(),
    doneAtDryBed: z.boolean().optional(),
    flow: z.enum(["too-fast", "perfect", "too-slow", "na"]).optional(),
    timing: z.enum(["as-expected", "faster", "slower"]).optional(),
    grindSettingUsed: z.string().max(100).optional(),
    actualTempC: z.number().min(0).max(120).optional(),
    followedAgitation: z.enum(["yes", "partially", "no"]).optional(),
    agitationNote: z.string().max(500).optional(),
    // Objective Acaia pour analysis, authored by our own client (analyzeFlow).
    // Deliberately NOT re-modelled field-by-field: a structured copy here
    // would silently strip any field the FlowAnalysis type gains later — the
    // exact bug this entry (and the sensory comment below) exists to fix.
    // The shape is owned by src/lib/brew/flowAnalysis.ts.
    flowAnalysis: z
      .custom<FlowAnalysis>((v) => typeof v === "object" && v !== null)
      .optional(),
    flowSource: z.enum(["measured", "self-report"]).optional(),
    // The timeline this brew ran against (composeTimeline.ts), snapshotted on
    // Done — loose for the same reason as flowAnalysis: the shape is owned by
    // src/lib/types/session.ts and a field-by-field copy would strip the next field.
    timeline: z
      .custom<RecipeTimeline>((v) => typeof v === "object" && v !== null)
      .optional(),
  }).optional(),
  result: z.object({
    rating: z.number().min(0).max(5),
    flavorNotes: z.array(z.string().max(100)).max(30).optional().default([]),
    body: z.string().max(50).optional().default(""),
    acidity: z.string().max(50).optional().default(""),
    freeNotes: z.string().max(2000).optional(),
    wouldBrewAgain: z.boolean().optional(),
    attribution: z.enum(["brew", "recipe", "bean", "roaster"]).optional(),
    craft: z.enum(["off", "solid", "exceptional"]).optional(),
    fit: z.enum(["not-my-style", "neutral", "my-kind"]).optional(),
    roastQuality: z.enum(["poor", "fine", "exceptional"]).optional(),
    // Extended sensory dimensions. Collected by LightStepLog and present
    // on the TasteResult type since the Light migration, but originally
    // missing from this schema — so they were silently stripped at parse
    // time and never reached the JSONB column. Restored here so months
    // of taste feedback actually persist and reach downstream analysis
    // (extractor, brewSignature, insights, brew-insight).
    sweetness: z.enum(["low", "medium", "high"]).optional(),
    clarity: z.enum(["muddy", "cloudy", "clean", "crystal"]).optional(),
    bitterness: z.enum(["none", "pleasant", "harsh"]).optional(),
    astringency: z.enum(["none", "light", "notable"]).optional(),
    finish: z.enum(["short", "medium", "long"]).optional(),
    balance: z.enum(["unbalanced", "decent", "harmonious"]).optional(),
    improvedWhileCooling: z.boolean().optional(),
    matchedIntention: z.boolean().optional(),
    vsPrevious: z.enum(["better", "same", "worse"]).optional(),
    previousSessionId: z.string().optional(),
    previousRating: z.number().min(0).max(5).optional(),
    coachAnswer: z.object({
      question: z.string().max(500),
      answer: z.string().max(500),
    }).optional(),
  }).optional(),
  // Generative Field v1.1 — top-level (NOT on coffee). Persisted to
  // coffees.field_zones on first insert; ignored on subsequent saves
  // so re-scans of the same bag don't drift the coffee's Field.
  fieldZones: FieldZonesSchema.nullable().optional(),
  // The pending_brews row this save completes (migration 0025) — set when the
  // brew was parked on the Log screen. Deleted once the session is written, so
  // the Home "to rate" card drops it. Not a Session field; never stored.
  pendingBrewId: z.string().max(64).optional(),
});

// ── Compile-time parity guards ──────────────────────────────────────────────
// Zod strips unknown keys SILENTLY, so any field a Session sub-type carries
// that this schema doesn't list is thrown away at save time with no error
// anywhere. That is exactly how the extended sensory fields were lost once
// (see the `result` comment above) and how brew.selectedCandidateIdx /
// flowAnalysis / flowSource were lost a second time. These asserts make tsc
// fail — naming the missing keys — whenever a type gains a field the schema
// doesn't know. If tsc points here: add the field to the schema above.
type SessionPost = z.infer<typeof SessionPostSchema>;
type MissingKeys<T, S> = [Exclude<keyof T, keyof S>] extends [never]
  ? true
  : Exclude<keyof T, keyof S>;
const _brewSchemaCoversBrewLog: MissingKeys<BrewLog, NonNullable<SessionPost["brew"]>> = true;
const _resultSchemaCoversTasteResult: MissingKeys<TasteResult, NonNullable<SessionPost["result"]>> = true;
const _coffeeSchemaCoversIdentity: MissingKeys<CoffeeIdentity, NonNullable<SessionPost["coffee"]>> = true;
void _brewSchemaCoversBrewLog; void _resultSchemaCoversTasteResult; void _coffeeSchemaCoversIdentity;

export const dynamic = "force-dynamic";

/** The brew is rated and saved — drop its "to rate" row. A failure here must
 * never fail the save (the worst case is a stale card the owner can dismiss). */
async function clearPendingBrew(id: string): Promise<void> {
  try {
    await db.delete(pendingBrews).where(eq(pendingBrews.id, id));
  } catch (err) {
    console.warn("[sessions] clearing pending brew failed:", String((err as Error)?.message ?? err).slice(0, 160));
  }
}

export async function GET(req: NextRequest) {
  try {
    const url = new URL(req.url);

    const modeParam = url.searchParams.get("mode");
    const modeFilter = modeParam === "home" || modeParam === "external"
      ? eq(sessions.mode, modeParam)
      : undefined;

    if (url.searchParams.get("count") === "true") {
      const base = db.select({ count: sql<number>`count(*)::int` }).from(sessions);
      const [{ count }] = modeFilter ? await base.where(modeFilter) : await base;
      return NextResponse.json({ total: count });
    }

    const idsParam = url.searchParams.get("ids");
    if (idsParam) {
      const ids = idsParam.split(",").map(s => s.trim()).filter(Boolean).slice(0, 300);
      if (ids.length === 0) return NextResponse.json([]);
      const rows = await db.select().from(sessions).where(inArray(sessions.id, ids));
      return NextResponse.json(rows.map(rowToSession));
    }

    // The whole diary. For readers that claim "all time" (/taste) or look every
    // coffee's brews up in the feed (the offline cache) — a capped list there
    // freezes the count and silently drops the oldest brews.
    if (url.searchParams.get("all") === "true") {
      const base = db.select().from(sessions).orderBy(desc(sessions.createdAtMs));
      const rows = modeFilter ? await base.where(modeFilter) : await base;
      return NextResponse.json(rows.map(rowToSession));
    }

    const rawLimit = Number(url.searchParams.get("limit") || "50");
    const limit = Math.min(Math.max(1, rawLimit), 300);
    const base = db.select().from(sessions).orderBy(desc(sessions.createdAtMs)).limit(limit);
    const rows = modeFilter ? await base.where(modeFilter) : await base;
    return NextResponse.json(rows.map(rowToSession));
  } catch (err) {
    console.error("sessions GET error:", err);
    return NextResponse.json([], { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.json();
    const parsed = SessionPostSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid session data", details: parsed.error.flatten() }, { status: 400 });
    }
    // Extract the top-level fieldZones (v1.1 Generative Field) before
    // narrowing the rest to Session-shape — fieldZones is routed to
    // the coffees table separately, not into sessions.coffee JSONB.
    const { fieldZones: incomingFieldZones, pendingBrewId, ...sessionData } = parsed.data;
    const data = sessionData as Omit<Session, "id">;

    // Blend normalisation (migration 0021). When the identity carries 2+
    // components it's a blend: re-derive the scalar origin/region/variety/
    // process as a comma-joined summary of them, server-side, so the single
    // source every free-text + keyword consumer reads can't drift from the
    // components. Fewer than 2 ⇒ not a blend; drop any stray array so a
    // single-origin bag never stores an empty/one-item components list.
    if (data.coffee) {
      const comps = data.coffee.components;
      if (Array.isArray(comps) && comps.filter((c) => c?.origin?.trim()).length >= 2) {
        const summary = deriveIdentitySummary(comps);
        data.coffee = {
          ...data.coffee,
          origin: summary.origin || data.coffee.origin,
          region: summary.region || data.coffee.region,
          variety: summary.variety || data.coffee.variety,
          process: summary.process || data.coffee.process,
        };
      } else if (comps !== undefined) {
        data.coffee = { ...data.coffee, components: undefined };
      }
    }

    const sessionId = randomUUID();
    // createdAt = the client's brew time (a brew rated later from pending_brews
    // carries the moment it finished). createdAtMs stays the SAVE time on
    // purpose: the coach and per-coffee insight caches regenerate only when the
    // newest createdAtMs advances, so a back-dated value would leave a late-rated
    // brew invisible to them.
    const createdAtMs = Date.now();
    const createdAt = new Date(data.createdAt);

    // Idempotency for the offline save queue: if a reconnect re-POSTs a brew
    // whose insert already succeeded (the response was lost on a flaky link),
    // the body carries the same client-set createdAt. Return the existing row
    // instead of inserting a duplicate. A single user never logs two real
    // brews on the same millisecond, so createdAt is a safe dedup key.
    const dupe = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.createdAt, createdAt))
      .limit(1);
    if (dupe[0]) {
      if (pendingBrewId) await clearPendingBrew(pendingBrewId);
      return NextResponse.json({ id: dupe[0].id });
    }

    await db.insert(sessions).values({
      id: sessionId,
      type: data.type,
      mode: data.mode,
      createdAt,
      createdAtMs,
      coffee: data.coffee,
      place: data.place,
      context: data.context,
      recommendation: data.recommendation,
      brew: data.brew,
      result: data.result,
    });
    if (pendingBrewId) await clearPendingBrew(pendingBrewId);

    // One-way, fire-and-forget caffeine push to the co-hosted HealthSync app.
    // Past the dedup early-return above, so an offline-queue retry can't
    // double-count. Best-effort: never awaited, never throws — a HealthSync
    // outage must not block or fail this save.
    pushCaffeineToHealthSync({
      type: data.type,
      createdAt: data.createdAt,
      brew: data.brew,
      // recommendation carries the followed recipe's waterGrams — needed because
      // a followed-recipe brew omits water (see buildCaffeinePayload step 2).
      recommendation: data.recommendation,
    });

    // Coach regeneration on save (fire-and-forget). Until 2026-10-03 the coach
    // only ever regenerated when the /taste page was OPENED, so /recommend and
    // the chat read rows that lagged the log by however long it had been since
    // the owner last looked at /taste. getOrGenerateInsights is cache-aware (it
    // calls the model only when the corpus advanced past the newest row) and
    // needs ≥4 rated brews; a failure here must never fail the save.
    if (data.mode === "home" && typeof data.result?.rating === "number") {
      void getOrGenerateInsights().catch((err) =>
        console.warn("[sessions] coach regeneration after save failed:", String((err as Error)?.message ?? err).slice(0, 160)),
      );
    }

    if (data.coffee?.name) {
      // Shared with POST /api/coffees — a drifted copy of this derivation
      // would fork a second row for the same bag. See lib/coffee/coffeeKey.ts.
      const coffeeKey = coffeeKeyFor(data.coffee.roaster, data.coffee.name);

      const newRating = data.result?.rating;
      const hasRating = typeof newRating === "number";

      // Bag flavors (what's printed on the bag) → first-class column on the
      // coffee (migration 0019). Only write when this save actually carries
      // them: a fresh scan does, a "Brew Again"/shortcut save doesn't — so an
      // empty list never wipes the stored flavors on an existing coffee.
      const bagFlavors = (data.coffee.tastingNotesFromBag ?? [])
        .map((f) => f?.trim())
        .filter((f): f is string => !!f);

      // Variety / region / roast level (migration 0023) follow the SAME
      // only-when-carried policy as bagFlavors: a scan carries them, a
      // "Brew Again" save doesn't, so an absent value must never overwrite
      // what a scan established.
      const carried = (v: string | undefined) => {
        const t = v?.trim();
        return t ? t : undefined;
      };
      const carriedVariety = carried(data.coffee.variety);
      const carriedRegion = carried(data.coffee.region);
      const carriedRoastLevel = carried(data.coffee.roastLevel);

      const existingRows = await db
        .select()
        .from(coffees)
        .where(sql`${coffees.id} = ${coffeeKey}`)
        .limit(1);
      const existing = existingRows[0];

      if (!existing) {
        await db.insert(coffees).values({
          id: coffeeKey,
          roaster: data.coffee.roaster,
          name: data.coffee.name,
          origin: data.coffee.origin || "",
          process: data.coffee.process || "",
          components: data.coffee.components ?? undefined,
          variety: carriedVariety,
          region: carriedRegion,
          roastLevel: carriedRoastLevel,
          fermentationStyle: data.coffee.fermentationStyle,
          cuppingScore: data.coffee.cuppingScore != null ? String(data.coffee.cuppingScore) : undefined,
          firstSeenAt: data.createdAt,
          sessionCount: 1,
          sessionIds: [sessionId],
          bagPhotoUrl: data.coffee.bagPhotoUrl || undefined,
          latestRoastDate: data.coffee.roastDate,
          ratingSum: hasRating ? String(newRating) : "0",
          ratingCount: hasRating ? 1 : 0,
          avgRating: hasRating ? String(newRating) : undefined,
          // Generative Field v1.1 — persist the in-flight composition
          // computed by /api/analyze-bag for this coffee. Null is fine;
          // render falls back to Default until a future re-scan with
          // notes succeeds.
          fieldZones: incomingFieldZones ?? undefined,
          bagFlavors: bagFlavors.length > 0 ? bagFlavors : undefined,
        });
      } else {
        const sessionIds = [...(existing.sessionIds ?? []), sessionId];
        const prevSum = Number(existing.ratingSum ?? 0);
        const prevCount = existing.ratingCount ?? 0;
        const ratingSum = prevSum + (hasRating ? newRating! : 0);
        const ratingCount = prevCount + (hasRating ? 1 : 0);
        const avgRating = ratingCount > 0 ? ratingSum / ratingCount : null;

        // Field zones policy: write only if the existing row has no
        // composition yet (organic backfill — first time this coffee
        // gets a non-null fieldZones from any session). Don't overwrite
        // an already-computed Field; spec §10.4 says invalidation is a
        // separate concern (re-scan path), not a save-time concern.
        const updates: Record<string, unknown> = {
          sessionCount: sessionIds.length,
          sessionIds,
          ratingSum: String(ratingSum),
          ratingCount,
          avgRating: avgRating != null ? String(avgRating) : null,
          bagPhotoUrl: existing.bagPhotoUrl ?? data.coffee.bagPhotoUrl ?? null,
          latestRoastDate: data.coffee.roastDate ?? existing.latestRoastDate,
        };
        if (existing.fieldZones == null && incomingFieldZones != null) {
          updates.fieldZones = incomingFieldZones;
        }
        // Refresh the stored bag flavors only when this save carries them
        // (a scan / re-scan). A note-less Brew Again leaves them intact.
        if (bagFlavors.length > 0) {
          updates.bagFlavors = bagFlavors;
        }
        // Same only-when-carried rule (migration 0023): refresh from a scan,
        // leave intact on a note-less Brew Again.
        if (carriedVariety) updates.variety = carriedVariety;
        if (carriedRegion) updates.region = carriedRegion;
        if (carriedRoastLevel) updates.roastLevel = carriedRoastLevel;

        // Blend: when this save identifies a blend (2+ components), refresh the
        // stored components AND the derived scalar summary (origin/process). A
        // note-less Brew Again omits components, leaving the stored blend intact
        // — same "only when carried" policy as bagFlavors, so a shortcut save
        // never wipes a blend a scan established.
        if (data.coffee.components && data.coffee.components.length >= 2) {
          updates.components = data.coffee.components;
          if (data.coffee.origin) updates.origin = data.coffee.origin;
          if (data.coffee.process) updates.process = data.coffee.process;
        }

        await db
          .update(coffees)
          .set(updates)
          .where(sql`${coffees.id} = ${coffeeKey}`);
      }
    }

    return NextResponse.json({ id: sessionId });
  } catch (err) {
    console.error("sessions POST error:", err);
    return NextResponse.json({ error: "Failed to save session" }, { status: 500 });
  }
}
