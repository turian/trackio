import { field as vegaField } from "vega";
import { describe, expect, test } from "vitest";

import {
  HOVER_COLOR_FIELD,
  HOVER_DASH_FIELD,
  buildHoverSeriesConfig,
  escapeVegaField,
} from "./vega.js";

describe("escapeVegaField", () => {
  test("leaves simple field names unchanged", () => {
    expect(escapeVegaField("train_loss")).toBe("train_loss");
  });

  test.each([
    "trainer.compute_loss",
    "metrics[0]",
    "literal\\backslash",
    'say "hi"',
    "it's",
    "profiling/Time taken: GRPOTrainer.compute_loss",
  ])("makes the literal field %s accessible to Vega", (field) => {
    const row = { [field]: 0.25 };

    expect(vegaField(escapeVegaField(field))(row)).toBe(0.25);
  });
});

describe("buildHoverSeriesConfig", () => {
  test("returns empty config when neither color nor dash field is provided", () => {
    expect(buildHoverSeriesConfig()).toEqual({ transforms: [], fields: [] });
  });

  test("references simple field names directly with zero calculate transforms", () => {
    expect(
      buildHoverSeriesConfig({
        colorField: "series_key",
        dashField: "device",
      }),
    ).toEqual({
      transforms: [],
      fields: ["series_key", "device"],
    });
  });

  test("aliases fields containing Vega metacharacters and escapes line separators", () => {
    const config = buildHoverSeriesConfig({
      colorField: "run.key\u2028v1",
      dashField: "device[0]",
    });

    expect(config).toEqual({
      transforms: [
        { calculate: 'datum["run.key\\u2028v1"]', as: HOVER_COLOR_FIELD },
        { calculate: 'datum["device[0]"]', as: HOVER_DASH_FIELD },
      ],
      fields: [HOVER_COLOR_FIELD, HOVER_DASH_FIELD],
    });
  });
});
