import { tiktokCountryKnown, tiktokCountryOf, tiktokLocationIds } from "./tiktok-geo";

/**
 * Audiences across Meta and TikTok. A saved audience keeps Meta's targeting
 * spec; on TikTok its countries, ages and gender carry over (TikTok targets
 * age groups, so Meta's range becomes the groups it touches). Cities,
 * regions, interests, custom audiences and placements stay on Meta.
 *
 * A TikTok campaign's targeting is stored in TikTok's terms: countries,
 * age groups (empty = everyone 18+), gender and the location ids sent.
 */

export const TIKTOK_AGE_GROUPS = ["AGE_18_24", "AGE_25_34", "AGE_35_44", "AGE_45_54", "AGE_55_100"] as const;
export type TikTokGender = "ALL" | "FEMALE" | "MALE";
export type TikTokTargeting = { countries: string[]; ages: string[]; gender: TikTokGender; locationIds: string[] };

type MetaSpec = {
  age_min?: number;
  age_max?: number;
  genders?: number[];
  geo_locations?: { countries?: string[]; regions?: unknown[]; cities?: unknown[]; zips?: unknown[] };
  excluded_geo_locations?: { countries?: string[]; regions?: unknown[]; cities?: unknown[]; zips?: unknown[] };
  interests?: unknown[];
  custom_audiences?: unknown[];
  excluded_custom_audiences?: unknown[];
  saved_audiences?: unknown[];
  publisher_platforms?: unknown[];
  flexible_spec?: unknown[];
};

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Already in TikTok's terms (a TikTok campaign's stored targeting). */
export function isTikTokTargeting(v: unknown): v is TikTokTargeting {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const t = v as Record<string, unknown>;
  return Array.isArray(t.countries) && Array.isArray(t.ages) && typeof t.gender === "string" && !("geo_locations" in t) && !("age_min" in t);
}

/** Meta's age range → TikTok's age groups it overlaps (all groups = [] = everyone 18+). 65 means 65+. */
export function tiktokAges(ageMin: number | undefined, ageMax: number | undefined): string[] {
  const lo = Math.max(18, ageMin ?? 18);
  const hi = (ageMax ?? 65) >= 65 ? 100 : (ageMax ?? 65);
  const groups = TIKTOK_AGE_GROUPS.filter((g) => {
    const [a, b] = g.replace("AGE_", "").split("_").map(Number);
    return a <= hi && b >= lo;
  });
  return groups.length === TIKTOK_AGE_GROUPS.length ? [] : [...groups];
}

/**
 * A saved audience's targeting on TikTok, and the parts TikTok won't use
 * (in words, for the person to see before anything changes).
 */
export function tiktokFromAudience(targeting: unknown): { targeting: TikTokTargeting; leftOut: string[]; unknownCountries: string[] } {
  if (isTikTokTargeting(targeting)) {
    const t = targeting;
    return { targeting: { ...t, locationIds: t.locationIds?.length ? t.locationIds : tiktokLocationIds(t.countries) }, leftOut: [], unknownCountries: t.countries.filter((c) => !tiktokCountryKnown(c)) };
  }
  const s = (targeting && typeof targeting === "object" ? targeting : {}) as MetaSpec;
  const all = [...new Set(list(s.geo_locations?.countries).filter((c): c is string => typeof c === "string").map((c) => c.toUpperCase()))];
  const countries = all.filter(tiktokCountryKnown);
  const genders = list(s.genders).filter((g): g is number => g === 1 || g === 2);
  const gender: TikTokGender = genders.length === 1 ? (genders[0] === 1 ? "MALE" : "FEMALE") : "ALL";
  const leftOut: string[] = [];
  const geo = s.geo_locations;
  if (list(geo?.cities).length || list(geo?.regions).length || list(geo?.zips).length) leftOut.push("cities and regions (TikTok gets the countries)");
  const ex = s.excluded_geo_locations;
  if (list(ex?.countries).length || list(ex?.cities).length || list(ex?.regions).length || list(ex?.zips).length) leftOut.push("excluded places");
  if (list(s.interests).length || list(s.flexible_spec).length) leftOut.push("interests");
  if (list(s.custom_audiences).length || list(s.excluded_custom_audiences).length || list(s.saved_audiences).length) leftOut.push("custom and lookalike audiences");
  if (list(s.publisher_platforms).length) leftOut.push("placements");
  return {
    targeting: { countries, ages: tiktokAges(s.age_min, s.age_max), gender, locationIds: tiktokLocationIds(countries) },
    leftOut,
    unknownCountries: all.filter((c) => !tiktokCountryKnown(c)),
  };
}

/** An ad group's targeting as TikTok returns it (/adgroup/get/), in our terms. Null: nothing to read. */
export function tiktokTargetingOfAdGroup(g: { location_ids?: unknown; age_groups?: unknown; gender?: unknown }): TikTokTargeting | null {
  const locationIds = list(g.location_ids).map((x) => String(x)).filter(Boolean);
  if (!locationIds.length) return null;
  const ages = list(g.age_groups).filter((a): a is string => typeof a === "string" && (TIKTOK_AGE_GROUPS as readonly string[]).includes(a));
  const gender: TikTokGender = g.gender === "GENDER_FEMALE" ? "FEMALE" : g.gender === "GENDER_MALE" ? "MALE" : "ALL";
  return {
    countries: locationIds.map(tiktokCountryOf).filter((c): c is string => Boolean(c)),
    ages: ages.length === TIKTOK_AGE_GROUPS.length ? [] : ages,
    gender,
    locationIds,
  };
}

/** What /adgroup/update/ takes for this targeting. "Everyone 18+" is sent as every adult group. */
export const tiktokTargetingBody = (t: TikTokTargeting) => ({
  location_ids: t.locationIds,
  age_groups: t.ages.length ? t.ages : [...TIKTOK_AGE_GROUPS],
  gender: t.gender === "FEMALE" ? "GENDER_FEMALE" : t.gender === "MALE" ? "GENDER_MALE" : "GENDER_UNLIMITED",
});

/** One line for previews: "Pakistan, United States · 25–44 · women". */
export function tiktokTargetingLine(t: TikTokTargeting, countryName: (code: string) => string = (c) => c): string {
  const ages = t.ages.length
    ? t.ages
        .map((a) => a.replace("AGE_", "").replace("_100", "+").replace("_", "–"))
        .join(", ")
    : "18+";
  const where = t.countries.length ? t.countries.map(countryName).join(", ") : `${t.locationIds.length} location${t.locationIds.length === 1 ? "" : "s"}`;
  return `${where} · ${ages} · ${t.gender === "ALL" ? "all genders" : t.gender === "FEMALE" ? "women" : "men"}`;
}
