import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount, tick } from "svelte";
import Settings from "./Settings.svelte";
import {
  applyDisplaySettings,
  applyTheme,
  DEFAULT_DISPLAY_SETTINGS,
  getDisplaySettings,
  initTheme,
  setDisplaySettings,
  setThemePreference,
  updateDisplaySetting,
} from "../lib/theme.js";

let component;
let target;
let mediaQueryListeners;
let mockMediaQuery;

function createSharedMediaQuery(matches = false) {
  mediaQueryListeners = new Set();
  mockMediaQuery = {
    matches,
    addEventListener: vi.fn((event, fn) => {
      if (event === "change") mediaQueryListeners.add(fn);
    }),
    removeEventListener: vi.fn((event, fn) => {
      if (event === "change") mediaQueryListeners.delete(fn);
    }),
  };
  return mockMediaQuery;
}

function resetDomAndStorage() {
  window.history.replaceState({}, "", "/");
  setThemePreference("light");
  localStorage.clear();
  applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
  applyTheme("default");
}

beforeEach(() => {
  createSharedMediaQuery(false);
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => mockMediaQuery),
  );
  resetDomAndStorage();
  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
  resetDomAndStorage();
  vi.unstubAllGlobals();
});

function switchByLabel(labelText) {
  const rows = [...target.querySelectorAll(".display-toggle-row")];
  const row = rows.find(
    (el) => el.querySelector(".display-toggle-label")?.textContent === labelText,
  );
  return row ? row.querySelector('input[role="switch"]') : null;
}

async function toggleSwitch(input) {
  input.click();
  await tick();
}

describe("Settings display toggles", () => {
  it("keeps all six toggles off by default with zero DOM overrides or external links", async () => {
    initTheme();
    component = mount(Settings, { target });
    await tick();

    const switches = [...target.querySelectorAll('input[role="switch"]')];
    expect(switches).toHaveLength(6);
    expect(switches.every((el) => !el.checked)).toBe(true);
    for (const sw of switches) {
      const descId = sw.getAttribute("aria-describedby");
      expect(descId).toBeTruthy();
      expect(target.querySelector(`#${descId}`)).not.toBeNull();
    }

    const resetBtn = target.querySelector(".reset-display-btn");
    expect(resetBtn).not.toBeNull();
    expect(resetBtn.disabled).toBe(true);

    const root = document.documentElement;
    const displayDatasetKeys = Object.keys(root.dataset).filter((k) =>
      k.startsWith("display"),
    );
    expect(displayDatasetKeys).toEqual([]);
    expect(root.getAttribute("style") ?? "").toBe("");
    expect(document.querySelectorAll('link[href*="fonts.googleapis.com"]')).toHaveLength(0);
  });

  it("toggles each display setting independently, persists to localStorage, and resets cleanly", async () => {
    component = mount(Settings, { target });
    await tick();

    const condensed = switchByLabel("Condensed font (Roboto Condensed)");
    const borders = switchByLabel("Minimal borders (flat cards)");
    const density = switchByLabel("Compact density");
    const neutral = switchByLabel("Neutral palette");
    const hideLogo = switchByLabel("Hide logo");
    const monotoneLoading = switchByLabel("Monotone loading indicator");

    await toggleSwitch(condensed);
    expect(document.documentElement.dataset.displayCondensedFont).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--font")).toContain(
      "Roboto Condensed",
    );
    expect(document.querySelectorAll('link[href*="fonts.googleapis.com"]')).toHaveLength(0);
    // Other toggles remain off.
    expect(document.documentElement.dataset.displayMinimalBorders).toBeUndefined();
    expect(document.documentElement.dataset.displayCompactDensity).toBeUndefined();
    expect(document.documentElement.dataset.displayNeutralPalette).toBeUndefined();
    expect(document.documentElement.dataset.displayHideLogo).toBeUndefined();
    expect(document.documentElement.dataset.displayMonotoneLoading).toBeUndefined();

    await toggleSwitch(borders);
    await toggleSwitch(density);
    await toggleSwitch(neutral);
    await toggleSwitch(hideLogo);
    await toggleSwitch(monotoneLoading);
    expect(document.documentElement.dataset.displayMinimalBorders).toBe("true");
    expect(document.documentElement.dataset.displayCompactDensity).toBe("true");
    expect(document.documentElement.dataset.displayNeutralPalette).toBe("true");
    expect(document.documentElement.dataset.displayHideLogo).toBe("true");
    expect(document.documentElement.dataset.displayMonotoneLoading).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#334155",
    );

    // Persisted across reloads via localStorage + initTheme().
    expect(getDisplaySettings()).toEqual({
      condensedFont: true,
      minimalBorders: true,
      compactDensity: true,
      neutralPalette: true,
      hideLogo: true,
      monotoneLoading: true,
    });
    applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
    initTheme();
    expect(document.documentElement.dataset.displayCondensedFont).toBe("true");
    expect(document.documentElement.dataset.displayNeutralPalette).toBe("true");
    expect(document.documentElement.dataset.displayHideLogo).toBe("true");
    expect(document.documentElement.dataset.displayMonotoneLoading).toBe("true");

    // Reset defaults button restores all six toggles to false and becomes disabled.
    const resetBtn = target.querySelector(".reset-display-btn");
    expect(resetBtn).not.toBeNull();
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    await tick();

    expect(resetBtn.disabled).toBe(true);
    expect(getDisplaySettings()).toEqual(DEFAULT_DISPLAY_SETTINGS);
    expect(document.documentElement.dataset.displayCondensedFont).toBeUndefined();
    expect(document.documentElement.dataset.displayMinimalBorders).toBeUndefined();
    expect(document.documentElement.dataset.displayCompactDensity).toBeUndefined();
    expect(document.documentElement.dataset.displayNeutralPalette).toBeUndefined();
    expect(document.documentElement.dataset.displayHideLogo).toBeUndefined();
    expect(document.documentElement.dataset.displayMonotoneLoading).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--font")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe("");
  });

  it("preserves neutral palette across Light/Dark, URL __theme, and system theme transitions", async () => {
    component = mount(Settings, { target });
    await tick();

    const neutral = switchByLabel("Neutral palette");
    await toggleSwitch(neutral);
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#334155",
    );

    // Switching to dark mode uses the high-contrast dark neutral accent (#94a3b8).
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#94a3b8",
    );

    // URL ?__theme=dark combined with persisted Neutral via initTheme().
    applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
    applyTheme("default");
    window.history.replaceState({}, "", "/?__theme=dark");
    initTheme();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#94a3b8",
    );

    // System theme listener updates Neutral palette across system light/dark changes.
    window.history.replaceState({}, "", "/");
    mockMediaQuery.matches = false;
    setThemePreference("system");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#334155",
    );
    mockMediaQuery.matches = true;
    for (const listener of mediaQueryListeners) listener();
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#94a3b8",
    );

    // Disabling neutral palette while in dark mode restores Trackio's default dark accent.
    await toggleSwitch(neutral);
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#f97316",
    );
  });

  it("handles corrupt storage, unknown keys, and storage write failures gracefully", () => {
    localStorage.setItem("trackio_display_settings", "{not valid json");
    expect(getDisplaySettings()).toEqual(DEFAULT_DISPLAY_SETTINGS);

    const before = setDisplaySettings({ compactDensity: true });
    expect(updateDisplaySetting("nonExistentKey", true)).toEqual(before);

    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });
    try {
      const updated = updateDisplaySetting("minimalBorders", true);
      expect(updated).toEqual({
        condensedFont: false,
        minimalBorders: true,
        compactDensity: true,
        neutralPalette: false,
        hideLogo: false,
        monotoneLoading: false,
      });
      // Subsequent toggle preserves the in-memory minimalBorders state despite failed setItem.
      const next = updateDisplaySetting("neutralPalette", true);
      expect(next.minimalBorders).toBe(true);
      expect(next.neutralPalette).toBe(true);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
