import { describe, expect, test } from "vitest";
import {
  createRunColorTooltipHandler,
  formatTooltipWithRunColor,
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

describe("formatTooltipWithRunColor", () => {
  test("renders .run-name-with-dot and .run-dot beside the run name row only", () => {
    const html = formatTooltipWithRunColor(
      { series_key: "baseline", step: 100, loss: 0.42 },
      { runLabel: "series_key", color: "#EF4444" },
    );

    expect(html).toContain(
      '<tr><td class="key">series_key</td><td class="value"><span class="run-name-with-dot"><span class="run-dot" style="background:#EF4444" aria-hidden="true"></span><span class="tooltip-run-name">baseline</span></span></td></tr>',
    );
    expect(html).toContain('<tr><td class="key">step</td><td class="value">100</td></tr>');
    expect(html).toContain('<tr><td class="key">loss</td><td class="value">0.42</td></tr>');
    expect(html.match(/class="run-dot"/g)).toHaveLength(1);
  });

  test("escapes HTML in run names and keys and omits dot when color is unsafe or missing", () => {
    const xssHtml = formatTooltipWithRunColor(
      { Run: '<img src=x onerror="alert(1)">&test', value: 1 },
      { runLabel: "Run", color: "#10B981" },
    );
    expect(xssHtml).toContain('&lt;img src=x onerror="alert(1)">&amp;test');
    expect(xssHtml).not.toContain("<img");
    expect(xssHtml).toContain('style="background:#10B981"');

    const unsafeHtml = formatTooltipWithRunColor(
      { Run: "bad-run", value: 2 },
      { runLabel: "Run", color: 'red" onclick="alert(1)' },
    );
    expect(unsafeHtml).not.toContain("run-dot");
    expect(unsafeHtml).toContain("bad-run");
  });

  test("preserves title and handles primitives, arrays, empty objects, and circular objects safely", () => {
    const withTitle = formatTooltipWithRunColor(
      { title: "Loss", Run: "run-1", value: 0.5 },
      { runLabel: "Run", color: "#3B82F6" },
    );
    expect(withTitle).toContain("<h2>Loss</h2>");
    expect(withTitle).toContain('style="background:#3B82F6"');

    expect(formatTooltipWithRunColor("hello <world>", { runLabel: "Run", color: "#3B82F6" })).toBe(
      "hello &lt;world>",
    );
    expect(formatTooltipWithRunColor(["a", "b"], { runLabel: "Run", color: "#3B82F6" })).toBe(
      "[a, b]",
    );
    expect(formatTooltipWithRunColor({}, { runLabel: "Run", color: "#3B82F6" })).toBe("{}");

    const circular = { name: "x" };
    circular.self = circular;
    const html = formatTooltipWithRunColor(
      { Run: "run-1", meta: circular },
      { runLabel: "Run", color: "#3B82F6" },
    );
    expect(html).toContain("[Circular]");
  });
});

describe("createRunColorTooltipHandler", () => {
  test("passes resolved run color into formatTooltip and clears it even if base handler throws", () => {
    let lastHtml = "";
    let capturedFormatTooltip = null;
    let shouldThrow = false;

    const wrapped = createRunColorTooltipHandler({
      getRunLabel: () => "Run",
      getColorField: () => "key",
      getColorMap: () => ({ a: "#3B82F6" }),
      createBaseHandler: ({ formatTooltip }) => {
        capturedFormatTooltip = formatTooltip;
        return (_handler, _event, _item, value) => {
          if (shouldThrow) throw new Error("boom");
          lastHtml = value == null || value === "" ? "" : formatTooltip(value);
        };
      },
    });

    wrapped({}, {}, { fill: "#3B82F6", datum: { key: "a" } }, { Run: "alpha", value: 1 });
    expect(lastHtml).toContain('style="background:#3B82F6"');
    expect(lastHtml).toContain("alpha");

    shouldThrow = true;
    expect(() =>
      wrapped({}, {}, { fill: "#3B82F6", datum: { key: "a" } }, { Run: "alpha" }),
    ).toThrow("boom");

    // Calling formatTooltip outside an active hover must not see stale activeColor.
    expect(capturedFormatTooltip({ Run: "alpha" })).not.toContain("run-dot");
  });
});
