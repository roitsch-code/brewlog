/**
 * One coffee as the offline library stores it: its richest identity and its
 * two best-rated recipes. Pure, so the server can build every record from the
 * whole diary (/api/coffees/brewable) and the coffee page can build one.
 */
import type { Coffee } from "@/lib/types/coffee";
import type { Session, CoffeeIdentity, Recommendation, BrewRecipe } from "@/lib/types/session";
import type { FieldZones } from "@/lib/field/types";
import { resolveBrewedRecipe } from "@/lib/utils/resolveRecipe";

export interface BrewableRecipe {
  method: string;
  recipe: BrewRecipe;
  /** Normalized Recommendation whose primaryMethod/primaryRecipe equal
   * the used recipe — set straight into the flow store so LightStepBrew
   * and LightStepSummary read the right numbers. */
  recommendation: Recommendation;
  brewedAt: string; // ISO
  rating?: number;
}

export interface BrewableCoffee {
  id: string;
  identity: CoffeeIdentity;
  fieldZones: FieldZones | null;
  sessionCount: number;
  recipes: BrewableRecipe[]; // up to 2, best first
  cachedAt: number;
}

function recipeSignature(r: BrewableRecipe): string {
  const x = r.recipe;
  return [
    r.method,
    x.doseGrams,
    x.waterGrams,
    x.waterTempC,
    x.targetTimeSec,
    x.pourSequence ?? "",
    x.pourSteps ? JSON.stringify(x.pourSteps) : "",
  ].join("|");
}

/** The recipe that was actually brewed in a session, normalized so the
 * chosen method's recipe is the primary one. Null when the session has no
 * usable recommendation. */
function usedRecipe(session: Session): BrewableRecipe | null {
  const rec = session.recommendation;
  if (!rec) return null;
  // Resolve the candidate the user actually brewed (by index), not a
  // method-name match — two candidates can share a method.
  const { recipe, method } = resolveBrewedRecipe(session);
  if (!recipe) return null;
  return {
    method,
    recipe,
    recommendation: { ...rec, primaryMethod: method, primaryRecipe: recipe },
    brewedAt: session.createdAt,
    rating: session.result?.rating,
  };
}

/** Up to 2 distinct recipes, best rating first (recency breaks ties and
 * orders unrated brews). */
function topTwoRecipes(sessions: Session[]): BrewableRecipe[] {
  const recipes = sessions
    .map(usedRecipe)
    .filter((r): r is BrewableRecipe => r !== null)
    .sort((a, b) => {
      const ra = a.rating ?? -1;
      const rb = b.rating ?? -1;
      if (rb !== ra) return rb - ra;
      return b.brewedAt.localeCompare(a.brewedAt);
    });

  const seen = new Set<string>();
  const distinct: BrewableRecipe[] = [];
  for (const r of recipes) {
    const sig = recipeSignature(r);
    if (seen.has(sig)) continue;
    seen.add(sig);
    distinct.push(r);
    if (distinct.length === 2) break;
  }
  return distinct;
}

function synthesizeIdentity(coffee: Coffee): CoffeeIdentity {
  return {
    roaster: coffee.roaster,
    name: coffee.name,
    origin: coffee.origin,
    process: coffee.process,
    components: coffee.components,
    roastLevel: "Light",
    roastDate: coffee.latestRoastDate,
    bagPhotoUrl: coffee.bagPhotoUrl,
    aiExtracted: false,
    coffeeId: coffee.id,
  };
}

export function buildBrewableCoffee(coffee: Coffee, coffeeSessions: Session[]): BrewableCoffee {
  // The most recent session's coffee identity is richest (variety, roast
  // level, tasting notes); fall back to a synthesized identity.
  const newest = [...coffeeSessions].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  const identity: CoffeeIdentity = newest?.coffee
    ? { ...newest.coffee, coffeeId: coffee.id }
    : synthesizeIdentity(coffee);

  return {
    id: coffee.id,
    identity,
    fieldZones: coffee.fieldZones ?? null,
    sessionCount: coffee.sessionCount,
    recipes: topTwoRecipes(coffeeSessions),
    cachedAt: Date.now(),
  };
}

/** Every coffee's record, from the library and the full diary. */
export function buildBrewableLibrary(coffees: Coffee[], sessions: Session[]): BrewableCoffee[] {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  return coffees.map((c) =>
    buildBrewableCoffee(
      c,
      (c.sessionIds ?? []).map((id) => byId.get(id)).filter((s): s is Session => Boolean(s)),
    ),
  );
}
