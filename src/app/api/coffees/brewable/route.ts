import { NextResponse } from "next/server";
import { db } from "@/lib/db/client";
import { coffees } from "@/lib/db/schema";
import { rowToCoffee } from "@/lib/db/helpers";
import { queryDiary } from "@/lib/claude/sessionCorpus";
import { buildBrewableLibrary } from "@/lib/storage/brewable";

export const dynamic = "force-dynamic";

/** GET /api/coffees/brewable — the offline library: at most two recipes per
 *  coffee, picked from every brew. Grows with the bags, not with the brews. */
export async function GET() {
  try {
    const [rows, diary] = await Promise.all([db.select().from(coffees), queryDiary()]);
    return NextResponse.json(buildBrewableLibrary(rows.map(rowToCoffee), diary));
  } catch (err) {
    console.error("[coffees/brewable]", err);
    return NextResponse.json({ error: "Failed to build the offline library" }, { status: 500 });
  }
}
