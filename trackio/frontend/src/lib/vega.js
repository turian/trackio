export const HOVER_COLOR_FIELD = "__trackio_hover_color";
export const HOVER_DASH_FIELD = "__trackio_hover_dash";

export function escapeVegaField(field) {
  return field.replace(/[.\\[\]'"]/g, "\\$&");
}

function vegaStringLiteral(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Build Vega-Lite selection fields and optional alias transforms for identifying
 * the hovered curve. Simple field names are referenced directly with zero extra
 * formula overhead; fields containing Vega accessor metacharacters (dots,
 * brackets, quotes, backslashes) are aliased to safe synthetic fields so
 * Vega-Lite's point selection does not split or mis-index nested paths.
 */
export function buildHoverSeriesConfig({ colorField = "", dashField = "" } = {}) {
  const transforms = [];
  const fields = [];

  for (const [rawField, alias] of [
    [colorField, HOVER_COLOR_FIELD],
    [dashField, HOVER_DASH_FIELD],
  ]) {
    if (!rawField) continue;
    if (escapeVegaField(rawField) !== rawField) {
      transforms.push({
        calculate: `datum[${vegaStringLiteral(rawField)}]`,
        as: alias,
      });
      fields.push(alias);
    } else {
      fields.push(rawField);
    }
  }

  return { transforms, fields };
}
