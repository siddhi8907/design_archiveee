// Synthetic designs for trying and testing the pipeline before real exports exist.
// Several have meaningless names on purpose: only the picture says what they are.
import sharp from "sharp";
import type { ElementType, ElementV3 } from "../../plugin/src/types";
import { toClientElementId } from "../../plugin/src/utils";
import type { Archive } from "./archive";
import { sha256 } from "./objects";

interface Design {
  id: string;
  name: string;
  type: ElementType;
  size: [number, number];
  tags?: string[];
  palette: string[];
  text?: string;
  section?: string;
  set?: string;
  variants?: Record<string, string>;
  description?: string;
  svg: string;
}

const label = (x: number, y: number, size: number, fill: string, text: string, weight = 400) =>
  `<text x="${x}" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="${size}" font-weight="${weight}" fill="${fill}">${text}</text>`;
const stroke = 'fill="none" stroke="#111111" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"';

const DESIGNS: Design[] = [
  { id: "1:1", name: "icon/search", type: "icon", size: [96, 96], palette: ["#111111"], section: "Icons",
    svg: `<circle cx="42" cy="42" r="24" ${stroke}/><path d="M60 60L82 82" ${stroke}/>` },
  { id: "1:2", name: "Vector 14", type: "icon", size: [96, 96], palette: ["#111111"], section: "Icons",
    svg: `<path d="M10 18h12l10 44h40l10-32H28" ${stroke}/><circle cx="40" cy="78" r="6"/><circle cx="66" cy="78" r="6"/>` },
  { id: "1:3", name: "icon/notification-bell", type: "icon", size: [96, 96], palette: ["#111111"], section: "Icons",
    svg: `<path d="M24 66V44a24 24 0 0 1 48 0v22l8 8H16z" ${stroke}/><path d="M40 84h16" ${stroke}/>` },
  { id: "1:4", name: "Union", type: "icon", size: [96, 96], palette: ["#E5233D"], section: "Icons",
    svg: `<path d="M48 84C8 56 8 20 30 18c10 0 16 8 18 14 2-6 8-14 18-14 22 2 22 38-18 66z" fill="#E5233D"/>` },
  { id: "2:1", name: "Button", type: "component", size: [220, 64], palette: ["#2563EB", "#FFFFFF"], text: "Continue", section: "Controls",
    set: "Button", variants: { Style: "Primary", State: "Default" }, description: "Main call to action. Use once per screen.",
    svg: `<rect width="220" height="64" rx="12" fill="#2563EB"/>${label(66, 40, 22, "#FFFFFF", "Continue", 700)}` },
  { id: "2:2", name: "Button", type: "component", size: [220, 64], palette: ["#DC2626", "#FFFFFF"], text: "Delete account", section: "Controls",
    set: "Button", variants: { Style: "Destructive", State: "Default" }, description: "Irreversible actions only.",
    svg: `<rect width="220" height="64" rx="12" fill="#DC2626"/>${label(36, 40, 22, "#FFFFFF", "Delete account", 700)}` },
  { id: "2:3", name: "Switch", type: "component", size: [96, 56], palette: ["#16A34A", "#FFFFFF"], section: "Controls",
    set: "Switch", variants: { State: "On" }, description: "Turns a single setting on or off.",
    svg: `<rect width="96" height="56" rx="28" fill="#16A34A"/><circle cx="68" cy="28" r="22" fill="#FFFFFF"/>` },
  { id: "3:1", name: "Card / Product", type: "component", size: [320, 400], palette: ["#FFFFFF", "#F59E0B", "#111827"],
    text: "Ceramic mug $24 Add to bag", section: "Cards", tags: ["card"],
    svg: `<rect width="320" height="400" rx="16" fill="#FFFFFF" stroke="#D1D5DB" stroke-width="2"/><rect x="90" y="70" width="110" height="130" rx="10" fill="#F59E0B"/><path d="M200 95h24a26 26 0 0 1 0 70h-24" fill="none" stroke="#F59E0B" stroke-width="14"/>${label(24, 290, 26, "#111827", "Ceramic mug", 700)}${label(24, 330, 22, "#111827", "$24")}${label(24, 372, 20, "#111827", "Add to bag")}` },
  { id: "3:2", name: "Frame 88", type: "frame", size: [360, 440], palette: ["#FFFFFF", "#4F46E5"],
    text: "Welcome back Email Password Forgot password? Sign in", section: "Auth",
    svg: `<rect width="360" height="440" fill="#FFFFFF"/>${label(32, 64, 28, "#111827", "Welcome back", 700)}<rect x="32" y="110" width="296" height="52" rx="8" fill="#F3F4F6"/>${label(48, 143, 18, "#6B7280", "Email")}<rect x="32" y="182" width="296" height="52" rx="8" fill="#F3F4F6"/>${label(48, 215, 18, "#6B7280", "Password")}${label(32, 270, 16, "#4F46E5", "Forgot password?")}<rect x="32" y="310" width="296" height="56" rx="8" fill="#4F46E5"/>${label(148, 345, 20, "#FFFFFF", "Sign in", 700)}` },
  { id: "3:3", name: "Pricing table", type: "frame", size: [640, 360], palette: ["#F8FAFC", "#0EA5E9"],
    text: "Free $0 Pro $12 per month Team $40 Choose plan", section: "Marketing",
    svg: `<rect width="640" height="360" fill="#F8FAFC"/>${["Free|$0", "Pro|$12", "Team|$40"].map((p, i) => { const [n, c] = p.split("|"); const x = 20 + i * 205; return `<rect x="${x}" y="30" width="190" height="300" rx="12" fill="#FFFFFF" stroke="#0EA5E9"/>${label(x + 24, 80, 24, "#0F172A", n, 700)}${label(x + 24, 140, 40, "#0EA5E9", c, 700)}`; }).join("")}` },
  { id: "4:1", name: "Frame 12", type: "illustration", size: [480, 320], palette: ["#7DD3FC", "#FDE047", "#15803D"], section: "Artwork",
    svg: `<rect width="480" height="320" fill="#7DD3FC"/><circle cx="380" cy="70" r="36" fill="#FDE047"/><path d="M0 320L150 90L280 320z" fill="#64748B"/><path d="M180 320L330 130L480 320z" fill="#475569"/><path d="M112 148L150 90L183 148L150 134z" fill="#FFFFFF"/><rect y="280" width="480" height="40" fill="#15803D"/>` },
  { id: "4:2", name: "Group 5", type: "illustration", size: [320, 320], palette: ["#FB923C", "#FFFFFF", "#111111"], section: "Artwork",
    svg: `<path d="M80 130L80 50L135 95zM240 130L240 50L185 95z" fill="#FB923C"/><circle cx="160" cy="170" r="100" fill="#FB923C"/><circle cx="122" cy="150" r="13"/><circle cx="198" cy="150" r="13"/><path d="M148 185h24l-12 14z" fill="#F472B6"/><path d="M160 199q-18 24-36 8M160 199q18 24 36 8M40 170l60 10M40 205l60-8M280 170l-60 10M280 205l-60-8" fill="none" stroke="#111111" stroke-width="5"/>` },
  { id: "5:1", name: "logo/wordmark-white", type: "logo", size: [300, 100], palette: ["#FFFFFF"], text: "northwind", section: "Brand",
    svg: label(20, 66, 52, "#FFFFFF", "northwind", 700) },
  { id: "6:1", name: "insta_post_summer", type: "social-post", size: [540, 540], palette: ["#F97316", "#FFFFFF"],
    text: "SUMMER SALE 50% off everything", tags: ["promo"], section: "Campaigns",
    svg: `<rect width="540" height="540" fill="#F97316"/><circle cx="420" cy="120" r="70" fill="#FDE047"/>${label(40, 270, 64, "#FFFFFF", "SUMMER", 700)}${label(40, 350, 84, "#FFFFFF", "SALE", 700)}${label(40, 430, 34, "#FFFFFF", "50% off everything")}` },
  { id: "6:2", name: "insta_post_hiring", type: "social-post", size: [540, 540], palette: ["#111827", "#A3E635"],
    text: "We are hiring designers. Apply now", section: "Campaigns",
    svg: `<rect width="540" height="540" fill="#111827"/>${label(40, 240, 60, "#A3E635", "We are", 700)}${label(40, 320, 84, "#A3E635", "hiring", 700)}${label(40, 420, 32, "#FFFFFF", "designers. Apply now")}` },
  { id: "7:1", name: "Chart", type: "component", size: [400, 260], palette: ["#6366F1", "#E5E7EB"], text: "Revenue Jan Feb Mar Apr", section: "Data",
    svg: `<rect width="400" height="260" fill="#FFFFFF"/>${[90, 140, 110, 180].map((h, i) => `<rect x="${50 + i * 85}" y="${220 - h}" width="50" height="${h}" fill="#6366F1"/>`).join("")}<path d="M30 220h350" stroke="#9CA3AF" stroke-width="3"/>` },
];

// One phone screen with its parts, to show screen search ("login screen with blue button").
// Kept in its own tenant so the element eval above keeps measuring the same 16 designs.
const SCREEN_DESIGNS: Design[] = [
  { id: "8:1", name: "logo/northwind-mark", type: "logo", size: [120, 120], palette: ["#2563EB"], section: "Login – Mobile",
    svg: `<circle cx="60" cy="60" r="52" fill="#2563EB"/>${label(38, 78, 52, "#FFFFFF", "N", 700)}` },
  { id: "8:2", name: "input/email", type: "component", size: [320, 56], palette: ["#F3F4F6", "#6B7280"], text: "Email address",
    section: "Login – Mobile", svg: `<rect width="320" height="56" rx="10" fill="#F3F4F6"/>${label(18, 35, 18, "#6B7280", "Email address")}` },
  { id: "8:3", name: "button/sign-in", type: "component", size: [320, 56], palette: ["#2563EB", "#FFFFFF"], text: "Sign in",
    section: "Login – Mobile", svg: `<rect width="320" height="56" rx="10" fill="#2563EB"/>${label(126, 36, 20, "#FFFFFF", "Sign in", 700)}` },
  { id: "8:4", name: "illustration/welcome", type: "illustration", size: [320, 200], palette: ["#DBEAFE", "#F59E0B"],
    section: "Login – Mobile", svg: `<rect width="320" height="200" rx="16" fill="#DBEAFE"/><circle cx="160" cy="100" r="54" fill="#F59E0B"/>` },
];

export function loadDemo(archive: Archive, tenant: string): Promise<number> {
  return load(archive, tenant, DESIGNS, "SyntheticDemo", "Synthetic demo", "demo-1");
}

export function loadScreenDemo(archive: Archive, tenant: string): Promise<number> {
  return load(archive, tenant, SCREEN_DESIGNS, "SyntheticScreens", "Synthetic screens", "demo-screens-1");
}

async function load(
  archive: Archive, tenant: string, designs: Design[], fileKey: string, fileName: string, clientBatchId: string,
): Promise<number> {
  const exportedAt = "2026-01-01T00:00:00.000Z";
  const { batchId } = await archive.createBatch(tenant, { fileKey, fileName, elementCount: designs.length, clientBatchId });
  for (const d of designs) {
    const [width, height] = d.size;
    const png = await sharp(Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${d.svg}</svg>`,
    )).png().toBuffer();
    const hash = sha256(png);
    const clientElementId = toClientElementId(d.id);
    const section = d.section ?? "Misc";
    const element: ElementV3 = {
      id: d.id, clientElementId, name: d.name, elementType: d.type,
      classification: { reason: "synthetic demo" },
      categoryTags: [d.type, ...(d.tags ?? [])],
      dimensions: { width, height, aspectRatio: +(width / height).toFixed(3) },
      renders: { png1x: { width, height, scale: 1 } },
      fonts: d.text ? [{ family: "Helvetica", styles: ["Regular"], weights: [400], uses: 1 }] : [],
      palette: d.palette, textContent: d.text ?? "", textTruncated: false,
      tokens: { fonts: [], fontWeights: [], palette: d.palette, aggregatedText: d.text ?? "" },
      nodeType: d.set ? "COMPONENT" : "FRAME",
      nodePath: ["Page 1", section, d.name], nodePathIds: ["0:1", `s:${section}`, d.id],
      component: d.set
        ? { key: `demo-${d.id}`, setId: `set:${d.set}`, setName: d.set, variantProperties: d.variants ?? null, description: d.description ?? null }
        : null,
      deepLink: null, pageName: "Page 1", fileKey, creator: null, exportedAt,
      contentHash: `sha256:${hash}`, contentHashScope: "png_1x",
      assetFiles: { png1x: { filename: `${clientElementId}.png`, mime: "image/png", bytes: png.length, sha256: hash, status: "ok" } },
      flags: { hasRaster: false, hasEffects: false, hasMissingFont: false, isMasked: false, isTopLevel: false, isTransparent: true, oversize: false },
      source: { discoveredBy: "heuristic", scanRootId: d.id, granularity: "balanced" },
      decision: { boundary: "complete_asset", signals: [], reviewRequired: false },
      boundingBox: { x: 0, y: 0, width, height }, archiveStatus: "new", warnings: [],
    };
    const { committed } = await archive.stageElement(tenant, batchId, element);
    if (committed) continue;
    await archive.stageAsset(tenant, batchId, clientElementId, "png1x", png);
    await archive.commitElement(tenant, batchId, clientElementId);
  }
  await archive.completeBatch(tenant, batchId, null);
  return designs.length;
}
