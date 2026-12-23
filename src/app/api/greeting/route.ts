import { NextRequest, NextResponse } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { requireAuth } from "@/lib/auth/requireAuth";
import { loadRotationCoffees, formatLibraryForPrompt } from "@/lib/claude/coffeeLibrary";
import { loadUserProfile } from "@/lib/claude/userProfile";
import { db } from "@/lib/db/client";
import { sessions, insights as insightsTable } from "@/lib/db/schema";
import { and, desc, isNull, lte, ne, or } from "drizzle-orm";
import { rowToSession } from "@/lib/db/helpers";
import { loadRecentSessions } from "@/lib/claude/sessionCorpus";
import {
  buildContextInsights,
  formatContextFindingsForGreeting,
} from "@/lib/taste/brewContextInsights";
import { pickGreetingBag } from "@/lib/greeting/pickBag";
import { loadActiveKit } from "@/lib/travel/loadTravelKit";
import { kitMethods } from "@/lib/travel/travelKit";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * BTTS Conversation Starter (specs/home.md §8) — daily editorial line.
 *
 * Generates a single warm sentence that makes ONE science-grounded
 * brewing suggestion from the user's active rotation: a specific bag +
 * a method + a short reason (origin/process fit, time of day, an
 * expert/championship reference). One call per (date, time-bucket);
 * cached client-side in localStorage.
 *
 * Returns `{ text }` on success. Errors surface as 500; the client
 * keeps the previous cached text rather than rendering nothing.
 */

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

/**
 * Fetch today's weather for the user's location via Open-Meteo (free,
 * keyless). Coordinates come from WEATHER_LATITUDE / WEATHER_LONGITUDE
 * env vars, defaulting to Cologne (the app's home region). Returns a
 * short prompt-ready line, or null on any failure / timeout — weather
 * is strictly optional context and must never block the greeting.
 */
async function fetchWeather(): Promise<string | null> {
  const lat = process.env.WEATHER_LATITUDE ?? "51.2277";
  const lon = process.env.WEATHER_LONGITUDE ?? "6.7735";
  try {
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min` +
      `&timezone=auto&forecast_days=1`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const data = await res.json();
    const nowC = data?.current?.temperature_2m;
    const maxC = data?.daily?.temperature_2m_max?.[0];
    const code = data?.current?.weather_code;
    if (nowC == null) return null;
    const cond = describeWeatherCode(code);
    const parts = [`currently ${Math.round(nowC)}°C${cond ? `, ${cond}` : ""}`];
    if (maxC != null) parts.push(`today's high ${Math.round(maxC)}°C`);
    return parts.join(", ");
  } catch {
    return null;
  }
}

/** Coarse WMO weather-code → label. Only what's useful for a coffee line. */
function describeWeatherCode(code: unknown): string {
  const c = typeof code === "number" ? code : -1;
  if (c === 0) return "clear";
  if (c <= 3) return "partly cloudy";
  if (c <= 48) return "foggy";
  if (c <= 67) return "rainy";
  if (c <= 77) return "snowy";
  if (c <= 82) return "showers";
  if (c <= 99) return "stormy";
  return "";
}

const SYSTEM_PROMPT = `You are writing the opening line of a personal coffee app each morning. ONE short, warm sentence that makes a smart, specific brewing suggestion for today — a real recommendation a knowledgeable barista friend would text you, grounded in coffee science. Not a status report, not a generic greeting.

THE SHAPE (this is the whole point)
Pair a specific bag from the user's rotation with a brewing method, and give a one-clause reason. Examples of the target voice (style only — never copy):
- "Burundi in the Clever Dripper — that'd be a smart next move for its body."
- "Warm afternoon — why not take the La Coipa over ice with a Japanese iced Kalita?"
- "Sunday for two: the Guatemala on the Moccamaster, 500 g, and let the machine do the work."
- "The washed Kenya is built for clarity — Orea Apex, gentle pours, let it sing."
- "Small cup, big idea: the Gesha as an AeroPress concentrate with bypass."

RULES
- One sentence, 10 to 22 words. A trailing question mark is fine; never an exclamation mark.
- Name ONE specific bag from the rotation AND ONE brewing method the user actually owns (see Equipment). The pairing must be defensible by the science below.
- Give a short reason — origin/process fit, time of day, or an expert/championship reference. Keep it to one clause.
- No emojis, no markdown, no second sentence, no preamble like "Here's your greeting:". Return the sentence only.
- BREWER NAMING: always call the V60 simply "V60". NEVER write "bare V60", "V60 without the Drip Assist", "plain V60", or any other qualifier — the Drip Assist is an invisible travel backup that is never mentioned to the user. The only time "Drip Assist" may appear is never; just say "V60".

BREWING SCIENCE — pair intelligently (this is what makes it smart, not random):
- Washed light African (Ethiopia, Kenya, Burundi, Rwanda): clarity-forward. V60, Orea Apex, Origami cone, or Chemex — all equal; pick the one not used lately. High temp, gentle agitation.
- Naturals & honeys: sweetness/body-forward. Clever Dripper (immersion sweetness), Origami wave, or Kalita. Lower-ish temp, fewer pours.
- Dense high-grown or competition lots: Kasuya 4:6 to tune acidity vs sweetness across the pour (on any cone), or a high-extraction pour-over.
- Experimental/anaerobic: short bed-contact + turbulence keeps it clean — Orea Fast (Wölfl 2024 WAC method).
- Hot weather / warm afternoon or midday: suggest iced — Japanese iced V60/Kalita (brew hot onto ice, keeps aromatics) or an iced AeroPress concentrate. Best on fruit-forward naturals/honeys.
- Body-forward mood or a chocolatey/nutty bag: immersion (Clever) or Origami wave.
Only suggest a method the user owns. Only suggest a bag in the rotation. Never invent a brewer or a bean.

TIME-OF-DAY DISCIPLINE
- The context block tells you the current time of day. Use that label or omit time entirely — never invent a different one.
  • "morning" → "Good morning", "Morning", "Early start"
  • "midday" / "afternoon" → "Quiet afternoon", "Midday lull", "Warm afternoon"
  • "evening" → "Evening already", "End of the day"
  • "late-night" → "Late night", "Past midnight"
- NEVER say "late night" when the context says evening, etc.

COFFEE-HISTORY DISCIPLINE
- Each library line shows session count and average rating ("3.8★ over 5") or "unbrewed".
- A coffee with session count > 0 HAS been brewed — never call it "untried". You may still recommend brewing it a new way.
- "unbrewed" entries are the only ones you may frame as a first try.

TODAY'S BAG (decided for you)
- When the context carries a "TODAY'S BAG" line, that is the bag to name. Not another rotation bag, even if it looks like a better fit — the app rotates which bag gets the spotlight so the line doesn't repeat the same coffee every day. The library lines are context for pairing a method, not a menu to choose from.

ROTATION DISCIPLINE
- Library lines prefixed with "★ IN ROTATION" are the bags the user currently has access to. The suggestion MUST name a rotation bag. NEVER reference a non-rotation bag — it's out of reach.
- If the library shows ZERO rotation entries (none of the lines start with ★ IN ROTATION), DO NOT silently fall back to a non-rotation bag — that would point at a coffee they no longer have on the counter. Instead, acknowledge the gap explicitly and naturally — something like "You're out of rotation. Time to open something new." or a time-of-day-appropriate restock nudge. Do NOT invent a bag name.
- Only if the library is fully empty may you fall back to a quiet welcome with no bag reference.
- "★ IN ROTATION" is a prefix marker, not part of the name — never echo it back.

COACH INSIGHTS (multivariate signals across the user's whole log)
- The context may include a COACH SIGNAL block — observations like "lower-ratio brews on naturals score 0.7★ higher than 1:15" or "your past-peak coffees do best on immersion."
- If ONE signal is directly relevant to the rotation bag you'd pair, weave it into the reason clause. Keep it light — one phrase, not a paragraph. The line still stays one sentence.
- If no signal is relevant, ignore the block. Don't force it in.
- Never quote the signal text verbatim — rephrase it as the friend's voice. ("immersion is your move for stale washed" → "give it the Clever — past-peak washed always lands quieter there for you.")

MEASURED CONTRAST (the strongest material you get — use it when it fits)
- The context may include a MEASURED CONTRAST block: for one KIND of coffee, the figure the user's best-rated brews ran at versus their worst-rated ones, plus which rotation bag that applies to. It is computed from their own log, not a model's opinion.
- When the bag you name is covered by a line in that block, build the sentence around it and NAME THE FIGURE. "A bit cooler" is worthless; "92°C, not 97°C" is the entire point. Prefer this over a generic origin/process pairing — it is the one thing the app knows that a book doesn't.
- Use the figures EXACTLY as printed. Never round them differently, never invent one, never swap which side is which, never present the worse figure as the target. If you can't fit a figure in naturally, drop the whole finding and write an ordinary line instead.
- Still ONE sentence, still within the word limit. At most one finding — never two.
- Example of the shape (style only, never copy): "Your African naturals land at 92°C, not 97°C — the Quiquira's open, brew it cool."

Return the sentence only.`;

interface RequestBody {
  // Reserved for future client-side overrides (timezone, etc.). For now
  // we use the server clock + Europe/Berlin assumption mirrored from
  // CLAUDE.md.
}

export async function POST(req: NextRequest) {
  const authError = await requireAuth(req);
  if (authError) return authError;

  try {
    // Body is currently unused but parse defensively in case of stray
    // payloads, so a malformed body doesn't 400 here.
    await req.json().catch(() => ({} as RequestBody));

    const [library, recentRows, profile, weather, activeInsights, corpus, travelKit] = await Promise.all([
      // The bags the user has explicitly marked ★ in rotation — what they're
      // actually brewing right now, by the rotation flag rather than a
      // recency proxy. An older-but-still-open bag is no longer dropped just
      // because newer bags were added after it. The prompt already handles the
      // zero-rotation case (acknowledge the gap, don't invent a bag).
      loadRotationCoffees().catch(() => []),
      db
        .select()
        .from(sessions)
        .orderBy(desc(sessions.createdAtMs))
        .limit(5)
        .catch(() => []),
      loadUserProfile().catch(() => null),
      fetchWeather(),
      // Top coach insights — filter out dismissed AND actively-snoozed
      // at query time so the prompt only sees observations the user
      // hasn't rejected or paused.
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
        .orderBy(desc(insightsTable.latestSessionMs))
        .limit(8)
        .catch(() => []),
      // The full rated corpus, for the measured-contrast finding. Same window
      // the coach reads — a contrast is only worth stating if it held up over
      // the whole log, not over the last handful of brews.
      loadRecentSessions(400).catch(() => []),
      loadActiveKit(),
    ]);
    const recentSessions = (recentRows as unknown[]).map((row) =>
      rowToSession(row as Parameters<typeof rowToSession>[0])
    );

    // The server runs in UTC; the user is in Europe/Berlin. Without
    // explicitly converting, at 06:48 CEST we computed UTC 04:48 and
    // returned "late-night" — Haiku then opened the haiku with
    // "Late night —" at 6:48 in the morning. Lock the wall-clock
    // read to Europe/Berlin so the bucket matches what the user
    // actually sees on their phone.
    const now = new Date();
    const berlinParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(now);
    const hour = Number(berlinParts.find((p) => p.type === "hour")?.value ?? "0");
    const minute = Number(berlinParts.find((p) => p.type === "minute")?.value ?? "0");
    const timeOfDay =
      hour < 5 ? "late-night"
      : hour < 11 ? "morning"
      : hour < 14 ? "midday"
      : hour < 18 ? "afternoon"
      : hour < 22 ? "evening"
      : "late-night";
    const localHHMM = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

    const recentLines = recentSessions
      .slice(0, 3)
      .map((s) => {
        const roaster = s.coffee?.roaster?.trim() ?? "";
        const name = s.coffee?.name?.trim() ?? "";
        const star = s.result?.rating ? `${s.result.rating}★` : "";
        return `- ${roaster} ${name} ${star}`.trim();
      })
      .filter(Boolean);

    // formatLibraryForPrompt renders each line as
    //   - ROASTER — NAME | ORIGIN PROCESS | roasted Xd ago | X.X★ over N
    // so Haiku sees session counts + ratings and won't claim a brewed
    // coffee is "untried" — the earlier bare roaster+name line gave
    // Haiku no signal, so it hallucinated "haven't brewed yet" on a
    // bag that had 1+ saved sessions.
    const libraryBlock = formatLibraryForPrompt(library);

    const equipment = travelKit
      ? kitMethods(travelKit).join(", ")
      : profile?.equipment?.length
      ? profile.equipment.join(", ")
      : "V60, Orea V4, Origami Dripper, Clever Dripper, Kalita Wave, AeroPress, Moccamaster, Chemex";

    // Coach signal block — up to ~4 insight observations, one per line.
    // Suggestion lines are stripped (the greeting is one short sentence,
    // not a recommendation chain); we keep only the observation so the
    // model has the "what" to lean on if it's relevant.
    const insightsBlock = Array.isArray(activeInsights) && activeInsights.length > 0
      ? activeInsights
          .slice(0, 4)
          .map((row) => `- ${row.observation}`)
          .join("\n")
      : "";

    // Measured contrast — the user's own hits vs misses for ONE kind of coffee,
    // narrowed to the kinds actually sitting in rotation, because the greeting
    // has to name a bag they can reach. Empty string when nothing qualifies,
    // which is the common case and correct: no finding, no claim.
    // The bag is picked here, not by the model — see src/lib/greeting/pickBag.ts
    // (the same bag every day despite several starred). Seeded by the Berlin
    // date + time slot so it holds steady within a slot and moves between them.
    const berlinDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(now);
    const lastBrewed = recentSessions[0]?.coffee
      ? { roaster: recentSessions[0].coffee.roaster ?? "", name: recentSessions[0].coffee.name ?? "" }
      : null;
    const todaysBag = pickGreetingBag(library, lastBrewed, `${berlinDate}|${timeOfDay}`);

    // Measured contrast — narrowed to TODAY'S bag only, so a finding about a
    // different rotation bag can't pull the line back to that bag.
    const contrastBlock = todaysBag
      ? formatContextFindingsForGreeting(buildContextInsights(corpus).insights, [todaysBag])
      : "";

    const userBlock = [
      `Time of day: ${timeOfDay} (local clock ${localHHMM}). Use this label exactly, or omit time entirely.`,
      weather
        ? `Weather (${weather}). OPTIONAL — use only if it genuinely changes the smart call (notably warm ≥26°C → iced is the move; otherwise ignore weather entirely and don't mention it).`
        : "Weather: unavailable — recommend on bean/method/science alone.",
      travelKit
        ? `The user is travelling. Brewers they have with them (only suggest from these, nothing else is in reach): ${equipment}.`
        : `Brewers the user owns (only suggest from these): ${equipment}.`,
      recentLines.length > 0
        ? `Recent brews:\n${recentLines.join("\n")}`
        : "Recent brews: none in the last few days.",
      libraryBlock.length > 0
        ? `Library snapshot (★ IN ROTATION = available now; lines show ORIGIN PROCESS so you can pair a method):\n${libraryBlock}`
        : "Library snapshot: empty.",
      todaysBag
        ? `TODAY'S BAG (name this one): ${todaysBag.roaster} — ${todaysBag.name} | ${todaysBag.origin} ${todaysBag.process}`
        : "",
      insightsBlock.length > 0
        ? `COACH SIGNAL (multivariate observations from the user's full log — weave ONE in only if it's directly relevant to the bag/method you'd pair, else ignore):\n${insightsBlock}`
        : "",
      contrastBlock,
    ].filter(Boolean).join("\n\n");

    const completion = await client.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 120,
      temperature: 0.7,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userBlock }],
    });

    const textBlock = completion.content.find((b) => b.type === "text");
    const text = (textBlock && "text" in textBlock ? textBlock.text : "").trim();

    if (!text) {
      return NextResponse.json({ error: "empty response" }, { status: 500 });
    }

    return NextResponse.json({ text });
  } catch (err) {
    console.error("greeting error:", err);
    return NextResponse.json({ error: "generation failed" }, { status: 500 });
  }
}
