import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, tick } from "svelte";
import LinePlot from "./LinePlot.svelte";

const { embedMock, viewInstances } = vi.hoisted(() => ({
  embedMock: vi.fn(),
  viewInstances: [],
}));

vi.mock("vega-embed", () => ({
  default: (...args) => embedMock(...args),
}));

vi.mock("../lib/chartLifecycle.js", async (importOriginal) => {
  const actual = await importOriginal();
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

beforeEach(() => {
  vi.clearAllMocks();
  viewInstances.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  embedMock.mockImplementation(async (_target, spec) => {
    const view = {
      spec,
      width: vi.fn(),
      height: vi.fn(),
      resize: vi.fn().mockReturnThis(),
      run: vi.fn(),
      change: vi.fn(),
      finalize: vi.fn(),
      addSignalListener: vi.fn(),
    };
    viewInstances.push(view);
    return { view };
  });
  target = document.createElement("div");
  document.body.appendChild(target);
});

afterEach(async () => {
  if (component) await unmount(component);
  component = null;
  target.remove();
  vi.unstubAllGlobals();
});

describe("LinePlot native logScaleY", () => {
  it("emits Vega-Lite linear scale by default and native log scale when logScaleY is enabled", async () => {
    const data = [
      { step: 0, loss: 7.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1, loss: 1.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 2, loss: 0.52, series_key: "r1", run: "r1", data_type: "original" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        yExtent: [0.52, 7.0],
        logScaleY: false,
      },
    });

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(1));
    const linearYEnc = embedMock.mock.calls[0][1].layer[0].encoding.y;
    expect(linearYEnc.scale).toEqual({ domain: [0.52, 7.0] });
    expect(linearYEnc.axis).toBeUndefined();

    await unmount(component);
    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        yExtent: [0.52, 7.0],
        logScaleY: true,
      },
    });
    flushSync();
    await tick();

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(2));
    const logYEnc = embedMock.mock.calls[1][1].layer[0].encoding.y;
    expect(logYEnc.scale).toEqual({ type: "log", domain: [0.52, 7.0] });
    expect(logYEnc.axis).toEqual({ tickCount: 7, labelOverlap: "greedy" });
  });
});
