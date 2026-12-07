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
vi.mock("../lib/api.js", () => ({
  getLogsBatch: vi.fn(),
}));

const run = { id: "run-1", name: "run-1" };
const logs = [1, 1, 1, 1, 1, 1, 1, 1, 1, 100].map((loss, step) => ({
  step,
  loss,
  ...(step === 0 ? { final_score: 42 } : {}),
}));

let component;
let target;

async function render(props = {}) {
  component = mount(Metrics, {
    target,
    props: {
      project: "demo",
      selectedRuns: [run],
      allRuns: [run],
      smoothing: 0,
      appBootstrapReady: true,
      realtimeEnabled: false,
      ...props,
    },
  });
  await vi.waitFor(() => expect(getLogsBatch).toHaveBeenCalled());
}

beforeEach(() => {
  vi.resetAllMocks();
  linePlots.length = 0;
  barPlots.length = 0;
  target = document.createElement("div");
  document.body.appendChild(target);
  getLogsBatch.mockResolvedValue([{ run: run.name, run_id: run.id, logs }]);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
});

describe("Metrics outlier removal", () => {
  it("uses unclipped yExtent when removeOutliers is false", async () => {
    await render({ removeOutliers: false, outlierSigma: 2 });
    await vi.waitFor(() => expect(linePlots).toHaveLength(1));

    expect(linePlots[0].y).toBe("loss");
    expect(linePlots[0].yExtent).toEqual([1, 100]);
    expect(barPlots).toHaveLength(1);
    expect(barPlots[0].y).toBe("final_score");
    expect(barPlots[0].yExtent).toBeUndefined();
  });

  it("clips LinePlot yExtent without dropping data points or affecting BarPlot", async () => {
    await render({ removeOutliers: true, outlierSigma: 2 });
    await vi.waitFor(() => expect(linePlots).toHaveLength(1));

    expect(linePlots[0].y).toBe("loss");
    expect(linePlots[0].yExtent[0]).toBe(1);
    expect(linePlots[0].yExtent[1]).toBeCloseTo(70.3, 6);
    expect(linePlots[0].data).toHaveLength(10);
    expect(Math.max(...linePlots[0].data.map((r) => r.loss))).toBe(100);

    expect(barPlots).toHaveLength(1);
    expect(barPlots[0].y).toBe("final_score");
    expect(barPlots[0].data).toHaveLength(1);
  });

  it("computes log10-space outlier bounds when logScaleY is enabled", async () => {
    const logMetricLogs = [
      0.1, 0.12, 0.11, 0.1, 0.11, 0.1, 0.12, 0.11, 0.1, 1000,
    ].map((loss, step) => ({ step, loss }));
    getLogsBatch.mockResolvedValue([
      { run: run.name, run_id: run.id, logs: logMetricLogs },
    ]);

    await render({ logScaleY: true, removeOutliers: true, outlierSigma: 2 });
    await vi.waitFor(() => expect(linePlots).toHaveLength(1));

    expect(linePlots[0].yExtent[0]).toBeCloseTo(Math.log10(0.1), 6);
    expect(linePlots[0].yExtent[1]).toBeLessThan(Math.log10(1000));
    expect(linePlots[0].yExtent[1]).toBeGreaterThan(Math.log10(0.12));
  });
});
