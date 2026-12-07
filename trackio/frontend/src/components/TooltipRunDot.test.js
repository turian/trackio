import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount } from "svelte";
import LinePlot from "./LinePlot.svelte";
import BarPlot from "./BarPlot.svelte";
import HistogramPlot from "./HistogramPlot.svelte";

const { embedCalls } = vi.hoisted(() => ({
  embedCalls: [],
}));

vi.mock("vega-embed", async () => {
  const actual = await vi.importActual("vega-embed");
  return {
    default: vi.fn(async (el, spec, opts) => {
      const result = await actual.default(
        el,
        { ...spec, width: 320 },
        { ...opts, renderer: "svg" },
      );
      embedCalls.push(result);
      return result;
    }),
  };
});

vi.mock("../lib/chartLifecycle.js", async () => {
  const actual = await vi.importActual("../lib/chartLifecycle.js");
  return {
    ...actual,
    observeNearViewport: (_el, cb) => {
      cb(true);
      return () => {};
    },
  };
});

let component;
let target;
let originalClientWidth;

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  vi.clearAllMocks();
  embedCalls.length = 0;
  originalClientWidth = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth",
  );
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    value: 320,
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
  document.getElementById("vg-tooltip-element")?.remove();
  if (originalClientWidth) {
    Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
  }
  vi.unstubAllGlobals();
});

describe("chart hover tooltip run color dot", () => {
  it("renders the run's .run-dot next to the run name in LinePlot hover tooltips", async () => {
    const data = [
      { step: 0, loss: 1.0, series_key: "run-1", run: "alpha-run" },
      { step: 1, loss: 0.5, series_key: "run-1", run: "alpha-run" },
      { step: 0, loss: 0.9, series_key: "run-2", run: "beta-run" },
      { step: 1, loss: 0.4, series_key: "run-2", run: "beta-run" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        colorLabel: "Run",
        colorMap: {
          "run-1": "#ef4444",
          "run-2": "#3b82f6",
        },
      },
    });

    await vi.waitFor(() => {
      expect(
        target.querySelectorAll(".plot svg .hover_points_voronoi path").length,
      ).toBeGreaterThan(0);
    });
    await flushMicrotasks();

    const { view } = embedCalls.at(-1);
    const svg = target.querySelector(".plot svg");
    const voronoiPaths = [...svg.querySelectorAll(".hover_points_voronoi path")];
    const run1Path = voronoiPaths.find((p) => p.__data__?.datum?.datum?.series_key === "run-1");
    expect(run1Path).toBeDefined();

    // Dispatch a real DOM pointermove event on the Voronoi path so Vega triggers its tooltip handler.
    run1Path.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 50, clientY: 50 }),
    );
    await view.runAsync();

    const tooltipEl = document.getElementById("vg-tooltip-element");
    expect(tooltipEl).not.toBeNull();
    expect(tooltipEl.classList.contains("visible")).toBe(true);

    const dotWrap = tooltipEl.querySelector(".run-name-with-dot");
    expect(dotWrap).not.toBeNull();
    const dot = dotWrap.querySelector(".run-dot");
    const runName = dotWrap.querySelector(".tooltip-run-name");
    expect(dot).not.toBeNull();
    expect(dot.style.background).toBe("rgb(239, 68, 68)");
    expect(runName.textContent).toBe("alpha-run");
    expect(dot.compareDocumentPosition(runName) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Switching hover to run-2 updates the dot color to run-2's color.
    const run2Path = voronoiPaths.find((p) => p.__data__?.datum?.datum?.series_key === "run-2");
    expect(run2Path).toBeDefined();
    run2Path.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 60, clientY: 60 }),
    );
    await view.runAsync();
    expect(tooltipEl.querySelector(".run-dot").style.background).toBe("rgb(59, 130, 246)");
    expect(tooltipEl.querySelector(".tooltip-run-name").textContent).toBe("beta-run");

    // Moving pointer out of the hovered mark clears and hides the tooltip cleanly.
    run2Path.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    await view.runAsync();
    expect(tooltipEl.classList.contains("visible")).toBe(false);
  });

  it("omits .run-dot in LinePlot tooltips when no colorField is present", async () => {
    component = mount(LinePlot, {
      target,
      props: {
        data: [
          { step: 0, loss: 1.0 },
          { step: 1, loss: 0.5 },
        ],
        x: "step",
        y: "loss",
        colorField: "",
      },
    });

    await vi.waitFor(() => {
      expect(embedCalls.length).toBeGreaterThan(0);
    });
    await flushMicrotasks();

    const { view } = embedCalls.at(-1);
    const svg = target.querySelector(".plot svg");
    const voronoiPath = svg.querySelector(".hover_points_voronoi path");
    expect(voronoiPath).not.toBeNull();
    voronoiPath.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 50, clientY: 50 }),
    );
    await view.runAsync();

    const tooltipEl = document.getElementById("vg-tooltip-element");
    expect(tooltipEl.classList.contains("visible")).toBe(true);
    expect(tooltipEl.querySelector(".run-dot")).toBeNull();
  });

  it("renders the run's .run-dot in BarPlot tooltips", async () => {
    component = mount(BarPlot, {
      target,
      props: {
        data: [
          { step: 0, score: 0.88, series_key: "run-bar", run: "bar-run" },
        ],
        y: "score",
        colorField: "series_key",
        colorDisplayField: "run",
        colorMap: { "run-bar": "#10b981" },
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelector(".plot svg .mark-rect path")).not.toBeNull();
    });
    await flushMicrotasks();

    const barView = embedCalls.at(-1).view;
    const barPath = target.querySelector(".plot svg .mark-rect path");
    barPath.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 40 }),
    );
    await barView.runAsync();

    const tooltipEl = document.getElementById("vg-tooltip-element");
    expect(tooltipEl.querySelector(".run-dot").style.background).toBe("rgb(16, 185, 129)");
    expect(tooltipEl.querySelector(".tooltip-run-name").textContent).toBe("bar-run");
  });

  it("renders the run's .run-dot in HistogramPlot tooltips", async () => {
    component = mount(HistogramPlot, {
      target,
      props: {
        items: [
          {
            key: "run-hist",
            label: "hist-run",
            step: 5,
            bins: [0, 1, 2],
            values: [3, 7],
          },
        ],
        colorMap: { "run-hist": "#8b5cf6" },
        metric: "weights",
      },
    });

    await vi.waitFor(() => {
      expect(embedCalls.length).toBeGreaterThan(0);
    });
    await flushMicrotasks();

    const histView = embedCalls.at(-1).view;
    await histView.runAsync();
    const histPath = target.querySelector(".plot svg .mark-rect path");
    expect(histPath).not.toBeNull();
    histPath.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 40 }),
    );
    await histView.runAsync();

    const tooltipEl = document.getElementById("vg-tooltip-element");
    expect(tooltipEl.querySelector(".run-dot").style.background).toBe("rgb(139, 92, 246)");
    expect(tooltipEl.querySelector(".tooltip-run-name").textContent).toBe("hist-run");
  });
});
