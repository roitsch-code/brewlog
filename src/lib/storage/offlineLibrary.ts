/**
 * Offline brew library — caches coffees and their re-brewable recipes in
 * IndexedDB so a known coffee can be brewed again without a network.
 *
 * Source of truth stays the server. We mirror, per coffee, its richest
 * identity and the *two best-rated* past recipes (deduplicated, brewable.ts).
 * The
 * cache is refreshed on every successful online library load, so it is as
 * fresh as the last time the user opened the library with a connection.
 */

import type { Coffee } from "@/lib/types/coffee";
import type { Session } from "@/lib/types/session";
import { STORE_BREWABLE, idbGetAll, idbGet, idbPut, idbReplaceAll } from "./idb";
import { buildBrewableCoffee, type BrewableCoffee } from "./brewable";

export type { BrewableCoffee, BrewableRecipe } from "./brewable";

/** Comprehensive warm — replaces the whole cache with the records the server
 * built (/api/coffees/brewable). Called on the library page while online. */
export async function cacheBrewableLibrary(records: BrewableCoffee[]): Promise<void> {
  try {
    await idbReplaceAll(STORE_BREWABLE, records);
  } catch {
    // Best-effort — a failed warm just leaves the previous cache in place.
  }
}

/** Single-coffee upsert — called on the coffee detail page while online so
 * a freshly-opened coffee's recipes stay current. */
export async function cacheBrewableCoffee(coffee: Coffee, coffeeSessions: Session[]): Promise<void> {
  try {
    await idbPut(STORE_BREWABLE, buildBrewableCoffee(coffee, coffeeSessions));
  } catch {
    // ignore
  }
}

export async function getBrewableLibrary(): Promise<BrewableCoffee[]> {
  try {
    const all = await idbGetAll<BrewableCoffee>(STORE_BREWABLE);
    return all.sort((a, b) => (a.identity.name || "").localeCompare(b.identity.name || ""));
  } catch {
    return [];
  }
}

export async function getBrewableCoffee(id: string): Promise<BrewableCoffee | null> {
  try {
    return (await idbGet<BrewableCoffee>(STORE_BREWABLE, id)) ?? null;
  } catch {
    return null;
  }
}
