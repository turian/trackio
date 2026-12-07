import { describe, expect, test } from "vitest";
import {
  createRunColorTooltip,
  isSafeCssColor,
  resolveTooltipRunColor,
} from "./tooltip.js";

describe("isSafeCssColor", () => {
  test.each([
    "#f97316",
    "#3B82F6",
    "#999",
    "#10b98180",
    "rgb(59, 130, 246)",
    "rgba(59, 130, 246, 0.8)",
    "rgb(59 130 246 / 50%)",
    "hsl(210deg, 90%, 50%)",
    "steelblue",
    "  #EF4444  ",
  ])("accepts valid CSS color %s", (color) => {
    expect(isSafeCssColor(color)).toBe(true);
  });

  test.each([
    "",
    "   ",
    null,
    undefined,
    123,
    "none",
    "transparent",
    "currentColor",
    "red; position: fixed",
    'red" onclick="alert(1)',
    "url(javascript:alert(1))",
    "expression(alert(1))",
    "var(--evil)",
    "#12345",
  ])("rejects unsafe or unrendered color %j", (color) => {
    expect(isSafeCssColor(color)).toBe(false);
  });
});

describe("resolveTooltipRunColor", () => {
  test("extracts mapped color from a Voronoi hover item", () => {
    const voronoiItem = {
      isVoronoi: true,
      datum: {
        fill: "#999",
        datum: { series_key: "run-1", run: "my-run", step: 10 },
      },
    };
    expect(
      resolveTooltipRunColor(voronoiItem, {
        colorField: "series_key",
        colorMap: { "run-1": "#EF4444" },
      }),
    ).toBe("#EF4444");
  });

  test("falls back to painted mark fill/stroke when key is absent from colorMap", () => {
    const barItem = {
      fill: "#3B82F6",
      datum: { key: "unmapped", label: "run-x", value: 1.2 },
    };
    expect(
      resolveTooltipRunColor(barItem, {
        colorField: "key",
        colorMap: {},
      }),
    ).toBe("#3B82F6");

    const lineItem = {
      stroke: "#10B981",
      datum: { key: "unmapped" },
    };
    expect(resolveTooltipRunColor(lineItem)).toBe("#10B981");
  });

  test("returns null for missing item or unsafe colors", () => {
    expect(resolveTooltipRunColor(null)).toBeNull();
    expect(
      resolveTooltipRunColor(
        {
          fill: 'red" onmouseover="alert(1)',
          datum: { series_key: "run-1" },
        },
        {
          colorField: "series_key",
          colorMap: { "run-1": "javascript:alert(1)" },
        },
      ),
    ).toBeNull();
  });
});

describe("createRunColorTooltip", () => {
  function attachToMockView(tooltipHelper) {
    let html = "";
    let currentHandler = (_handler, _event, _item, value) => {
      html =
        value == null || value === ""
          ? ""
          : tooltipHelper.options.formatTooltip(value);
    };
    const mockView = {
      tooltip(fn) {
        if (arguments.length === 0) return currentHandler;
        currentHandler = fn;
        return mockView;
      },
    };
    tooltipHelper.attach(mockView);
    return {
      hover(item, value) {
        currentHandler({}, {}, item, value);
        return html;
      },
    };
  }

  test("renders .run-name-with-dot and .run-dot beside the run name row only", () => {
    const helper = createRunColorTooltip({
      runLabel: "series_key",
      colorField: "series_key",
      colorMap: { "run-a": "#EF4444", "run-b": "#3B82F6" },
    });
    const harness = attachToMockView(helper);

    const html = harness.hover(
      {
        isVoronoi: true,
        datum: { fill: "#EF4444", datum: { series_key: "run-a", run: "baseline" } },
      },
      { series_key: "baseline", step: 100, loss: 0.42 },
    );

    expect(html).toContain(
      '<tr><td class="key">series_key</td><td class="value"><span class="run-name-with-dot"><span class="run-dot" style="background:#EF4444" aria-hidden="true"></span><span class="tooltip-run-name">baseline</span></span></td></tr>',
    );
    expect(html).toContain('<tr><td class="key">step</td><td class="value">100</td></tr>');
    expect(html).toContain('<tr><td class="key">loss</td><td class="value">0.42</td></tr>');
    // Only one dot in the table
    expect(html.match(/class="run-dot"/g)).toHaveLength(1);
  });

  test("escapes HTML in run names and keys and omits dot when color is unsafe or missing", () => {
    const helper = createRunColorTooltip({
      runLabel: "Run",
      colorField: "key",
      colorMap: {
        safe: "#10B981",
        bad: 'red" onclick="alert(1)',
      },
    });
    const harness = attachToMockView(helper);

    const xssHtml = harness.hover(
      { fill: "#10B981", datum: { key: "safe" } },
      { Run: '<img src=x onerror="alert(1)">&test', value: 1 },
    );
    expect(xssHtml).toContain("&lt;img src=x onerror=\"alert(1)\">&amp;test");
    expect(xssHtml).not.toContain("<img");
    expect(xssHtml).toContain('style="background:#10B981"');

    const unsafeColorHtml = harness.hover(
      { fill: "transparent", datum: { key: "bad" } },
      { Run: "bad-run", value: 2 },
    );
    expect(unsafeColorHtml).not.toContain("run-dot");
    expect(unsafeColorHtml).toContain("bad-run");
  });

  test("omits dot when runLabel is empty and resets activeColor even if base handler throws", () => {
    const helper = createRunColorTooltip({
      runLabel: "Run",
      colorField: "key",
      colorMap: { a: "#3B82F6" },
    });

    let currentHandler = () => {
      throw new Error("boom");
    };
    const mockView = {
      tooltip(fn) {
        if (arguments.length === 0) return currentHandler;
        currentHandler = fn;
        return mockView;
      },
    };
    helper.attach(mockView);

    expect(() =>
      currentHandler({}, {}, { fill: "#3B82F6", datum: { key: "a" } }, { Run: "a" }),
    ).toThrow("boom");

    // Calling formatTooltip directly afterwards must not see stale activeColor from the failed call.
    const directHtml = helper.options.formatTooltip({ Run: "a" });
    expect(directHtml).not.toContain("run-dot");
  });

  test("handles primitives, arrays, empty objects, and circular objects safely", () => {
    const helper = createRunColorTooltip({ runLabel: "Run" });
    expect(helper.options.formatTooltip("hello <world>")).toBe("hello &lt;world>");
    expect(helper.options.formatTooltip(["a", "b"])).toBe("[a, b]");
    expect(helper.options.formatTooltip({})).toBe("{}");

    const circular = { name: "x" };
    circular.self = circular;
    const html = helper.options.formatTooltip({ meta: circular });
    expect(html).toContain("[Circular]");
  });
});
