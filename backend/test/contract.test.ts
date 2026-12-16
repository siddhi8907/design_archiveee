// Drives the real server with the plugin's own API client.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../src/objects";
import { element, FILE_KEY, png, setup } from "./helpers";

const scope = { kind: "selection" as const, pageIds: ["0:1"], pageNames: ["Page 1"] };
const batch = (fileKey: string | null = FILE_KEY) => ({ fileKey, fileName: "Test", scope, elementCount: 1 });

test("plugin upload: new, unchanged and updated, with lookup", async (t) => {
  const { client } = await setup(t);
  const api = client();
  assert.equal((await api.getHealth()).ok, true);
  const red = await png("red");
  const green = await png("green");

  const statuses = [];
  for (const image of [red, red, green]) {
    const { batchId } = await api.createBatch(batch());
    const result = await api.uploadElement(batchId, element("I12:34;56:78", image), { png1x: image });
    assert.equal(result.partial, false, result.error);
    statuses.push(result.archiveStatus);
    assert.equal((await api.completeBatch(batchId, { uploaded: ["I12:34;56:78"], failed: [] })).stored, 1);
    const { elements } = await api.lookup(FILE_KEY, ["I12:34;56:78", "0:0"]);
    assert.deepEqual(elements.map((e) => [e.nodeId, e.elementUid, e.contentHash]),
      [["I12:34;56:78", result.elementUid, `sha256:${sha256(image)}`]]);
  }
  assert.deepEqual(statuses, ["new", "unchanged", "updated"]);
  assert.deepEqual((await api.lookup("OtherFile", ["I12:34;56:78"])).elements, []);
});

test("batch creation, uploads and commits are idempotent; conflicting bytes are refused", async (t) => {
  const { client, db } = await setup(t);
  const api = client();
  const red = await png("red");
  const request = { ...batch(), clientBatchId: "same" };
  const { batchId } = await api.createBatch(request);
  assert.deepEqual(await api.createBatch(request), { batchId, existing: true });

  const el = element("1:1", red);
  await api.uploadElement(batchId, el, { png1x: red });
  const again = await api.uploadElement(batchId, el, { png1x: red });
  assert.equal(again.partial, false);
  assert.equal(again.archiveStatus, "new");
  assert.equal((await db.query("select count(*)::int as n from elements"))[0].n, 1);

  const green = await png("green");
  await assert.rejects(api.postElement(batchId, element("1:1", green)), { status: 409 });
});

test("commit gate: nothing is archived until every declared asset has arrived", async (t) => {
  const { client } = await setup(t);
  const api = client();
  const red = await png("red");
  const { batchId } = await api.createBatch(batch());
  const el = element("1:1", red);
  el.assetFiles.svg = { filename: "a.svg", mime: "image/svg+xml", status: "ok" };
  await api.postElement(batchId, el);
  await assert.rejects(api.commitElement(batchId, el.clientElementId), { status: 400 });
  await api.uploadAsset(batchId, el.clientElementId, "png1x", red);
  await assert.rejects(api.commitElement(batchId, el.clientElementId), /svg is missing/);
  assert.deepEqual((await api.lookup(FILE_KEY, ["1:1"])).elements, []);

  // A failed optional render is a warning, not a reason to refuse.
  el.assetFiles.svg = { filename: "a.svg", mime: "image/svg+xml", status: "failed", reason: "timeout" };
  await api.postElement(batchId, el);
  assert.equal((await api.commitElement(batchId, el.clientElementId)).archiveStatus, "new");
});

test("rejects bad metadata, wrong bytes and oversized bodies", async (t) => {
  const { client, url } = await setup(t);
  const api = client();
  const red = await png("red");
  const { batchId } = await api.createBatch(batch());
  await assert.rejects(api.postElement(batchId, { ...element("1:1", red), elementType: "nope" } as any), { status: 400 });
  await assert.rejects(api.postElement(batchId, element("1:1", red, { fileKey: "Elsewhere" })), { status: 400 });

  const el = element("1:1", red);
  await api.postElement(batchId, el);
  await assert.rejects(api.uploadAsset(batchId, el.clientElementId, "png1x", await png("blue")), { status: 400 });
  await assert.rejects(api.uploadAsset(batchId, el.clientElementId, "png2x", Buffer.from("not a png")), { status: 415 });
  const big = await fetch(`${url}/v1/archive/batches/${batchId}/elements`, { method: "POST", body: "x".repeat(70_000) });
  assert.equal(big.status, 413);
});

test("without a file key, equal names and node ids stay separate sources", async (t) => {
  const { client, db } = await setup(t);
  const api = client();
  const red = await png("red");
  const uids = new Set();
  for (let i = 0; i < 2; i++) {
    const { batchId } = await api.createBatch(batch(null));
    uids.add((await api.uploadElement(batchId, element("1:1", red, { fileKey: null }), { png1x: red })).elementUid);
  }
  assert.equal(uids.size, 2);
  assert.equal((await db.query("select count(*)::int as n from elements"))[0].n, 2);
  assert.equal((await db.query("select count(*)::int as n from objects"))[0].n, 1, "identical bytes are stored once");
  assert.deepEqual((await api.lookup(null, ["1:1"])).elements, []);
});

test("tenants are isolated and tokens are required", async (t) => {
  const { client, url } = await setup(t, new Map([["tok-a", "a"], ["tok-b", "b"]]));
  const red = await png("red");
  const { batchId } = await client("tok-a").createBatch(batch());
  await client("tok-a").uploadElement(batchId, element("1:1", red), { png1x: red });

  await assert.rejects(client().createBatch(batch()), { status: 401 });
  await assert.rejects(client("tok-b").postElement(batchId, element("1:1", red)), { status: 404 });
  assert.deepEqual((await client("tok-b").lookup(FILE_KEY, ["1:1"])).elements, []);
  const get = (path: string, token: string) => fetch(url + path, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await get(`/v1/assets/${sha256(red)}`, "tok-a")).status, 200);
  assert.equal((await get(`/v1/assets/${sha256(red)}`, "tok-b")).status, 404);
  assert.equal(((await (await get("/v1/search?q=red&mode=keyword", "tok-a")).json()) as any).results.length, 1);
  assert.equal(((await (await get("/v1/search?q=red&mode=keyword", "tok-b")).json()) as any).results.length, 0);
});

test("only Figma's null origin may call the API from a browser", async (t) => {
  const { url } = await setup(t);
  assert.equal((await fetch(`${url}/v1/search`, { headers: { Origin: "https://evil.example" } })).status, 403);
  const preflight = await fetch(`${url}/v1/archive/batches`, { method: "OPTIONS", headers: { Origin: "null" } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "null");
  assert.match(preflight.headers.get("access-control-allow-headers")!, /X-Dez-Schema-Version/);
});
