import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";
import { compile } from "svelte/compiler";
import LoadingTrackio from "./LoadingTrackio.svelte";
import Logo from "./Logo.svelte";
import {
  applyDisplaySettings,
  DEFAULT_DISPLAY_SETTINGS,
} from "../lib/theme.js";

vi.mock("../lib/api.js", () => ({
  getTrackioVersion: vi.fn(async () => "0.1.0"),
}));

const COMPONENTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(COMPONENTS_DIR, "..");
const DISPLAY_SETTINGS_CSS = fs.readFileSync(
  path.resolve(SRC_DIR, "lib/display-settings.css"),
  "utf8",
);

function compileComponentCss(relativeToSrc) {
  const fullPath = path.resolve(SRC_DIR, relativeToSrc);
  const source = fs.readFileSync(fullPath, "utf8");
  const { css } = compile(source, { filename: fullPath, css: "external" });
  return css?.code ?? "";
}

function selectorSpecificity(selector) {
  // Strip :where(...) (zero specificity) and quoted attribute values.
  const cleaned = selector
    .replace(/:where\([^)]*\)/g, "")
    .replace(/"[^"]*"|'[^']*'/g, "");
  const ids = (cleaned.match(/#[a-zA-Z_-][a-zA-Z0-9_-]*/g) || []).length;
  const attrs = (cleaned.match(/\[[^\]]+\]/g) || []).length;
  const withoutAttrs = cleaned.replace(/\[[^\]]+\]/g, "");
  const classes = (withoutAttrs.match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g) || []).length;
  const pseudoClasses = (
    withoutAttrs.match(/(?<!:):[a-zA-Z-]+/g) || []
  ).length;
  const types = (
    withoutAttrs
      .replace(/#[a-zA-Z_-][a-zA-Z0-9_-]*/g, " ")
      .replace(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g, " ")
      .replace(/::?[a-zA-Z-]+(\([^)]*\))?/g, " ")
      .match(/\b[a-zA-Z][a-zA-Z0-9-]*\b/g) || []
  ).length;
  return [ids, classes + attrs + pseudoClasses, types];
}

function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

const COMPILED_LOADING_CSS = compileComponentCss("components/LoadingTrackio.svelte");
const COMPILED_LOGO_CSS = compileComponentCss("components/Logo.svelte");
const COMPILED_SIDEBAR_CSS = compileComponentCss("components/SidebarShell.svelte");
const COMPILED_REGISTRY_CSS = compileComponentCss("RegistryApp.svelte");

let mounted = [];
let target;
let styleEl;

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
  styleEl = document.createElement("style");
  // jsdom resolves matched rules by source order rather than CSS specificity,
  // so place display-settings.css after compiled component CSS here and verify
  // true Svelte-5 specificity separately below.
  styleEl.textContent = [
    COMPILED_LOADING_CSS,
    COMPILED_LOGO_CSS,
    DISPLAY_SETTINGS_CSS,
  ].join("\n");
  document.head.appendChild(styleEl);

  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  for (const component of mounted) {
    await unmount(component);
  }
  mounted = [];
  target.remove();
  styleEl.remove();
  applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
  vi.unstubAllGlobals();
});

describe("LoadingTrackio and Logo display settings", () => {
  it("shows the logo stack and keeps fallback spinner and label hidden by default", async () => {
    mounted.push(mount(LoadingTrackio, { target }));
    await tick();

    const status = target.querySelector('[role="status"]');
    const stack = target.querySelector(".logo-stack");
    const spinner = target.querySelector(".loading-spinner");
    const label = target.querySelector(".loading-label");
    const baseImg = target.querySelector(".logo-base .logo-img");

    expect(status).not.toBeNull();
    expect(label?.textContent).toBe("Loading");
    expect(stack).not.toBeNull();
    expect(spinner).not.toBeNull();
    expect(getComputedStyle(stack).display).not.toBe("none");
    expect(getComputedStyle(spinner).display).toBe("none");
    expect(getComputedStyle(label).position).toBe("absolute");
    expect(getComputedStyle(label).width).toBe("1px");
    expect(getComputedStyle(baseImg).filter).toBe("");
    expect(getComputedStyle(baseImg).opacity).toBe("");
  });

  it("hides logo graphics and shows the minimal spinner when hideLogo is enabled", async () => {
    mounted.push(mount(LoadingTrackio, { target }));
    mounted.push(mount(Logo, { target }));
    await tick();

    applyDisplaySettings({ hideLogo: true });

    const stack = target.querySelector(".logo-stack");
    const spinner = target.querySelector(".loading-spinner");
    const logoSection = target.querySelector(".logo-section");

    expect(document.documentElement.dataset.displayHideLogo).toBe("true");
    expect(getComputedStyle(stack).display).toBe("none");
    expect(getComputedStyle(spinner).display).toBe("block");
    expect(getComputedStyle(logoSection).display).toBe("none");
    expect(target.querySelector('[role="status"] .loading-label')?.textContent).toBe(
      "Loading",
    );

    // Turning hideLogo back off restores both logos and hides the fallback spinner.
    applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
    expect(getComputedStyle(stack).display).not.toBe("none");
    expect(getComputedStyle(spinner).display).toBe("none");
    expect(getComputedStyle(logoSection).display).not.toBe("none");
  });

  it("renders monotone loading graphics with a visible high-contrast label for monotoneLoading and neutralPalette", async () => {
    mounted.push(mount(LoadingTrackio, { target }));
    mounted.push(mount(Logo, { target }));
    await tick();

    const baseImg = target.querySelector(".logo-base .logo-img");
    const overlayImg = target.querySelector(".logo-overlay .logo-img");
    const label = target.querySelector(".loading-label");
    const sidebarLogo = target.querySelector(".logo-section .logo");

    applyDisplaySettings({ monotoneLoading: true });
    expect(getComputedStyle(baseImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(baseImg).opacity).toBe("0.45");
    expect(getComputedStyle(overlayImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(overlayImg).opacity).toBe("1");
    expect(getComputedStyle(label).position).toBe("static");
    expect(getComputedStyle(label).width).toBe("auto");
    expect(getComputedStyle(label).overflow).toBe("visible");
    // Standalone monotoneLoading does not desaturate the sidebar logo.
    expect(getComputedStyle(sidebarLogo).filter).toBe("");

    applyDisplaySettings({ neutralPalette: true });
    expect(getComputedStyle(baseImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(baseImg).opacity).toBe("0.45");
    expect(getComputedStyle(overlayImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(overlayImg).opacity).toBe("1");
    expect(getComputedStyle(label).position).toBe("static");
    expect(getComputedStyle(sidebarLogo).filter).toBe("grayscale(1)");

    applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
    expect(getComputedStyle(baseImg).filter).toBe("");
    expect(getComputedStyle(baseImg).opacity).toBe("");
    expect(getComputedStyle(label).position).toBe("absolute");
    expect(getComputedStyle(sidebarLogo).filter).toBe("");
  });

  it("beats Svelte 5 compiled scoped specificity for every logo and loading override", () => {
    const extractCompiledSelector = (css, pattern) => {
      const match = css.match(pattern);
      expect(match, `expected compiled selector matching ${pattern}`).not.toBeNull();
      return match[0].trim();
    };

    const pairs = [
      [
        'html[data-display-hide-logo="true"] .logo-section',
        extractCompiledSelector(COMPILED_LOGO_CSS, /\.logo-section\.svelte-[a-z0-9]+/),
      ],
      [
        'html[data-display-neutral-palette="true"] .logo-section .logo',
        extractCompiledSelector(COMPILED_LOGO_CSS, /\.logo\.svelte-[a-z0-9]+/),
      ],
      [
        'html[data-display-hide-logo="true"] .shell-header',
        extractCompiledSelector(COMPILED_SIDEBAR_CSS, /\.shell-header\.svelte-[a-z0-9]+/),
      ],
      [
        'html[data-display-hide-logo="true"] .app-header img',
        extractCompiledSelector(
          COMPILED_REGISTRY_CSS,
          /\.app-header\.svelte-[a-z0-9]+\s+img:where\(\.svelte-[a-z0-9]+\)/,
        ),
      ],
      [
        'html[data-display-hide-logo="true"] .trackio-loading .logo-stack',
        extractCompiledSelector(COMPILED_LOADING_CSS, /\.logo-stack\.svelte-[a-z0-9]+/),
      ],
      [
        'html[data-display-hide-logo="true"] .trackio-loading .loading-spinner',
        extractCompiledSelector(
          COMPILED_LOADING_CSS,
          /\.loading-spinner\.svelte-[a-z0-9]+/,
        ),
      ],
      [
        'html[data-display-monotone-loading="true"] .trackio-loading .loading-label',
        extractCompiledSelector(COMPILED_LOADING_CSS, /\.sr-only\.svelte-[a-z0-9]+/),
      ],
      [
        'html[data-display-monotone-loading="true"] .trackio-loading .logo-overlay .logo-img',
        extractCompiledSelector(
          COMPILED_LOADING_CSS,
          /\.logo-overlay\.svelte-[a-z0-9]+\s+\.logo-img:where\(\.svelte-[a-z0-9]+\)/,
        ),
      ],
    ];

    for (const [overrideSelector, componentSelector] of pairs) {
      expect(DISPLAY_SETTINGS_CSS).toContain(overrideSelector);
      expect(
        compareSpecificity(
          selectorSpecificity(overrideSelector),
          selectorSpecificity(componentSelector),
        ),
      ).toBeGreaterThan(0);
    }
  });

  it("includes reduced-motion overrides for monotone logo base and fallback spinner", () => {
    expect(DISPLAY_SETTINGS_CSS).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.logo-base\s+\.logo-img[\s\S]*?opacity:\s*1;/,
    );
    expect(COMPILED_LOADING_CSS).toMatch(
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.loading-spinner[\s\S]*?animation:\s*none;/,
    );
  });
});
