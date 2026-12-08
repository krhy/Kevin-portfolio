// Server-side backups for the price list (kevinrhys.com/pricelist).
//
// Same approach as the Pickleball ledger backups:
// - Every save first copies the PREVIOUS list into R2 (reason "before-save").
// - A daily scheduled run stores a "daily" copy and prunes old copies
//   (every copy from the last 90 days, plus the newest copy of each month
//   for 365 days).
// - Restoring a copy first saves the current list ("before-restore"), so a
//   restore can itself be undone.
//
// Pictures: a picture removed from an item is NOT deleted straight away,
// because a backup may still use it. The daily run deletes only pictures
// that neither the current list nor any kept backup uses.
//
// Backups live under backups/pricelist/ in R2 and are never served publicly:
// the public picture route only serves the pricelist/ folder.

import { makeBackupId, BACKUP_ID_RE, backupTime, selectBackupsToPrune } from "./pickleball-backups.js";

export const PL_BACKUP_PREFIX = "backups/pricelist/";
export const PL_IMAGE_PREFIX = "pricelist/";
// Pictures uploaded in the last 2 days are never cleaned up, so a picture
// that is being added to an item right now is never deleted.
export const IMAGE_GRACE_MS = 2 * 24 * 60 * 60 * 1000;
const IMAGE_REF_RE = /\/api\/pricelist\/images\/([A-Za-z0-9-]{1,80}\.(?:jpg|png|gif|webp))/g;

export { BACKUP_ID_RE };

// Picture file names used by a saved list (JSON text).
export function imageNamesIn(text) {
  const names = new Set();
  for (const m of String(text || "").matchAll(IMAGE_REF_RE)) names.add(m[1]);
  return names;
}

// When a picture was uploaded, from its name ("<ms>-<uuid>.jpg"), or null.
export function imageTime(name) {
  const m = /^(\d{13})-/.exec(name);
  return m ? Number(m[1]) : null;
}

function countItems(text) {
  try {
    const list = JSON.parse(text);
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

// Store a copy of a list (JSON text). Returns the backup id, or null if there
// was nothing to back up.
export async function savePricelistBackup(env, text, reason, now = Date.now()) {
  if (!text) return null;
  const id = makeBackupId(now);
  await env.MY_BUCKET.put(PL_BACKUP_PREFIX + id + ".json", text, {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { reason, savedAt: String(now), items: String(countItems(text)) },
  });
  return id;
}

export async function listPricelistBackups(env, { cursor, limit = 30 } = {}) {
  const res = await env.MY_BUCKET.list({
    prefix: PL_BACKUP_PREFIX,
    limit: Math.min(Math.max(limit, 1), 100),
    cursor: cursor || undefined,
    include: ["customMetadata"],
  });
  const items = res.objects
    .map((o) => {
      const id = o.key.slice(PL_BACKUP_PREFIX.length).replace(/\.json$/, "");
      if (!BACKUP_ID_RE.test(id)) return null;
      const m = o.customMetadata || {};
      return { id, savedAt: backupTime(id), reason: m.reason || "unknown", items: Number(m.items || 0) };
    })
    .filter(Boolean);
  return { items, cursor: res.truncated ? res.cursor : null };
}

export async function getPricelistBackupText(env, id) {
  if (!BACKUP_ID_RE.test(id || "")) return null;
  const obj = await env.MY_BUCKET.get(PL_BACKUP_PREFIX + id + ".json");
  return obj ? await obj.text() : null;
}

async function allBackupIds(env) {
  const ids = [];
  let cursor;
  do {
    const res = await env.MY_BUCKET.list({ prefix: PL_BACKUP_PREFIX, limit: 1000, cursor });
    for (const o of res.objects) {
      const id = o.key.slice(PL_BACKUP_PREFIX.length).replace(/\.json$/, "");
      if (BACKUP_ID_RE.test(id)) ids.push(id);
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return ids;
}

// Is this picture used by any backup made at or after `since`? Backups list
// newest first, so this stops at the first older backup.
export async function usedByBackupSince(env, name, since) {
  let cursor;
  do {
    const res = await env.MY_BUCKET.list({ prefix: PL_BACKUP_PREFIX, limit: 100, cursor });
    for (const o of res.objects) {
      const id = o.key.slice(PL_BACKUP_PREFIX.length).replace(/\.json$/, "");
      if (!BACKUP_ID_RE.test(id)) continue;
      if (backupTime(id) < since) return false;
      const obj = await env.MY_BUCKET.get(o.key);
      if (obj && imageNamesIn(await obj.text()).has(name)) return true;
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return false;
}

// Daily run: copy the current list, prune old copies, then delete pictures
// nothing uses any more. If any kept backup cannot be read, no pictures are
// deleted that day (better to keep a picture than to lose one).
export async function runDailyPricelistBackup(env, kvKey, now = Date.now()) {
  const current = await env.INVENTORY_KV.get(kvKey);
  const id = await savePricelistBackup(env, current, "daily", now);

  const ids = await allBackupIds(env);
  const toDelete = new Set(selectBackupsToPrune(ids, now));
  const del = [...toDelete];
  for (let i = 0; i < del.length; i += 1000) {
    await env.MY_BUCKET.delete(del.slice(i, i + 1000).map((x) => PL_BACKUP_PREFIX + x + ".json"));
  }
  const kept = ids.filter((x) => !toDelete.has(x));

  const used = imageNamesIn(current);
  for (const k of kept) {
    const obj = await env.MY_BUCKET.get(PL_BACKUP_PREFIX + k + ".json");
    if (!obj) return { id, pruned: del.length, imagesDeleted: 0, imagesSkipped: "backup missing" };
    for (const n of imageNamesIn(await obj.text())) used.add(n);
  }

  const unused = [];
  let cursor;
  do {
    const res = await env.MY_BUCKET.list({ prefix: PL_IMAGE_PREFIX, limit: 1000, cursor });
    for (const o of res.objects) {
      const name = o.key.slice(PL_IMAGE_PREFIX.length);
      if (name.includes("/") || used.has(name)) continue;
      const t = imageTime(name) ?? (o.uploaded ? new Date(o.uploaded).getTime() : now);
      if (now - t > IMAGE_GRACE_MS) unused.push(o.key);
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  for (let i = 0; i < unused.length; i += 1000) await env.MY_BUCKET.delete(unused.slice(i, i + 1000));

  return { id, pruned: del.length, imagesDeleted: unused.length };
}
