import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { SvelteMap } from "svelte/reactivity";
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
  // Keep rAF inert so tests verify charts render immediately without a follow-up rAF rescue.
  vi.stubGlobal("requestAnimationFrame", () => 0);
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
  it("renders the run's .run-dot in LinePlot tooltips across hover switches, incremental updates, and fullscreen relocation", async () => {
    const initialData = [
      { step: 0, loss: 1.0, series_key: "run-1", run: "alpha-run" },
      { step: 1, loss: 0.5, series_key: "run-1", run: "alpha-run" },
      { step: 0, loss: 0.9, series_key: "run-2", run: "beta-run" },
      { step: 1, loss: 0.4, series_key: "run-2", run: "beta-run" },
    ];
    const dataBox = new SvelteMap([["data", initialData]]);

    component = mount(LinePlot, {
      target,
      props: {
        get data() {
          return dataBox.get("data");
        },
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        colorLabel: "Run",
        xLim: [0, 2],
        colorMap: {
          "run-1": "#ef4444",
          "run-2": "#3b82f6",
        },
      },
    });

    // Marks must exist right after mount without any manual view.runAsync() or rAF rescue.
    await vi.waitFor(() => {
      expect(
        target.querySelectorAll(".plot svg .hover_points_voronoi path").length,
      ).toBe(4);
    });
    expect(embedCalls).toHaveLength(1);

    const { view } = embedCalls[0];
    const svg = target.querySelector(".plot svg");
    const getVoronoiPaths = () => [...svg.querySelectorAll(".hover_points_voronoi path")];
    const run1Path = getVoronoiPaths().find(
      (p) => p.__data__?.datum?.datum?.series_key === "run-1",
    );
    expect(run1Path).toBeDefined();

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
    const run2Path = getVoronoiPaths().find(
      (p) => p.__data__?.datum?.datum?.series_key === "run-2",
    );
    expect(run2Path).toBeDefined();
    run2Path.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 60, clientY: 60 }),
    );
    await view.runAsync();
    expect(tooltipEl.querySelector(".run-dot").style.background).toBe("rgb(59, 130, 246)");
    expect(tooltipEl.querySelector(".tooltip-run-name").textContent).toBe("beta-run");

    // Incremental update keeps the same Vega view (embed still called once) and tooltip dot working.
    dataBox.set("data", [
      ...initialData,
      { step: 2, loss: 0.2, series_key: "run-1", run: "alpha-run" },
    ]);
    flushSync();
    await view.runAsync();
    expect(embedCalls).toHaveLength(1);

    const newRun1Path = getVoronoiPaths().find(
      (p) =>
        p.__data__?.datum?.datum?.series_key === "run-1" &&
        p.__data__?.datum?.datum?.step === 2,
    );
    expect(newRun1Path).toBeDefined();

    // Simulate fullscreen tooltip relocation into a fullscreen host element.
    const fakeFullscreenHost = document.createElement("div");
    document.body.appendChild(fakeFullscreenHost);
    fakeFullscreenHost.appendChild(tooltipEl);
    try {
      newRun1Path.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 70, clientY: 70 }),
      );
      await view.runAsync();
      expect(tooltipEl.parentElement).toBe(fakeFullscreenHost);
      expect(tooltipEl.querySelector(".run-dot").style.background).toBe("rgb(239, 68, 68)");
      expect(tooltipEl.querySelector(".tooltip-run-name").textContent).toBe("alpha-run");
    } finally {
      document.body.appendChild(tooltipEl);
      fakeFullscreenHost.remove();
    }

    // Moving pointer out hides the tooltip cleanly.
    newRun1Path.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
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
      expect(target.querySelector(".plot svg .hover_points_voronoi path")).not.toBeNull();
    });

    const { view } = embedCalls.at(-1);
    const voronoiPath = target.querySelector(".plot svg .hover_points_voronoi path");
    voronoiPath.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 50, clientY: 50 }),
    );
    await view.runAsync();

    const tooltipEl = document.getElementById("vg-tooltip-element");
    expect(tooltipEl.classList.contains("visible")).toBe(true);
    expect(tooltipEl.querySelector(".run-dot")).toBeNull();
  });

  it("renders BarPlot bars immediately without renderer reset and shows .run-dot in tooltips", async () => {
    component = mount(BarPlot, {
      target,
      props: {
        data: [{ step: 0, score: 0.88, series_key: "run-bar", run: "bar-run" }],
        y: "score",
        colorField: "series_key",
        colorDisplayField: "run",
        colorMap: { "run-bar": "#10b981" },
      },
    });

    await vi.waitFor(() => {
      expect(target.querySelector(".plot svg .mark-rect path")).not.toBeNull();
    });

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

  it("renders HistogramPlot bars immediately without manual runAsync and shows .run-dot in tooltips", async () => {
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

    // Critical regression check: HistogramPlot must render both bars immediately after mount
    // with requestAnimationFrame stubbed and NO manual view.runAsync().
    await vi.waitFor(() => {
      expect(target.querySelectorAll(".plot svg .mark-rect path")).toHaveLength(2);
    });

    const histView = embedCalls.at(-1).view;
    const histPath = target.querySelector(".plot svg .mark-rect path");
    histPath.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true, clientX: 40, clientY: 40 }),
    );
    await histView.runAsync();

    const tooltipEl = document.getElementById("vg-tooltip-element");
    expect(tooltipEl.querySelector(".run-dot").style.background).toBe("rgb(139, 92, 246)");
    expect(tooltipEl.querySelector(".tooltip-run-name").textContent).toBe("hist-run");
  });
});
