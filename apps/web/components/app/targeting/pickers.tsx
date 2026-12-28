"use client";

/**
 * Shared Meta-targeting picker components.
 *
 * Extracted from the publish wizard (PublishToMetaModal) so the Audiences
 * builder and the wizard use ONE implementation — same look, same Meta search
 * endpoints, same selection shapes. All pickers are props-driven
 * (`values` / `onChange`) and self-contained.
 */

import { useEffect, useState } from "react";
import clsx from "clsx";
import { Search, Loader2, Sparkles, X } from "lucide-react";
import { useApi } from "@/hooks/useApi";
import { useApiClient } from "@/lib/api";
import type {
  MetaCustomAudience,
  MetaSavedAudience,
  MetaTargetingSuggestion,
  MetaGeoLocation,
} from "@/lib/api";

/** `countryCode` lets the wizard spot a city inside a selected country
 *  (Meta refuses overlapping locations). */
export type SelectedCity = { key: string; name: string; countryCode?: string };
/** `audienceSize` is Meta's reach estimate for the interest, captured at
 *  selection time so callers can show an approximate audience size without a
 *  second lookup. Optional — older callers (e.g. the publish wizard) ignore it. */
export type SelectedInterest = { id: string; name: string; audienceSize?: number | null };
export type SelectedAudience = { id: string; name: string; isLookalike?: boolean };

/** Format a large count compactly (1.2M, 14.0K). */
export function formatBig(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export const COMMON_COUNTRIES = [
  { code: "US", name: "United States" },
  { code: "GB", name: "United Kingdom" },
  { code: "CA", name: "Canada" },
  { code: "AU", name: "Australia" },
  { code: "DE", name: "Germany" },
  { code: "FR", name: "France" },
  { code: "PK", name: "Pakistan" },
  { code: "IN", name: "India" },
  { code: "BR", name: "Brazil" },
  { code: "MX", name: "Mexico" },
  { code: "JP", name: "Japan" },
  { code: "AE", name: "UAE" },
];

export function ChipList<T extends { id?: string; key?: string; name?: string }>({
  items,
  onRemove,
}: {
  items: T[];
  onRemove: (item: T) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5">
      {items.map((item) => (
        <span
          key={item.id ?? item.key}
          className="inline-flex items-center gap-1 rounded-full bg-brand-soft px-2 py-1 text-[11px] font-semibold text-brand"
        >
          {item.name}
          <button
            type="button"
            onClick={() => onRemove(item)}
            className="rounded-full hover:bg-brand-soft"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

/** Every country (ISO 3166 alpha-2) both Meta and TikTok can target. */
const ALL_COUNTRY_CODES =
  "AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WF WS XK YE YT ZA ZM ZW".split(" ");

let regionNames: Intl.DisplayNames | null | undefined;
/** "Pakistan" for "PK" (the short list's own names first, then the browser's). */
export function countryName(code: string): string {
  const common = COMMON_COUNTRIES.find((c) => c.code === code)?.name;
  if (common) return common;
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(["en"], { type: "region" });
    } catch {
      regionNames = null;
    }
  }
  if (code === "XK") return "Kosovo";
  return regionNames?.of(code) ?? code;
}

export function CountryPicker({
  values,
  onChange,
  hint = "Click to add or remove, or search for any country.",
}: {
  values: string[];
  onChange: (v: string[]) => void;
  /** The line under the list (what an empty pick means where it's used). */
  hint?: string;
}) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const matches = needle
    ? ALL_COUNTRY_CODES.map((code) => ({ code, name: countryName(code) }))
        .filter((c) => !values.includes(c.code) && (c.code.toLowerCase() === needle || c.name.toLowerCase().includes(needle)))
        .sort((a, b) => Number(b.name.toLowerCase().startsWith(needle)) - Number(a.name.toLowerCase().startsWith(needle)) || a.name.localeCompare(b.name))
        .slice(0, 8)
    : [];
  const add = (code: string) => {
    if (!values.includes(code)) onChange([...values, code]);
    setQ("");
  };
  const chip = "rounded-full border px-2.5 py-1 text-[11px] font-semibold transition";
  return (
    <div>
      <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
        Countries
      </label>
      <div className="flex flex-wrap gap-1.5">
        {/* Countries outside the short list stay visible and removable. */}
        {values
          .filter((v) => !COMMON_COUNTRIES.some((c) => c.code === v))
          .map((code) => (
            <button
              key={code}
              type="button"
              onClick={() => onChange(values.filter((v) => v !== code))}
              aria-label={`Remove ${countryName(code)}`}
              className={clsx(chip, "border-brand bg-brand text-white")}
            >
              {code} — {countryName(code)} ✕
            </button>
          ))}
        {COMMON_COUNTRIES.map((c) => {
          const selected = values.includes(c.code);
          return (
            <button
              key={c.code}
              type="button"
              aria-pressed={selected}
              onClick={() =>
                onChange(
                  selected
                    ? values.filter((v) => v !== c.code)
                    : [...values, c.code]
                )
              }
              className={clsx(
                chip,
                selected
                  ? "border-brand bg-brand text-white"
                  : "border-line-2 bg-surface text-ink-2 hover:border-line-2"
              )}
            >
              {c.code} — {c.name}
            </button>
          );
        })}
      </div>
      <div className="relative mt-2 max-w-[320px]">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-3" aria-hidden="true" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && matches[0]) {
              e.preventDefault();
              add(matches[0].code);
            }
          }}
          placeholder="Search all countries"
          aria-label="Search all countries"
          className="h-9 w-full rounded-ctl border border-line-2 bg-surface pl-8 pr-3 text-sm text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft"
        />
      </div>
      {needle && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {matches.length ? (
            matches.map((c) => (
              <button key={c.code} type="button" onClick={() => add(c.code)} className={clsx(chip, "border-line-2 bg-surface text-ink hover:border-brand hover:text-brand")}>
                + {c.name}
              </button>
            ))
          ) : (
            <span className="text-xs text-ink-2">No country matches “{q.trim()}”.</span>
          )}
        </div>
      )}
      <p className="mt-1 text-[10px] text-ink-3">
        {hint}
      </p>
    </div>
  );
}

export function CityPicker({
  label,
  values,
  onChange,
}: {
  label: string;
  values: SelectedCity[];
  onChange: (v: SelectedCity[]) => void;
}) {
  const api = useApiClient();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<MetaGeoLocation[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!q.trim()) {
      setResults([]);
      return;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await api.searchMetaLocations(q, ["city"]);
        setResults(res);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [q, api]);

  return (
    <div>
      <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
        {label}
      </label>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
        <input
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Type a city name…"
          className="h-9 w-full rounded-lg border border-line-2 pl-8 pr-3 text-sm transition focus:border-brand focus:outline-none"
        />
        {searching && (
          <Loader2 className="absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-ink-3" />
        )}
        {results.length > 0 && (
          <div className="absolute z-10 mt-1 max-h-56 w-full overflow-y-auto rounded-lg border border-line-2 bg-surface shadow-lg">
            {results.map((r) => (
              <button
                key={r.key}
                type="button"
                onClick={() => {
                  if (!values.find((v) => v.key === r.key)) {
                    onChange([...values, { key: r.key, name: r.name, ...(r.countryCode ? { countryCode: r.countryCode } : {}) }]);
                  }
                  setQ("");
                  setResults([]);
                }}
                className="block w-full px-3 py-2 text-left text-sm hover:bg-surface-2"
              >
                <div className="font-medium text-ink">{r.name}</div>
                <div className="text-[10px] text-ink-2">
                  {r.region ? `${r.region}, ` : ""}
                  {r.countryName}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
      <ChipList
        items={values}
        onRemove={(item) => onChange(values.filter((v) => v.key !== item.key))}
      />
    </div>
  );
}

export function InterestPicker({
  values,
  onChange,
}: {
  values: SelectedInterest[];
  onChange: (v: SelectedInterest[]) => void;
}) {
  const api = useApiClient();
  const [q, setQ] = useState("");
  const [results, setResults] = useState<MetaTargetingSuggestion[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!q.trim()) {
      setResults([]);
      return;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await api.searchMetaInterests(q);
        setResults(res);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [q, api]);

  return (
    <div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-3" />
        <input
          type="text"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search interests (e.g. fitness, cooking, photography)…"
          className="h-9 w-full rounded-lg border border-line-2 pl-8 pr-3 text-sm transition focus:border-brand focus:outline-none"
        />
        {searching && (
          <Loader2 className="absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-ink-3" />
        )}
        {results.length > 0 && (
          <div className="absolute z-10 mt-1 max-h-56 w-full overflow-y-auto rounded-lg border border-line-2 bg-surface shadow-lg">
            {results.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => {
                  if (!values.find((v) => v.id === r.id)) {
                    onChange([
                      ...values,
                      { id: r.id, name: r.name, audienceSize: r.audienceSize },
                    ]);
                  }
                  setQ("");
                  setResults([]);
                }}
                className="block w-full px-3 py-2 text-left text-sm hover:bg-surface-2"
              >
                <div className="font-medium text-ink">{r.name}</div>
                {r.audienceSize && (
                  <div className="text-[10px] text-ink-2">
                    ~{formatBig(r.audienceSize)} people
                  </div>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
      <ChipList
        items={values}
        onRemove={(item) => onChange(values.filter((v) => v.id !== item.id))}
      />
    </div>
  );
}

export function CustomAudiencePicker({
  label,
  values,
  onChange,
  adAccountId,
}: {
  label: string;
  values: SelectedAudience[];
  onChange: (v: SelectedAudience[]) => void;
  /** The ad account (our id) to list from. Audiences belong to one account. */
  adAccountId?: string | null;
}) {
  const audiencesQ = useApi<MetaCustomAudience[]>(
    (c) => c.getMetaCustomAudiences(adAccountId),
    [adAccountId ?? ""]
  );

  return (
    <div>
      <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-ink-2">
        {label}
      </label>
      {audiencesQ.loading && (
        <div className="text-xs text-ink-2">Loading audiences…</div>
      )}
      {audiencesQ.data && audiencesQ.data.length === 0 && (
        <div className="text-xs text-ink-2">
          No custom audiences in this ad account.
        </div>
      )}
      {audiencesQ.data && audiencesQ.data.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {audiencesQ.data.map((a) => {
            const selected = values.find((v) => v.id === a.id);
            return (
              <button
                key={a.id}
                type="button"
                onClick={() =>
                  onChange(
                    selected
                      ? values.filter((v) => v.id !== a.id)
                      : [
                          ...values,
                          { id: a.id, name: a.name, isLookalike: a.isLookalike },
                        ]
                  )
                }
                className={clsx(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition",
                  selected
                    ? "border-brand bg-brand text-white"
                    : "border-line-2 bg-surface text-ink-2 hover:border-line-2"
                )}
              >
                {a.isLookalike && <Sparkles className="h-2.5 w-2.5" />}
                {a.name}
                {a.approxSize && (
                  <span className="opacity-70">({formatBig(a.approxSize)})</span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SavedAudiencePicker({
  values,
  onChange,
  adAccountId,
}: {
  values: SelectedAudience[];
  onChange: (v: SelectedAudience[]) => void;
  adAccountId?: string | null;
}) {
  const audiencesQ = useApi<MetaSavedAudience[]>(
    (c) => c.getMetaSavedAudiences(adAccountId),
    [adAccountId ?? ""]
  );
  if (audiencesQ.loading)
    return <div className="text-xs text-ink-2">Loading…</div>;
  if (!audiencesQ.data || audiencesQ.data.length === 0)
    return (
      <div className="text-xs text-ink-2">
        No saved audiences in this ad account.
      </div>
    );
  return (
    <div className="flex flex-wrap gap-1.5">
      {audiencesQ.data.map((a) => {
        const selected = values.find((v) => v.id === a.id);
        return (
          <button
            key={a.id}
            type="button"
            onClick={() =>
              onChange(
                selected
                  ? values.filter((v) => v.id !== a.id)
                  : [...values, { id: a.id, name: a.name }]
              )
            }
            className={clsx(
              "rounded-full border px-2.5 py-1 text-[11px] font-semibold transition",
              selected
                ? "border-brand bg-brand text-white"
                : "border-line-2 bg-surface text-ink-2 hover:border-line-2"
            )}
          >
            {a.name}
          </button>
        );
      })}
    </div>
  );
}
