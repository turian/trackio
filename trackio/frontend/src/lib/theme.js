const THEME_KEY = "trackio_theme_preference";
const DISPLAY_SETTINGS_KEY = "trackio_display_settings";
const ROBOTO_CONDENSED_STYLESHEET_ID = "trackio-roboto-condensed-font";
const ROBOTO_CONDENSED_HREF =
  "https://fonts.googleapis.com/css2?family=Roboto+Condensed:wght@400;500;600;700&display=swap";
const CONDENSED_FONT =
  '"Roboto Condensed", "Arial Narrow", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

export const DEFAULT_DISPLAY_SETTINGS = Object.freeze({
  condensedFont: false,
  minimalBorders: false,
  compactDensity: false,
  neutralPalette: false,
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
    description: "Replace orange accents with a high-contrast neutral slate palette.",
  },
]);

let _listeners = [];
let _displaySettings = { ...DEFAULT_DISPLAY_SETTINGS };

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
  "--primary-50": "#f1f5f9",
  "--primary-100": "#e2e8f0",
  "--primary-200": "#cbd5e1",
  "--primary-300": "#94a3b8",
  "--primary-400": "#64748b",
  "--primary-500": "#334155",
  "--primary-600": "#1e293b",
  "--primary-700": "#0f172a",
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
  "--primary-100": "#334155",
  "--primary-200": "#475569",
  "--primary-300": "#94a3b8",
  "--primary-400": "#94a3b8",
  "--primary-500": "#64748b",
  "--primary-600": "#475569",
  "--primary-700": "#334155",
  "--color-accent": "#64748b",
  "--color-accent-soft": "#27272a",
  "--slider-color": "#64748b",
  "--input-background-fill-focus": "#64748b",
  "--input-border-color-focus": "#94a3b8",
  "--checkbox-background-color-selected": "#64748b",
  "--checkbox-border-color-focus": "#94a3b8",
  "--checkbox-border-color-selected": "#64748b",
};

const neutralOverrideKeys = Object.keys(neutralLightOverrides);

function _ensureCondensedFontStylesheet() {
  if (typeof document === "undefined" || !document.head) return;
  if (document.getElementById(ROBOTO_CONDENSED_STYLESHEET_ID)) return;
  const link = document.createElement("link");
  link.id = ROBOTO_CONDENSED_STYLESHEET_ID;
  link.rel = "stylesheet";
  link.href = ROBOTO_CONDENSED_HREF;
  document.head.appendChild(link);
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
  return {
    condensedFont: Boolean(input.condensedFont),
    minimalBorders: Boolean(input.minimalBorders),
    compactDensity: Boolean(input.compactDensity),
    neutralPalette: Boolean(input.neutralPalette),
  };
}

export function getDisplaySettings() {
  try {
    const saved = localStorage.getItem(DISPLAY_SETTINGS_KEY);
    if (!saved) return { ...DEFAULT_DISPLAY_SETTINGS };
    return normalizeDisplaySettings(JSON.parse(saved));
  } catch {
    return { ...DEFAULT_DISPLAY_SETTINGS };
  }
}

export function applyDisplaySettings(settings) {
  const normalized = normalizeDisplaySettings(settings);
  _displaySettings = normalized;
  if (typeof document === "undefined") return normalized;

  const root = document.documentElement;
  const setFlag = (attr, enabled) => {
    if (enabled) root.dataset[attr] = "true";
    else delete root.dataset[attr];
  };

  setFlag("displayCondensedFont", normalized.condensedFont);
  setFlag("displayMinimalBorders", normalized.minimalBorders);
  setFlag("displayCompactDensity", normalized.compactDensity);
  setFlag("displayNeutralPalette", normalized.neutralPalette);

  if (normalized.condensedFont) {
    _ensureCondensedFontStylesheet();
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
  }
  return applyDisplaySettings(normalized);
}

export function updateDisplaySetting(key, enabled) {
  const current = getDisplaySettings();
  if (!Object.hasOwn(DEFAULT_DISPLAY_SETTINGS, key)) return current;
  return setDisplaySettings({ ...current, [key]: Boolean(enabled) });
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
