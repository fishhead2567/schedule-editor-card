import { describe, expect, it } from "vitest";
import { dayPill, LANGUAGES, localize, localizePlural, resolveLanguage, weekdayName } from "./localize";

const PLURAL_SUFFIX = /\.(zero|one|two|few|many|other)$/;
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

/** Keys with plural variants collapse to "<base>.#", since each language
 * has its own set of CLDR plural categories (Polish one/few/many/other,
 * English one/other). */
function keyShape(strings: Record<string, string>): Set<string> {
  return new Set(Object.keys(strings).map((k) => k.replace(PLURAL_SUFFIX, ".#")));
}

describe("translation files", () => {
  const en = LANGUAGES.en;
  for (const [code, strings] of Object.entries(LANGUAGES)) {
    if (code === "en") continue;
    it(`${code} has exactly en's keys`, () => {
      expect([...keyShape(strings)].sort()).toEqual([...keyShape(en)].sort());
    });
    it(`${code} plural keys include .other`, () => {
      const bases = new Set(Object.keys(strings).filter((k) => PLURAL_SUFFIX.test(k)).map((k) => k.replace(PLURAL_SUFFIX, "")));
      for (const base of bases) expect(strings[`${base}.other`], `${code} ${base}.other`).toBeTruthy();
    });
    it(`${code} keeps en's {placeholders}`, () => {
      for (const [key, text] of Object.entries(strings)) {
        const enKey = en[key] !== undefined ? key : `${key.replace(PLURAL_SUFFIX, "")}.other`;
        expect(placeholders(text), `${code} ${key}`).toEqual(placeholders(en[enKey]));
      }
    });
    it(`${code} has no empty strings`, () => {
      for (const [key, text] of Object.entries(strings)) expect(text.trim(), `${code} ${key}`).not.toBe("");
    });
  }
});

const hassIn = (language: string) => ({ locale: { language } });

describe("resolveLanguage", () => {
  it("matches exact, then base language, then English", () => {
    expect(resolveLanguage("fr")).toBe("fr");
    expect(resolveLanguage("fr-CA")).toBe("fr");
    expect(resolveLanguage("pl_PL")).toBe("pl");
    expect(resolveLanguage("de")).toBe("en");
    expect(resolveLanguage(undefined)).toBe("en");
  });
});

describe("localize", () => {
  it("translates and fills placeholders", () => {
    expect(localize(hassIn("fr"), "editor.add_block")).toBe("+ Ajouter un créneau");
    expect(localize(hassIn("en"), "editor.confirm_delete", { name: "Lamp" })).toBe('Delete "Lamp"? This cannot be undone.');
    expect(localize(hassIn("pl"), "timeline.now_at", { time: "11:30" })).toBe("Teraz, 11:30");
  });
  it("falls back to English for an untranslated language", () => {
    expect(localize(hassIn("de"), "editor.add_block")).toBe("+ Add block");
    expect(localize(undefined, "editor.add_block")).toBe("+ Add block");
  });
});

describe("localizePlural", () => {
  it("uses each language's plural categories", () => {
    expect(localizePlural(hassIn("en"), "editor.controls_count", 1)).toBe("Controls 1 target");
    expect(localizePlural(hassIn("en"), "editor.controls_count", 3)).toBe("Controls 3 targets");
    expect(localizePlural(hassIn("fr"), "editor.controls_count", 1)).toBe("Contrôle 1 cible");
    expect(localizePlural(hassIn("fr"), "editor.controls_count", 2)).toBe("Contrôle 2 cibles");
    expect(localizePlural(hassIn("pl"), "editor.controls_count", 1)).toBe("Steruje 1 celem");
    expect(localizePlural(hassIn("pl"), "editor.controls_count", 3)).toBe("Steruje 3 celami");
    expect(localizePlural(hassIn("pl"), "editor.controls_count", 5)).toBe("Steruje 5 celami");
  });
});

describe("weekday names", () => {
  it("come from Intl in the profile language", () => {
    expect(weekdayName(hassIn("en"), "monday", "long")).toBe("Monday");
    expect(weekdayName(hassIn("fr"), "monday", "long")).toBe("Lundi");
    expect(weekdayName(hassIn("pl"), "sunday", "long")).toBe("Niedziela");
    expect(weekdayName(hassIn("en"), "wednesday", "short")).toBe("Wed");
  });
  it("work for languages without a translation file", () => {
    expect(weekdayName(hassIn("de"), "monday", "long")).toBe("Montag");
  });
  it("two-letter pills come from the translation file", () => {
    expect(dayPill(hassIn("en"), "thursday")).toBe("Th");
    expect(dayPill(hassIn("fr"), "thursday")).toBe("Je");
    expect(dayPill(hassIn("pl"), "wednesday")).toBe("Śr");
  });
});
