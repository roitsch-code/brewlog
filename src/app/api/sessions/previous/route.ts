import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth/requireAuth";
import { and, desc, eq, or, sql } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { rowToSession } from "@/lib/db/helpers";
import { pickPreviousBrew } from "@/lib/brew/previousBrew";
import { loadActiveKit } from "@/lib/travel/loadTravelKit";
import { isPacked } from "@/lib/travel/travelKit";

/**
 * GET /api/sessions/previous?coffeeId=…&roaster=…&name=…
 *
 * The previous home brew of the coffee being logged (2026-10-03), so the
 * post-brew log can show "last time with this coffee" and ask one tap:
 * better / same / worse. Also returns the last five ratings of the coffee,
 * which drives the post-rating coach's "rating drop" signal — a trigger the
 * route had accepted since June and the client had never been able to send.
 */
export async function GET(req: NextRequest) {
  const authError = await requireAuth(req);
  if (authError) return authError;
  const url = new URL(req.url);
  const coffeeId = url.searchParams.get("coffeeId")?.trim() || undefined;
  const roaster = url.searchParams.get("roaster")?.trim() || undefined;
  const name = url.searchParams.get("name")?.trim() || undefined;
  if (!coffeeId && !(roaster && name)) {
    return NextResponse.json({ previous: null, ratings: [], count: 0 });
  }
  try {
    // Only this coffee's brews, however old. The WHERE is wider than
    // sameCoffee() on purpose; pickPreviousBrew decides.
    const c = sessionsTable.coffee;
    const mine = or(
      coffeeId ? sql`${c}->>'coffeeId' = ${coffeeId}` : undefined,
      name ? sql`lower(btrim(${c}->>'name')) = lower(${name})` : undefined,
    );
    const [rows, kit] = await Promise.all([
      db.select().from(sessionsTable).where(and(eq(sessionsTable.mode, "home"), mine)).orderBy(desc(sessionsTable.createdAtMs)),
      loadActiveKit(),
    ]);
    const sessions = rows.map(rowToSession);
    const previous = pickPreviousBrew(sessions, { coffeeId, roaster, name });
    // "Try the one you skipped" starts the timer directly — never on a brewer
    // that stayed at home (travelKit.ts).
    const skipped = previous.skipped && isPacked(kit, previous.skipped.method) ? previous.skipped : null;
    return NextResponse.json({ ...previous, skipped });
  } catch (err) {
    console.error("[sessions/previous]", err);
    return NextResponse.json({ previous: null, ratings: [], count: 0 });
  }
}
