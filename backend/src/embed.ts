import path from "node:path";
import sharp from "sharp";
import { DATA_DIR } from "./config";
import { DOCUMENT_VERSION } from "./document";

/**
 * Everything model-specific sits behind this interface. A new model needs a new id;
 * if its vector size differs, change the vector(n) column in schema.sql too.
 */
export interface Embedder {
  textModelId: string;
  imageModelId: string;
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
  /** PNG, SVG-free raster bytes → image space. */
  embedImage(image: Buffer): Promise<number[]>;
  /** Text → image space. Only valid because CLIP trains both encoders together. */
  embedQueryForImages(text: string): Promise<number[]>;
  /** Relevance of each document to the query; higher is better. */
  rerank(query: string, documents: string[]): Promise<number[]>;
}

const TEXT_MODEL = "Xenova/bge-small-en-v1.5";
const CLIP_MODEL = "Xenova/clip-vit-base-patch32";
const RERANK_MODEL = "Xenova/ms-marco-MiniLM-L-6-v2";
const BGE_QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";
const IMAGE_SIZE = 224;
const DTYPE = "q8" as const;

/**
 * Preprocessing policy ("matte1"), part of the image model id:
 * - fit the whole design into a square, because CLIP would otherwise crop wide banners;
 * - flatten transparency onto white, or onto near-black when the artwork itself is light,
 *   so a white logo does not vanish.
 */
export async function prepareImage(image: Buffer): Promise<Buffer> {
  const { data } = await sharp(image)
    .resize(64, 64, { fit: "inside" })
    .ensureAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  let luminance = 0;
  let alpha = 0;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] / 255;
    luminance += a * (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
    alpha += a;
  }
  const matte = alpha > 0 && luminance / alpha > 200 ? "#181818" : "#ffffff";
  return sharp(image)
    .resize(IMAGE_SIZE, IMAGE_SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .flatten({ background: matte })
    .toColourspace("srgb")
    .png()
    .toBuffer();
}

function lazy<T>(load: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => {
    value ??= load().catch((err) => {
      value = undefined; // allow a retry after e.g. a failed download
      throw err;
    });
    return value;
  };
}

/** Models run on this machine; only the weights are downloaded, once, from Hugging Face. */
export function createLocalEmbedder(): Embedder {
  const lib = lazy(async () => {
    const transformers = await import("@huggingface/transformers");
    transformers.env.cacheDir = path.join(DATA_DIR, "models");
    return transformers;
  });
  const text = lazy(async () => (await lib()).pipeline("feature-extraction", TEXT_MODEL, { dtype: DTYPE }));
  const clipText = lazy(async () => {
    const { AutoTokenizer, CLIPTextModelWithProjection } = await lib();
    const [tokenizer, model] = await Promise.all([
      AutoTokenizer.from_pretrained(CLIP_MODEL),
      CLIPTextModelWithProjection.from_pretrained(CLIP_MODEL, { dtype: DTYPE }),
    ]);
    return { tokenizer, model };
  });
  const clipVision = lazy(async () => {
    const { AutoProcessor, CLIPVisionModelWithProjection, RawImage } = await lib();
    const [processor, model] = await Promise.all([
      AutoProcessor.from_pretrained(CLIP_MODEL),
      CLIPVisionModelWithProjection.from_pretrained(CLIP_MODEL, { dtype: DTYPE }),
    ]);
    return { processor, model, RawImage };
  });
  const reranker = lazy(async () => {
    const { AutoTokenizer, AutoModelForSequenceClassification } = await lib();
    const [tokenizer, model] = await Promise.all([
      AutoTokenizer.from_pretrained(RERANK_MODEL),
      AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, { dtype: DTYPE }),
    ]);
    return { tokenizer, model };
  });

  const encode = async (texts: string[]): Promise<number[][]> =>
    (await (await text())(texts, { pooling: "cls", normalize: true })).tolist();

  return {
    textModelId: `${TEXT_MODEL}:${DTYPE}:${DOCUMENT_VERSION}`,
    imageModelId: `${CLIP_MODEL}:${DTYPE}:matte1`,
    embedDocuments: encode,
    embedQuery: async (query) => (await encode([BGE_QUERY_PREFIX + query]))[0],
    embedImage: async (image) => {
      const { processor, model, RawImage } = await clipVision();
      const { data, info } = await sharp(await prepareImage(image)).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const inputs = await processor(new RawImage(new Uint8ClampedArray(data), info.width, info.height, 3));
      return (await model(inputs)).image_embeds.normalize().tolist()[0];
    },
    embedQueryForImages: async (query) => {
      const { tokenizer, model } = await clipText();
      const inputs = tokenizer([query], { padding: true, truncation: true });
      return (await model(inputs)).text_embeds.normalize().tolist()[0];
    },
    rerank: async (query, documents) => {
      if (!documents.length) return [];
      const { tokenizer, model } = await reranker();
      const inputs = tokenizer(new Array(documents.length).fill(query), {
        text_pair: documents, padding: true, truncation: true,
      });
      return (await model(inputs)).logits.tolist().map((row: number[]) => row[0]);
    },
  };
}

export const toVector = (values: number[]) => `[${values.join(",")}]`;
