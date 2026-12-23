"use client";

import { useEffect, useState } from "react";
import { Minus, Plus } from "lucide-react";
import Section from "@/components/ui/light/Section";
import Footnote from "@/components/ui/light/Footnote";
import Chip from "@/components/ui/light/Chip";
import {
  FIRST_KIT,
  KIT_GRINDERS,
  KIT_MAX_DAYS,
  PACKABLE_BREWERS,
  activeKit,
  formatKitDate,
  kitDaysLeft,
  kitMethods,
  kitUntilDate,
  type KitGrinder,
  type TravelKit,
} from "@/lib/travel/travelKit";
import type { BrewerRoleKey } from "@/lib/knowledge/brewers";

/**
 * "Brewers with me" on the Context step (2026-12-23): pack the brewers for a
 * trip once instead of typing them into "Anything else" on every brew. Shows
 * one line when closed; the editor opens on tap. The kit is stored on the
 * server (/api/travel-kit) so /recommend, the chat and the greeting read the
 * same one, and it ends by itself after its last day.
 */

/** The Home greeting is cached per time slot; a changed kit makes it stale. */
function dropCachedGreeting() {
  try {
    Object.keys(localStorage)
      .filter((k) => k.startsWith("brewlog.starter."))
      .forEach((k) => localStorage.removeItem(k));
  } catch {
    /* no storage */
  }
}

export default function TravelKitSection({
  onKit,
}: {
  /** The stored kit after load (`changed` false) and after every save. */
  onKit: (kit: TravelKit | null, changed: boolean) => void;
}) {
  const [stored, setStored] = useState<TravelKit | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [brewers, setBrewers] = useState<BrewerRoleKey[]>([]);
  const [grinder, setGrinder] = useState<KitGrinder | undefined>(undefined);
  const [days, setDays] = useState(FIRST_KIT.days);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/travel-kit", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { kit: TravelKit | null } | null) => {
        if (cancelled || !d) return;
        setStored(d.kit);
        setLoaded(true);
        onKit(d.kit, false);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [onKit]);

  // Not loaded (offline, server error): the step works as before, without it.
  if (!loaded) return null;

  const active = activeKit(stored);

  const openEditor = () => {
    setBrewers(stored?.brewers ?? FIRST_KIT.brewers);
    setGrinder(stored ? stored.grinder : FIRST_KIT.grinder);
    setDays(active ? kitDaysLeft(active) : FIRST_KIT.days);
    setError(null);
    setOpen(true);
  };

  const send = async (init: RequestInit) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/travel-kit", init);
      if (!res.ok) throw new Error(String(res.status));
      const { kit } = (await res.json()) as { kit: TravelKit | null };
      setStored(kit);
      setOpen(false);
      dropCachedGreeting();
      onKit(kit, true);
    } catch {
      setError("That didn’t save. Check the connection and tap again.");
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    send({
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brewers, days, ...(grinder ? { grinder } : {}) }),
    });

  const surface = "rounded-3xl bg-light-card-default backdrop-blur-light-card backdrop-saturate-150 p-4";
  const eyebrow = "label-eyebrow mb-2";
  const stepButton =
    "flex h-10 w-10 items-center justify-center rounded-full bg-light-foreground text-light-text-on-dark active:scale-[0.98] disabled:opacity-40";

  if (!open) {
    return (
      <Section
        eyebrow="Brewers with me"
        footnote={
          <Footnote>
            {active ? "Recipes and the chat stay within these. It ends by itself." : "Travelling? Pack what you have with you, once, for as many days as you need."}
          </Footnote>
        }
      >
        <div className={surface} data-testid="travel-kit">
          <p className="text-[15px] font-medium leading-tight text-light-foreground">
            {active ? `Travel kit through ${formatKitDate(active.untilDate)}` : "All brewers"}
          </p>
          {active && (
            <p className="mt-1.5 text-[13px] leading-relaxed text-light-foreground/70">
              {[...kitMethods(active), ...(active.grinder ? [active.grinder] : [])].join(" · ")}
            </p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Chip onClick={openEditor}>{active ? "Change" : "Pack a travel kit"}</Chip>
            {active && <Chip onClick={() => !busy && send({ method: "DELETE" })}>Back home</Chip>}
          </div>
          {error && <p className="mt-3 text-[13px] text-light-foreground">{error}</p>}
        </div>
      </Section>
    );
  }

  return (
    <Section eyebrow="Brewers with me">
      <div className={`${surface} space-y-5`} data-testid="travel-kit">
        <div>
          <p className={eyebrow}>Brewers</p>
          <div className="flex flex-wrap gap-2">
            {PACKABLE_BREWERS.map((b) => (
              <Chip
                key={b.key}
                size="sm"
                selected={brewers.includes(b.key)}
                onClick={() => setBrewers((cur) => (cur.includes(b.key) ? cur.filter((k) => k !== b.key) : [...cur, b.key]))}
              >
                {b.method}
              </Chip>
            ))}
          </div>
        </div>
        <div>
          <p className={eyebrow}>Grinder</p>
          <div className="flex flex-wrap gap-2">
            {KIT_GRINDERS.map((g) => (
              <Chip key={g} size="sm" selected={grinder === g} onClick={() => setGrinder(g)}>
                {g}
              </Chip>
            ))}
            <Chip size="sm" selected={!grinder} onClick={() => setGrinder(undefined)}>
              Both
            </Chip>
          </div>
        </div>
        <div>
          <p className={eyebrow}>Days</p>
          <div className="flex items-center gap-4">
            <button type="button" aria-label="One day less" disabled={days <= 1} onClick={() => setDays((d) => Math.max(1, d - 1))} className={stepButton}>
              <Minus className="h-4 w-4" strokeWidth={1.75} />
            </button>
            <div className="min-w-0 flex-1 text-center">
              <p className="text-[15px] font-medium leading-tight text-light-foreground">{days === 1 ? "Today only" : `${days} days`}</p>
              <p className="mt-1 text-[12px] text-light-muted-foreground">through {formatKitDate(kitUntilDate(days))}</p>
            </div>
            <button type="button" aria-label="One day more" disabled={days >= KIT_MAX_DAYS} onClick={() => setDays((d) => Math.min(KIT_MAX_DAYS, d + 1))} className={stepButton}>
              <Plus className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>
        {error && <p className="text-[13px] text-light-foreground">{error}</p>}
        <div className="flex gap-2">
          <button
            type="button"
            onClick={save}
            disabled={busy || brewers.length === 0}
            className="h-14 flex-1 rounded-full bg-light-foreground text-[15px] font-semibold text-light-text-on-dark active:scale-[0.98] disabled:opacity-40"
          >
            {busy ? "Saving…" : "Use this kit"}
          </button>
          <button type="button" onClick={() => setOpen(false)} disabled={busy} className="h-14 rounded-full px-5 text-[15px] font-medium text-light-foreground active:opacity-70">
            Cancel
          </button>
        </div>
      </div>
    </Section>
  );
}
