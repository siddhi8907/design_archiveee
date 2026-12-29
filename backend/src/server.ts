import http from "node:http";
import type { AssetKind } from "../../plugin/src/types";
import { Archive, ArchiveError, ASSET_KINDS, MAX_METADATA_BYTES, MAX_PNG_BYTES, MAX_SVG_BYTES, parseJson } from "./archive";
import { DEFAULT_TENANT } from "./config";
import type { Indexer } from "./indexer";
import { MODES, type Filters, type Mode, type Search } from "./search";

const MAX_JSON_BYTES = 4 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export interface ServerOptions {
  archive: Archive;
  indexer: Indexer;
  search: Search;
  /** token → tenant. Empty means no authentication, which is allowed on loopback only. */
  tokens: Map<string, string>;
  log?: (message: string) => void;
}

export function createServer(options: ServerOptions): http.Server {
  const { archive, indexer, search, tokens } = options;
  const log = options.log ?? (() => {});

  // Embedding is slow, so uploads never wait for it. Keyword search works immediately.
  const index = () => {
    indexer.run().then(
      (r) => {
        if (r.texts || r.screens || r.images) log(`indexed ${r.texts} texts, ${r.screens} screens, ${r.images} images in ${r.ms} ms`);
        for (const f of r.failed) log(`could not embed image ${f.id}: ${f.error}`);
      },
      (err) => log(`indexing failed, will retry on the next commit: ${err.message}`),
    );
  };

  const server = http.createServer(async (req, res) => {
    try {
      // Figma plugins send Origin: null. Other web pages must not reach this server.
      const { origin } = req.headers;
      if (origin !== undefined && origin !== "null") throw new ArchiveError(403, "Origin not allowed");
      res.setHeader("Access-Control-Allow-Origin", "null");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers":
            "Authorization, Content-Type, Idempotency-Key, X-Dez-Plugin, X-Dez-Schema-Version, Accept",
          "Access-Control-Max-Age": "86400",
        });
        res.end();
        return;
      }
      await route(req, res);
    } catch (err) {
      const known = err instanceof ArchiveError;
      if (!known) log(`${req.method} ${req.url}: ${(err as Error).stack ?? err}`);
      if (res.headersSent) return void res.destroy();
      json(res, known ? err.status : 500, {
        error: known ? err.message : "Internal server error",
        ...(known ? err.body : {}),
      });
    }
  });

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = decodePath(url.pathname);
    const key = `${req.method} /${parts.join("/")}`;
    const tenant = authenticate(req);

    if (key === "GET /v1/health") {
      return json(res, 200, { ok: true, version: "0.1.0", mode: "archive", pending: await indexer.pending() });
    }

    const version = req.headers["x-dez-schema-version"];
    if (version !== undefined && version !== "3") throw new ArchiveError(400, `Unsupported schema version: ${version}`);

    if (key === "GET /v1/search") {
      const started = performance.now();
      const { mode, filters, limit } = searchParams(url.searchParams);
      const results = await search.byText(tenant, url.searchParams.get("q") ?? "", mode, filters, limit);
      return json(res, 200, { mode, tookMs: Math.round(performance.now() - started), results });
    }
    if (key === "GET /v1/screens/search") {
      const started = performance.now();
      const { limit } = searchParams(url.searchParams, 5);
      const results = await search.screens(tenant, url.searchParams.get("q") ?? "", limit);
      return json(res, 200, { tookMs: Math.round(performance.now() - started), results });
    }
    if (req.method === "GET" && parts.length === 3 && parts[1] === "screens") {
      const screen = await search.screen(tenant, parts[2]);
      if (!screen) throw new ArchiveError(404, "Screen not found");
      return json(res, 200, screen);
    }
    if (key === "POST /v1/search/image") {
      const started = performance.now();
      const { filters, limit } = searchParams(url.searchParams);
      const image = await readBody(req, MAX_PNG_BYTES);
      const results = await search.byImage(tenant, image, filters, limit).catch((err) => {
        throw /unsupported image|corrupt|Input buffer|Input Buffer/i.test(err.message)
          ? new ArchiveError(415, "The request body is not a readable image")
          : err;
      });
      return json(res, 200, { mode: "image", tookMs: Math.round(performance.now() - started), results });
    }
    if (req.method === "GET" && parts.length === 4 && parts[1] === "elements" && parts[3] === "similar") {
      const { filters, limit } = searchParams(url.searchParams);
      const results = await search.similar(tenant, parts[2], filters, limit);
      if (!results) throw new ArchiveError(404, "Element not found or not indexed yet");
      return json(res, 200, { mode: "image", results });
    }
    if (req.method === "GET" && parts.length === 3 && parts[1] === "assets") {
      const object = await archive.readObject(tenant, parts[2]);
      if (!object) throw new ArchiveError(404, "Asset not found");
      res.writeHead(200, {
        "Content-Type": object.mime,
        "Content-Length": object.bytes.length,
        "Cache-Control": "private, max-age=31536000, immutable",
        // SVG can carry scripts; never let one run with access to this origin.
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
      });
      res.end(object.bytes);
      return;
    }

    // Ingestion contract used by the Figma plugin (plugin/src/api.ts).
    if (key === "POST /v1/archive/lookup") {
      const body = parseJson((await readBody(req, MAX_JSON_BYTES)).toString("utf8"));
      const valid = Array.isArray(body?.nodeIds) && body.nodeIds.every((id: unknown) => typeof id === "string") &&
        (body.fileKey == null || typeof body.fileKey === "string");
      if (!valid) throw new ArchiveError(400, "Expected { fileKey, nodeIds: string[] }");
      return json(res, 200, { elements: await archive.lookup(tenant, body.fileKey ?? null, body.nodeIds) });
    }
    if (key === "POST /v1/archive/batches") {
      const body = parseJson((await readBody(req, MAX_JSON_BYTES)).toString("utf8"));
      const valid = body && typeof body === "object" && typeof body.fileName === "string" &&
        (body.fileKey == null || typeof body.fileKey === "string") &&
        (body.elementCount === undefined || Number.isInteger(body.elementCount)) &&
        (body.clientBatchId == null || typeof body.clientBatchId === "string");
      if (!valid) throw new ArchiveError(400, "Expected { fileKey, fileName, scope, elementCount }");
      const idempotencyKey = req.headers["idempotency-key"];
      const { batchId, existing } = await archive.createBatch(tenant, {
        fileKey: body.fileKey ?? null,
        fileName: body.fileName,
        scope: body.scope,
        elementCount: body.elementCount,
        pluginVersion: body.pluginVersion,
        clientBatchId: typeof idempotencyKey === "string" ? idempotencyKey : body.clientBatchId,
      });
      return json(res, existing ? 200 : 201, existing ? { batchId, existing } : { batchId });
    }
    if (parts[1] === "archive" && parts[2] === "batches" && parts[3]) {
      const batchId = parts[3];
      const [action, clientElementId, step, kind] = parts.slice(4);
      const depth = parts.length - 4;
      if (req.method === "POST" && depth === 1 && action === "elements") {
        const element = parseJson((await readBody(req, MAX_METADATA_BYTES)).toString("utf8"));
        const { elementUid, existing, committed } = await archive.stageElement(tenant, batchId, element);
        return json(res, committed ? 409 : existing ? 200 : 201, { elementUid, existing });
      }
      if (req.method === "POST" && depth === 1 && action === "complete") {
        const report = parseJson((await readBody(req, MAX_JSON_BYTES)).toString("utf8") || "null");
        const result = await archive.completeBatch(tenant, batchId, report);
        index();
        return json(res, 200, result);
      }
      if (req.method === "POST" && depth === 3 && action === "elements" && step === "commit") {
        const result = await archive.commitElement(tenant, batchId, clientElementId);
        index();
        return json(res, 200, result);
      }
      if (req.method === "POST" && depth === 4 && action === "elements" && step === "assets") {
        if (!ASSET_KINDS.includes(kind as AssetKind)) throw new ArchiveError(400, `Invalid asset kind: ${kind}`);
        const bytes = await readBody(req, kind === "svg" ? MAX_SVG_BYTES : MAX_PNG_BYTES);
        const claimed = req.headers["idempotency-key"];
        const { alreadyStaged, ...result } = await archive.stageAsset(
          tenant, batchId, clientElementId, kind as AssetKind, bytes, typeof claimed === "string" ? claimed : undefined,
        );
        return json(res, alreadyStaged ? 409 : 201, result);
      }
    }
    throw new ArchiveError(404, `Endpoint not found: ${req.method} ${url.pathname}`);
  }

  function authenticate(req: http.IncomingMessage): string {
    if (!tokens.size) return DEFAULT_TENANT;
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const tenant = token === undefined ? undefined : tokens.get(token);
    if (!tenant) throw new ArchiveError(401, "Invalid API token");
    return tenant;
  }

  return server;
}

export async function listen(server: http.Server, host: string, port: number, hasTokens: boolean): Promise<string> {
  if (!hasTokens && !LOOPBACK.has(host)) {
    throw new Error(`Refusing to listen on ${host} without authentication. Set DEZ_TOKENS="tenant=token".`);
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address() as { port: number };
  return `http://${host}:${address.port}`;
}

function decodePath(pathname: string): string[] {
  try {
    return pathname.split("/").slice(1).map(decodeURIComponent);
  } catch {
    throw new ArchiveError(400, "Malformed URL");
  }
}

function searchParams(params: URLSearchParams, defaultLimit = 10): { mode: Mode; filters: Filters; limit: number } {
  const mode = (params.get("mode") ?? "hybrid") as Mode;
  if (!MODES.includes(mode)) throw new ArchiveError(400, `mode must be one of: ${MODES.join(", ")}`);
  const list = (name: string) => params.getAll(name).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  const int = (name: string) => {
    const raw = params.get(name);
    if (raw === null) return undefined;
    if (!/^\d{1,9}$/.test(raw)) throw new ArchiveError(400, `${name} must be a whole number`);
    return Number(raw);
  };
  return {
    mode,
    limit: Math.min(Math.max(int("limit") ?? defaultLimit, 1), 50),
    filters: {
      types: list("type"),
      tags: list("tag"),
      fileKey: params.get("fileKey") ?? undefined,
      font: params.get("font") ?? undefined,
      componentKey: params.get("componentKey") ?? undefined,
      minWidth: int("minWidth"),
      maxWidth: int("maxWidth"),
    },
  };
}

async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    // Keep draining so the client can read the 413 instead of seeing a reset connection.
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
  }
  if (size > limit) throw new ArchiveError(413, `Request body exceeds ${limit} bytes`);
  return Buffer.concat(chunks);
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}
