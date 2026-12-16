import type { ElementV3 } from "../../plugin/src/types";

/** Bump when buildDocument changes meaning; it is part of the stored model id. */
export const DOCUMENT_VERSION = "doc1";

const GENERIC_NAME =
  /^(frame|group|rectangle|ellipse|polygon|star|line|vector|union|subtract|section|component|instance|page|image|img|slice|mask group|untitled|download)[\s\d()._-]*$/i;

export interface IndexText {
  /** Highest keyword weight: what the designer called it. */
  title: string;
  /** Type, tags, component information. */
  labels: string;
  /** Visible copy, location and colours. */
  body: string;
  /** Readable text for the embedding model. */
  document: string;
}

/** "logo/primaryButton_v2" → "logo primary Button v2", so each word is searchable. */
export function splitName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[/_\-.:=,|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function isGenericName(name: string): boolean {
  return GENERIC_NAME.test(name.trim());
}

/** Coarse names let "orange poster" match a record that only knows #F98510. */
export function colourName(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const lightness = (max + min) / 2;
  if (lightness < 0.06) return "black";
  if (lightness > 0.95) return "white";
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  if (saturation < 0.12) return "grey";
  const raw = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  const hue = (raw * 60 + 360) % 360;
  if (hue < 15 || hue >= 345) return lightness > 0.7 ? "pink" : "red";
  if (hue < 45) return lightness < 0.35 ? "brown" : "orange";
  if (hue < 70) return "yellow";
  if (hue < 165) return "green";
  if (hue < 195) return "teal";
  if (hue < 255) return "blue";
  if (hue < 290) return "purple";
  return "pink";
}

/** No ids, hashes, timestamps, diagnostics or exporter identity (see backend handoff). */
export function buildDocument(element: ElementV3): IndexText {
  const { component } = element;
  const title = isGenericName(element.name) ? "" : splitName(element.name);
  const location = [...new Set([element.pageName, ...element.nodePath.slice(0, -1)])]
    .filter((name) => name && !isGenericName(name))
    .map(splitName);
  const colours = [...new Set(element.palette.map(colourName))];
  const variants = Object.entries(component?.variantProperties ?? {}).map(([k, v]) => `${k} ${v}`);
  const type = element.elementType === "unknown" ? "" : splitName(element.elementType);
  const tags = element.categoryTags.map(splitName);
  const setName = component?.setName ? splitName(component.setName) : "";

  const lines: Array<[string, string]> = [
    ["", title],
    ["Type", type],
    ["Component", [setName, ...variants].filter(Boolean).join(", ")],
    ["Description", component?.description ?? ""],
    ["Tags", tags.join(", ")],
    ["Colours", colours.join(", ")],
    ["Found in", location.join(" > ")],
    ["Text", element.textContent],
  ];
  return {
    title,
    labels: [type, setName, ...variants, component?.description ?? "", ...tags].filter(Boolean).join(" "),
    body: [...colours, ...location, element.textContent].filter(Boolean).join(" "),
    document: lines
      .filter(([, value]) => value)
      .map(([label, value]) => (label ? `${label}: ${value}` : value))
      .join("\n"),
  };
}
