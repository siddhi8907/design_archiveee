import { randomUUID } from "node:crypto";
import fs from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ArchiveStatus, AssetKind, ElementV3 } from "../../plugin/src/types";
import type { Db, Queryable } from "./db";
import { buildDocument } from "./document";
import { sha256, type ObjectStore } from "./objects";
import { refreshScreen, screenNodeOf } from "./screens";

export const ASSET_KINDS: readonly AssetKind[] = ["png1x", "png2x", "svg"];
export const MAX_METADATA_BYTES = 64 * 1024;
export const MAX_PNG_BYTES = 8 * 1024 * 1024;
export const MAX_SVG_BYTES = 1024 * 1024;

/** An error with a deliberate HTTP status. `body` is merged into the JSON reply. */
export class ArchiveError extends Error {
  constructor(readonly status: number, message: string, readonly body: Record<string, unknown> = {}) {
    super(message);
  }
}

// The plugin's schema file is the single source of truth for element records.
const schema = JSON.parse(
  fs.readFileSync(new URL("../../plugin/schema/element-v3.schema.json", import.meta.url), "utf8"),
);
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(schema);
const validateElement = ajv.getSchema(`${schema.$id}#/$defs/element`)!;

/**
 * Postgres rejects NUL and lone surrogates. The latter do occur: the plugin caps text
 * at a fixed number of UTF-16 units, which can cut an emoji in half.
 */
export function parseJson(text: string): any {
  try {
    return JSON.parse(text, (_key, value) =>
      typeof value === "string" ? value.replaceAll("\0", "").toWellFormed() : value,
    );
  } catch {
    throw new ArchiveError(400, "Invalid JSON body");
  }
}

export interface BatchInput {
  fileKey: string | null;
  fileName: string;
  scope?: unknown;
  elementCount?: number;
  pluginVersion?: string;
  clientBatchId?: string | null;
}

interface Batch {
  id: string;
  file_id: string;
  file_key: string | null;
  completed_at: Date | null;
}

export class Archive {
  constructor(
    private readonly db: Db,
    private readonly objects: ObjectStore,
  ) {}

  async createBatch(tenant: string, input: BatchInput): Promise<{ batchId: string; existing: boolean }> {
    const fileKey = input.fileKey?.trim() || null;
    const clientBatchId = input.clientBatchId || null;
    return this.db.tx(async (q) => {
      if (clientBatchId) {
        const [found] = await q.query("select id from batches where tenant_id = $1 and client_batch_id = $2", [
          tenant, clientBatchId,
        ]);
        if (found) return { batchId: found.id, existing: true };
      }
      const [file] = await q.query(
        `insert into files (id, tenant_id, file_key, name) values ($1, $2, $3, $4)
         on conflict (tenant_id, file_key) do update set name = excluded.name, updated_at = now()
         returning id`,
        [`fil_${randomUUID()}`, tenant, fileKey, input.fileName],
      );
      const batchId = `btc_${randomUUID()}`;
      await q.query(
        `insert into batches (id, tenant_id, file_id, client_batch_id, plugin_version, scope, element_count)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [batchId, tenant, file.id, clientBatchId, input.pluginVersion ?? null,
          JSON.stringify(input.scope ?? null), input.elementCount ?? 0],
      );
      return { batchId, existing: false };
    });
  }

  async stageElement(
    tenant: string,
    batchId: string,
    element: ElementV3,
  ): Promise<{ elementUid: string; existing: boolean; committed: boolean }> {
    if (!validateElement(element)) {
      const details = validateElement.errors!.slice(0, 10).map((e) => `${e.instancePath || "/"} ${e.message}`);
      throw new ArchiveError(400, `Element does not match schema v3: ${details.join("; ")}`);
    }
    return this.db.tx(async (q) => {
      const batch = await this.batch(q, tenant, batchId);
      if ((element.fileKey?.trim() || null) !== batch.file_key) {
        throw new ArchiveError(400, "Element fileKey differs from the batch fileKey");
      }
      const elementUid = uid(batch.file_id, element.id);
      const staged = await this.staged(q, batchId, element.clientElementId);
      if (staged?.committed_at) {
        if (staged.metadata.contentHash !== element.contentHash) {
          throw new ArchiveError(409, "Element conflict: already committed with a different contentHash", {
            conflict: true,
          });
        }
        return { elementUid, existing: true, committed: true };
      }
      assertOpen(batch);
      await q.query(
        `insert into staged_elements (batch_id, client_element_id, metadata) values ($1, $2, $3)
         on conflict (batch_id, client_element_id) do update set metadata = excluded.metadata`,
        [batchId, element.clientElementId, JSON.stringify(element)],
      );
      return { elementUid, existing: Boolean(staged), committed: false };
    });
  }

  async stageAsset(
    tenant: string,
    batchId: string,
    clientElementId: string,
    kind: AssetKind,
    bytes: Buffer,
    claimedHash?: string,
  ): Promise<{ sha256: string; bytes: number; deduped: boolean; alreadyStaged: boolean }> {
    const limit = kind === "svg" ? MAX_SVG_BYTES : MAX_PNG_BYTES;
    if (bytes.length > limit) throw new ArchiveError(413, `${kind} asset exceeds ${limit} bytes`);

    const hash = sha256(bytes);
    if (claimedHash && claimedHash.replace(/^sha256:/, "") !== hash) {
      throw new ArchiveError(400, "SHA-256 mismatch: Idempotency-Key does not match the uploaded bytes");
    }
    const size = kind === "svg" ? checkSvg(bytes) : readPngSize(bytes);

    const batch = await this.batch(this.db, tenant, batchId);
    const staged = await this.staged(this.db, batchId, clientElementId);
    if (!staged) throw new ArchiveError(400, "Element metadata must be uploaded before assets");
    const declared = (staged.metadata as ElementV3).assetFiles[kind]?.sha256;
    if (declared && declared !== hash) {
      throw new ArchiveError(400, `${kind} bytes do not match the sha256 declared in the metadata`);
    }

    const result = { sha256: `sha256:${hash}`, bytes: bytes.length };
    const [previous] = await this.db.query(
      "select sha256 from staged_assets where batch_id = $1 and client_element_id = $2 and kind = $3",
      [batchId, clientElementId, kind],
    );
    if (previous?.sha256 === hash) return { ...result, deduped: true, alreadyStaged: true };
    if (previous) {
      throw new ArchiveError(409, `Asset conflict: ${kind} was already uploaded with different bytes`, {
        conflict: true,
      });
    }
    assertOpen(batch);

    // Bytes first, row second: a catalogued object always exists on disk.
    const [known] = await this.db.query("select 1 from objects where tenant_id = $1 and sha256 = $2", [tenant, hash]);
    if (!known) await this.objects.put(tenant, hash, bytes);
    await this.db.tx(async (q) => {
      await q.query(
        `insert into objects (tenant_id, sha256, mime, bytes, width, height) values ($1, $2, $3, $4, $5, $6)
         on conflict do nothing`,
        [tenant, hash, kind === "svg" ? "image/svg+xml" : "image/png", bytes.length,
          size?.width ?? null, size?.height ?? null],
      );
      await q.query(
        `insert into staged_assets (batch_id, client_element_id, kind, sha256) values ($1, $2, $3, $4)
         on conflict do nothing`,
        [batchId, clientElementId, kind, hash],
      );
    });
    return { ...result, deduped: Boolean(known), alreadyStaged: false };
  }

  /** The gate into the archive: only here does an element become searchable. */
  async commitElement(
    tenant: string,
    batchId: string,
    clientElementId: string,
  ): Promise<{ archiveStatus: ArchiveStatus; alreadyCommitted?: boolean; stale?: boolean }> {
    return this.db.tx(async (q) => {
      const batch = await this.batch(q, tenant, batchId);
      const staged = await this.staged(q, batchId, clientElementId, true);
      if (!staged) throw new ArchiveError(404, `Element metadata not found: ${clientElementId}`);
      if (staged.committed_at) return { archiveStatus: staged.archive_status, alreadyCommitted: true };
      assertOpen(batch);

      const element = staged.metadata as ElementV3;
      const assets = new Map<string, string>();
      for (const row of await q.query(
        "select kind, sha256 from staged_assets where batch_id = $1 and client_element_id = $2",
        [batchId, clientElementId],
      )) assets.set(row.kind, row.sha256);

      // Skipped or failed optional assets are fine; anything declared as present must be here.
      const active = ASSET_KINDS.filter((kind) => {
        const file = element.assetFiles[kind];
        return kind === "png1x" || (file && (file.status ?? "ok") === "ok");
      });
      for (const kind of active) {
        const hash = assets.get(kind);
        if (!hash) throw new ArchiveError(400, `Declared asset ${kind} is missing; commit rejected`);
        // Metadata may have been re-posted after the bytes were checked.
        const declared = element.assetFiles[kind]?.sha256;
        if (declared && declared !== hash) throw new ArchiveError(400, `Asset ${kind} does not match the metadata`);
      }
      const contentHash = assets.get("png1x")!;
      if (element.contentHash !== `sha256:${contentHash}`) {
        throw new ArchiveError(400, "contentHash does not match the uploaded png1x; commit rejected");
      }

      const id = uid(batch.file_id, element.id);
      const [current] = await q.query(
        "select content_sha256, exported_at from elements where id = $1 for update", [id],
      );
      // Importing an old export must not roll a newer record back.
      const stale = Boolean(current && new Date(current.exported_at) > new Date(element.exportedAt));
      const archiveStatus: ArchiveStatus = stale
        ? "unknown"
        : !current ? "new" : current.content_sha256 === contentHash ? "unchanged" : "updated";

      if (!stale) {
        await writeNodes(q, batch.file_id, element);
        await writeElement(q, { id, tenant, fileId: batch.file_id, batchId, element, contentHash });
        await q.query("delete from element_assets where element_id = $1", [id]);
        for (const kind of active) {
          await q.query(
            `insert into element_assets (element_id, tenant_id, kind, sha256, filename, scale)
             values ($1, $2, $3, $4, $5, $6)`,
            [id, tenant, kind, assets.get(kind), element.assetFiles[kind]!.filename,
              element.renders[kind]?.scale ?? null],
          );
        }
        const screen = screenNodeOf(element);
        if (screen) await refreshScreen(q, tenant, batch.file_id, screen);
      }
      await q.query(
        `update staged_elements set committed_at = now(), archive_status = $3
         where batch_id = $1 and client_element_id = $2`,
        [batchId, clientElementId, archiveStatus],
      );
      return stale ? { archiveStatus, stale } : { archiveStatus };
    });
  }

  /** Elements missing from a batch are never treated as deleted. */
  async completeBatch(tenant: string, batchId: string, report: unknown) {
    const batch = await this.batch(this.db, tenant, batchId);
    await this.db.query(
      "update batches set completed_at = now(), report = $2 where id = $1 and completed_at is null",
      [batchId, JSON.stringify(report ?? null)],
    );
    const [counts] = await this.db.query(
      `select count(*) filter (where committed_at is not null)::int as stored,
              count(*) filter (where archive_status = 'unchanged')::int as deduped
       from staged_elements where batch_id = $1`,
      [batchId],
    );
    return {
      stored: counts.stored as number,
      deduped: counts.deduped as number,
      errors: [],
      ...(batch.completed_at ? { alreadyCompleted: true } : {}),
    };
  }

  /** Without a file key there is no trustworthy identity, so nothing can match. */
  async lookup(tenant: string, fileKey: string | null, nodeIds: string[]) {
    if (!fileKey) return [];
    const rows = await this.db.query(
      `select e.node_id, e.id, e.content_sha256, e.archived_at
       from elements e join files f on f.id = e.file_id
       where e.tenant_id = $1 and f.file_key = $2 and e.node_id = any($3::text[])`,
      [tenant, fileKey, nodeIds],
    );
    const byNode = new Map(rows.map((r) => [r.node_id, r]));
    return nodeIds.flatMap((nodeId) => {
      const row = byNode.get(nodeId);
      return row
        ? [{
            nodeId,
            elementUid: row.id as string,
            contentHash: `sha256:${row.content_sha256}`,
            archivedAt: new Date(row.archived_at).toISOString(),
          }]
        : [];
    });
  }

  async readObject(tenant: string, hash: string): Promise<{ bytes: Buffer; mime: string } | null> {
    const [row] = await this.db.query("select mime from objects where tenant_id = $1 and sha256 = $2", [tenant, hash]);
    return row ? { bytes: await this.objects.get(tenant, hash), mime: row.mime } : null;
  }

  private async batch(q: Queryable, tenant: string, batchId: string): Promise<Batch> {
    const [row] = await q.query<Batch>(
      `select b.id, b.file_id, f.file_key, b.completed_at
       from batches b join files f on f.id = b.file_id where b.id = $1 and b.tenant_id = $2`,
      [batchId, tenant],
    );
    if (!row) throw new ArchiveError(404, `Batch not found: ${batchId}`);
    return row;
  }

  private async staged(q: Queryable, batchId: string, clientElementId: string, lock = false) {
    const [row] = await q.query(
      `select metadata, committed_at, archive_status from staged_elements
       where batch_id = $1 and client_element_id = $2 ${lock ? "for update" : ""}`,
      [batchId, clientElementId],
    );
    return row;
  }
}

/** Stable per (file, node), so the id announced before commit is the final one. */
function uid(fileId: string, nodeId: string): string {
  return `el_${sha256(`${fileId}\0${nodeId}`).slice(0, 32)}`;
}

function assertOpen(batch: Batch): void {
  if (batch.completed_at) throw new ArchiveError(400, "Batch already completed");
}

function readPngSize(bytes: Buffer): { width: number; height: number } {
  const valid = bytes.length >= 24 && bytes.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n" &&
    bytes.toString("latin1", 12, 16) === "IHDR";
  if (!valid) throw new ArchiveError(415, "Asset is not a PNG image");
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function checkSvg(bytes: Buffer): undefined {
  if (!/<svg[\s>]/i.test(bytes.toString("utf8", 0, 4096))) throw new ArchiveError(415, "Asset is not an SVG image");
}

async function writeNodes(q: Queryable, fileId: string, element: ElementV3): Promise<void> {
  const ids = element.nodePathIds.length ? element.nodePathIds : [element.id];
  if (ids.at(-1) !== element.id) throw new ArchiveError(400, "nodePathIds must end with the element id");
  // Both arrays end at the element, but the id list may be shorter (no page id).
  const offset = element.nodePath.length - ids.length;
  for (const [i, nodeId] of ids.entries()) {
    await q.query(
      `insert into nodes (file_id, node_id, parent_node_id, name, node_type) values ($1, $2, $3, $4, $5)
       on conflict (file_id, node_id) do update set
         parent_node_id = coalesce(excluded.parent_node_id, nodes.parent_node_id),
         name           = coalesce(excluded.name, nodes.name),
         node_type      = coalesce(excluded.node_type, nodes.node_type)`,
      [fileId, nodeId, ids[i - 1] ?? null, element.nodePath[i + offset] ?? null,
        nodeId === element.id ? element.nodeType : null],
    );
  }
}

async function writeElement(
  q: Queryable,
  r: { id: string; tenant: string; fileId: string; batchId: string; element: ElementV3; contentHash: string },
): Promise<void> {
  const e = r.element;
  const text = buildDocument(e);
  const columns: Record<string, unknown> = {
    id: r.id,
    tenant_id: r.tenant,
    file_id: r.fileId,
    node_id: e.id,
    last_batch_id: r.batchId,
    name: e.name,
    element_type: e.elementType,
    category_tags: e.categoryTags,
    width: e.dimensions.width,
    height: e.dimensions.height,
    text_content: e.textContent,
    palette: e.palette,
    font_families: [...new Set(e.fonts.map((f) => f.family).filter(Boolean))],
    page_name: e.pageName,
    deep_link: e.deepLink,
    component_key: e.component?.key ?? null,
    component_set_id: e.component?.setId ?? null,
    component_set_name: e.component?.setName ?? null,
    component_description: e.component?.description ?? null,
    variant_properties: JSON.stringify(e.component?.variantProperties ?? null),
    review_required: e.decision.reviewRequired,
    content_sha256: r.contentHash,
    metadata: JSON.stringify(e),
    document: text.document,
    exported_at: e.exportedAt,
  };
  const names = Object.keys(columns);
  const n = names.length;
  const updates = names.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ");
  await q.query(
    `insert into elements (${names.join(", ")}, tsv)
     values (${names.map((_, i) => `$${i + 1}`).join(", ")},
       setweight(to_tsvector('english', $${n + 1}), 'A') ||
       setweight(to_tsvector('english', $${n + 2}), 'B') ||
       setweight(to_tsvector('english', $${n + 3}), 'C'))
     on conflict (id) do update set ${updates}, tsv = excluded.tsv, archived_at = now()`,
    [...Object.values(columns), text.title, text.labels, text.body],
  );
}
