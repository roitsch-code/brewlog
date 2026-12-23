/**
 * The travel kit — the brewers he has with him for the next N days
 * (2026-12-23). Away from home he had to type "only Clever, V60 and Orea" into
 * the Context step's free text on every brew. The kit says it once: until its
 * last day (Düsseldorf date, inclusive) every surface that proposes a brewer
 * reads it, and it ends by itself.
 *
 * It is a physical fact (what is in the bag), not a preference: brewers
 * outside it leave the menu. Only his own words outrank it — a brewer he locks
 * or names for THIS brew. The cold-brew jar is never part of it: any jar
 * works, and it is offered on the cold-brew occasion only.
 *
 * Pure and client-safe; the row is read by ./loadTravelKit.
 */
import { BREWER_ROLES, brewerRoleForMethod, type BrewerRole, type BrewerRoleKey } from "../knowledge/brewers";
import type { BrewerType } from "../knowledge/recipes/types";

export const KIT_GRINDERS = ["Comandante C40", "Niche Zero"] as const;
export type KitGrinder = (typeof KIT_GRINDERS)[number];

export interface TravelKit {
  brewers: BrewerRoleKey[];
  /** The one grinder in the bag; absent = both are at hand. */
  grinder?: KitGrinder;
  /** Last day it applies, YYYY-MM-DD in Europe/Berlin. */
  untilDate: string;
  /** Ended by hand before untilDate. Kept so the next trip starts prefilled. */
  ended?: boolean;
}

export const KIT_MAX_DAYS = 60;

/** Every brewer that can be packed. */
export const PACKABLE_BREWERS: readonly BrewerRole[] = BREWER_ROLES.filter((r) => !r.coldOnly);
const PACKABLE_KEYS = new Set<string>(PACKABLE_BREWERS.map((r) => r.key));

/** What the editor shows before a first kit was ever saved: the first trip. */
export const FIRST_KIT: { brewers: BrewerRoleKey[]; grinder: KitGrinder; days: number } = {
  brewers: ["clever", "v60", "orea-fast", "orea-classic", "orea-apex", "orea-open"],
  grinder: "Comandante C40",
  days: 5,
};

export function berlinDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The last day of a kit that starts today and runs `days` days, today included. */
export function kitUntilDate(days: number, now: Date = new Date()): string {
  const d = new Date(`${berlinDate(now)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Math.max(1, days) - 1);
  return d.toISOString().slice(0, 10);
}

/** Days left, today included (0 = over). */
export function kitDaysLeft(kit: Pick<TravelKit, "untilDate">, now: Date = new Date()): number {
  const diff = Date.parse(`${kit.untilDate}T00:00:00Z`) - Date.parse(`${berlinDate(now)}T00:00:00Z`);
  return Math.max(0, Math.round(diff / 86_400_000) + 1);
}

export function formatKitDate(untilDate: string): string {
  return new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" }).format(
    new Date(`${untilDate}T00:00:00Z`),
  );
}

/** A stored row → a kit, or null when it is not one. */
export function parseTravelKit(raw: unknown): TravelKit | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const brewers = Array.isArray(o.brewers) ? o.brewers.filter((b): b is BrewerRoleKey => typeof b === "string" && PACKABLE_KEYS.has(b)) : [];
  if (!brewers.length || typeof o.untilDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.untilDate)) return null;
  const grinder = KIT_GRINDERS.find((g) => g === o.grinder);
  return { brewers, untilDate: o.untilDate, ...(grinder ? { grinder } : {}), ...(o.ended === true ? { ended: true } : {}) };
}

/** The kit if it applies today, else null. */
export function activeKit(kit: TravelKit | null | undefined, now: Date = new Date()): TravelKit | null {
  return kit && !kit.ended && kitDaysLeft(kit, now) > 0 ? kit : null;
}

/** The packed brewers' names, in the order the app lists brewers. */
export function kitMethods(kit: TravelKit): string[] {
  return PACKABLE_BREWERS.filter((r) => kit.brewers.includes(r.key)).map((r) => r.method);
}

/** Recipe brewer ids that stayed at home. Empty without a kit. */
export function kitExcludedTypes(kit: TravelKit | null | undefined): Set<BrewerType> {
  if (!kit) return new Set();
  return new Set(PACKABLE_BREWERS.filter((r) => !kit.brewers.includes(r.key)).flatMap((r) => r.brewers));
}

/** Is this method string on a packed brewer? Always true without a kit. */
export function isPacked(kit: TravelKit | null | undefined, method: string | undefined): boolean {
  if (!kit || !method) return true;
  const role = brewerRoleForMethod(method);
  return !role || role.coldOnly === true || kit.brewers.includes(role.key);
}

/** Did he name this brewer himself in the conversation? Then it is his call. */
export function namedByUser(method: string | undefined, userTexts: string[]): boolean {
  const family = brewerRoleForMethod(method)?.method.toLowerCase().split(/[\s(]/)[0];
  return !!family && userTexts.some((t) => t.toLowerCase().includes(family));
}

/** The /recommend user-message block. */
export function formatKitForRecommend(kit: TravelKit, coldBrew = false): string {
  const methods = kitMethods(kit);
  return (
    `\nTRAVEL KIT — he is away from home and has ONLY these brewers with him: ${methods.join(", ")}. Every other brewer named anywhere in this prompt (YOUR BREWERS, the recipe index, his history) is out of reach today: neither candidate uses one. ` +
    `A recipe published on an absent brewer may still be adapted to a packed one, said so in whyChosen.` +
    (methods.length === 1 ? ` With one brewer packed, the two candidates contrast through different recipe physics on it.` : "") +
    (coldBrew ? ` For this cold brew any jar works too.` : "")
  );
}

/** The chat's per-turn block. */
export function formatKitForChat(kit: TravelKit): string {
  return (
    `\n## Travel kit — what he has with him right now (through ${formatKitDate(kit.untilDate)})\n` +
    `Brewers: ${kitMethods(kit).join(", ")}. ${kit.grinder ? `Grinder: ${kit.grinder} only — give every grind in ${kit.grinder === "Niche Zero" ? "Niche degrees" : "Comandante clicks"}.` : "Both grinders are at hand."} ` +
    `He owns the other brewers but they are at home: suggest and start brews only on the packed ones, unless he names another brewer himself.`
  );
}
