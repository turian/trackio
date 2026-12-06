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
  getLogsBatch.mockResolvedValue([
    {
      run: runA.name,
      run_id: runA.id,
      logs: [
        { step: 0, "eval/score": 0, "train/loss": 0 },
        { step: 1, "train/loss": 2.0 },
        { step: 2, "train/loss": 0.5 },
      ],
    },
    {
      run: runB.name,
      run_id: runB.id,
      logs: [
        { step: 0, "eval/score": 1.0, "train/loss": 4.0 },
        { step: 1, "train/loss": 1.0 },
      ],
    },
  ]);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
});

describe("Metrics logScaleY routing", () => {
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
    expect(line.yExtent).toEqual([0.5, 4.0]);
  });
});
