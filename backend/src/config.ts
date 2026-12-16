import { fileURLToPath } from "node:url";
import path from "node:path";

export const DATA_DIR = process.env.DEZ_DATA_DIR
  ? path.resolve(process.env.DEZ_DATA_DIR)
  : fileURLToPath(new URL("../data", import.meta.url));

export const DATABASE_URL = process.env.DATABASE_URL;
export const HOST = process.env.DEZ_HOST ?? "127.0.0.1";
export const PORT = Number(process.env.DEZ_PORT ?? 8787);
export const DEFAULT_TENANT = "default";

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Tenant ids become directory names, so the format is strict. */
export function assertTenant(tenant: string): string {
  if (!TENANT_PATTERN.test(tenant)) throw new Error(`Invalid tenant id: ${JSON.stringify(tenant)}`);
  return tenant;
}

/** DEZ_TOKENS="tenant-a=secret1,tenant-b=secret2" → token → tenant. */
export function parseTokens(raw = process.env.DEZ_TOKENS ?? ""): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const entry of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const split = entry.indexOf("=");
    const token = entry.slice(split + 1).trim();
    if (split < 1 || !token) throw new Error("DEZ_TOKENS entries must look like tenant=token");
    tokens.set(token, assertTenant(entry.slice(0, split).trim()));
  }
  return tokens;
}
