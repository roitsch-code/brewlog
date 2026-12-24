/**
 * The numbers on /taste, over the WHOLE diary. Runs on the server
 * (/api/taste-stats): the page used to download every session to count them,
 * which first froze at 300 and would then have slowed down with every brew.
 */
import type { Session } from "@/lib/types/session";
import { SCA_CATEGORIES, flavorCategory } from "@/lib/constants/scaFlavorWheel";

/** YYYY-MM-DD on his clock — the server runs in UTC. */
const MONTH = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
});

export interface TasteStats {
  radarData: { label: string; value: number }[];
  topFlavors: { name: string; count: number }[];
  bodyDist: Record<string, number>;
  acidityDist: Record<string, number>;
  topOrigins: { name: string; avg: number; count: number }[];
  topProcesses: { name: string; avg: number; count: number }[];
  topMethods: { name: string; avg: number; count: number }[];
  avgRating: number;
  ratingTrend: { label: string; avg: number }[];
  totalSessions: number;
}

export function computeTasteStats(sessions: Session[]): TasteStats {
  const rated = sessions.filter(s => s.result?.rating);
  const totalSessions = rated.length;

  const categoryCount: Record<string, number> = {};
  const flavorCount: Record<string, number> = {};

  rated.forEach(s => {
    const notes = s.result?.flavorNotes || [];
    notes.forEach(note => {
      flavorCount[note] = (flavorCount[note] || 0) + 1;
      const cat = flavorCategory(note);
      if (cat) categoryCount[cat] = (categoryCount[cat] || 0) + 1;
    });
  });

  const maxCat = Math.max(1, ...Object.values(categoryCount));
  const radarData = SCA_CATEGORIES.map(cat => ({
    label: cat,
    value: Math.round(((categoryCount[cat] || 0) / maxCat) * 100),
  }));

  const topFlavors = Object.entries(flavorCount)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => ({ name, count }));

  const bodyDist: Record<string, number> = {};
  const acidityDist: Record<string, number> = {};
  rated.forEach(s => {
    if (s.result?.body) bodyDist[s.result.body] = (bodyDist[s.result.body] || 0) + 1;
    if (s.result?.acidity) acidityDist[s.result.acidity] = (acidityDist[s.result.acidity] || 0) + 1;
  });

  const originData: Record<string, { sum: number; count: number }> = {};
  const processData: Record<string, { sum: number; count: number }> = {};
  const methodData: Record<string, { sum: number; count: number }> = {};

  rated.forEach(s => {
    const r = s.result!.rating;
    if (s.coffee?.origin) {
      const k = s.coffee.origin;
      originData[k] = originData[k] || { sum: 0, count: 0 };
      originData[k].sum += r; originData[k].count += 1;
    }
    if (s.coffee?.process) {
      const k = s.coffee.process;
      processData[k] = processData[k] || { sum: 0, count: 0 };
      processData[k].sum += r; processData[k].count += 1;
    }
    const method = s.brew?.methodUsed || s.recommendation?.primaryMethod;
    if (method) {
      methodData[method] = methodData[method] || { sum: 0, count: 0 };
      methodData[method].sum += r; methodData[method].count += 1;
    }
  });

  const toRanked = (d: Record<string, { sum: number; count: number }>) =>
    Object.entries(d)
      .filter(([, v]) => v.count >= 1)
      .map(([name, v]) => ({ name, avg: Math.round((v.sum / v.count) * 10) / 10, count: v.count }))
      .sort((a, b) => b.avg - a.avg)
      .slice(0, 4);

  const topOrigins = toRanked(originData);
  const topProcesses = toRanked(processData);
  const topMethods = toRanked(methodData);

  const avgRating = totalSessions > 0
    ? Math.round((rated.reduce((sum, s) => sum + (s.result?.rating || 0), 0) / totalSessions) * 10) / 10
    : 0;

  const byMonth: Record<string, { sum: number; count: number }> = {};
  rated.forEach(s => {
    const key = MONTH.format(new Date(s.createdAt)).slice(0, 7);
    byMonth[key] = byMonth[key] || { sum: 0, count: 0 };
    byMonth[key].sum += s.result!.rating;
    byMonth[key].count += 1;
  });
  const ratingTrend = Object.entries(byMonth)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-6)
    .map(([key, v]) => ({
      label: new Date(key + "-01").toLocaleDateString("en", { month: "short", year: "2-digit", timeZone: "UTC" }),
      avg: Math.round((v.sum / v.count) * 10) / 10,
    }));

  return { radarData, topFlavors, bodyDist, acidityDist, topOrigins, topProcesses, topMethods, avgRating, ratingTrend, totalSessions };
}
