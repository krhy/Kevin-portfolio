// Tests for the price list API (kevinrhys.com/pricelist).
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../_worker.js";
import { validateItems, PRICELIST_KV_KEY, IMAGE_PREFIX } from "../pricelist-api.js";
import { makeSessionToken } from "../auth.js";
import { mockEnv, req, PB_PW, INV_PW, ORIGIN } from "./helpers.mjs";

const call = (env, path, opts = {}) => worker.fetch(req(path, opts), env);
const item = (over = {}) => ({ id: "a1", name: "Paddle", description: "Carbon", price: 1500, images: [], ...over });
const save = (env, list, password = INV_PW, extra = {}) =>
  call(env, "/api/pricelist/items", { method: "PUT", password, body: JSON.stringify(list), ...extra });
// Smallest valid JPEG/PNG headers are enough for type detection.
const JPEG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");
const upload = (env, imageBase64 = JPEG, password = INV_PW, extra = {}) =>
  call(env, "/api/pricelist/upload-image", { method: "POST", password, body: JSON.stringify({ imageBase64 }), ...extra });

test("anyone can view the price list; empty list to start", async () => {
  const env = mockEnv();
  const r = await call(env, "/api/pricelist/items");
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), []);
});

test("saving needs the Inventory password; the Pickleball password is refused", async () => {
  const env = mockEnv();
  assert.equal((await save(env, [item()], "")).status, 401);
  assert.equal((await save(env, [item()], "wrong")).status, 401);
  assert.equal((await save(env, [item()], PB_PW)).status, 401);
  assert.equal(env.INVENTORY_KV.store.has(PRICELIST_KV_KEY), false);
  assert.equal((await save(env, [item()])).status, 200);
  const list = await (await call(env, "/api/pricelist/items")).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "Paddle");
  assert.equal(list[0].price, 1500);
});

test("the Inventory 7-day key can save; a forged key cannot", async () => {
  const env = mockEnv();
  const { token } = await makeSessionToken(INV_PW, "inventory");
  assert.equal((await save(env, [item()], "", { headers: { "X-Admin-Token": token } })).status, 200);
  const pb = await makeSessionToken(PB_PW, "pickleball");
  assert.equal((await save(env, [item()], "", { headers: { "X-Admin-Token": pb.token } })).status, 401);
  assert.equal((await save(env, [item()], "", { headers: { "X-Admin-Token": "inventory." + (Date.now() + 1000) + ".forged" } })).status, 401);
});

test("saves from another website are refused", async () => {
  const env = mockEnv();
  assert.equal((await save(env, [item()], INV_PW, { origin: "https://evil.example" })).status, 403);
  assert.equal((await save(env, [item()], INV_PW, { origin: ORIGIN })).status, 200);
});

test("the Inventory app's own data is never touched", async () => {
  const env = mockEnv();
  await env.INVENTORY_KV.put("inventory:items", JSON.stringify([{ id: "inv1", name: "Stock" }]));
  await save(env, [item()]);
  assert.deepEqual(JSON.parse(env.INVENTORY_KV.store.get("inventory:items")), [{ id: "inv1", name: "Stock" }]);
  const inv = await (await call(env, "/api/inventory/items")).json();
  assert.equal(inv[0].name, "Stock");
});

test("validation: name required, price 0 or more, description optional, limits", () => {
  assert.ok(validateItems([item({ description: "" })]).items, "description is optional");
  assert.ok(validateItems([item({ price: 0 })]).items, "free item allowed");
  assert.equal(validateItems([item({ price: 12.345 })]).items[0].price, 12.35, "rounded to centavos");
  assert.match(validateItems([item({ name: "  " })]).error, /name/);
  assert.match(validateItems([item({ price: -1 })]).error, /price/i);
  assert.match(validateItems([item({ price: "abc" })]).error, /price/i);
  assert.match(validateItems([item({ name: "x".repeat(121) })]).error, /name/);
  assert.match(validateItems([item({ description: "x".repeat(1001) })]).error, /Description/);
  assert.match(validateItems([item(), item()]).error, /repeated/);
  assert.match(validateItems({ not: "a list" }).error, /list/);
  assert.match(validateItems([item({ id: "../x" })]).error, /id/);
});

test("validation: category is optional, trimmed and limited", () => {
  assert.equal(validateItems([item()]).items[0].category, "", "no category is fine");
  assert.equal(validateItems([item({ category: "  Bags   and  Totes " })]).items[0].category, "Bags and Totes");
  assert.match(validateItems([item({ category: "x".repeat(41) })]).error, /Category/);
});

test("validation: price per box is optional", () => {
  const plain = validateItems([item()]).items[0];
  assert.equal(plain.boxPrice, null, "no box price is fine");
  assert.equal(plain.boxQty, null);
  assert.equal(validateItems([item({ boxPrice: "" })]).items[0].boxPrice, null, "empty means none");
  const boxed = validateItems([item({ boxPrice: 400.555, boxQty: 24 })]).items[0];
  assert.equal(boxed.boxPrice, 400.56);
  assert.equal(boxed.boxQty, 24);
  assert.equal(validateItems([item({ boxPrice: 400 })]).items[0].boxQty, null, "pieces per box is optional");
  assert.equal(validateItems([item({ boxQty: 24 })]).items[0].boxQty, null, "pieces without a box price are dropped");
  assert.match(validateItems([item({ boxPrice: -1 })]).error, /box price/);
  assert.match(validateItems([item({ boxPrice: "abc" })]).error, /box price/);
  assert.equal(validateItems([item({ wholesaleBoxPrice: 380, boxQty: 12 })]).items[0].boxQty, 12, "pieces go with a wholesale box price too");
  assert.match(validateItems([item({ boxPrice: 400, boxQty: 2.5 })]).error, /pieces/);
  assert.match(validateItems([item({ boxPrice: 400, boxQty: 0 })]).error, /pieces/);
});

test("validation: wholesale prices (empty allowed for items saved before they existed)", () => {
  const plain = validateItems([item()]).items[0];
  assert.equal(plain.wholesalePrice, null);
  assert.equal(plain.wholesaleBoxPrice, null);
  const w = validateItems([item({ wholesalePrice: "34.499", wholesaleBoxPrice: 400 })]).items[0];
  assert.equal(w.wholesalePrice, 34.5);
  assert.equal(w.wholesaleBoxPrice, 400);
  assert.equal(validateItems([item({ wholesalePrice: "" })]).items[0].wholesalePrice, null, "empty means none");
  assert.equal(validateItems([item({ wholesalePrice: 0 })]).items[0].wholesalePrice, 0, "zero is allowed");
  assert.match(validateItems([item({ wholesalePrice: -1 })]).error, /wholesale price/);
  assert.match(validateItems([item({ wholesalePrice: "abc" })]).error, /wholesale price/);
  assert.match(validateItems([item({ wholesaleBoxPrice: -1 })]).error, /wholesale box price/);
  assert.match(validateItems([item({ wholesaleBoxPrice: 1e9 })]).error, /wholesale box price/);
});

test("old items saved before wholesale prices still load and save", async () => {
  const env = mockEnv();
  const old = { id: "o1", name: "Old", description: "", category: "", price: 10, boxPrice: 90, boxQty: 10, images: [], createdAt: 1, updatedAt: 1 };
  await env.INVENTORY_KV.put(PRICELIST_KV_KEY, JSON.stringify([old]));
  const [got] = await (await call(env, "/api/pricelist/items")).json();
  assert.equal(got.price, 10);
  assert.equal((await save(env, [got])).status, 200);
  const [saved] = JSON.parse(env.INVENTORY_KV.store.get(PRICELIST_KV_KEY));
  assert.equal(saved.boxPrice, 90);
  assert.equal(saved.wholesalePrice, null);
});

test("wholesale prices are saved and shown to everyone", async () => {
  const env = mockEnv();
  assert.equal((await save(env, [item({ price: 38, boxPrice: 440, wholesalePrice: 34, wholesaleBoxPrice: 400, boxQty: 12 })])).status, 200);
  const [saved] = await (await call(env, "/api/pricelist/items")).json();
  assert.deepEqual([saved.price, saved.boxPrice, saved.wholesalePrice, saved.wholesaleBoxPrice, saved.boxQty], [38, 440, 34, 400, 12]);
});

test("box price is saved and shown to everyone", async () => {
  const env = mockEnv();
  assert.equal((await save(env, [item({ boxPrice: 400, boxQty: 24 })])).status, 200);
  const [saved] = await (await call(env, "/api/pricelist/items")).json();
  assert.equal(saved.price, 1500);
  assert.equal(saved.boxPrice, 400);
  assert.equal(saved.boxQty, 24);
});

test("validation: only this app's own picture links are accepted", () => {
  assert.ok(validateItems([item({ images: ["/api/pricelist/images/1-abc.jpg"] })]).items);
  for (const bad of ["https://evil.example/x.jpg", "/api/pickleball/images/1-abc.jpg", "javascript:alert(1)", "/api/pricelist/images/../x.jpg"]) {
    assert.match(validateItems([item({ images: [bad] })]).error, /picture/i, bad);
  }
  assert.match(validateItems([item({ images: Array.from({ length: 11 }, (_, i) => `/api/pricelist/images/${i}.jpg`) })]).error, /10 pictures/);
});

test("bad saves are refused and the old list is kept", async () => {
  const env = mockEnv();
  await save(env, [item()]);
  assert.equal((await call(env, "/api/pricelist/items", { method: "PUT", password: INV_PW, body: "{not json" })).status, 400);
  assert.equal((await save(env, [item({ price: -5 })])).status, 400);
  assert.equal((await call(env, "/api/pricelist/items", { method: "PUT", password: INV_PW, body: "x".repeat(3 * 1024 * 1024) })).status, 413);
  assert.equal(JSON.parse(env.INVENTORY_KV.store.get(PRICELIST_KV_KEY))[0].price, 1500);
});

test("extra fields sent by the browser are dropped", async () => {
  const env = mockEnv();
  await save(env, [item({ costPrice: 900, secret: "x" })]);
  const saved = JSON.parse(env.INVENTORY_KV.store.get(PRICELIST_KV_KEY))[0];
  assert.equal(saved.costPrice, undefined);
  assert.equal(saved.secret, undefined);
});

test("picture upload: Inventory password, real image check, stored in its own folder", async () => {
  const env = mockEnv();
  assert.equal((await upload(env, JPEG, "")).status, 401);
  assert.equal((await upload(env, JPEG, PB_PW)).status, 401);
  assert.equal((await upload(env, JPEG, INV_PW, { origin: "https://evil.example" })).status, 403);
  assert.equal((await upload(env, "data:image/jpeg;base64," + Buffer.from("<script>").toString("base64"))).status, 415, "not really an image");
  const r = await upload(env);
  assert.equal(r.status, 200);
  const { url } = await r.json();
  assert.match(url, /^\/api\/pricelist\/images\/\d+-[0-9a-f-]+\.jpg$/);
  const key = IMAGE_PREFIX + url.split("/").pop();
  assert.ok(env.MY_BUCKET.objects.has(key));
  const img = await call(env, url);
  assert.equal(img.status, 200, "anyone can see the picture");
  assert.equal(img.headers.get("Content-Type"), "image/jpeg");
  assert.equal(img.headers.get("X-Content-Type-Options"), "nosniff");
});

test("picture route only serves the price list folder", async () => {
  const env = mockEnv();
  await env.MY_BUCKET.put("backups/pickleball/x.json", "secret ledger");
  await env.MY_BUCKET.put("receipt.jpg", "pickleball receipt", { httpMetadata: { contentType: "image/jpeg" } });
  for (const p of ["/api/pricelist/images/..%2Fbackups%2Fpickleball%2Fx.json", "/api/pricelist/images/receipt.jpg", "/api/pricelist/images/%2e%2e%2freceipt.jpg"]) {
    assert.equal((await call(env, p)).status, 404, p);
  }
});

test("picture delete: password needed, and refused while an item still uses it", async () => {
  const env = mockEnv();
  const { url } = await (await upload(env)).json();
  await save(env, [item({ images: [url] })]);
  assert.equal((await call(env, url, { method: "DELETE" })).status, 401);
  assert.equal((await call(env, url, { method: "DELETE", password: PB_PW })).status, 401);
  assert.equal((await call(env, url, { method: "DELETE", password: INV_PW })).status, 409, "still in use");
  await save(env, [item({ images: [] })]);
  assert.equal((await call(env, url, { method: "DELETE", password: INV_PW })).status, 200);
  assert.equal((await call(env, url)).status, 404);
});

test("pickleball pictures and price list pictures stay separate", async () => {
  const env = mockEnv();
  const { url } = await (await upload(env)).json();
  const name = url.split("/").pop();
  assert.equal((await call(env, "/api/pickleball/images/" + name)).status, 404, "pickleball route cannot read it");
});
