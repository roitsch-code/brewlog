import { desc, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { sessions } from "@/lib/db/schema";
import { rowToSession } from "@/lib/db/helpers";
import type { BrewLog, Recommendation, Session } from "@/lib/types/session";

/**
 * Server-side read of the most recent brews.
 *
 * The chat used to work purely from the array the client POSTs with every
 * turn, which capped its history at whatever the home page had fetched (5) —
 * so with 184 brews logged it reasoned about the last 2.7% of them, and the
 * roaster / variety prior blocks it derives from that array saw at most five
 * bags. Raising the client's array instead would have re-uploaded every extra
 * session on every single turn; reading them here costs one indexed query
 * against createdAtMs and keeps the request small.
 *
 * Returns [] on any failure — the caller falls back to the client's array, so
 * a DB hiccup degrades the chat's memory rather than breaking the turn.
 */
export async function loadRecentSessions(limit = 20): Promise<Session[]> {
  try {
    const rows = await db
      .select()
      .from(sessions)
      .orderBy(desc(sessions.createdAtMs))
      .limit(limit);
    return rows.map(rowToSession);
  } catch (err) {
    console.error("loadRecentSessions error:", err);
    return [];
  }
}

/**
 * The WHOLE diary, newest first — for everything that COUNTS or CALCULATES
 * (stats, measured grind / pace / drawdown, own references, the coach's
 * evidence). No row limit: a window here silently forgets the oldest brews,
 * and the brewers he uses least lose their few measurements first.
 *
 * What stays bounded is what makes him wait: the text sent to a model and the
 * bytes sent to the phone. So a caller of this turns it into a fixed-size
 * result; it never serialises the list itself. The three fields only screens
 * draw (the scale curve, the deck lines, the old terrain prose) stay in the DB.
 *
 * The CASE is load-bearing: brews from the Firestore import store an absent
 * recommendation / brew as the JSON value `null`, not SQL NULL, and deleting a
 * key from a JSON scalar is a Postgres ERROR. One such row failed the whole
 * query, so /taste was unreachable and /recommend ran without history (12-24).
 *
 * Throws on a DB error; `loadDiary` is the forgiving form.
 */
export async function queryDiary(): Promise<Session[]> {
  const rows = await db
    .select({
      id: sessions.id,
      type: sessions.type,
      mode: sessions.mode,
      createdAt: sessions.createdAt,
      createdAtMs: sessions.createdAtMs,
      coffee: sessions.coffee,
      place: sessions.place,
      context: sessions.context,
      recommendation: sql<Recommendation | null>`CASE WHEN jsonb_typeof(${sessions.recommendation}) = 'object' THEN ${sessions.recommendation} - 'insights' - 'terrain' END`,
      brew: sql<BrewLog | null>`CASE WHEN jsonb_typeof(${sessions.brew}) = 'object' THEN ${sessions.brew} #- '{flowAnalysis,samples}' END`,
      result: sessions.result,
    })
    .from(sessions)
    .orderBy(desc(sessions.createdAtMs));
  return rows.map(rowToSession);
}

/** `queryDiary`, or [] on any failure — the caller falls back or says less. */
export async function loadDiary(): Promise<Session[]> {
  try {
    return await queryDiary();
  } catch (err) {
    console.error("loadDiary error:", err);
    return [];
  }
}
