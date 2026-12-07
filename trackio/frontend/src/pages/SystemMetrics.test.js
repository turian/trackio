import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, tick } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import SystemMetrics from "./SystemMetrics.svelte";
import { getSystemLogsBatch } from "../lib/api.js";

const { plots } = vi.hoisted(() => ({ plots: [] }));

vi.mock("../components/LinePlot.svelte", () => ({
  default: (_anchor, props) => {
    plots.push(props);
  },
}));
vi.mock("../lib/api.js", () => ({
  getSystemLogs: vi.fn(),
  getSystemLogsBatch: vi.fn(),
}));

const run = { id: "run-id", name: "run-name" };
const logs = Array.from({ length: 20 }, (_, i) => ({
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  "cpu/utilization": i % 2 === 0 ? 0 : 100,
  "gpu/0/utilization": i,
  "gpu/1/utilization": 2 * i,
}));

let component;
let target;

async function render(props = {}) {
  component = mount(SystemMetrics, {
    target,
    props: {
      project: "demo",
      selectedRuns: [run],
      allRuns: [run],
      appBootstrapReady: true,
      realtimeEnabled: false,
      ...props,
    },
  });
  await vi.waitFor(() => expect(getSystemLogsBatch).toHaveBeenCalled());
}

function countByType(plot) {
  const counts = { original: 0, smoothed: 0 };
  for (const row of plot.data) counts[row.data_type] += 1;
  return counts;
}

beforeEach(() => {
  vi.resetAllMocks();
  plots.length = 0;
  target = document.createElement("div");
  document.body.appendChild(target);
  getSystemLogsBatch.mockResolvedValue([{ run: run.name, run_id: run.id, logs }]);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
});

describe("System Metrics smoothing", () => {
  it("passes original and smoothed points to the direct and comparison plots", async () => {
    await render({ smoothing: 10 });
    await vi.waitFor(() => expect(plots).toHaveLength(2));

    const [direct, comparison] = plots;
    expect(direct.y).toBe("cpu/utilization");
    expect(direct.x).toBe("time");
    expect(countByType(direct)).toEqual({ original: 20, smoothed: 20 });
    expect(comparison.dashField).toBe("device");
    expect(countByType(comparison)).toEqual({ original: 40, smoothed: 40 });
  });

  it("passes only original points when smoothing is zero", async () => {
    await render({ smoothing: 0 });
    await vi.waitFor(() => expect(plots).toHaveLength(2));

    const [direct, comparison] = plots;
    expect(countByType(direct)).toEqual({ original: 20, smoothed: 0 });
    expect(countByType(comparison)).toEqual({ original: 40, smoothed: 0 });
  });

  it("explains when the metric filter matches nothing", async () => {
    await render({ metricFilter: "^loss$" });
    await vi.waitFor(() =>
      expect(target.textContent).toContain("No system metrics match the filter"),
    );
    expect(plots).toHaveLength(0);
  });

  it("passes logScaleY to plots with un-logged positive values", async () => {
    await render({ smoothing: 0, logScaleY: true });
    await vi.waitFor(() => expect(plots).toHaveLength(2));

    const [direct, comparison] = plots;
    expect(direct.logScaleY).toBe(true);
    expect(comparison.logScaleY).toBe(true);
    // Original values stay un-logged (100, not log10(100) = 2), and zero samples are excluded.
    expect(direct.data.every((row) => row["cpu/utilization"] === 100)).toBe(true);
    expect(direct.yExtent).toEqual([100, 100]);
    expect(comparison.data.every((row) => row.value > 0)).toBe(true);
    expect(comparison.yExtent[0]).toBeGreaterThan(0);
  });

  it("passes logScaleX to direct and comparison plots with raw positive elapsed times", async () => {
    await render({ smoothing: 0, logScaleX: true });
    await vi.waitFor(() => expect(plots).toHaveLength(2));

    const [direct, comparison] = plots;
    expect(direct.logScaleX).toBe(true);
    expect(comparison.logScaleX).toBe(true);
    // Elapsed time stays in real seconds (1..19), not log10(time + 1), with time=0 excluded.
    expect(direct.data.map((row) => row.time)).toEqual(
      Array.from({ length: 19 }, (_, i) => i + 1),
    );
    expect(comparison.data.every((row) => row.time > 0 && Number.isInteger(row.time))).toBe(true);
    expect(comparison.data).toHaveLength(38);
  });

  it("passes both logScaleX and logScaleY simultaneously to direct and comparison plots", async () => {
    await render({ smoothing: 0, logScaleX: true, logScaleY: true });
    await vi.waitFor(() => expect(plots).toHaveLength(2));

    const [direct, comparison] = plots;
    expect(direct.logScaleX).toBe(true);
    expect(direct.logScaleY).toBe(true);
    expect(comparison.logScaleX).toBe(true);
    expect(comparison.logScaleY).toBe(true);
    expect(direct.data.every((row) => row.time > 0 && row["cpu/utilization"] === 100)).toBe(true);
    expect(comparison.data.every((row) => row.time > 0 && row.value > 0)).toBe(true);
  });

  it("preserves xLim zoom when toggling logScaleX because time coordinates stay un-logged", async () => {
    const state = new SvelteMap([["logScaleX", false]]);
    component = mount(SystemMetrics, {
      target,
      props: {
        project: "demo",
        selectedRuns: [run],
        allRuns: [run],
        appBootstrapReady: true,
        realtimeEnabled: false,
        smoothing: 0,
        get logScaleX() {
          return state.get("logScaleX");
        },
      },
    });
    await vi.waitFor(() => expect(plots).toHaveLength(2));

    plots[0].onSelect([5, 15]);
    flushSync();
    await tick();
    expect(plots[0].xLim).toEqual([5, 15]);

    state.set("logScaleX", true);
    flushSync();
    await tick();

    expect(plots[0].logScaleX).toBe(true);
    expect(plots[0].xLim).toEqual([5, 15]);
  });

  it("preserves full positive extent in comparison plots when xLim is non-positive under logScaleX", async () => {
    const state = new SvelteMap([["logScaleX", false]]);
    component = mount(SystemMetrics, {
      target,
      props: {
        project: "demo",
        selectedRuns: [run],
        allRuns: [run],
        appBootstrapReady: true,
        realtimeEnabled: false,
        smoothing: 0,
        get logScaleX() {
          return state.get("logScaleX");
        },
      },
    });
    await vi.waitFor(() => expect(plots).toHaveLength(2));

    plots[0].onSelect([-5, 0]);
    flushSync();
    await tick();

    state.set("logScaleX", true);
    flushSync();
    await tick();

    const [direct, comparison] = plots;
    expect(direct.data.map((row) => row.time)).toEqual(
      Array.from({ length: 19 }, (_, i) => i + 1),
    );
    expect(comparison.data).toHaveLength(38);
  });
});
