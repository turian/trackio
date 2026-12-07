const THEME_KEY = "trackio_theme_preference";
const DISPLAY_SETTINGS_KEY = "trackio_display_settings";
const CONDENSED_FONT =
  '"Roboto Condensed", "Arial Narrow", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

export const DEFAULT_DISPLAY_SETTINGS = Object.freeze({
  condensedFont: false,
  minimalBorders: false,
  compactDensity: false,
  neutralPalette: false,
  hideLogo: false,
  monotoneLoading: false,
});

export const DISPLAY_SETTING_OPTIONS = Object.freeze([
  {
    key: "condensedFont",
    label: "Condensed font (Roboto Condensed)",
    description: "Switch the UI typeface from the system font to Roboto Condensed.",
  },
  {
    key: "minimalBorders",
    label: "Minimal borders (flat cards)",
    description: "Remove redundant nested card and section borders for a flatter layout.",
  },
  {
    key: "compactDensity",
    label: "Compact density",
    description: "Tighten page, grid, card, and table spacing to show more at once.",
  },
  {
    key: "neutralPalette",
    label: "Neutral palette",
    description:
      "Replace orange accents and logo colors with a high-contrast neutral slate palette.",
  },
  {
    key: "hideLogo",
    label: "Hide logo",
    description:
      "Hide the Trackio logo in the sidebar and header, using a minimal monotone loading spinner.",
  },
  {
    key: "monotoneLoading",
    label: "Monotone loading indicator",
    description:
      "Render the loading screen graphic in monotone grayscale (also applied with Neutral palette).",
  },
]);

let _listeners = [];
let _displaySettings = { ...DEFAULT_DISPLAY_SETTINGS };
let _condensedFontLoaded = false;

export function onThemeChange(fn) {
  _listeners.push(fn);
  return () => {
    _listeners = _listeners.filter((f) => f !== fn);
  };
}

function _notify() {
  const dark = isDark();
  _listeners.forEach((fn) => fn(dark));
}

const darkOverrides = {
  "--neutral-50": "#fafafa",
  "--neutral-100": "#f4f4f5",
  "--neutral-200": "#e4e4e7",
  "--neutral-300": "#d4d4d8",
  "--neutral-400": "#bbbbc2",
  "--neutral-500": "#71717a",
  "--neutral-600": "#52525b",
  "--neutral-700": "#3f3f46",
  "--neutral-800": "#27272a",
  "--neutral-900": "#18181b",
  "--neutral-950": "#0f0f11",

  "--background-fill-primary": "#0f0f11",
  "--background-fill-secondary": "#18181b",
  "--body-text-color": "#f4f4f5",
  "--body-text-color-subdued": "#bbbbc2",
  "--border-color-primary": "#3f3f46",
  "--color-accent": "#f97316",
  "--color-accent-soft": "#3f3f46",

  "--input-background-fill": "#27272a",
  "--input-background-fill-focus": "#f97316",
  "--input-border-color": "#3f3f46",
  "--input-border-color-focus": "#3f3f46",
  "--input-placeholder-color": "#71717a",
  "--input-shadow": "none",
  "--input-shadow-focus": "none",

  "--checkbox-background-color": "#27272a",
  "--checkbox-background-color-focus": "#27272a",
  "--checkbox-background-color-hover": "#27272a",
  "--checkbox-background-color-selected": "#f97316",
  "--checkbox-border-color": "#3f3f46",
  "--checkbox-border-color-focus": "#f97316",
  "--checkbox-border-color-hover": "#52525b",
  "--checkbox-border-color-selected": "#f97316",

  "--table-even-background-fill": "#0f0f11",
  "--table-odd-background-fill": "#18181b",

  "--slider-color": "#f97316",

  "--shadow-drop": "rgba(0,0,0,0.15) 0px 1px 2px 0px",
  "--shadow-drop-lg":
    "0 1px 3px 0 rgb(0 0 0 / 0.3), 0 1px 2px -1px rgb(0 0 0 / 0.2)",
  "--shadow-inset": "rgba(0,0,0,0.15) 0px 2px 4px 0px inset",

  "--block-title-text-color": "#bbbbc2",
  "--block-info-text-color": "#71717a",

  "--primary-50": "#3f3f46",
};

const neutralLightOverrides = {
  "--primary-50": "#f8fafc",
  "--primary-100": "#f1f5f9",
  "--primary-200": "#e2e8f0",
  "--primary-300": "#cbd5e1",
  "--primary-400": "#94a3b8",
  "--primary-500": "#334155",
  "--primary-600": "#1e293b",
  "--primary-700": "#0f172a",
  "--primary-800": "#0c1322",
  "--primary-900": "#090e1a",
  "--primary-950": "#020617",
  "--color-accent": "#334155",
  "--color-accent-soft": "#f1f5f9",
  "--slider-color": "#334155",
  "--input-background-fill-focus": "#334155",
  "--input-border-color-focus": "#64748b",
  "--checkbox-background-color-selected": "#334155",
  "--checkbox-border-color-focus": "#334155",
  "--checkbox-border-color-selected": "#334155",
};

const neutralDarkOverrides = {
  "--primary-50": "#27272a",
  "--primary-100": "#f1f5f9",
  "--primary-200": "#e2e8f0",
  "--primary-300": "#cbd5e1",
  "--primary-400": "#94a3b8",
  "--primary-500": "#64748b",
  "--primary-600": "#475569",
  "--primary-700": "#334155",
  "--primary-800": "#1e293b",
  "--primary-900": "#0f172a",
  "--primary-950": "#020617",
  // #94a3b8 gives ~7.5:1 contrast on #0f0f11 and ~7.0:1 on #18181b (WCAG AA+).
  "--color-accent": "#94a3b8",
  "--color-accent-soft": "#27272a",
  "--slider-color": "#94a3b8",
  "--input-background-fill-focus": "#94a3b8",
  "--input-border-color-focus": "#cbd5e1",
  "--checkbox-background-color-selected": "#94a3b8",
  "--checkbox-border-color-focus": "#cbd5e1",
  "--checkbox-border-color-selected": "#94a3b8",
};

const neutralOverrideKeys = Object.keys(neutralLightOverrides);
const displaySettingKeys = Object.keys(DEFAULT_DISPLAY_SETTINGS);

function _ensureCondensedFontLoaded() {
  if (_condensedFontLoaded) return;
  _condensedFontLoaded = true;
  void import("./condensed-font.css");
}

function _syncPaletteOverrides(root) {
  if (_displaySettings.neutralPalette) {
    const overrides = isDark() ? neutralDarkOverrides : neutralLightOverrides;
    Object.entries(overrides).forEach(([key, value]) => {
      root.style.setProperty(key, value);
    });
    return;
  }

  neutralOverrideKeys.forEach((key) => {
    if (isDark() && Object.hasOwn(darkOverrides, key)) {
      root.style.setProperty(key, darkOverrides[key]);
    } else {
      root.style.removeProperty(key);
    }
  });
}

export function normalizeDisplaySettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const normalized = {};
  for (const key of displaySettingKeys) {
    normalized[key] = Boolean(input[key]);
  }
  return normalized;
}

export function getDisplaySettings() {
  try {
    const saved = localStorage.getItem(DISPLAY_SETTINGS_KEY);
    if (!saved) return { ...DEFAULT_DISPLAY_SETTINGS };
    return normalizeDisplaySettings(JSON.parse(saved));
  } catch {
    // Fall back to defaults when storage is unavailable or contains corrupt JSON.
    return { ...DEFAULT_DISPLAY_SETTINGS };
  }
}

export function applyDisplaySettings(settings) {
  const normalized = normalizeDisplaySettings(settings);
  _displaySettings = normalized;
  if (typeof document === "undefined") return normalized;

  const root = document.documentElement;
  // Expose each toggle as a data-display-* attribute (including
  // data-display-neutral-palette as a CSS styling hook).
  for (const key of displaySettingKeys) {
    const attr = `display${key[0].toUpperCase()}${key.slice(1)}`;
    if (normalized[key]) root.dataset[attr] = "true";
    else delete root.dataset[attr];
  }

  if (normalized.condensedFont) {
    _ensureCondensedFontLoaded();
    root.style.setProperty("--font", CONDENSED_FONT);
  } else {
    root.style.removeProperty("--font");
  }

  _syncPaletteOverrides(root);
  return normalized;
}

export function setDisplaySettings(settings) {
  const normalized = normalizeDisplaySettings(settings);
  try {
    localStorage.setItem(DISPLAY_SETTINGS_KEY, JSON.stringify(normalized));
  } catch {
    // Ignore storage quota / privacy-mode write errors; in-memory state still applies.
  }
  return applyDisplaySettings(normalized);
}

export function updateDisplaySetting(key, enabled) {
  if (!Object.hasOwn(DEFAULT_DISPLAY_SETTINGS, key)) {
    return { ..._displaySettings };
  }
  return setDisplaySettings({ ..._displaySettings, [key]: Boolean(enabled) });
}

export function applyTheme(themeName) {
  const root = document.documentElement;
  if (themeName === "dark") {
    root.dataset.theme = "dark";
    Object.entries(darkOverrides).forEach(([key, value]) => {
      root.style.setProperty(key, value);
    });
  } else {
    delete root.dataset.theme;
    Object.keys(darkOverrides).forEach((key) => {
      root.style.removeProperty(key);
    });
  }
  _syncPaletteOverrides(root);
  _notify();
}

export function isDark() {
  return document.documentElement.dataset.theme === "dark";
}

export function detectSystemTheme() {
  if (
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "default";
}

export function getThemePreference() {
  return localStorage.getItem(THEME_KEY) || "system";
}

export function setThemePreference(pref) {
  localStorage.setItem(THEME_KEY, pref);
  applyThemeFromPreference(pref);
  _ensureSystemListener(pref === "system");
}

export function applyThemeFromPreference(pref) {
  if (pref === "system") {
    applyTheme(detectSystemTheme());
  } else if (pref === "dark") {
    applyTheme("dark");
  } else {
    applyTheme("default");
  }
}

let _systemListenerAttached = false;

function _onSystemThemeChange() {
  if (getThemePreference() === "system") {
    applyTheme(detectSystemTheme());
  }
}

function _ensureSystemListener(needed) {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  if (needed && !_systemListenerAttached) {
    mq.addEventListener("change", _onSystemThemeChange);
    _systemListenerAttached = true;
  } else if (!needed && _systemListenerAttached) {
    mq.removeEventListener("change", _onSystemThemeChange);
    _systemListenerAttached = false;
  }
}

export function initTheme() {
  const urlTheme = new URLSearchParams(window.location.search).get("__theme");
  if (urlTheme) {
    applyTheme(urlTheme);
  } else {
    const pref = getThemePreference();
    applyThemeFromPreference(pref);
    _ensureSystemListener(pref === "system");
  }
  applyDisplaySettings(getDisplaySettings());
}
