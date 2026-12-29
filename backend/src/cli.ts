import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { Archive } from "./archive";
import { importBundle } from "./bundle";
import { assertTenant, DATA_DIR, DATABASE_URL, DEFAULT_TENANT, HOST, parseTokens, PORT } from "./config";
import { openDb } from "./db";
import { loadDemo, loadScreenDemo } from "./demo";
import { createLocalEmbedder } from "./embed";
import { evaluate } from "./eval";
import { Indexer } from "./indexer";
import { ObjectStore } from "./objects";
import { rebuildScreens } from "./screens";
import { MODES, Search, type Mode, type ScreenResult, type SearchResult } from "./search";
import { createServer, listen } from "./server";

const HELP = `Usage: npm run cli -- <command> [--tenant name]

  serve                         start the API the Figma plugin uploads to
  import <bundle.zip...>        import ZIPs downloaded from the plugin
  index                         create any missing embeddings
  search <words> [--mode m]     m = ${MODES.join(" | ")} (default hybrid)
         [--type t] [--tag t] [--limit n]
  search-image <file>           find designs that look like an image
  screens <words>               find screens (top-level frames) and the assets inside them
  eval <queries.json>           compare all search modes
  demo                          load synthetic designs into the "demo" tenant
  stats                         count what is stored`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tenant: { type: "string", default: DEFAULT_TENANT },
      mode: { type: "string", default: "hybrid" },
      type: { type: "string", multiple: true },
      tag: { type: "string", multiple: true },
      limit: { type: "string", default: "10" },
    },
  });
  const [command, ...args] = positionals;
  const commands = ["serve", "import", "index", "search", "search-image", "screens", "eval", "demo", "stats"];
  if (!commands.includes(command)) {
    console.log(HELP);
    process.exitCode = command ? 1 : 0;
    return;
  }
  const tenant = assertTenant(values.tenant);
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive whole number");
  if (!MODES.includes(values.mode as Mode)) throw new Error(`--mode must be one of: ${MODES.join(", ")}`);

  const db = await openDb({ url: DATABASE_URL, dir: path.join(DATA_DIR, "pg") });
  const objects = new ObjectStore(path.join(DATA_DIR, "objects"));
  const embedder = createLocalEmbedder();
  const archive = new Archive(db, objects);
  const indexer = new Indexer(db, objects, embedder);
  const search = new Search(db, embedder);
  // Elements archived before screens existed get their screens here.
  await rebuildScreens(db);
  const index = async () => {
    console.log("Indexing (the first run downloads the models)...");
    const report = await indexer.run();
    console.log(`Indexed ${report.texts} texts, ${report.screens} screens and ${report.images} images in ${report.ms} ms`);
    for (const f of report.failed) console.error(`  could not embed ${f.id}: ${f.error}`);
    if (report.failed.length) process.exitCode = 1;
  };
  const filters = { types: values.type, tags: values.tag };

  if (command === "serve") {
    const tokens = parseTokens();
    const server = createServer({ archive, indexer, search, tokens, log: (m) => console.log(`[dez] ${m}`) });
    try {
      console.log(`[dez] listening on ${await listen(server, HOST, PORT, tokens.size > 0)}`);
    } catch (err) {
      await db.close();
      throw err;
    }
    indexer.run().catch((err) => console.error(`[dez] indexing failed: ${err.message}`));
    const stop = () => {
      server.close(() => db.close().finally(() => process.exit(0)));
      server.closeAllConnections();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    return;
  }

  try {
    if (command === "import") {
      if (!args.length) throw new Error("Give at least one ZIP file");
      for (const file of args) {
        const report = await importBundle(archive, tenant, await fs.readFile(file));
        console.log(`${path.basename(file)}: ${report.stored} stored`, report.alreadyImported ? "(already imported)" : report.statuses);
        for (const f of report.failed) console.error(`  ${f.id}: ${f.error}`);
        if (report.failed.length) process.exitCode = 1;
      }
      await index();
    } else if (command === "index") {
      await index();
    } else if (command === "demo") {
      console.log(`Loaded ${await loadDemo(archive, "demo")} synthetic designs into tenant "demo"`);
      console.log(`Loaded ${await loadScreenDemo(archive, "demo-screens")} designs of a phone login screen into tenant "demo-screens"`);
      await index();
    } else if (command === "search") {
      print(await search.byText(tenant, args.join(" "), values.mode as Mode, filters, limit));
    } else if (command === "search-image") {
      if (!args[0]) throw new Error("Give an image file");
      print(await search.byImage(tenant, await fs.readFile(args[0]), filters, limit));
    } else if (command === "screens") {
      await indexer.run();
      printScreens(await search.screens(tenant, args.join(" "), limit));
    } else if (command === "eval") {
      if (!args[0]) throw new Error("Give a queries file");
      const rows = await evaluate(search, tenant, JSON.parse(await fs.readFile(args[0], "utf8")));
      console.table(rows.map(({ misses, ...row }) => row));
      for (const row of rows) if (row.misses.length) console.log(`${row.mode}, not ranked first: ${row.misses.join("; ")}`);
    } else {
      const [row] = await db.query(
        `select (select count(*)::int from files where tenant_id = $1) as files,
                (select count(*)::int from batches where tenant_id = $1) as batches,
                (select count(*)::int from elements where tenant_id = $1) as elements,
                (select count(*)::int from objects where tenant_id = $1) as objects,
                (select coalesce(sum(bytes), 0)::float8 from objects where tenant_id = $1) as object_bytes`,
        [tenant],
      );
      const [{ screens }] = await db.query("select count(*)::int as screens from screens where tenant_id = $1", [tenant]);
      row.screens = screens;
      console.table({ ...row, ...(await indexer.pending().then((p) => ({ pending_texts: p.texts, pending_screens: p.screens, pending_images: p.images }))) });
    }
  } finally {
    await db.close();
  }
}

function print(results: SearchResult[]): void {
  if (!results.length) console.log("No results");
  for (const [i, r] of results.entries()) {
    const signals = Object.entries(r.signals).map(([k, s]) => `${k} #${s.rank}`).join(", ");
    console.log(`${i + 1}. ${r.name} [${r.elementType}] ${r.width}x${r.height}  (${signals})`);
    console.log(`   ${r.source.fileName} > ${r.source.nodePath.join(" > ")}  node ${r.source.nodeId}`);
    if (r.source.deepLink) console.log(`   ${r.source.deepLink}`);
  }
}

function printScreens(results: ScreenResult[]): void {
  if (!results.length) console.log("No screens");
  for (const [i, s] of results.entries()) {
    const signals = Object.entries(s.signals).map(([k, v]) => `${k} #${v.rank}`).join(", ");
    console.log(`${i + 1}. Screen "${s.name}"  ${s.source.fileName} > ${s.pageName}  (${s.assetCount} assets${signals ? `; ${signals}` : ""})`);
    if (s.source.deepLink) console.log(`   ${s.source.deepLink}`);
    for (const a of s.assets) console.log(`   - ${a.name} [${a.elementType}] ${a.width}x${a.height}  node ${a.source.nodeId}`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
