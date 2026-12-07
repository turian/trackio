import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  DEFAULT_DISPLAY_SETTINGS,
  DISPLAY_SETTING_OPTIONS,
  normalizeDisplaySettings,
} from "./theme.js";

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(LIB_DIR, "..");

function collectSvelteFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectSvelteFiles(full));
    else if (entry.name.endsWith(".svelte")) results.push(full);
  }
  return results;
}

describe("display settings normalization", () => {
  test("defaults all six display toggles to false", () => {
    expect(DEFAULT_DISPLAY_SETTINGS).toEqual({
      condensedFont: false,
      minimalBorders: false,
      compactDensity: false,
      neutralPalette: false,
      hideLogo: false,
      monotoneLoading: false,
    });
    expect(normalizeDisplaySettings(null)).toEqual(DEFAULT_DISPLAY_SETTINGS);
    expect(normalizeDisplaySettings(undefined)).toEqual(DEFAULT_DISPLAY_SETTINGS);
    expect(normalizeDisplaySettings({})).toEqual(DEFAULT_DISPLAY_SETTINGS);
  });

  test("coerces known boolean flags and strips unknown keys", () => {
    expect(
      normalizeDisplaySettings({
        condensedFont: true,
        minimalBorders: 0,
        compactDensity: 1,
        neutralPalette: false,
        hideLogo: "yes",
        monotoneLoading: 1,
        extra: true,
      }),
    ).toEqual({
      condensedFont: true,
      minimalBorders: false,
      compactDensity: true,
      neutralPalette: false,
      hideLogo: true,
      monotoneLoading: true,
    });
  });

  test("exposes metadata for every default display setting", () => {
    expect(DISPLAY_SETTING_OPTIONS.map((o) => o.key)).toEqual(
      Object.keys(DEFAULT_DISPLAY_SETTINGS),
    );
  });
});

describe("display settings assets and selectors", () => {
  test("every class selector in display-settings.css exists in a Svelte component", () => {
    const css = fs.readFileSync(path.join(LIB_DIR, "display-settings.css"), "utf8");
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const classNames = new Set();
    for (const match of stripped.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)) {
      classNames.add(match[1]);
    }
    expect(classNames.size).toBeGreaterThan(0);

    const allSvelteSource = collectSvelteFiles(SRC_DIR)
      .map((file) => fs.readFileSync(file, "utf8"))
      .join("\n");

    for (const className of classNames) {
      expect(allSvelteSource).toContain(`.${className}`);
    }
  });

  test("condensed font is self-hosted with no third-party font URLs", () => {
    const themeSrc = fs.readFileSync(path.join(LIB_DIR, "theme.js"), "utf8");
    const fontCss = fs.readFileSync(path.join(LIB_DIR, "condensed-font.css"), "utf8");
    expect(themeSrc).not.toMatch(/https?:\/\/fonts\./);
    expect(fontCss).not.toMatch(/https?:\/\//);
    expect(fontCss).toContain("@fontsource/roboto-condensed/files/roboto-condensed-latin-400-normal.woff2");
  });
});
