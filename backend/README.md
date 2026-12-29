# dez-Archive backend

Stores what the Figma plugin exports, embeds it, and searches it. It implements the
plugin's upload API, so it replaces `plugin/dev-server.mjs` on port 8787.

## Run it

```sh
npm install
npm run demo                              # 16 synthetic designs, tenant "demo"
npm run eval                              # compare search modes on them
npm run cli -- import path/to/bundle.zip  # a real plugin export
npm run cli -- search halloween cafe poster
npm start                                 # API for the plugin: http://localhost:8787
npm run check                             # typecheck and tests (needs `npm ci` in ../plugin)
```

To upload straight from Figma, build the plugin (`npm run build` in `../plugin`), run
`npm start`, and set the plugin's API base URL to `http://localhost:8787`.

Nothing else needs installing. By default the database is PGlite, an embedded PostgreSQL
with pgvector, in `data/pg`. Only one process can open it, so stop the server before using
the CLI. Embedding models run locally; the weights (about 220 MB) download on first use.

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | embedded | Use a PostgreSQL server with pgvector and pg_trgm instead |
| `DEZ_DATA_DIR` | `./data` | Database, asset files and model cache |
| `DEZ_TOKENS` | none | `tenant=token,tenant2=token2`. Required unless listening on loopback |
| `DEZ_HOST`, `DEZ_PORT` | `127.0.0.1`, `8787` | Listen address |

## What is stored where

| Layer | Contents | Location |
|---|---|---|
| Asset files | PNG 1x (required), PNG 2x and SVG (optional), named by SHA-256 | `data/objects/<tenant>/` |
| Archive | Files, export batches, hierarchy, searchable fields, full Schema 3 record | PostgreSQL |
| Vectors | Text vectors and image vectors, in separate tables | pgvector |

| Table | One row per |
|---|---|
| `files` | Figma file |
| `batches` | export run, including what the exporter reported as failed |
| `nodes` | archived node or one of its ancestors, with its parent |
| `elements` | archived design: searchable columns plus the full record in `metadata` |
| `element_assets` | PNG or SVG belonging to an element |
| `objects` | distinct file bytes |
| `text_embeddings` | element and text model |
| `screens` | top-level frame holding archived elements, with a searchable description |
| `screen_embeddings` | screen and text model |
| `image_embeddings` | distinct image and image model |
| `staged_elements`, `staged_assets` | upload in progress; never searchable |

Columns and constraints are in [src/schema.sql](src/schema.sql).

## Rules

- **Identity** is (tenant, file key, node id). Without a file key, each batch becomes its
  own source, because file names and node ids repeat across copied files. Re-exporting such
  a file therefore creates new records.
- **Dedupe** shares bytes, never records. Two identical icons keep two Figma links.
- **Commit gate:** an element is archived only once every asset it declares has arrived with
  the right hash.
- **Re-export** replaces the record, unless the incoming export is older. Previous versions
  are not kept.
- **Deletion:** something missing from an export is not deleted. There is no delete yet.
- **Exporter identity** stays in `metadata`. It is not embedded or returned by search.

## Search

`GET /v1/search?q=...&mode=hybrid`, with optional `type`, `tag`, `fileKey`, `font`,
`componentKey`, `minWidth`, `maxWidth` and `limit`. Leave out `q` to browse by filter.

| Mode | How it works |
|---|---|
| `keyword` | Stemmed full-text search, plus fuzzy matching on names |
| `text` | Vector search over name, type, component, tags, colours, location and text (bge-small) |
| `visual` | The query is matched against the picture itself (CLIP) |
| `hybrid` | Reciprocal rank fusion of the three above. Default |
| `rerank` | Hybrid, then a text cross-encoder reorders the top 20 |

- `POST /v1/search/image` with PNG or JPEG bytes finds designs that look like the image.

### Screens

A screen is a frame placed directly on a page, such as a phone frame. Every archived
element inside it belongs to that screen, however deeply nested, grouped or not. The link
comes from `nodes`. Each screen gets a description built from what it contains: names,
types, colours and text. That description is searchable.

- `GET /v1/screens/search?q=login screen with blue button&limit=5` returns the best
  matching screens, each with all of its assets.
- `GET /v1/screens/<screenId>` returns one screen and its assets.
- `npm run cli -- screens login screen with blue button` does the same from the terminal.
  `npm run demo` also loads a phone login screen into tenant `demo-screens` to try it on.

Screens are rebuilt when an element in them is committed, and missing ones are built when
the server or CLI starts. Elements placed directly on a page belong to no screen.
- `GET /v1/elements/{elementUid}/similar` finds designs that look like an archived one.
- `GET /v1/assets/{sha256}` returns the preview. Every result carries its `previewUrl`.

Vector search returns the nearest designs even when nothing is relevant. There is no
minimum score yet, because setting one needs real data.

Before embedding, an image is fitted into a square without cropping. Transparent areas
become white, or near-black if the artwork itself is light.

### Results so far

18 queries over the 16 synthetic designs:

| Mode | Recall@1 | Recall@5 | MRR |
|---|---|---|---|
| keyword | 0.44 | 0.56 | 0.49 |
| text | 0.78 | 1.00 | 0.84 |
| visual | 0.61 | 0.83 | 0.74 |
| **hybrid** | **0.83** | **1.00** | **0.91** |
| rerank | 0.56 | 0.83 | 0.66 |

This shows the pipeline works, not how well it will serve designers: the designs and the
queries were written together. To measure that, import real files, write queries in the
format of [eval/demo-queries.json](eval/demo-queries.json), and run
`npm run cli -- eval my-queries.json`.

## Known gaps

- **Full document tree:** the plugin sends each design's ancestors, not its children or
  siblings. FR-5 needs a plugin change or the Figma REST API.
- **PostgreSQL server:** only the embedded database has been tested.
- **Bundle download:** the plugin's client defines `GET .../bundle.zip`; it returns 404 here.
- **Text inside images** is not read (no OCR).
- **Vector indexes:** search scans every vector, which is exact. Add HNSW when it gets slow.
- **Schema changes:** `schema.sql` only creates missing tables. Add a migration tool before
  altering a database you want to keep.
