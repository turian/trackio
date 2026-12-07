import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, unmount } from "svelte";
import Metrics from "./Metrics.svelte";
import { getLogsBatch } from "../lib/api.js";

const { linePlots, barPlots } = vi.hoisted(() => ({
  linePlots: [],
  barPlots: [],
}));

vi.mock("../components/LinePlot.svelte", () => ({
  default: (_anchor, props) => {
    linePlots.push(props);
  },
}));
vi.mock("../components/BarPlot.svelte", () => ({
  default: (_anchor, props) => {
    barPlots.push(props);
  },
}));
vi.mock("../components/HistogramPlot.svelte", () => ({
  default: () => {},
}));
vi.mock("../lib/api.js", () => ({
  getLogsBatch: vi.fn(),
}));

const runA = { id: "run-a", name: "run-a" };
const runB = { id: "run-b", name: "run-b" };

let component;
let target;

beforeEach(() => {
  vi.resetAllMocks();
  linePlots.length = 0;
  barPlots.length = 0;
  target = document.createElement("div");
  document.body.appendChild(target);
  window.history.replaceState({}, "", "/");
  getLogsBatch.mockResolvedValue([
    {
      run: runA.name,
      run_id: runA.id,
      logs: [
        { step: 0, "eval/score": 0, "train/loss": 100.0 },
        { step: 1, "train/loss": 0 },
        { step: 100, "train/loss": 1.0 },
        { step: 1000, "train/loss": 0.25 },
      ],
    },
    {
      run: runB.name,
      run_id: runB.id,
      logs: [
        { step: 1, "eval/score": 1.0, "train/loss": 4.0 },
        { step: 100, "train/loss": 0.5 },
        { step: 1000, "train/loss": 0.2 },
      ],
    },
  ]);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
  window.history.replaceState({}, "", "/");
});

describe("Metrics logScaleX and logScaleY routing", () => {
  it("preserves non-positive single-point bar charts while applying logScaleY to line charts", async () => {
    component = mount(Metrics, {
      target,
      props: {
        project: "demo",
        selectedRuns: [runA, runB],
        allRuns: [runA, runB],
        appBootstrapReady: true,
        realtimeEnabled: false,
        smoothing: 0,
        logScaleY: true,
      },
    });

    await vi.waitFor(() => {
      expect(barPlots).toHaveLength(1);
      expect(linePlots).toHaveLength(1);
    });

    const [bar] = barPlots;
    expect(bar.y).toBe("eval/score");
    // Single-point metrics render as linear BarPlots and must keep <=0 runs.
    expect(bar.data.map((r) => [r.run, r["eval/score"]])).toEqual([
      ["run-a", 0],
      ["run-b", 1.0],
    ]);

    const [line] = linePlots;
    expect(line.y).toBe("train/loss");
    expect(line.logScaleY).toBe(true);
    expect(line.data.every((r) => r["train/loss"] > 0)).toBe(true);
    expect(line.yExtent).toEqual([0.2, 100.0]);
  });

  it("preserves step=0 single-point bar charts while applying logScaleX with raw steps to line charts", async () => {
    component = mount(Metrics, {
      target,
      props: {
        project: "demo",
        selectedRuns: [runA, runB],
        allRuns: [runA, runB],
        appBootstrapReady: true,
        realtimeEnabled: false,
        smoothing: 0,
        logScaleX: true,
      },
    });

    await vi.waitFor(() => {
      expect(barPlots).toHaveLength(1);
      expect(linePlots).toHaveLength(1);
    });

    const [bar] = barPlots;
    expect(bar.y).toBe("eval/score");
    // Single-point metrics render as categorical BarPlots and must keep runs logged at step=0.
    expect(bar.data.map((r) => [r.run, r["eval/score"]])).toEqual([
      ["run-a", 0],
      ["run-b", 1.0],
    ]);

    const [line] = linePlots;
    expect(line.y).toBe("train/loss");
    expect(line.logScaleX).toBe(true);
    expect(line.data.every((r) => r.step > 0)).toBe(true);
    // Raw un-logged steps (1, 100, 1000) are preserved rather than log10 exponents (0, 2, 3).
    expect([...new Set(line.data.map((r) => r.step))].sort((a, b) => a - b)).toEqual([
      1, 100, 1000,
    ]);
    // Step 0 spike (100.0) is excluded from yExtent.
    expect(line.yExtent).toEqual([0, 4.0]);
  });

  it("applies both logScaleX and logScaleY simultaneously while keeping BarPlot unfiltered", async () => {
    component = mount(Metrics, {
      target,
      props: {
        project: "demo",
        selectedRuns: [runA, runB],
        allRuns: [runA, runB],
        appBootstrapReady: true,
        realtimeEnabled: false,
        smoothing: 0,
        logScaleX: true,
        logScaleY: true,
      },
    });

    await vi.waitFor(() => {
      expect(barPlots).toHaveLength(1);
      expect(linePlots).toHaveLength(1);
    });

    expect(barPlots[0].data.map((r) => [r.run, r["eval/score"]])).toEqual([
      ["run-a", 0],
      ["run-b", 1.0],
    ]);

    const [line] = linePlots;
    expect(line.logScaleX).toBe(true);
    expect(line.logScaleY).toBe(true);
    expect(line.data.every((r) => r.step > 0 && r["train/loss"] > 0)).toBe(true);
    expect(line.yExtent).toEqual([0.2, 4.0]);
  });

  it("applies URL ?xmin=&xmax= in real step coordinates when logScaleX is enabled", async () => {
    window.history.replaceState({}, "", "/?xmin=10&xmax=200");

    component = mount(Metrics, {
      target,
      props: {
        project: "demo",
        selectedRuns: [runA, runB],
        allRuns: [runA, runB],
        appBootstrapReady: true,
        realtimeEnabled: false,
        smoothing: 0,
        logScaleX: true,
      },
    });

    await vi.waitFor(() => expect(linePlots).toHaveLength(1));

    const [line] = linePlots;
    expect(line.logScaleX).toBe(true);
    expect(line.xLim).toEqual([10, 200]);
    // Bridging keeps positive neighbors (1 and 1000) around step 100 without pulling in step=0.
    expect(line.data.every((r) => r.step > 0)).toBe(true);
    expect([...new Set(line.data.map((r) => r.step))].sort((a, b) => a - b)).toEqual([
      1, 100, 1000,
    ]);
  });

  it("keeps full positive data when URL ?xmin=&xmax= is non-positive under logScaleX", async () => {
    window.history.replaceState({}, "", "/?xmin=-10&xmax=0");

    component = mount(Metrics, {
      target,
      props: {
        project: "demo",
        selectedRuns: [runA, runB],
        allRuns: [runA, runB],
        appBootstrapReady: true,
        realtimeEnabled: false,
        smoothing: 0,
        logScaleX: true,
      },
    });

    await vi.waitFor(() => expect(linePlots).toHaveLength(1));

    const [line] = linePlots;
    expect(line.logScaleX).toBe(true);
    expect(line.xLim).toEqual([-10, 0]);
    expect([...new Set(line.data.map((r) => r.step))].sort((a, b) => a - b)).toEqual([
      1, 100, 1000,
    ]);
  });
});
