import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import sharp from "sharp";
import { DezApiClient } from "../../plugin/src/api";
import type { ElementV3 } from "../../plugin/src/types";
import { toClientElementId } from "../../plugin/src/utils";
import { Archive } from "../src/archive";
import { openDb } from "../src/db";
import type { Embedder } from "../src/embed";
import { Indexer } from "../src/indexer";
import { ObjectStore, sha256 } from "../src/objects";
import { Search } from "../src/search";
import { createServer, listen } from "../src/server";

const fixture = JSON.parse(
  fs.readFileSync(new URL("../../plugin/test/fixtures/metadata-v3.json", import.meta.url), "utf8"),
);
export const FILE_KEY = "TestFile";

export const png = (color: string, size = 8): Promise<Buffer> =>
  sharp({ create: { width: size, height: size, channels: 3, background: color } }).png().toBuffer();

export function element(id: string, image: Buffer, overrides: Partial<ElementV3> = {}): ElementV3 {
  const clientElementId = toClientElementId(id);
  const hash = sha256(image);
  return {
    ...structuredClone(fixture.elements[0]),
    id,
    clientElementId,
    fileKey: FILE_KEY,
    nodePath: ["Page 1", "Icons", "red icon"],
    nodePathIds: ["0:1", "9:9", id],
    contentHash: `sha256:${hash}`,
    assetFiles: {
      png1x: { filename: `${clientElementId}.png`, mime: "image/png", bytes: image.length, sha256: hash, status: "ok" },
    },
    ...overrides,
  };
}

/** Deterministic vectors: words for text, mean colour for images. No model downloads. */
export function fakeEmbedder(): Embedder & { images: number; texts: number } {
  const unit = (values: number[]) => {
    const norm = Math.hypot(...values) || 1;
    return values.map((v) => v / norm);
  };
  const words = (text: string, size: number) => {
    const out = new Array(size).fill(0.001);
    for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) out[parseInt(sha256(w).slice(0, 8), 16) % size] += 1;
    return unit(out);
  };
  const colour = (r: number, g: number, b: number) => unit([r + 1, g + 1, b + 1, ...new Array(509).fill(0)]);
  return {
    textModelId: "fake-text",
    imageModelId: "fake-image",
    images: 0,
    texts: 0,
    async embedDocuments(texts) {
      this.texts += texts.length;
      return texts.map((t) => words(t, 384));
    },
    embedQuery: async (text) => words(text, 384),
    async embedImage(image) {
      const { channels } = await sharp(image).stats();
      this.images++;
      return colour(channels[0].mean, channels[1].mean, channels[2].mean);
    },
    embedQueryForImages: async (text) =>
      colour(/red/.test(text) ? 255 : 0, /green/.test(text) ? 255 : 0, /blue/.test(text) ? 255 : 0),
    rerank: async (query, docs) => docs.map((d) => (d.toLowerCase().includes(query.toLowerCase()) ? 1 : 0)),
  };
}

export async function setup(t: TestContext, tokens = new Map<string, string>()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dez-test-"));
  const db = await openDb();
  const embedder = fakeEmbedder();
  const objects = new ObjectStore(dir);
  const archive = new Archive(db, objects);
  const indexer = new Indexer(db, objects, embedder);
  const search = new Search(db, embedder);
  const server = createServer({ archive, indexer, search, tokens });
  const url = await listen(server, "127.0.0.1", 0, tokens.size > 0);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await indexer.run();
    await db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const client = (token?: string) => new DezApiClient({ baseUrl: url, token, maxRetries: 0 });
  return { db, archive, indexer, search, embedder, url, client };
}
