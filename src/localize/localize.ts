/**
 * Card UI translations (issue #7).
 *
 * Home Assistant's translation pipeline only covers HA itself and
 * integrations, so - like most custom cards - this card bundles its own
 * per-language JSON files and picks one from the user's HA profile
 * language (`hass.locale.language`). Missing languages/keys fall back to
 * English. Weekday and date names are not translated here: they come from
 * the browser's Intl formatters in the profile language, which covers
 * every language for free.
 *
 * To add a language: copy languages/en.json to languages/<code>.json,
 * translate the values (keep the {placeholders}), and register it below.
 * localize.test.ts checks every file has exactly en.json's keys.
 */
import en from "./languages/en.json";
import fr from "./languages/fr.json";
import pl from "./languages/pl.json";
import { Weekday } from "../types";

export type TranslationKey = keyof typeof en;
type Strings = Record<string, string>;

export const LANGUAGES: Record<string, Strings> = { en, fr, pl };

interface HasLocale {
  locale?: { language?: string };
  language?: string;
}

/** The profile language as HA reports it ("fr", "pt-BR", ...), or undefined. */
export function profileLanguage(hass: HasLocale | undefined): string | undefined {
  return hass?.locale?.language ?? hass?.language;
}

/** Which bundled translation to use: exact match, then base language
 * ("pt-BR" -> "pt"), then English. */
export function resolveLanguage(language: string | undefined): string {
  if (!language) return "en";
  const lower = language.toLowerCase().replace("_", "-");
  if (LANGUAGES[lower]) return lower;
  const base = lower.split("-")[0];
  return LANGUAGES[base] ? base : "en";
}

function lookup(language: string, key: string): string {
  return LANGUAGES[language]?.[key] ?? (en as Strings)[key] ?? key;
}

function fill(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

export function localize(
  hass: HasLocale | undefined,
  key: TranslationKey,
  vars?: Record<string, string | number>
): string {
  return fill(lookup(resolveLanguage(profileLanguage(hass)), key), vars);
}

/**
 * Plural-aware lookup: `${base}.${category}` where category is the
 * language's CLDR plural category for `count` (Intl.PluralRules) - "one",
 * "few", "many", "other"... Polish needs one/few/many, English one/other.
 * Falls back to `${base}.other`, then English.
 */
export function localizePlural(
  hass: HasLocale | undefined,
  base: string,
  count: number,
  vars: Record<string, string | number> = {}
): string {
  const language = resolveLanguage(profileLanguage(hass));
  const category = new Intl.PluralRules(language).select(count);
  const strings = LANGUAGES[language] ?? {};
  const text =
    strings[`${base}.${category}`] ??
    strings[`${base}.other`] ??
    (en as Strings)[`${base}.${new Intl.PluralRules("en").select(count)}`] ??
    (en as Strings)[`${base}.other`] ??
    base;
  return fill(text, { count, ...vars });
}

// 2024-01-01 was a Monday; a UTC-anchored date per weekday, only ever
// formatted (never compared), to get localized weekday names from Intl.
const WEEKDAY_INDEX: Record<Weekday, number> = {
  monday: 0,
  tuesday: 1,
  wednesday: 2,
  thursday: 3,
  friday: 4,
  saturday: 5,
  sunday: 6,
};

function intlLanguage(hass: HasLocale | undefined): string | undefined {
  const language = profileLanguage(hass);
  try {
    return language ? Intl.DateTimeFormat.supportedLocalesOf([language])[0] ?? "en" : "en";
  } catch {
    return "en";
  }
}

/** Weekday name in the profile language: "Mon"/"lun."/"pon." (short) or
 * "Monday"/"Lundi"/"Poniedziałek" (long, first letter capitalized since
 * it's used as a label). */
export function weekdayName(hass: HasLocale | undefined, day: Weekday, style: "short" | "long"): string {
  const date = new Date(Date.UTC(2024, 0, 1 + WEEKDAY_INDEX[day]));
  const language = intlLanguage(hass);
  const name = new Intl.DateTimeFormat(language, { weekday: style, timeZone: "UTC" }).format(date);
  return name.charAt(0).toLocaleUpperCase(language) + name.slice(1);
}

/** The compact two-letter day-pill label ("Mo", "Lu", "Pn"), from the
 * translation file since Intl has no two-letter weekday style. */
export function dayPill(hass: HasLocale | undefined, day: Weekday): string {
  return localize(hass, `days.pill.${day}` as TranslationKey);
}

/** BCP 47 tag for Intl date formatting in the profile language. */
export function dateLanguage(hass: HasLocale | undefined): string | undefined {
  return intlLanguage(hass);
}
