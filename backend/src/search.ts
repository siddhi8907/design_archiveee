import type { Db, Row } from "./db";
import { toVector, type Embedder } from "./embed";
import { splitName } from "./document";
import { DESCENDANTS_SQL } from "./screens";

export const MODES = ["keyword", "text", "visual", "hybrid", "rerank"] as const;
export type Mode = (typeof MODES)[number];

export interface Filters {
  types?: string[];
  /** All must be present. */
  tags?: string[];
  fileKey?: string;
  font?: string;
  componentKey?: string;
  minWidth?: number;
  maxWidth?: number;
}

export interface SearchResult {
  elementUid: string;
  score: number;
  /** Which methods found it, with rank and raw score. Raw scores are not comparable across methods. */
  signals: Record<string, { rank: number; score: number }>;
  name: string;
  elementType: string;
  categoryTags: string[];
  width: number;
  height: number;
  textContent: string;
  palette: string[];
  fonts: string[];
  componentSetName: string | null;
  source: {
    fileKey: string | null;
    fileName: string;
    nodeId: string;
    pageName: string;
    nodePath: string[];
    deepLink: string | null;
  };
  previewUrl: string;
}

export interface ScreenResult {
  screenId: string;
  score: number;
  signals: Record<string, { rank: number; score: number }>;
  name: string;
  pageName: string;
  assetCount: number;
  /** The searchable description built from what is inside the screen. */
  description: string;
  source: { fileKey: string | null; fileName: string; nodeId: string; deepLink: string | null };
  /** Picture of the whole screen, when the frame itself was archived too. */
  previewUrl: string | null;
  /** Every archived element inside the screen. */
  assets: SearchResult[];
}

interface Hit {
  id: string;
  score: number;
}

const CANDIDATES = 50;
const RERANK_DEPTH = 20;
const RRF_K = 60;

/** Builds the WHERE clause shared by every method. Tenant is always the first condition. */
class Where {
  readonly params: unknown[] = [];
  readonly sql: string;

  constructor(tenant: string, f: Filters) {
    const parts = [`e.tenant_id = ${this.add(tenant)}`];
    if (f.types?.length) parts.push(`e.element_type = any(${this.add(f.types)}::text[])`);
    if (f.tags?.length) parts.push(`e.category_tags @> ${this.add(f.tags)}::text[]`);
    if (f.fileKey) parts.push(`e.file_id in (select id from files where file_key = ${this.add(f.fileKey)})`);
    if (f.font) parts.push(`exists (select 1 from unnest(e.font_families) x where lower(x) = lower(${this.add(f.font)}))`);
    if (f.componentKey) parts.push(`e.component_key = ${this.add(f.componentKey)}`);
    if (f.minWidth !== undefined) parts.push(`e.width >= ${this.add(f.minWidth)}`);
    if (f.maxWidth !== undefined) parts.push(`e.width <= ${this.add(f.maxWidth)}`);
    this.sql = parts.join(" and ");
  }

  add(value: unknown): string {
    this.params.push(value);
    return `$${this.params.length}`;
  }
}

export class Search {
  constructor(
    private readonly db: Db,
    private readonly embedder: Embedder,
  ) {}

  async byText(tenant: string, query: string, mode: Mode, filters: Filters = {}, limit = 10): Promise<SearchResult[]> {
    const q = query.trim();
    if (!q) return this.hydrate(tenant, await this.recent(tenant, filters, limit), {});
    if (mode === "keyword") return this.single(tenant, "keyword", await this.keyword(tenant, q, filters, limit));
    if (mode === "text") return this.single(tenant, "text", await this.textVector(tenant, q, filters, limit));
    if (mode === "visual") return this.single(tenant, "visual", await this.visual(tenant, q, filters, limit));

    const lists = {
      keyword: await this.keyword(tenant, q, filters, CANDIDATES),
      text: await this.textVector(tenant, q, filters, CANDIDATES),
      visual: await this.visual(tenant, q, filters, CANDIDATES),
    };
    const fused = fuse(Object.values(lists));
    if (mode === "hybrid") return this.hydrate(tenant, fused.slice(0, limit), lists);

    // The cross-encoder only reads text, so untitled artwork relies on the fused order below it.
    const head = fused.slice(0, RERANK_DEPTH);
    const rows = await this.db.query("select id, document from elements where id = any($1::text[])", [head.map((h) => h.id)]);
    const documents = new Map(rows.map((r) => [r.id, r.document as string]));
    const scores = await this.embedder.rerank(q, head.map((h) => documents.get(h.id) ?? ""));
    const reranked = head.map((h, i) => ({ id: h.id, score: scores[i] })).sort((a, b) => b.score - a.score);
    return this.hydrate(tenant, reranked.slice(0, limit), { ...lists, rerank: reranked });
  }

  async byImage(tenant: string, image: Buffer, filters: Filters = {}, limit = 10): Promise<SearchResult[]> {
    const vector = await this.embedder.embedImage(image);
    return this.single(tenant, "image", await this.nearestImages(tenant, vector, filters, limit));
  }

  /** "More like this" from an archived element; null when it is unknown or not indexed yet. */
  async similar(tenant: string, elementUid: string, filters: Filters = {}, limit = 10): Promise<SearchResult[] | null> {
    const [row] = await this.db.query(
      `select i.embedding::text as embedding from elements e
       join image_embeddings i on i.tenant_id = e.tenant_id and i.sha256 = e.content_sha256 and i.model_id = $3
       where e.id = $1 and e.tenant_id = $2`,
      [elementUid, tenant, this.embedder.imageModelId],
    );
    if (!row) return null;
    const hits = await this.nearestImages(tenant, JSON.parse(row.embedding), filters, limit + 1);
    return this.single(tenant, "image", hits.filter((h) => h.id !== elementUid).slice(0, limit));
  }

  /** Finds screens (top-level frames) by description and returns each with the assets inside it. */
  async screens(tenant: string, query: string, limit = 5): Promise<ScreenResult[]> {
    const q = query.trim();
    let hits: Hit[];
    let lists: Record<string, Hit[]> = {};
    if (!q) {
      hits = await this.db.query<Hit>(
        "select id, 0::real as score from screens where tenant_id = $1 order by updated_at desc, id limit $2",
        [tenant, limit],
      );
    } else {
      lists = {
        keyword: await this.screenKeyword(tenant, q, CANDIDATES),
        text: await this.screenVector(tenant, q, CANDIDATES),
      };
      // Screens are few and their descriptions long, so the cross-encoder reads them all.
      const head = fuse(Object.values(lists)).slice(0, RERANK_DEPTH);
      const rows = await this.db.query("select id, document from screens where id = any($1::text[])", [head.map((h) => h.id)]);
      const documents = new Map(rows.map((r) => [r.id, r.document as string]));
      const scores = await this.embedder.rerank(q, head.map((h) => documents.get(h.id) ?? ""));
      const reranked = head.map((h, i) => ({ id: h.id, score: scores[i] })).sort((a, b) => b.score - a.score);
      lists.rerank = reranked;
      hits = reranked.slice(0, limit);
    }
    const results: ScreenResult[] = [];
    for (const hit of hits) {
      const screen = await this.screen(tenant, hit.id);
      if (!screen) continue;
      const signals: ScreenResult["signals"] = {};
      for (const [method, list] of Object.entries(lists)) {
        const i = list.findIndex((h) => h.id === hit.id);
        if (i >= 0) signals[method] = { rank: i + 1, score: list[i].score };
      }
      results.push({ ...screen, score: hit.score, signals });
    }
    return results;
  }

  /** One screen and everything archived inside it; null when unknown to this tenant. */
  async screen(tenant: string, screenId: string): Promise<ScreenResult | null> {
    const [row] = await this.db.query(
      `select s.*, f.file_key, f.name as file_name, own.deep_link, own.content_sha256
       from screens s join files f on f.id = s.file_id
       left join elements own on own.file_id = s.file_id and own.node_id = s.node_id
       where s.id = $1 and s.tenant_id = $2`,
      [screenId, tenant],
    );
    if (!row) return null;
    const children = await this.db.query(DESCENDANTS_SQL, [row.file_id, row.node_id]);
    const assets = await this.hydrate(tenant, children.map((c) => ({ id: c.id, score: 0 })), {});
    return {
      screenId: row.id,
      score: 0,
      signals: {},
      name: row.name,
      pageName: row.page_name,
      assetCount: assets.length,
      description: row.document,
      source: {
        fileKey: row.file_key,
        fileName: row.file_name,
        nodeId: row.node_id,
        deepLink: row.deep_link ?? linkToNode(assets.find((a) => a.source.deepLink)?.source.deepLink, row.node_id),
      },
      previewUrl: row.content_sha256 ? `/v1/assets/${row.content_sha256}` : null,
      assets,
    };
  }

  private screenKeyword(tenant: string, query: string, limit: number): Promise<Hit[]> {
    return this.db.query<Hit>(
      `with q as (select replace(plainto_tsquery('english', $2)::text, '&', '|')::tsquery as ts)
       select s.id, (ts_rank(s.tsv, q.ts) + word_similarity($2, s.name))::real as score
       from screens s, q
       where s.tenant_id = $1 and (s.tsv @@ q.ts or word_similarity($2, s.name) >= 0.4)
       order by score desc, s.id limit $3`,
      [tenant, splitName(query), limit],
    );
  }

  private async screenVector(tenant: string, query: string, limit: number): Promise<Hit[]> {
    return this.db.query<Hit>(
      `select s.id, (1 - (t.embedding <=> $2::vector))::real as score
       from screens s
       join screen_embeddings t on t.screen_id = s.id and t.model_id = $3 and t.input_md5 = md5(s.document)
       where s.tenant_id = $1
       order by t.embedding <=> $2::vector, s.id limit $4`,
      [tenant, toVector(await this.embedder.embedQuery(query)), this.embedder.textModelId, limit],
    );
  }

  private recent(tenant: string, filters: Filters, limit: number): Promise<Hit[]> {
    const where = new Where(tenant, filters);
    return this.db.query<Hit>(
      `select e.id, 0::real as score from elements e where ${where.sql}
       order by e.archived_at desc, e.id limit ${where.add(limit)}`,
      where.params,
    );
  }

  /** Any query word may match (stemmed); trigram similarity on the name covers partial words and typos. */
  private keyword(tenant: string, query: string, filters: Filters, limit: number): Promise<Hit[]> {
    const where = new Where(tenant, filters);
    const q = where.add(splitName(query));
    return this.db.query<Hit>(
      `with q as (select replace(plainto_tsquery('english', ${q})::text, '&', '|')::tsquery as ts)
       select e.id, (ts_rank(e.tsv, q.ts) + word_similarity(${q}, e.name))::real as score
       from elements e, q
       where ${where.sql} and (e.tsv @@ q.ts or word_similarity(${q}, e.name) >= 0.4)
       order by score desc, e.id limit ${where.add(limit)}`,
      where.params,
    );
  }

  private async textVector(tenant: string, query: string, filters: Filters, limit: number): Promise<Hit[]> {
    const where = new Where(tenant, filters);
    const v = where.add(toVector(await this.embedder.embedQuery(query)));
    const model = where.add(this.embedder.textModelId);
    return this.db.query<Hit>(
      `select e.id, (1 - (t.embedding <=> ${v}::vector))::real as score
       from elements e
       join text_embeddings t on t.element_id = e.id and t.model_id = ${model} and t.input_md5 = md5(e.document)
       where ${where.sql}
       order by t.embedding <=> ${v}::vector, e.id limit ${where.add(limit)}`,
      where.params,
    );
  }

  private async visual(tenant: string, query: string, filters: Filters, limit: number): Promise<Hit[]> {
    return this.nearestImages(tenant, await this.embedder.embedQueryForImages(query), filters, limit);
  }

  private nearestImages(tenant: string, vector: number[], filters: Filters, limit: number): Promise<Hit[]> {
    const where = new Where(tenant, filters);
    const v = where.add(toVector(vector));
    const model = where.add(this.embedder.imageModelId);
    return this.db.query<Hit>(
      `select e.id, (1 - (i.embedding <=> ${v}::vector))::real as score
       from elements e
       join image_embeddings i
         on i.tenant_id = e.tenant_id and i.sha256 = e.content_sha256 and i.model_id = ${model}
       where ${where.sql}
       order by i.embedding <=> ${v}::vector, e.id limit ${where.add(limit)}`,
      where.params,
    );
  }

  private single(tenant: string, method: string, hits: Hit[]): Promise<SearchResult[]> {
    return this.hydrate(tenant, hits, { [method]: hits });
  }

  private async hydrate(tenant: string, hits: Hit[], lists: Record<string, Hit[]>): Promise<SearchResult[]> {
    if (!hits.length) return [];
    const rows = await this.db.query(
      `select e.id, e.name, e.element_type, e.category_tags, e.width, e.height, e.text_content, e.palette,
              e.font_families, e.component_set_name, e.node_id, e.page_name, e.deep_link, e.content_sha256,
              e.metadata->'nodePath' as node_path, f.file_key, f.name as file_name
       from elements e join files f on f.id = e.file_id
       where e.tenant_id = $1 and e.id = any($2::text[])`,
      [tenant, hits.map((h) => h.id)],
    );
    const byId = new Map<string, Row>(rows.map((r) => [r.id, r]));
    return hits.flatMap((hit) => {
      const r = byId.get(hit.id);
      if (!r) return [];
      const signals: SearchResult["signals"] = {};
      for (const [method, list] of Object.entries(lists)) {
        const i = list.findIndex((h) => h.id === hit.id);
        if (i >= 0) signals[method] = { rank: i + 1, score: list[i].score };
      }
      return [{
        elementUid: r.id,
        score: hit.score,
        signals,
        name: r.name,
        elementType: r.element_type,
        categoryTags: r.category_tags,
        width: r.width,
        height: r.height,
        textContent: r.text_content,
        palette: r.palette,
        fonts: r.font_families,
        componentSetName: r.component_set_name,
        source: {
          fileKey: r.file_key,
          fileName: r.file_name,
          nodeId: r.node_id,
          pageName: r.page_name,
          nodePath: r.node_path,
          deepLink: r.deep_link,
        },
        previewUrl: `/v1/assets/${r.content_sha256}`,
      }];
    });
  }
}

/** A child's Figma link, pointed at another node of the same file instead. */
function linkToNode(link: string | null | undefined, nodeId: string): string | null {
  if (!link || !/node-id=[^&#]+/.test(link)) return null;
  return link.replace(/node-id=[^&#]+/, `node-id=${encodeURIComponent(nodeId.replaceAll(":", "-"))}`);
}

/** Reciprocal rank fusion: combines rankings without comparing incompatible scores. */
export function fuse(lists: Hit[][]): Hit[] {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((hit, i) => scores.set(hit.id, (scores.get(hit.id) ?? 0) + 1 / (RRF_K + i + 1)));
  }
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}
