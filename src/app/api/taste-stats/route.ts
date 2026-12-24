import { NextResponse } from "next/server";
import { queryDiary } from "@/lib/claude/sessionCorpus";
import { computeTasteStats } from "@/lib/taste/tasteStats";
import { buildContextInsights } from "@/lib/taste/brewContextInsights";

export const dynamic = "force-dynamic";

/** GET /api/taste-stats — everything /taste shows about the log, counted over
 *  every brew. The answer stays a few KB however long the diary gets. */
export async function GET() {
  try {
    const diary = await queryDiary();
    return NextResponse.json({ stats: computeTasteStats(diary), context: buildContextInsights(diary) });
  } catch (err) {
    console.error("[taste-stats]", err);
    return NextResponse.json({ error: "Failed to load taste stats" }, { status: 500 });
  }
}
