// Tests for price list backups and restore (kevinrhys.com/pricelist).
import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../_worker.js";
import { PRICELIST_KV_KEY, IMAGE_PREFIX } from "../pricelist-api.js";
import { PL_BACKUP_PREFIX, runDailyPricelistBackup, imageNamesIn, IMAGE_GRACE_MS } from "../pricelist-backups.js";
import { makeBackupId } from "../pickleball-backups.js";
import { makeSessionToken } from "../auth.js";
import { mockEnv, req, PB_PW, INV_PW } from "./helpers.mjs";

const DAY = 24 * 60 * 60 * 1000;
const call = (env, path, opts = {}) => worker.fetch(req(path, opts), env);
const item = (over = {}) => ({ id: "a1", name: "Soap", description: "", price: 42, wholesalePrice: 38, images: [], createdAt: 1, updatedAt: 1, ...over });
const save = (env, list) => call(env, "/api/pricelist/items", { method: "PUT", password: INV_PW, body: JSON.stringify(list) });
const backups = async (env, password = INV_PW) => (await call(env, "/api/pricelist/backups", { password })).json();
const restore = (env, id, opts = {}) => call(env, `/api/pricelist/backups/${id}/restore`, { method: "POST", password: INV_PW, ...opts });
const backupKeys = (env) => [...env.MY_BUCKET.objects.keys()].filter((k) => k.startsWith(PL_BACKUP_PREFIX));
const stored = (env) => JSON.parse(env.INVENTORY_KV.store.get(PRICELIST_KV_KEY));
const JPEG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");
const upload = async (env) => (await (await call(env, "/api/pricelist/upload-image", { method: "POST", password: INV_PW, body: JSON.stringify({ imageBase64: JPEG }) })).json()).url;

test("every change keeps a copy of the previous list; no copy for the first save or an unchanged save", async () => {
  const env = mockEnv();
  await save(env, [item()]);
  assert.equal(backupKeys(env).length, 0, "nothing to copy on the first save");
  await save(env, [item({ price: 45 })]);
  assert.equal(backupKeys(env).length, 1);
  await save(env, [item({ price: 45 })]);
  assert.equal(backupKeys(env).length, 1, "unchanged save makes no copy");
  const { items } = await backups(env);
  assert.equal(items.length, 1);
  assert.equal(items[0].reason, "before-save");
  assert.equal(items[0].items, 1);
  const copy = await (await call(env, `/api/pricelist/backups/${items[0].id}`, { password: INV_PW })).json();
  assert.equal(copy[0].price, 42, "the copy holds the previous price");
});

test("backups need the Inventory password or key", async () => {
  const env = mockEnv();
  await save(env, [item()]);
  await save(env, [item({ price: 50 })]);
  const id = (await backups(env)).items[0].id;
  for (const pw of ["", "wrong", PB_PW]) {
    assert.equal((await call(env, "/api/pricelist/backups", { password: pw })).status, 401, `list with "${pw}"`);
    assert.equal((await call(env, `/api/pricelist/backups/${id}`, { password: pw })).status, 401, `view with "${pw}"`);
    assert.equal((await restore(env, id, { password: pw })).status, 401, `restore with "${pw}"`);
  }
  const { token } = await makeSessionToken(INV_PW, "inventory");
  assert.equal((await call(env, "/api/pricelist/backups", { headers: { "X-Admin-Token": token } })).status, 200, "7-day key works");
  const pb = await makeSessionToken(PB_PW, "pickleball");
  assert.equal((await call(env, "/api/pricelist/backups", { headers: { "X-Admin-Token": pb.token } })).status, 401, "pickleball key refused");
});

test("restore brings back the old list and can be undone", async () => {
  const env = mockEnv();
  await save(env, [item(), item({ id: "a2", name: "Shampoo", price: 8 })]);
  await save(env, [item()]); // Shampoo deleted by mistake
  const [copy] = (await backups(env)).items;
  assert.equal(copy.items, 2);
  const r = await restore(env, copy.id);
  assert.equal(r.status, 200);
  const { undoBackupId, count } = await r.json();
  assert.equal(count, 2);
  assert.deepEqual(stored(env).map((x) => x.name), ["Soap", "Shampoo"]);
  const list = (await backups(env)).items;
  // Both copies are made in the same millisecond here, so look the undo copy up by id, not position.
  const undo = list.find((b) => b.id === undoBackupId);
  assert.ok(undo, "the undo copy is listed");
  assert.equal(undo.reason, "before-restore", "a copy is made before restoring");
  assert.equal(undo.items, 1);
  assert.equal((await restore(env, undoBackupId)).status, 200, "undo the restore");
  assert.deepEqual(stored(env).map((x) => x.name), ["Soap"]);
});

test("restore is refused from other websites, for bad ids and for damaged copies", async () => {
  const env = mockEnv();
  await save(env, [item()]);
  await save(env, [item({ price: 50 })]);
  const id = (await backups(env)).items[0].id;
  assert.equal((await restore(env, id, { origin: "https://evil.example" })).status, 403);
  for (const bad of ["x", "..%2F..%2Fpickleball", "8206485180256-1793514819743-zzzzzz"]) {
    assert.equal((await restore(env, bad)).status, 404, bad);
  }
  assert.equal((await call(env, `/api/pricelist/backups/${id}/restore/x`, { method: "POST", password: INV_PW })).status, 404);
  const damaged = makeBackupId(Date.now());
  await env.MY_BUCKET.put(PL_BACKUP_PREFIX + damaged + ".json", "{not json");
  assert.equal((await restore(env, damaged)).status, 422);
  const invalid = makeBackupId(Date.now() + 1);
  await env.MY_BUCKET.put(PL_BACKUP_PREFIX + invalid + ".json", JSON.stringify([{ id: "x", name: "", price: -1 }]));
  assert.equal((await restore(env, invalid)).status, 422);
  assert.equal(stored(env)[0].price, 50, "list unchanged");
});

test("backups are private: not reachable through the picture route", async () => {
  const env = mockEnv();
  await save(env, [item()]);
  await save(env, [item({ price: 50 })]);
  const key = backupKeys(env)[0];
  for (const p of ["/api/pricelist/images/" + encodeURIComponent("../" + key), "/api/pricelist/images/" + key.split("/").pop()]) {
    assert.equal((await call(env, p)).status, 404, p);
  }
});

test("pickleball and price list backups stay separate", async () => {
  const env = mockEnv();
  await save(env, [item()]);
  await save(env, [item({ price: 50 })]);
  const pb = await (await call(env, "/api/pickleball/backups", { password: PB_PW })).json();
  assert.equal(pb.items.length, 0, "pickleball list does not show price list copies");
  const id = (await backups(env)).items[0].id;
  assert.equal((await call(env, `/api/pickleball/backups/${id}`, { password: PB_PW })).status, 404);
});

test("pictures removed from an item are kept so a restore still has them", async () => {
  const env = mockEnv();
  const url = await upload(env);
  await save(env, [item({ images: [url] })]);
  await save(env, [item({ images: [] })]); // picture removed
  assert.equal((await call(env, url, { method: "DELETE", password: INV_PW })).status, 409, "kept: a backup uses it");
  const id = (await backups(env)).items[0].id;
  await restore(env, id);
  assert.equal((await call(env, url)).status, 200, "restored item still shows its picture");
});

test("a picture added to the form but never saved can be deleted straight away", async () => {
  const env = mockEnv();
  const url = await upload(env);
  assert.equal((await call(env, url, { method: "DELETE", password: INV_PW })).status, 200);
  assert.equal((await call(env, url)).status, 404);
});

test("an older picture cannot be deleted directly; the daily clean-up handles it", async () => {
  const env = mockEnv();
  const name = `${Date.now() - 3 * DAY}-0f0f0f0f-0f0f-0f0f-0f0f-0f0f0f0f0f0f.jpg`;
  await env.MY_BUCKET.put(IMAGE_PREFIX + name, "x");
  assert.equal((await call(env, "/api/pricelist/images/" + name, { method: "DELETE", password: INV_PW })).status, 409);
  assert.ok(env.MY_BUCKET.objects.has(IMAGE_PREFIX + name));
});

test("daily run: makes a copy, prunes old copies, deletes only unused old pictures", async () => {
  const env = mockEnv();
  const now = Date.now();
  const pic = (age, tag) => `${now - age}-${tag}aaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.jpg`.replace(/^(\d+)-(\w)a/, "$1-$2");
  const inList = pic(10 * DAY, "1"), inBackup = pic(10 * DAY, "2"), unusedOld = pic(10 * DAY, "3"), unusedNew = pic(1 * DAY, "4"), inOldPruned = pic(500 * DAY, "5");
  for (const n of [inList, inBackup, unusedOld, unusedNew, inOldPruned]) await env.MY_BUCKET.put(IMAGE_PREFIX + n, "img");
  await env.MY_BUCKET.put("receipt.jpg", "pickleball receipt");
  await env.INVENTORY_KV.put(PRICELIST_KV_KEY, JSON.stringify([item({ images: ["/api/pricelist/images/" + inList] })]));
  const recent = makeBackupId(now - 5 * DAY);
  await env.MY_BUCKET.put(PL_BACKUP_PREFIX + recent + ".json", JSON.stringify([item({ images: ["/api/pricelist/images/" + inBackup] })]));
  const ancient = makeBackupId(now - 500 * DAY);
  await env.MY_BUCKET.put(PL_BACKUP_PREFIX + ancient + ".json", JSON.stringify([item({ images: ["/api/pricelist/images/" + inOldPruned] })]));

  const r = await runDailyPricelistBackup(env, PRICELIST_KV_KEY, now);
  assert.ok(r.id, "daily copy made");
  assert.equal(r.pruned, 1, "copy older than a year removed");
  assert.ok(env.MY_BUCKET.objects.has(PL_BACKUP_PREFIX + recent + ".json"));
  assert.ok(!env.MY_BUCKET.objects.has(PL_BACKUP_PREFIX + ancient + ".json"));
  const has = (n) => env.MY_BUCKET.objects.has(IMAGE_PREFIX + n);
  assert.ok(has(inList), "picture in the list kept");
  assert.ok(has(inBackup), "picture in a kept backup kept");
  assert.ok(has(unusedNew), "recent upload kept (may be in use right now)");
  assert.ok(!has(unusedOld), "old unused picture deleted");
  assert.ok(!has(inOldPruned), "picture only used by a pruned copy deleted");
  assert.ok(env.MY_BUCKET.objects.has("receipt.jpg"), "files outside the price list folder untouched");
  assert.equal(r.imagesDeleted, 2);
});

test("daily run deletes no pictures if a kept backup cannot be read", async () => {
  const env = mockEnv();
  const now = Date.now();
  const old = `${now - 10 * DAY}-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.jpg`;
  await env.MY_BUCKET.put(IMAGE_PREFIX + old, "img");
  await env.INVENTORY_KV.put(PRICELIST_KV_KEY, "[]");
  const id = makeBackupId(now - DAY);
  await env.MY_BUCKET.put(PL_BACKUP_PREFIX + id + ".json", "[]");
  const realGet = env.MY_BUCKET.get.bind(env.MY_BUCKET);
  env.MY_BUCKET.get = async (k) => (k.includes(id) ? null : realGet(k));
  const r = await runDailyPricelistBackup(env, PRICELIST_KV_KEY, now);
  assert.equal(r.imagesDeleted, 0);
  assert.ok(env.MY_BUCKET.objects.has(IMAGE_PREFIX + old));
});

test("the nightly schedule backs up both pickleball and the price list", async () => {
  const env = mockEnv();
  await env.PICKLEBALL_FUND.put("pickleball:entries", JSON.stringify({ contributions: [], bookings: [], expenses: [] }));
  await env.INVENTORY_KV.put(PRICELIST_KV_KEY, JSON.stringify([item()]));
  const waits = [];
  await worker.scheduled({}, env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  const keys = [...env.MY_BUCKET.objects.keys()];
  assert.ok(keys.some((k) => k.startsWith(PL_BACKUP_PREFIX)), "price list copy");
  assert.ok(keys.some((k) => k.startsWith("backups/pickleball/")), "pickleball copy");
});

test("imageNamesIn finds only price list pictures", () => {
  const names = imageNamesIn(JSON.stringify([{ images: ["/api/pricelist/images/1-a.jpg", "/api/pickleball/images/2-b.jpg"] }]));
  assert.deepEqual([...names], ["1-a.jpg"]);
  assert.ok(IMAGE_GRACE_MS >= DAY);
});
