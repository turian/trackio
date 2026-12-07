import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount, tick } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { parse, View } from "vega";
import { compile } from "vega-lite";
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

describe("LinePlot native logScaleX and combined log-log", () => {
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

  it("emits native log scales on both axes when logScaleX and logScaleY are both enabled", async () => {
    const data = [
      { step: 0, loss: 9.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1, loss: 0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 10, loss: 4.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1000, loss: 0.25, series_key: "r1", run: "r1", data_type: "original" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        yExtent: [0.25, 4.0],
        logScaleX: true,
        logScaleY: true,
      },
    });

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(1));
    const spec = embedMock.mock.calls[0][1];
    expect(spec.layer[0].encoding.x.scale).toEqual({
      type: "log",
      domain: [10, 1000],
    });
    expect(spec.layer[0].encoding.y.scale).toEqual({
      type: "log",
      domain: [0.25, 4.0],
    });
    expect(spec.layer[0].data.values.map((r) => [r.step, r.loss])).toEqual([
      [10, 4.0],
      [1000, 0.25],
    ]);

    // Verify the combined log-log spec compiles and renders cleanly in Vega.
    const view = new View(parse(compile({ ...spec, width: 320, height: 220 }).spec), {
      renderer: "none",
    });
    await view.runAsync();
    expect(view.scale("x").domain()).toEqual([10, 1000]);
    expect(view.scale("y").domain()).toEqual([0.25, 4.0]);
    view.finalize();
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
    // without re-embedding, and must still exclude step=0 from the inserted changeset.
    state.set("data", [
      { step: 0, loss: 10.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 1, loss: 5.0, series_key: "r1", run: "r1", data_type: "original" },
      { step: 10, loss: 2.5, series_key: "r1", run: "r1", data_type: "original" },
      { step: 100, loss: 1.0, series_key: "r1", run: "r1", data_type: "original" },
    ]);
    flushSync();
    await tick();

    expect(embedMock).toHaveBeenCalledTimes(1);
    const plotChangeCall = viewInstances[0].change.mock.calls.find(
      ([name]) => name === "data_plot",
    );
    expect(plotChangeCall).toBeDefined();
    // Apply the Vega changeset against a real headless View to verify inserted rows.
    const checkSpec = {
      ...embedMock.mock.calls[0][1],
      width: 300,
      height: 200,
    };
    const vegaView = new View(parse(compile(checkSpec).spec), { renderer: "none" });
    await vegaView.runAsync();
    vegaView.change("data_plot", plotChangeCall[1]);
    await vegaView.runAsync();
    expect(vegaView.data("data_plot").map((r) => r.step)).toEqual([1, 10, 100]);
    vegaView.finalize();
    expect(viewInstances[0].run).toHaveBeenCalled();
  });

  it("re-embeds with updated color domain when a previously <=0-only run gains positive X points", async () => {
    const colorMap = { rA: "#e11d48", rB: "#2563eb" };
    const state = new SvelteMap([
      [
        "data",
        [
          { step: 1, loss: 5.0, series_key: "rA", run: "rA", data_type: "original" },
          { step: 100, loss: 1.0, series_key: "rA", run: "rA", data_type: "original" },
          { step: 0, loss: 8.0, series_key: "rB", run: "rB", data_type: "original" },
        ],
      ],
    ]);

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
        colorMap,
        xLim: [1, 100],
        yExtent: [1.0, 8.0],
        logScaleX: true,
      },
    });

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(1));
    expect(embedMock.mock.calls[0][1].layer[0].encoding.color.scale).toEqual({
      domain: ["rA"],
      range: ["#e11d48"],
    });

    state.set("data", [
      { step: 1, loss: 5.0, series_key: "rA", run: "rA", data_type: "original" },
      { step: 100, loss: 1.0, series_key: "rA", run: "rA", data_type: "original" },
      { step: 0, loss: 8.0, series_key: "rB", run: "rB", data_type: "original" },
      { step: 10, loss: 3.0, series_key: "rB", run: "rB", data_type: "original" },
    ]);
    flushSync();
    await tick();

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(2));
    expect(embedMock.mock.calls[1][1].layer[0].encoding.color.scale).toEqual({
      domain: ["rA", "rB"],
      range: ["#e11d48", "#2563eb"],
    });
  });

  it("renders a visible singleton point when log-X filtering leaves a series with one surviving sample", async () => {
    const data = [
      { step: 0, loss: 5.0, series_key: "rSingle", run: "rSingle", data_type: "original" },
      { step: 1, loss: 2.5, series_key: "rSingle", run: "rSingle", data_type: "original" },
      { step: 1, loss: 4.0, series_key: "rMulti", run: "rMulti", data_type: "original" },
      { step: 10, loss: 2.0, series_key: "rMulti", run: "rMulti", data_type: "original" },
      { step: 100, loss: 1.0, series_key: "rMulti", run: "rMulti", data_type: "original" },
    ];

    component = mount(LinePlot, {
      target,
      props: {
        data,
        x: "step",
        y: "loss",
        colorField: "series_key",
        colorDisplayField: "run",
        colorMap: { rSingle: "#e11d48", rMulti: "#2563eb" },
        logScaleX: true,
      },
    });

    await vi.waitFor(() => expect(embedMock).toHaveBeenCalledTimes(1));
    const spec = embedMock.mock.calls[0][1];
    const singletonLayer = spec.layer.find((l) => l.name === "singleton_points");
    expect(singletonLayer).toBeDefined();
    expect(singletonLayer.data.values.map((r) => [r.series_key, r.step])).toEqual([
      ["rSingle", 1],
    ]);

    // Verify in a real compiled Vega view that the singleton renders as a visible opaque circle.
    const compiled = compile({ ...spec, width: 320, height: 220 }).spec;
    const vegaView = new View(parse(compiled), { renderer: "none" });
    await vegaView.runAsync();
    const visibleCircles = [];
    const walk = (node) => {
      if (node.marktype === "symbol" && node.name === "singleton_points_marks") {
        for (const item of node.items || []) {
          if (item.opacity === 1) visibleCircles.push(item);
        }
      }
      for (const item of node.items || []) {
        if (item.items) item.items.forEach(walk);
      }
    };
    walk(vegaView.scenegraph().root);
    expect(visibleCircles).toHaveLength(1);
    expect(visibleCircles[0].fill).toBe("#e11d48");
    vegaView.finalize();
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
