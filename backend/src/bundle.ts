import { unzipSync } from "fflate";
import type { Envelope } from "../../plugin/src/types";
import { ArchiveError, ASSET_KINDS, parseJson, type Archive } from "./archive";
import { sha256 } from "./objects";

const MAX_TOTAL = 200 * 1024 * 1024; // same budget as the plugin's ZIP writer

export interface ImportReport {
  batchId: string;
  alreadyImported: boolean;
  stored: number;
  statuses: Record<string, number>;
  failed: Array<{ id: string; error: string }>;
}

/** Import a plugin ZIP through the same staging and commit path as live uploads. */
export async function importBundle(archive: Archive, tenant: string, zip: Buffer): Promise<ImportReport> {
  let total = 0;
  const files = unzipSync(zip, {
    filter: (file) => {
      if (file.name !== "metadata.json" && !file.name.startsWith("assets/")) return false;
      total += file.originalSize;
      if (total > MAX_TOTAL) throw new Error("Bundle is larger than 200 MiB uncompressed");
      return true;
    },
  });
  if (!files["metadata.json"]) throw new Error("Bundle has no metadata.json");
  const envelope = parseJson(Buffer.from(files["metadata.json"]).toString("utf8")) as Envelope;
  if (envelope.schemaVersion !== 3) {
    throw new Error(`Bundle uses schema version ${envelope.schemaVersion}; re-export it with the current plugin (version 3)`);
  }

  const { batchId, existing } = await archive.createBatch(tenant, {
    fileKey: envelope.fileKey,
    fileName: envelope.fileName,
    scope: envelope.scope,
    elementCount: envelope.elements.length,
    pluginVersion: envelope.pluginVersion,
    clientBatchId: `zip:${sha256(zip)}`,
  });

  const statuses: Record<string, number> = {};
  const failed: ImportReport["failed"] = [];
  const uploaded: string[] = [];
  let alreadyImported = existing;
  for (const element of envelope.elements) {
    try {
      await archive.stageElement(tenant, batchId, element);
      for (const kind of ASSET_KINDS) {
        const file = element.assetFiles[kind];
        if (!file || (file.status ?? "ok") !== "ok") continue;
        const bytes = files[`assets/${file.filename}`];
        if (!bytes) throw new Error(`Bundle is missing assets/${file.filename}`);
        await archive.stageAsset(tenant, batchId, element.clientElementId, kind, Buffer.from(bytes));
      }
      const result = await archive.commitElement(tenant, batchId, element.clientElementId);
      if (!result.alreadyCommitted) alreadyImported = false;
      const status = result.stale ? "stale" : result.archiveStatus;
      statuses[status] = (statuses[status] ?? 0) + 1;
      uploaded.push(element.id);
    } catch (err) {
      if (!(err instanceof ArchiveError) && !(err as Error).message.startsWith("Bundle is missing")) throw err;
      failed.push({ id: element.id, error: (err as Error).message });
    }
  }
  // Left open when something failed, so importing the same file again can finish the job.
  if (!failed.length) {
    await archive.completeBatch(tenant, batchId, { uploaded, failed, exportReport: envelope.exportReport ?? null });
  }
  return { batchId, alreadyImported, stored: uploaded.length, statuses, failed };
}
