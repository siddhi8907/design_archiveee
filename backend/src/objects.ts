import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { assertTenant } from "./config";

export const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

/** Content-addressed files on local disk. Swap this class for S3/GCS later. */
export class ObjectStore {
  constructor(private readonly root: string) {}

  private file(tenant: string, hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid object hash: ${hash}`);
    return path.join(this.root, assertTenant(tenant), hash.slice(0, 2), hash);
  }

  async put(tenant: string, hash: string, bytes: Uint8Array): Promise<void> {
    const target = this.file(tenant, hash);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temp = `${target}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, bytes);
    await fs.rename(temp, target);
  }

  get(tenant: string, hash: string): Promise<Buffer> {
    return fs.readFile(this.file(tenant, hash));
  }
}
