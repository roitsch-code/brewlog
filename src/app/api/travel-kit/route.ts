import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth } from "@/lib/auth/requireAuth";
import { KIT_GRINDERS, KIT_MAX_DAYS, PACKABLE_BREWERS, kitUntilDate, type TravelKit } from "@/lib/travel/travelKit";
import { readTravelKit, writeTravelKit } from "@/lib/travel/loadTravelKit";
import type { BrewerRoleKey } from "@/lib/knowledge/brewers";

export const dynamic = "force-dynamic";

const PutSchema = z.object({
  brewers: z.array(z.enum(PACKABLE_BREWERS.map((r) => r.key) as [BrewerRoleKey, ...BrewerRoleKey[]])).min(1),
  grinder: z.enum(KIT_GRINDERS).optional(),
  days: z.number().int().min(1).max(KIT_MAX_DAYS),
});

/** The stored kit, also when it is over — the editor prefills from it. */
export async function GET(req: NextRequest) {
  const authError = await requireAuth(req);
  if (authError) return authError;
  try {
    return NextResponse.json({ kit: await readTravelKit() });
  } catch (err) {
    console.error("travel-kit GET error:", err);
    return NextResponse.json({ error: "Failed to load" }, { status: 500 });
  }
}

/** Start or change the kit: it runs `days` days from today, today included. */
export async function PUT(req: NextRequest) {
  const authError = await requireAuth(req);
  if (authError) return authError;
  const parsed = PutSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid kit" }, { status: 400 });
  const { brewers, grinder, days } = parsed.data;
  const kit: TravelKit = { brewers: Array.from(new Set(brewers)), ...(grinder ? { grinder } : {}), untilDate: kitUntilDate(days) };
  try {
    await writeTravelKit(kit);
    return NextResponse.json({ kit });
  } catch (err) {
    console.error("travel-kit PUT error:", err);
    return NextResponse.json({ error: "Failed to save" }, { status: 500 });
  }
}

/** End it early. The row stays, marked ended. */
export async function DELETE(req: NextRequest) {
  const authError = await requireAuth(req);
  if (authError) return authError;
  try {
    const kit = await readTravelKit();
    if (!kit) return NextResponse.json({ kit: null });
    const ended: TravelKit = { ...kit, ended: true };
    await writeTravelKit(ended);
    return NextResponse.json({ kit: ended });
  } catch (err) {
    console.error("travel-kit DELETE error:", err);
    return NextResponse.json({ error: "Failed to save" }, { status: 500 });
  }
}
