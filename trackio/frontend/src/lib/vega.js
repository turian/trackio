export const HOVER_COLOR_FIELD = "__trackio_hover_color";
export const HOVER_DASH_FIELD = "__trackio_hover_dash";

export function escapeVegaField(field) {
  return field.replace(/[.\\[\]'"]/g, "\\$&");
}

export function buildHoverSeriesConfig({ colorField = "", dashField = "" } = {}) {
  const transforms = [];
  const fields = [];
  if (colorField) {
    transforms.push({
      calculate: `datum[${JSON.stringify(colorField)}]`,
      as: HOVER_COLOR_FIELD,
    });
    fields.push(HOVER_COLOR_FIELD);
  }
  if (dashField) {
    transforms.push({
      calculate: `datum[${JSON.stringify(dashField)}]`,
      as: HOVER_DASH_FIELD,
    });
    fields.push(HOVER_DASH_FIELD);
  }
  return { transforms, fields };
}
