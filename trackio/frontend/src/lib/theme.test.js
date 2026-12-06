import { describe, expect, test } from "vitest";
import {
  DEFAULT_DISPLAY_SETTINGS,
  DISPLAY_SETTING_OPTIONS,
  normalizeDisplaySettings,
} from "./theme.js";

describe("display settings normalization", () => {
  test("defaults all four display toggles to false", () => {
    expect(DEFAULT_DISPLAY_SETTINGS).toEqual({
      condensedFont: false,
      minimalBorders: false,
      compactDensity: false,
      neutralPalette: false,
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
        extra: true,
      }),
    ).toEqual({
      condensedFont: true,
      minimalBorders: false,
      compactDensity: true,
      neutralPalette: false,
    });
  });

  test("exposes metadata for every default display setting", () => {
    expect(DISPLAY_SETTING_OPTIONS.map((o) => o.key)).toEqual(
      Object.keys(DEFAULT_DISPLAY_SETTINGS),
    );
  });
});
