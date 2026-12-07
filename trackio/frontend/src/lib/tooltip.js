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

function stringifyValue(obj, maxDepth = 2) {
  const stack = [];
  return JSON.stringify(obj, function (_key, value) {
    if (typeof value !== "object" || value === null) return value;
    const pos = stack.indexOf(this) + 1;
    stack.length = pos;
    if (stack.length > maxDepth) return "[Object]";
    if (stack.indexOf(value) >= 0) return "[Circular]";
    stack.push(value);
    return value;
  });
}

function defaultEscapeHtml(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

function isObjectValue(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Create Vega-Embed tooltip options and a view-attachment wrapper that renders
 * Trackio's `.run-dot` swatch beside the run name row inside `#vg-tooltip-element`.
 *
 * Keeps vega-tooltip's positioning, theming, escaping, and fullscreen DOM behavior
 * intact without importing `vega-tooltip` directly.
 */
export function createRunColorTooltip({
  runLabel = "",
  getRunLabel = null,
  colorField = "",
  getColorField = null,
  colorMap = {},
  getColorMap = null,
} = {}) {
  let activeColor = null;

  const resolveLabel = () => (typeof getRunLabel === "function" ? getRunLabel() : runLabel);
  const resolveField = () => (typeof getColorField === "function" ? getColorField() : colorField);
  const resolveMap = () => (typeof getColorMap === "function" ? getColorMap() : colorMap);

  function formatTooltip(value, valueToHtml = defaultEscapeHtml, maxDepth = 2, baseURL = "") {
    if (Array.isArray(value)) {
      return `[${value
        .map((v) => valueToHtml(typeof v === "string" ? v : stringifyValue(v, maxDepth)))
        .join(", ")}]`;
    }
    if (isObjectValue(value)) {
      let content = "";
      const { title, image, ...rest } = value;
      if (title) {
        content += `<h2>${valueToHtml(title)}</h2>`;
      }
      if (image) {
        const base = baseURL || (typeof location !== "undefined" ? location.href : undefined);
        try {
          const parsed = new URL(valueToHtml(image), base);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            content += `<img src="${parsed.href}">`;
          }
        } catch {
          // Ignore malformed image URLs
        }
      }
      const keys = Object.keys(rest);
      const targetRunLabel = resolveLabel();
      const dotColor = targetRunLabel && isSafeCssColor(activeColor) ? activeColor : null;
      if (keys.length > 0) {
        content += "<table>";
        for (const key of keys) {
          let val = rest[key];
          if (val === undefined) continue;
          if (isObjectValue(val) || Array.isArray(val)) {
            val = stringifyValue(val, maxDepth);
          }
          const escapedKey = valueToHtml(key);
          const escapedVal = valueToHtml(val);
          if (dotColor && key === targetRunLabel) {
            content +=
              `<tr><td class="key">${escapedKey}</td>` +
              `<td class="value"><span class="run-name-with-dot">` +
              `<span class="run-dot" style="background:${dotColor}" aria-hidden="true"></span>` +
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
    return valueToHtml(value);
  }

  function attach(view) {
    if (!view || typeof view.tooltip !== "function") return;
    const baseHandler = view.tooltip();
    if (typeof baseHandler !== "function") return;
    view.tooltip((handler, event, item, value) => {
      const targetRunLabel = resolveLabel();
      activeColor =
        targetRunLabel && value != null && value !== ""
          ? resolveTooltipRunColor(item, {
              colorField: resolveField(),
              colorMap: resolveMap(),
            })
          : null;
      try {
        return baseHandler(handler, event, item, value);
      } finally {
        activeColor = null;
      }
    });
  }

  return {
    options: { formatTooltip },
    attach,
  };
}
