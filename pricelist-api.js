// Price list (kevinrhys.com/pricelist, Dayne's Store): a public list of items
// with an optional description and category, retail and wholesale prices
// (per item and per box) and pictures.
//
// - Anyone can view it.
// - Editing uses the Inventory password (or the 7-day key it gives out).
// - Items are stored in the Inventory KV under their own key, so the
//   Inventory app's data is never touched.
// - Pictures are stored in R2 under "pricelist/". The image route below only
//   serves that folder, so it can never be used to read other files.
// - Every save keeps a copy of the previous list, and copies can be restored
//   (see pricelist-backups.js).

import { json, requireAdmin, isSameOrigin, readBodyLimited } from "./auth.js";
import { detectImageType } from "./images.js";
import {
  BACKUP_ID_RE, savePricelistBackup, listPricelistBackups, getPricelistBackupText, usedByBackupSince, imageTime,
} from "./pricelist-backups.js";

export const PRICELIST_KV_KEY = "pricelist:items";
export const IMAGE_PREFIX = "pricelist/";
const MAX_LIST_BYTES = 2 * 1024 * 1024; // 2 MB of text is thousands of items
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB per picture
export const LIMITS = { items: 2000, name: 120, description: 1000, category: 40, images: 10, price: 100000000, boxQty: 100000 };
const IMAGE_NAME_RE = /^[A-Za-z0-9-]{1,80}\.(jpg|png|gif|webp)$/;
// A picture can be deleted straight away only within a day of its upload
// (a picture added to the form but never saved). Older pictures are cleaned
// up by the daily run once no backup uses them.
const DELETE_WINDOW_MS = 24 * 60 * 60 * 1000;
const IMAGE_URL_RE = /^\/api\/pricelist\/images\/[A-Za-z0-9-]{1,80}\.(jpg|png|gif|webp)$/;

const isEmpty = (v) => v === null || v === undefined || v === "";
// An optional price: null when empty, undefined when invalid, else rounded to centavos.
function optionalPrice(v) {
  if (isEmpty(v)) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > LIMITS.price) return undefined;
  return Math.round(n * 100) / 100;
}

// Check and clean a list sent by the editor. Returns { items } or { error }.
export function validateItems(list) {
  if (!Array.isArray(list)) return { error: "The price list must be a list of items" };
  if (list.length > LIMITS.items) return { error: `Too many items (max ${LIMITS.items})` };
  const ids = new Set();
  const items = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Invalid item" };
    const id = String(raw.id || "");
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || ids.has(id)) return { error: "Invalid or repeated item id" };
    ids.add(id);
    const name = String(raw.name || "").trim();
    if (!name || name.length > LIMITS.name) return { error: `Each item needs a name (up to ${LIMITS.name} characters)` };
    const description = String(raw.description || "").trim();
    if (description.length > LIMITS.description) return { error: `Description too long (max ${LIMITS.description} characters)` };
    const category = String(raw.category || "").trim().replace(/\s+/g, " ");
    if (category.length > LIMITS.category) return { error: `Category too long (max ${LIMITS.category} characters)` };
    const price = Number(raw.price);
    if (!Number.isFinite(price) || price < 0 || price > LIMITS.price) return { error: `Invalid price for "${name}"` };
    // "price" is the retail price per item (required). The form also requires
    // the wholesale price per item; it may be empty here only so that items
    // saved before wholesale prices existed still save. Both box prices are
    // optional, and pieces per box only goes with a box price.
    const boxPrice = optionalPrice(raw.boxPrice);
    const wholesalePrice = optionalPrice(raw.wholesalePrice);
    const wholesaleBoxPrice = optionalPrice(raw.wholesaleBoxPrice);
    if (boxPrice === undefined) return { error: `Invalid retail box price for "${name}"` };
    if (wholesalePrice === undefined) return { error: `Invalid wholesale price for "${name}"` };
    if (wholesaleBoxPrice === undefined) return { error: `Invalid wholesale box price for "${name}"` };
    let boxQty = null;
    if ((boxPrice !== null || wholesaleBoxPrice !== null) && !isEmpty(raw.boxQty)) {
      boxQty = Number(raw.boxQty);
      if (!Number.isInteger(boxQty) || boxQty < 1 || boxQty > LIMITS.boxQty) return { error: `Invalid pieces per box for "${name}"` };
    }
    const images = Array.isArray(raw.images) ? raw.images.map(String) : [];
    if (images.length > LIMITS.images) return { error: `Up to ${LIMITS.images} pictures per item` };
    if (!images.every((u) => IMAGE_URL_RE.test(u))) return { error: "Invalid picture" };
    items.push({
      id, name, description, category,
      price: Math.round(price * 100) / 100,
      boxPrice,
      wholesalePrice,
      wholesaleBoxPrice,
      boxQty,
      images,
      createdAt: Number(raw.createdAt) || Date.now(),
      updatedAt: Number(raw.updatedAt) || Date.now(),
    });
  }
  return { items };
}

export async function handlePricelistApi(request, env) {
  const url = new URL(request.url);

  // List: public read, Inventory password to save.
  if (url.pathname === "/api/pricelist/items") {
    if (request.method === "GET" || request.method === "HEAD") {
      const data = await env.INVENTORY_KV.get(PRICELIST_KV_KEY);
      return new Response(data || "[]", {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      });
    }
    if (request.method === "PUT") {
      if (!isSameOrigin(request)) return json({ error: "Forbidden" }, 403);
      const denied = await requireAdmin(request, env, "inventory");
      if (denied) return denied;
      const { text, error } = await readBodyLimited(request, MAX_LIST_BYTES);
      if (error) return error;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const { items, error: bad } = validateItems(parsed);
      if (bad) return json({ error: bad }, 400);
      const toSave = JSON.stringify(items);
      // Keep a copy of the previous list first. A failed copy must not stop
      // the store from saving, so it is logged instead.
      const current = await env.INVENTORY_KV.get(PRICELIST_KV_KEY);
      if (current && current !== toSave) {
        try {
          await savePricelistBackup(env, current, "before-save");
        } catch (err) {
          console.error("Price list backup before save failed:", err);
        }
      }
      await env.INVENTORY_KV.put(PRICELIST_KV_KEY, toSave);
      return json({ ok: true, count: items.length });
    }
    return json({ error: "Method not allowed" }, 405);
  }

  // Upload a picture (Inventory password).
  if (url.pathname === "/api/pricelist/upload-image") {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (!isSameOrigin(request)) return json({ error: "Forbidden" }, 403);
    const denied = await requireAdmin(request, env, "inventory");
    if (denied) return denied;
    const { text, error } = await readBodyLimited(request, Math.ceil(MAX_IMAGE_BYTES * 1.4) + 1024);
    if (error) return error;
    let buffer;
    try {
      const { imageBase64 } = JSON.parse(text);
      const base64Data = String(imageBase64 || "").replace(/^data:image\/[\w.+-]+;base64,/, "");
      buffer = Uint8Array.from(atob(base64Data), (c) => c.charCodeAt(0));
    } catch {
      return json({ error: "Invalid image data" }, 400);
    }
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return json({ error: "Image is empty or too large" }, 413);
    const kind = detectImageType(buffer);
    if (!kind) return json({ error: "Only JPEG, PNG, GIF or WebP images are allowed" }, 415);
    const name = `${Date.now()}-${crypto.randomUUID()}.${kind.ext}`;
    await env.MY_BUCKET.put(IMAGE_PREFIX + name, buffer, { httpMetadata: { contentType: kind.type } });
    return json({ url: `/api/pricelist/images/${name}` });
  }

  // Show a picture (public) / delete one that no item uses (Inventory password).
  if (url.pathname.startsWith("/api/pricelist/images/")) {
    let name;
    try {
      name = decodeURIComponent(url.pathname.slice("/api/pricelist/images/".length));
    } catch {
      return new Response("Image not found", { status: 404 });
    }
    if (!IMAGE_NAME_RE.test(name)) return new Response("Image not found", { status: 404 });

    if (request.method === "DELETE") {
      if (!isSameOrigin(request)) return json({ error: "Forbidden" }, 403);
      const denied = await requireAdmin(request, env, "inventory");
      if (denied) return denied;
      const current = (await env.INVENTORY_KV.get(PRICELIST_KV_KEY)) || "";
      if (current.includes("/api/pricelist/images/" + name)) return json({ error: "Image is still in use" }, 409);
      // Only a recent upload that was never kept can go now; anything else
      // may be needed to restore a backup and is cleaned up daily instead.
      const uploadedAt = imageTime(name);
      if (uploadedAt === null || Date.now() - uploadedAt > DELETE_WINDOW_MS) return json({ error: "Image is kept for backups" }, 409);
      if (await usedByBackupSince(env, name, uploadedAt)) return json({ error: "Image is kept for backups" }, 409);
      await env.MY_BUCKET.delete(IMAGE_PREFIX + name);
      return json({ ok: true });
    }
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405);

    const object = await env.MY_BUCKET.get(IMAGE_PREFIX + name);
    if (!object) return new Response("Image not found", { status: 404 });
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    const ct = headers.get("Content-Type") || "";
    if (!/^image\/(jpeg|png|gif|webp)$/.test(ct)) headers.set("Content-Type", "application/octet-stream");
    headers.set("etag", object.httpEtag);
    headers.set("Cache-Control", "public, max-age=31536000, immutable"); // names are never reused
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Security-Policy", "default-src 'none'; sandbox");
    return new Response(object.body, { headers });
  }

  // Backups (Inventory password): list, preview, restore.
  if (url.pathname === "/api/pricelist/backups" || url.pathname.startsWith("/api/pricelist/backups/")) {
    return handleBackups(request, env, url);
  }

  return null; // not a price list route
}

async function handleBackups(request, env, url) {
  const denied = await requireAdmin(request, env, "inventory");
  if (denied) return denied;
  const rest = url.pathname.slice("/api/pricelist/backups".length).replace(/^\//, "");

  // GET /api/pricelist/backups?cursor=...  -> newest first
  if (rest === "") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    return json(await listPricelistBackups(env, { cursor: url.searchParams.get("cursor") || undefined, limit: 30 }));
  }

  const [id, action, extra] = rest.split("/");
  if (!BACKUP_ID_RE.test(id || "") || extra !== undefined) return json({ error: "Backup not found" }, 404);

  // GET /api/pricelist/backups/<id>  -> the saved list, for preview
  if (!action && request.method === "GET") {
    const text = await getPricelistBackupText(env, id);
    if (text === null) return json({ error: "Backup not found" }, 404);
    return new Response(text, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }

  // POST /api/pricelist/backups/<id>/restore
  if (action === "restore" && request.method === "POST") {
    if (!isSameOrigin(request)) return json({ error: "Forbidden" }, 403);
    const text = await getPricelistBackupText(env, id);
    if (text === null) return json({ error: "Backup not found" }, 404);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return json({ error: "Backup is damaged" }, 422);
    }
    const { items, error: bad } = validateItems(parsed);
    if (bad) return json({ error: "Backup is damaged" }, 422);
    // Copy what is there now first, so the restore can be undone. Unlike a
    // normal save, a restore is refused if this copy cannot be made.
    const current = await env.INVENTORY_KV.get(PRICELIST_KV_KEY);
    const undoBackupId = current ? await savePricelistBackup(env, current, "before-restore") : null;
    await env.INVENTORY_KV.put(PRICELIST_KV_KEY, JSON.stringify(items));
    return json({ ok: true, count: items.length, undoBackupId });
  }

  return json({ error: "Method not allowed" }, 405);
}
