import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, tick } from "svelte";
import { SvelteMap } from "svelte/reactivity";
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
    const signalListeners = new Map();
    const view = {
      spec,
      width: vi.fn(),
      height: vi.fn(),
      resize: vi.fn().mockReturnThis(),
      run: vi.fn(),
      change: vi.fn(),
      finalize: vi.fn(),
      addSignalListener: vi.fn((name, cb) => {
        signalListeners.set(name, cb);
      }),
      emitSignal: (name, value) => {
        const cb = signalListeners.get(name);
        if (cb) cb(name, value);
      },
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
  vi.useRealTimers();
});

describe("LinePlot native logScaleX", () => {
  it("emits linear scale by default and native log scale on toggle without pre-logging X values", async () => {
    const data = [
      { step: 1, loss: 7.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 10, loss: 2.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1000, loss: 0.5, series_key: "r1", run: "r1", data_type: "original" },
    ];
    const state = new SvelteMap([["logScaleX", false]]);

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        get logScaleX() {
          return state.get("logScaleX");
        },
      },
    });

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(1));
    const linearXEnc = embedMock.mock.calls[0][1].layer[0].encoding.x;
    expect(linearXEnc.scale).toEqual({ zero: false, domain: [1, 1000] });
    expect(linearXEnc.axis).toBeUndefined();

    // Toggling logScaleX on an already-mounted chart flips structuralKey and re-embeds
    // even though the [1, 1000] domain bounds are unchanged.
    state.set("logScaleX", true);
    flushSync();
    await tick();

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(2));
    const logSpec = embedMock.mock.calls[1][1];
    const logXEnc = logSpec.layer[0].encoding.x;
    expect(logXEnc.scale).toEqual({ type: "log", domain: [1, 1000] });
    expect(logXEnc.axis).toEqual({ tickCount: 7, labelOverlap: "greedy" });
    expect(logSpec.layer[0].data.values.map((r) => r.step)).toEqual([1, 10, 1000]);
  });

  it("filters non-positive X rows during both full render and incremental updates in log-X mode", async () => {
    const initialData = [
      { step: 0, loss: 10.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1, loss: 5.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 100, loss: 1.0, series_key: "r1", run: "r1", data_type: "original" },
    ];
    const state = new SvelteMap([["data", initialData]]);

    component = mount(LinePlot, {
      target,
      props: {
        get data() {
          return state.get("data");
        },
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        xLim: [1, 100],
        yExtent: [1.0, 5.0],
        logScaleX: true,
      },
    });

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(1));
    expect(
      embedMock.mock.calls[0][1].layer[0].data.values.map((r) => r.step),
    ).toEqual([1, 100]);

    // Update data inside the fixed xLim & yExtent: should take incremental update path
    // without re-embedding, and must still exclude step=0 from the changeset.
    state.set("data", [
      { step: 0, loss: 10.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1, loss: 5.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 10, loss: 2.5, series_key: "r1", run: "r1", data_type: "original" },
      { step: 100, loss: 1.0, series_key: "r1", run: "r1", data_type: "original" },
    ]);
    flushSync();
    await tick();

    expect(embedMock).toHaveBeenCalledTimes(1);
    expect(viewInstances[0].change).toHaveBeenCalledTimes(1);
    expect(viewInstances[0].run).toHaveBeenCalled();
  });

  it("forwards normalized brush zoom ranges and ignores degenerate zero-width selections", async () => {
    vi.useFakeTimers();
    const onSelect = vi.fn();
    const data = [
      { step: 1, loss: 5.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1000, loss: 1.0, series_key: "r1", run: "r1", data_type: "original" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        logScaleX: true,
        onSelect,
      },
    });

    await vi.waitFor(() => expect(viewInstances).toHaveLength(1));

    // Zero-width click selection is ignored
    viewInstances[0].emitSignal("brush", { step: [10, 10] });
    vi.advanceTimersByTime(300);
    expect(onSelect).not.toHaveBeenCalled();

    // Valid brush range is normalized and passed in real un-logged step coordinates
    viewInstances[0].emitSignal("brush", { step: [500, 10] });
    vi.advanceTimersByTime(300);
    expect(onSelect).toHaveBeenCalledExactlyOnceWith([10, 500]);
  });
});
