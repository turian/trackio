import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, tick, unmount } from "svelte";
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
const DISPLAY_SETTINGS_CSS = fs.readFileSync(
  path.resolve(COMPONENTS_DIR, "../lib/display-settings.css"),
  "utf8",
);
const LOADING_COMPONENT_CSS = fs
  .readFileSync(path.resolve(COMPONENTS_DIR, "LoadingTrackio.svelte"), "utf8")
  .match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? "";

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
  styleEl.textContent = `${LOADING_COMPONENT_CSS}\n${DISPLAY_SETTINGS_CSS}`;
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
  it("shows the logo stack and hides the fallback spinner by default", async () => {
    mounted.push(mount(LoadingTrackio, { target }));
    await tick();

    const status = target.querySelector('[role="status"]');
    const stack = target.querySelector(".logo-stack");
    const spinner = target.querySelector(".loading-spinner");
    const baseImg = target.querySelector(".logo-base .logo-img");

    expect(status).not.toBeNull();
    expect(status.querySelector(".sr-only")?.textContent).toBe("Loading");
    expect(stack).not.toBeNull();
    expect(spinner).not.toBeNull();
    expect(getComputedStyle(stack).display).not.toBe("none");
    expect(getComputedStyle(spinner).display).toBe("none");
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
    expect(target.querySelector('[role="status"] .sr-only')?.textContent).toBe(
      "Loading",
    );

    // Turning hideLogo back off restores both logos and hides the fallback spinner.
    applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
    expect(getComputedStyle(stack).display).not.toBe("none");
    expect(getComputedStyle(spinner).display).toBe("none");
    expect(getComputedStyle(logoSection).display).not.toBe("none");
  });

  it("renders loading images in monotone grayscale for monotoneLoading and neutralPalette", async () => {
    mounted.push(mount(LoadingTrackio, { target }));
    mounted.push(mount(Logo, { target }));
    await tick();

    const baseImg = target.querySelector(".logo-base .logo-img");
    const overlayImg = target.querySelector(".logo-overlay .logo-img");
    const sidebarLogo = target.querySelector(".logo-section .logo");

    applyDisplaySettings({ monotoneLoading: true });
    expect(getComputedStyle(baseImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(baseImg).opacity).toBe("0.25");
    expect(getComputedStyle(overlayImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(overlayImg).opacity).toBe("0.85");
    // Standalone monotoneLoading does not desaturate the sidebar logo.
    expect(getComputedStyle(sidebarLogo).filter).toBe("");

    applyDisplaySettings({ neutralPalette: true });
    expect(getComputedStyle(baseImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(baseImg).opacity).toBe("0.25");
    expect(getComputedStyle(overlayImg).filter).toBe("grayscale(1)");
    expect(getComputedStyle(overlayImg).opacity).toBe("0.85");
    expect(getComputedStyle(sidebarLogo).filter).toBe("grayscale(1)");

    applyDisplaySettings(DEFAULT_DISPLAY_SETTINGS);
    expect(getComputedStyle(baseImg).filter).toBe("");
    expect(getComputedStyle(baseImg).opacity).toBe("");
    expect(getComputedStyle(sidebarLogo).filter).toBe("");
  });
});
