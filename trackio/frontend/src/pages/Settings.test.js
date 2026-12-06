import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount, tick } from "svelte";
import Settings from "./Settings.svelte";
import {
  applyDisplaySettings,
  applyTheme,
  DEFAULT_DISPLAY_SETTINGS,
  getDisplaySettings,
  initTheme,
} from "../lib/theme.js";

let component;
let target;

function resetDomAndStorage() {
  localStorage.clear();
  applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
  applyTheme("default");
  document.getElementById("trackio-roboto-condensed-font")?.remove();
}

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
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

function switchByLabel(label) {
  return target.querySelector(`input[role="switch"][aria-label="${label}"]`);
}

async function toggleSwitch(input) {
  input.click();
  await tick();
}

describe("Settings display toggles", () => {
  it("keeps all four toggles off by default with zero DOM overrides or font stylesheet", async () => {
    initTheme();
    component = mount(Settings, { target });
    await tick();

    const switches = [...target.querySelectorAll('input[role="switch"]')];
    expect(switches).toHaveLength(4);
    expect(switches.every((el) => !el.checked)).toBe(true);

    const root = document.documentElement;
    expect(root.dataset.displayCondensedFont).toBeUndefined();
    expect(root.dataset.displayMinimalBorders).toBeUndefined();
    expect(root.dataset.displayCompactDensity).toBeUndefined();
    expect(root.dataset.displayNeutralPalette).toBeUndefined();
    expect(root.style.getPropertyValue("--font")).toBe("");
    expect(root.style.getPropertyValue("--color-accent")).toBe("");
    expect(document.getElementById("trackio-roboto-condensed-font")).toBeNull();
  });

  it("toggles each display setting independently, persists to localStorage, and resets cleanly", async () => {
    component = mount(Settings, { target });
    await tick();

    const condensed = switchByLabel("Condensed font (Roboto Condensed)");
    const borders = switchByLabel("Minimal borders (flat cards)");
    const density = switchByLabel("Compact density");
    const neutral = switchByLabel("Neutral palette");

    await toggleSwitch(condensed);
    expect(document.documentElement.dataset.displayCondensedFont).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--font")).toContain(
      "Roboto Condensed",
    );
    const fontLink = document.getElementById("trackio-roboto-condensed-font");
    expect(fontLink).not.toBeNull();
    expect(fontLink.getAttribute("href")).toContain("Roboto+Condensed");
    // Other toggles remain off.
    expect(document.documentElement.dataset.displayMinimalBorders).toBeUndefined();
    expect(document.documentElement.dataset.displayCompactDensity).toBeUndefined();
    expect(document.documentElement.dataset.displayNeutralPalette).toBeUndefined();

    await toggleSwitch(borders);
    await toggleSwitch(density);
    await toggleSwitch(neutral);
    expect(document.documentElement.dataset.displayMinimalBorders).toBe("true");
    expect(document.documentElement.dataset.displayCompactDensity).toBe("true");
    expect(document.documentElement.dataset.displayNeutralPalette).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#334155",
    );

    // Persisted across reloads via localStorage + initTheme().
    expect(getDisplaySettings()).toEqual({
      condensedFont: true,
      minimalBorders: true,
      compactDensity: true,
      neutralPalette: true,
    });
    applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
    initTheme();
    expect(document.documentElement.dataset.displayCondensedFont).toBe("true");
    expect(document.documentElement.dataset.displayNeutralPalette).toBe("true");

    // Reset defaults button restores all four toggles to false.
    const resetBtn = target.querySelector(".reset-display-btn");
    expect(resetBtn).not.toBeNull();
    resetBtn.click();
    await tick();

    expect(getDisplaySettings()).toEqual(DEFAULT_DISPLAY_SETTINGS);
    expect(document.documentElement.dataset.displayCondensedFont).toBeUndefined();
    expect(document.documentElement.dataset.displayMinimalBorders).toBeUndefined();
    expect(document.documentElement.dataset.displayCompactDensity).toBeUndefined();
    expect(document.documentElement.dataset.displayNeutralPalette).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--font")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe("");
  });

  it("preserves neutral palette across Light/Dark mode transitions and restores dark accent when disabled", async () => {
    component = mount(Settings, { target });
    await tick();

    const neutral = switchByLabel("Neutral palette");
    await toggleSwitch(neutral);
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#334155",
    );

    // Switching to dark mode keeps neutral dark accent instead of reverting to orange.
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#64748b",
    );

    // Disabling neutral palette while in dark mode restores Trackio's default dark accent.
    await toggleSwitch(neutral);
    expect(document.documentElement.style.getPropertyValue("--color-accent")).toBe(
      "#f97316",
    );
  });
});
