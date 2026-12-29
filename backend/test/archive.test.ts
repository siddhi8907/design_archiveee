import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import sharp from "sharp";
import type { ElementV3 } from "../../plugin/src/types";
import { parseJson } from "../src/archive";
import { importBundle } from "../src/bundle";
import { buildDocument, colourName, isGenericName, splitName } from "../src/document";
import { prepareImage } from "../src/embed";
import { fuse } from "../src/search";
import { element, FILE_KEY, png, setup } from "./helpers";

function bundle(elements: ElementV3[], assets: Record<string, Buffer>): Buffer {
  const files: Record<string, Uint8Array> = {
    "metadata.json": strToU8(JSON.stringify({ schemaVersion: 3, fileKey: FILE_KEY, fileName: "Test", elements })),
  };
  for (const [name, bytes] of Object.entries(assets)) files[`assets/${name}`] = new Uint8Array(bytes);
  return Buffer.from(zipSync(files));
}

test("ZIP import is repeatable, and an older export never overwrites a newer one", async (t) => {
  const { archive, db } = await setup(t);
  const red = await png("red");
  const green = await png("green");
  const newer = element("1:1", green, { name: "newer", exportedAt: "2026-12-02T00:00:00.000Z" });
  const older = element("1:1", red, { name: "older", exportedAt: "2026-12-01T00:00:00.000Z" });
  const zip = bundle([newer], { [newer.assetFiles.png1x.filename]: green });
  assert.deepEqual((await importBundle(archive, "default", zip)).statuses, { new: 1 });
  assert.equal((await importBundle(archive, "default", zip)).alreadyImported, true);
  const stale = await importBundle(archive, "default", bundle([older], { [older.assetFiles.png1x.filename]: red }));
  assert.deepEqual(stale.statuses, { stale: 1 });
  assert.deepEqual((await db.query("select name from elements")).map((r) => r.name), ["newer"]);
});

test("a bundle with a missing file reports it and keeps the rest", async (t) => {
  const { archive } = await setup(t);
  const red = await png("red");
  const good = element("1:1", red);
  const report = await importBundle(archive, "default",
    bundle([good, element("1:2", red)], { [good.assetFiles.png1x.filename]: red }));
  assert.equal(report.stored, 1);
  assert.deepEqual(report.failed.map((f) => f.id), ["1:2"]);
});

test("hierarchy can be walked from element to page", async (t) => {
  const { archive, db } = await setup(t);
  const red = await png("red");
  const el = element("1:1", red);
  await importBundle(archive, "default", bundle([el], { [el.assetFiles.png1x.filename]: red }));
  const rows = await db.query(
    `with recursive up as (
       select *, 0 as depth from nodes where node_id = '1:1'
       union all select n.*, up.depth + 1 from nodes n join up on n.file_id = up.file_id and n.node_id = up.parent_node_id)
     select node_id, name from up order by depth`,
  );
  assert.deepEqual(rows.map((r) => [r.node_id, r.name]), [["1:1", "red icon"], ["9:9", "Icons"], ["0:1", "Page 1"]]);
});

test("text with NUL or half an emoji is stored instead of failing", async (t) => {
  const { archive, db } = await setup(t);
  assert.equal(parseJson('"a\\u0000b\\ud83d"'), "ab\ufffd");
  const red = await png("red");
  const el = element("1:1", red, { textContent: "party \ud83c" });
  await importBundle(archive, "default", bundle([el], { [el.assetFiles.png1x.filename]: red }));
  assert.equal((await db.query("select text_content from elements"))[0].text_content, "party \ufffd");
});

test("indexing: identical images embed once, edits re-embed, failures do not block others", async (t) => {
  const { archive, db, indexer, embedder } = await setup(t);
  const red = await png("red");
  const a = element("1:1", red);
  const b = element("1:2", red);
  const load = (els: ElementV3[]) =>
    importBundle(archive, "default", bundle(els, Object.fromEntries(els.map((e) => [e.assetFiles.png1x.filename, red]))));
  await load([a, b]);
  await indexer.run();
  // Two element texts plus the description of their screen ("Icons").
  assert.deepEqual([embedder.texts, embedder.images], [3, 1]);
  await indexer.run();
  assert.deepEqual([embedder.texts, embedder.images], [3, 1]);

  await load([{ ...a, name: "renamed", exportedAt: "2026-12-05T00:00:00.000Z" }]);
  assert.deepEqual(await indexer.pending(), { texts: 1, screens: 1, images: 0 });
  await indexer.run();
  assert.deepEqual([embedder.texts, embedder.images], [5, 1]);

  // Valid PNG header, unreadable body.
  const broken = Buffer.concat([(await png("blue")).subarray(0, 40), Buffer.from("garbage")]);
  const c = element("1:3", broken);
  const blue = await png("blue", 9);
  const d = element("1:4", blue);
  await importBundle(archive, "default",
    bundle([c, d], { [c.assetFiles.png1x.filename]: broken, [d.assetFiles.png1x.filename]: blue }));
  const report = await indexer.run();
  assert.deepEqual([report.texts, report.images, report.failed.length], [2, 1, 1]);
  assert.equal((await db.query("select count(*)::int as n from text_embeddings"))[0].n, 4);
});

test("search modes, filters, similarity and traceability", async (t) => {
  const { archive, indexer, search } = await setup(t);
  const [red, green, blue] = await Promise.all(["red", "lime", "blue"].map((c) => png(c)));
  const els = [
    element("1:1", red, { name: "icon/search", elementType: "icon", categoryTags: ["icon", "nav"] }),
    element("1:2", green, { name: "checkoutButton", elementType: "component", categoryTags: ["button"] }),
    element("1:3", blue, { name: "Frame 7", elementType: "frame", categoryTags: ["promo"], textContent: "Summer sale" }),
  ];
  await importBundle(archive, "default", bundle(els, {
    [els[0].assetFiles.png1x.filename]: red, [els[1].assetFiles.png1x.filename]: green, [els[2].assetFiles.png1x.filename]: blue,
  }));
  await indexer.run();
  const ids = async (...args: Parameters<typeof search.byText> extends [any, ...infer R] ? R : never) =>
    (await search.byText("default", ...args)).map((r) => r.source.nodeId);

  assert.equal((await ids("checkout", "keyword"))[0], "1:2", "camelCase names are split");
  assert.equal((await ids("serch", "keyword"))[0], "1:1", "typos match by trigram");
  assert.equal((await ids("summer sale", "text"))[0], "1:3");
  assert.equal((await ids("blue", "visual"))[0], "1:3");
  assert.equal((await ids("summer sale blue", "hybrid"))[0], "1:3");
  assert.equal((await ids("summer sale", "rerank"))[0], "1:3");
  assert.deepEqual(await ids("", "hybrid", { types: ["icon"] }), ["1:1"]);
  assert.deepEqual(await ids("summer", "hybrid", { tags: ["icon", "nav"] }), ["1:1"]);
  assert.deepEqual(await ids("' & | ! :* (", "keyword"), [], "operators in the query are harmless");

  const [hit] = await search.byImage("default", await png("#0000dd"));
  assert.equal(hit.source.nodeId, "1:3");
  assert.equal(hit.source.fileKey, FILE_KEY);
  assert.deepEqual(hit.source.nodePath, ["Page 1", "Icons", "red icon"]);
  assert.ok(!JSON.stringify(hit).includes("creator"));
  const similar = await search.similar("default", hit.elementUid);
  assert.equal(similar!.length, 2);
  assert.equal(await search.similar("other", hit.elementUid), null);
});

test("index document: readable, no ids, hashes or exporter", () => {
  const el = element("1:1", Buffer.from("x"), {
    name: "logo/primaryMark_v2", elementType: "logo", palette: ["#F98510", "#360A5C"], textContent: "hello",
    creator: { id: "42", name: "Secret Person", photoUrl: null },
    component: { key: "k123", setId: null, setName: "Brand Mark", variantProperties: { Theme: "Dark" }, description: "Main mark" },
  });
  const { document } = buildDocument(el);
  assert.match(document, /^logo primary Mark v2\n/);
  for (const word of ["orange", "purple", "Main mark", "Theme Dark", "hello", "Icons"]) assert.ok(document.includes(word), word);
  for (const secret of ["Secret Person", "sha256", "k123", "1:1"]) assert.ok(!document.includes(secret), secret);
  assert.equal(splitName("icon/arrow-upRight"), "icon arrow up Right");
  assert.deepEqual(["Frame 12", "Group 8", "download (1) 2", "Page 1"].map(isGenericName), [true, true, true, true]);
  assert.equal(isGenericName("Page header"), false);
  assert.deepEqual(["#000000", "#FFFFFF", "#808080", "#FF0000", "#2563EB"].map(colourName), ["black", "white", "grey", "red", "blue"]);
});

test("image preparation keeps white artwork visible and does not crop", async () => {
  const art = (fill: string) => Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="40" height="100" fill="${fill}"/></svg>`);
  for (const [fill, matte] of [["#ffffff", 0x18], ["#000000", 0xff]] as const) {
    const { data, info } = await sharp(await prepareImage(await sharp(art(fill)).png().toBuffer())).raw()
      .toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [224, 224]);
    const at = (x: number, y: number) => data[(y * info.width + x) * info.channels];
    assert.equal(at(5, 112), parseInt(fill.slice(1, 3), 16), "far left edge survives");
    assert.equal(at(200, 112), matte);
  }
});

test("rank fusion rewards agreement between methods", () => {
  const h = (...ids: string[]) => ids.map((id) => ({ id, score: 0 }));
  assert.equal(fuse([h("a", "b"), h("c", "b")])[0].id, "b");
});

test("screens: found by description, returned with every asset inside, over HTTP too", async (t) => {
  const { archive, indexer, search, db, url } = await setup(t);
  const [blue, grey, red] = await Promise.all(["blue", "#dddddd", "red"].map((c) => png(c)));
  const inLogin = (id: string, image: Buffer, name: string, extra: Partial<ElementV3> = {}) =>
    element(id, image, { name, nodePath: ["Page 1", "Login", "Form", name], nodePathIds: ["0:1", "5:0", "5:9", id], ...extra });
  const els = [
    inLogin("5:1", blue, "button/sign-in", { elementType: "component", palette: ["#2563EB"], textContent: "Sign in" }),
    inLogin("5:2", grey, "input/email", { elementType: "component", textContent: "Email" }),
    // Ungrouped: directly inside the frame.
    element("5:3", grey, { name: "logo", elementType: "logo", nodePath: ["Page 1", "Login", "logo"], nodePathIds: ["0:1", "5:0", "5:3"] }),
    // A different screen.
    element("6:1", red, { name: "Delete", elementType: "component", textContent: "Delete account",
      nodePath: ["Page 1", "Settings", "Delete"], nodePathIds: ["0:1", "6:0", "6:1"] }),
    // Top-level on its page: not part of any screen.
    element("7:1", red, { name: "loose", nodePath: ["Page 1", "loose"], nodePathIds: ["0:1", "7:1"] }),
  ];
  const assets = Object.fromEntries(els.map((e, i) => [e.assetFiles.png1x.filename, [blue, grey, grey, red, red][i]]));
  await importBundle(archive, "default", bundle(els, assets));
  const report = await indexer.run();
  assert.equal(report.screens, 2);

  const [login, ...rest] = await search.screens("default", "login screen with blue sign in button");
  assert.equal(login.name, "Login");
  assert.equal(login.assetCount, 3);
  assert.deepEqual(login.assets.map((a) => a.source.nodeId).sort(), ["5:1", "5:2", "5:3"]);
  assert.match(login.description, /Colours: .*blue/);
  assert.ok(rest.every((s) => s.name !== "Login"));
  assert.equal((await search.screens("default", "delete account"))[0].name, "Settings");
  assert.deepEqual(await search.screens("other", "login"), [], "tenants are isolated");

  const found = await (await fetch(`${url}/v1/screens/search?q=login`)).json();
  assert.equal(found.results[0].screenId, login.screenId);
  const one = await (await fetch(`${url}/v1/screens/${login.screenId}`)).json();
  assert.equal(one.assets.length, 3);
  assert.equal((await fetch(`${url}/v1/screens/scr_nope`)).status, 404);

  // Screens are rebuilt if missing, e.g. for data archived before they existed.
  await db.query("delete from screens");
  const { rebuildScreens } = await import("../src/screens");
  assert.equal(await rebuildScreens(db), 2);
  assert.equal(await rebuildScreens(db), 0);
});
