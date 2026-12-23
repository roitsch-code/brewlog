import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { preferences } from "@/lib/db/schema";
import { activeKit, parseTravelKit, type TravelKit } from "./travelKit";

/** Its own row in `preferences`, beside "default" — no migration needed. */
export const TRAVEL_KIT_KEY = "travel-kit";

/** The stored kit, active or not. Throws on a DB error. */
export async function readTravelKit(): Promise<TravelKit | null> {
  const rows = await db.select().from(preferences).where(eq(preferences.key, TRAVEL_KIT_KEY)).limit(1);
  return parseTravelKit(rows[0]?.data);
}

/** The kit that applies today, or null. Never throws: a brew is never blocked by it. */
export async function loadActiveKit(): Promise<TravelKit | null> {
  try {
    return activeKit(await readTravelKit());
  } catch (err) {
    console.error("[travel-kit] read failed — all brewers offered:", err);
    return null;
  }
}

export async function writeTravelKit(kit: TravelKit): Promise<void> {
  await db
    .insert(preferences)
    .values({ key: TRAVEL_KIT_KEY, data: kit })
    .onConflictDoUpdate({ target: preferences.key, set: { data: kit } });
}
