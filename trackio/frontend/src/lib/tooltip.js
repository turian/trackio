import { Handler, escapeHTML, formatValue, stringify } from "vega-tooltip";

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const FUNC_COLOR_RE =
  /^(?:rgba?|hsla?)\(\s*[\d.+%-]+(?:deg|rad|grad|turn)?(?:\s*(?:,|\/)\s*|\s+)[\d.+%-]+(?:\s*(?:,|\/)\s*|\s+)[\d.+%-]+(?:\s*(?:,|\/)\s*[\d.+%-]+)?\s*\)$/i;
const NAMED_COLOR_RE = /^[a-zA-Z]{3,24}$/;
const UNRENDERED_COLORS = new Set([
  "none",
  "transparent",
  "inherit",
  "initial",
  "unset",
  "currentcolor",
]);

export function isSafeCssColor(color) {
  if (typeof color !== "string") return false;
  const trimmed = color.trim();
  if (!trimmed) return false;
  if (HEX_COLOR_RE.test(trimmed) || FUNC_COLOR_RE.test(trimmed)) return true;
  if (NAMED_COLOR_RE.test(trimmed) && !UNRENDERED_COLORS.has(trimmed.toLowerCase())) {
    return true;
  }
  return false;
}

export function resolveTooltipRunColor(item, { colorField = "", colorMap = {} } = {}) {
  const markItem = item?.isVoronoi ? item.datum : item;
  const rawDatum = markItem?.datum;
  if (colorField && rawDatum && Object.hasOwn(rawDatum, colorField)) {
    const mapped = colorMap?.[rawDatum[colorField]];
    if (isSafeCssColor(mapped)) return mapped.trim();
  }
  const painted = markItem?.fill || markItem?.stroke;
  if (isSafeCssColor(painted)) return painted.trim();
  return null;
}

function isObjectValue(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Format a Vega tooltip value, prepending Trackio's `.run-dot` swatch beside
 * the run name row when a safe CSS color is active and delegating all other
 * shapes and rows directly to `vega-tooltip`'s `formatValue`.
 */
export function formatTooltipWithRunColor(
  value,
  {
    runLabel = "",
    color = null,
    valueToHtml = escapeHTML,
    maxDepth = 2,
    baseURL = "",
  } = {},
) {
  const safeColor = runLabel && isSafeCssColor(color) ? color.trim() : null;
  if (!safeColor || !isObjectValue(value) || !Object.hasOwn(value, runLabel)) {
    return formatValue(value, valueToHtml, maxDepth, baseURL);
  }

  const { title, image, ...rest } = value;
  const headerObj = {};
  if (title) headerObj.title = title;
  if (image) headerObj.image = image;
  let content =
    Object.keys(headerObj).length > 0
      ? formatValue(headerObj, valueToHtml, maxDepth, baseURL)
      : "";

  const keys = Object.keys(rest);
  if (keys.length > 0) {
    content += "<table>";
    for (const key of keys) {
      let val = rest[key];
      if (val === undefined) continue;
      if (isObjectValue(val) || Array.isArray(val)) {
        val = stringify(val, maxDepth);
      }
      const escapedKey = valueToHtml(key);
      const escapedVal = valueToHtml(val);
      if (key === runLabel) {
        content +=
          `<tr><td class="key">${escapedKey}</td>` +
          `<td class="value"><span class="run-name-with-dot">` +
          `<span class="run-dot" style="background:${safeColor}" aria-hidden="true"></span>` +
          `<span class="tooltip-run-name">${escapedVal}</span>` +
          `</span></td></tr>`;
      } else {
        content += `<tr><td class="key">${escapedKey}</td><td class="value">${escapedVal}</td></tr>`;
      }
    }
    content += "</table>";
  }

  return content || "{}";
}

/**
 * Build a Vega tooltip handler function that wraps `vega-tooltip`'s `Handler`
 * and passes directly to `vega-embed`'s `tooltip` option so Vega installs it
 * once before initial render without resetting the renderer.
 */
export function createRunColorTooltipHandler({
  getRunLabel,
  getColorField,
  getColorMap,
  createBaseHandler = (options) => new Handler(options).call,
} = {}) {
  let activeColor = null;

  const formatTooltip = (value, valueToHtml = escapeHTML, maxDepth = 2, baseURL = "") =>
    formatTooltipWithRunColor(value, {
      runLabel: getRunLabel?.() || "",
      color: activeColor,
      valueToHtml,
      maxDepth,
      baseURL,
    });

  const baseHandler = createBaseHandler({ formatTooltip });

  return function runColorTooltipHandler(handler, event, item, value) {
    const runLabel = getRunLabel?.() || "";
    activeColor =
      runLabel && value != null && value !== ""
        ? resolveTooltipRunColor(item, {
            colorField: getColorField?.() || "",
            colorMap: getColorMap?.() || {},
          })
        : null;
    try {
      return baseHandler(handler, event, item, value);
    } finally {
      activeColor = null;
    }
  };
}
