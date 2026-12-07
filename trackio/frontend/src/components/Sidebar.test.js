import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mount, tick, unmount } from "svelte";
import Sidebar from "./Sidebar.svelte";

let component;
let target;

beforeEach(() => {
  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
});

function findCheckboxByLabel(root, text) {
  const labels = [...root.querySelectorAll("label")];
  const match = labels.find((el) => el.textContent.trim() === text);
  return match ? match.querySelector('input[type="checkbox"]') : null;
}

describe("Sidebar outlier controls", () => {
  it("keeps Remove outliers unchecked by default and reveals the 0-5 slider when toggled on", async () => {
    component = mount(Sidebar, {
      target,
      props: {
        currentPage: "metrics",
        projects: ["demo"],
        selectedProject: "demo",
      },
    });
    await tick();

    const checkbox = findCheckboxByLabel(target, "Remove outliers");
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(false);
    expect(
      target.querySelector('input[type="range"][aria-label^="Outlier range"]'),
    ).toBeNull();

    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("input", { bubbles: true }));
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();

    const slider = target.querySelector(
      'input[type="range"][aria-label^="Outlier range"]',
    );
    expect(slider).not.toBeNull();
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("5");
    expect(slider.step).toBe("0.1");
    expect(slider.value).toBe("2");
    expect(slider.getAttribute("aria-label")).toBe("Outlier range (±σ): 2.0");

    slider.value = "3.5";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    expect(slider.getAttribute("aria-label")).toBe("Outlier range (±σ): 3.5");

    slider.value = "0";
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    await tick();
    expect(slider.getAttribute("aria-label")).toBe("Outlier range (±σ): 0.0");

    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("input", { bubbles: true }));
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    expect(
      target.querySelector('input[type="range"][aria-label^="Outlier range"]'),
    ).toBeNull();
  });

  it("renders Remove outliers controls on the system metrics page as well", async () => {
    component = mount(Sidebar, {
      target,
      props: {
        currentPage: "system",
        projects: ["demo"],
        selectedProject: "demo",
        removeOutliers: true,
        outlierSigma: 1.5,
      },
    });
    await tick();

    const checkbox = findCheckboxByLabel(target, "Remove outliers");
    expect(checkbox?.checked).toBe(true);
    const slider = target.querySelector(
      'input[type="range"][aria-label^="Outlier range"]',
    );
    expect(slider).not.toBeNull();
    expect(slider.value).toBe("1.5");
  });
});
