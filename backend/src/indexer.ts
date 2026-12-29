import type { Db } from "./db";
import { toVector, type Embedder } from "./embed";
import type { ObjectStore } from "./objects";

const BATCH = 16;

export interface IndexReport {
  texts: number;
  screens: number;
  images: number;
  failed: Array<{ id: string; error: string }>;
  ms: number;
}

/**
 * Pending work is derived from the tables rather than queued: an element needs a text
 * vector when none matches its current document, and an image vector when none exists for
 * its bytes. A crash, model change or failed run is therefore fixed by running again.
 */
export class Indexer {
  private running: Promise<IndexReport> | null = null;
  private again = false;

  constructor(
    private readonly db: Db,
    private readonly objects: ObjectStore,
    private readonly embedder: Embedder,
  ) {}

  /** Index everything outstanding. Concurrent calls share a run that covers them all. */
  run(): Promise<IndexReport> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.drain().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async drain(): Promise<IndexReport> {
    const started = performance.now();
    const report: IndexReport = { texts: 0, screens: 0, images: 0, failed: [], ms: 0 };
    do {
      this.again = false;
      await this.texts(report);
      await this.screens(report);
      await this.images(report);
    } while (this.again);
    report.ms = Math.round(performance.now() - started);
    return report;
  }

  async pending(): Promise<{ texts: number; screens: number; images: number }> {
    const [row] = await this.db.query(
      `select
         (select count(*)::int from elements e where not exists (
            select 1 from text_embeddings t
            where t.element_id = e.id and t.model_id = $1 and t.input_md5 = md5(e.document))) as texts,
         (select count(distinct (e.tenant_id, e.content_sha256))::int from elements e where not exists (
            select 1 from image_embeddings i
            where i.tenant_id = e.tenant_id and i.sha256 = e.content_sha256 and i.model_id = $2)) as images,
         (select count(*)::int from screens s where not exists (
            select 1 from screen_embeddings t
            where t.screen_id = s.id and t.model_id = $1 and t.input_md5 = md5(s.document))) as screens`,
      [this.embedder.textModelId, this.embedder.imageModelId],
    );
    return { texts: row.texts, screens: row.screens, images: row.images };
  }

  private async texts(report: IndexReport): Promise<void> {
    const model = this.embedder.textModelId;
    for (;;) {
      const rows = await this.db.query(
        `select e.id, e.document, md5(e.document) as input_md5 from elements e
         where not exists (
           select 1 from text_embeddings t
           where t.element_id = e.id and t.model_id = $1 and t.input_md5 = md5(e.document))
         order by e.id limit ${BATCH}`,
        [model],
      );
      if (!rows.length) return;
      const vectors = await this.embedder.embedDocuments(rows.map((r) => r.document || "untitled design"));
      for (const [i, row] of rows.entries()) {
        await this.db.query(
          `insert into text_embeddings (element_id, model_id, input_md5, embedding) values ($1, $2, $3, $4::vector)
           on conflict (element_id, model_id) do update set
             input_md5 = excluded.input_md5, embedding = excluded.embedding, created_at = now()`,
          [row.id, model, row.input_md5, toVector(vectors[i])],
        );
      }
      report.texts += rows.length;
    }
  }

  private async screens(report: IndexReport): Promise<void> {
    const model = this.embedder.textModelId;
    for (;;) {
      const rows = await this.db.query(
        `select s.id, s.document, md5(s.document) as input_md5 from screens s
         where not exists (
           select 1 from screen_embeddings t
           where t.screen_id = s.id and t.model_id = $1 and t.input_md5 = md5(s.document))
         order by s.id limit ${BATCH}`,
        [model],
      );
      if (!rows.length) return;
      const vectors = await this.embedder.embedDocuments(rows.map((r) => r.document || "untitled screen"));
      for (const [i, row] of rows.entries()) {
        await this.db.query(
          `insert into screen_embeddings (screen_id, model_id, input_md5, embedding) values ($1, $2, $3, $4::vector)
           on conflict (screen_id, model_id) do update set
             input_md5 = excluded.input_md5, embedding = excluded.embedding, created_at = now()`,
          [row.id, model, row.input_md5, toVector(vectors[i])],
        );
      }
      report.screens += rows.length;
    }
  }

  private async images(report: IndexReport): Promise<void> {
    const model = this.embedder.imageModelId;
    const skip = new Set(report.failed.map((f) => f.id)); // unreadable images: once per run
    for (;;) {
      const rows = await this.db.query(
        `select distinct e.tenant_id, e.content_sha256 as sha256 from elements e
         where e.content_sha256 <> all($2::text[]) and not exists (
           select 1 from image_embeddings i
           where i.tenant_id = e.tenant_id and i.sha256 = e.content_sha256 and i.model_id = $1)
         limit ${BATCH}`,
        [model, [...skip]],
      );
      if (!rows.length) return;
      for (const { tenant_id: tenant, sha256 } of rows) {
        try {
          const vector = await this.embedder.embedImage(await this.objects.get(tenant, sha256));
          await this.db.query(
            `insert into image_embeddings (tenant_id, sha256, model_id, embedding) values ($1, $2, $3, $4::vector)
             on conflict do nothing`,
            [tenant, sha256, model, toVector(vector)],
          );
          report.images++;
        } catch (err) {
          skip.add(sha256);
          report.failed.push({ id: sha256, error: (err as Error).message });
        }
      }
    }
  }
}
