// Akshat weds Prachi: guest photo wall.
// A Cloudflare Worker in front of D1 (details, and photos until R2 is on), optional R2 (photos)
// and Workers AI (photo check). Admin password: config row 'admin' in D1, or a KEY secret.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS guests(id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL,
     ip TEXT, blocked INTEGER NOT NULL DEFAULT 0, bonus INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS photos(id TEXT PRIMARY KEY, guest_id TEXT NOT NULL, name TEXT NOT NULL,
     status TEXT NOT NULL, reason TEXT, w INTEGER, h INTEGER, bytes INTEGER, hash TEXT, taken INTEGER,
     ip TEXT, store TEXT NOT NULL, created INTEGER NOT NULL, ts INTEGER NOT NULL)`,
  'CREATE INDEX IF NOT EXISTS photos_ts ON photos(ts)',
  'CREATE INDEX IF NOT EXISTS photos_guest ON photos(guest_id)',
  'CREATE TABLE IF NOT EXISTS blobs(key TEXT PRIMARY KEY, data BLOB NOT NULL)',
  'CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY, value TEXT)'
];

const DEFAULTS = { limit: '30', moderation: 'ai', open: '1', code: '', from: '' };
// Photos that count towards a guest's limit and can appear on the screen once approved.
const COUNTED = "('checking','ok','review')";
const IP_PER_HOUR = 300; // venue Wi-Fi shares one address, so this only stops runaway scripts
const MAX_FULL = 1_900_000, MAX_THUMB = 300_000;

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
});
const fail = (error, status = 400) => json({ error }, status);
const text = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const rid = (n = 16) => {
  const a = new Uint8Array(n); crypto.getRandomValues(a);
  return Array.from(a, b => 'abcdefghijkmnpqrstuvwxyz23456789'[b & 31]).join('');
};
const newCode = () => rid(6);

let ready = false;
async function setup(db) {
  if (ready) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  ready = true;
}

async function config(db) {
  const rows = (await db.prepare('SELECT key,value FROM config').all()).results;
  const c = { ...DEFAULTS };
  for (const r of rows) c[r.key] = r.value;
  delete c.admin;  // the password never leaves the server
  if (!c.code) {
    c.code = newCode();
    await db.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').bind('code', c.code).run();
  }
  c.limit = Number(c.limit) || 30;
  return c;
}

// ---- photo storage: R2 when bound, otherwise D1 rows ----
const storage = {
  where: env => env.PHOTOS ? 'r2' : 'd1',
  async put(env, key, bytes) {
    if (env.PHOTOS) return env.PHOTOS.put(key, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
    return env.DB.prepare('INSERT OR REPLACE INTO blobs(key,data) VALUES(?,?)').bind(key, bytes).run();
  },
  async get(env, key, store) {
    if (store === 'r2' && env.PHOTOS) {
      const o = await env.PHOTOS.get(key);
      return o ? o.body : null;
    }
    const row = await env.DB.prepare('SELECT data FROM blobs WHERE key=?').bind(key).first();
    if (!row) return null;
    return row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data);
  },
  async del(env, keys, store) {
    if (store === 'r2' && env.PHOTOS) return env.PHOTOS.delete(keys);
    return env.DB.batch(keys.map(k => env.DB.prepare('DELETE FROM blobs WHERE key=?').bind(k)));
  }
};

const isJpeg = b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const hamming = (a, b) => {
  if (!a || !b || a.length !== b.length) return 99;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
};

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const AI_PROMPT = `Guests upload photos to be shown on big screens at a family wedding. Your only job is to block clearly unsuitable images.
Do NOT judge whether the photo is from the wedding: ordinary photos of people, selfies, groups, rooms, restaurants, outdoors, food, decor, pets or anything else a guest might snap are all fine, even if nothing wedding-related is visible.
Reply with JSON only, like {"ok": true, "reason": ""}.
"ok": false only if the image clearly shows: nudity or sexual content, graphic violence or gore, a rude or obscene gesture, hateful or offensive text or symbols, or if it is clearly not a camera photo (a screenshot of an app or chat, a meme, a greeting card or forwarded graphic, a document, receipt or ID card).
When "ok" is false, "reason" is a short, kind phrase for the guest, e.g. "looks like a screenshot".
In every other case, including when unsure, answer {"ok": true, "reason": ""}.`;

async function aiCheck(env, thumb) {
  const out = await env.AI.run('@cf/meta/llama-4-scout-17b-16e-instruct', {
    messages: [{ role: 'user', content: [
      { type: 'text', text: AI_PROMPT },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64(thumb) } }
    ] }],
    max_tokens: 60, temperature: 0
  });
  let r = out && (out.response != null ? out.response : out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content);
  if (typeof r === 'string') {
    const m = r.match(/\{[\s\S]*\}/);
    r = m ? JSON.parse(m[0]) : { ok: !/\bfalse\b/i.test(r) };
  }
  return { ok: !(r && r.ok === false), reason: text(r && r.reason, 80) };
}

async function moderate(env, id, thumb, mode) {
  const db = env.DB;
  let status = 'ok', reason = null;
  if (mode === 'manual') status = 'review';
  else if (mode === 'ai' && env.AI) {
    try {
      const v = await aiCheck(env, thumb);
      if (!v.ok) { status = 'rejected'; reason = v.reason || 'not an event photo'; }
    } catch (e) {
      // If the check itself fails, show the photo anyway; the admin page can hide it.
      reason = 'check unavailable';
    }
  }
  await db.prepare("UPDATE photos SET status=?, reason=?, ts=? WHERE id=? AND status='checking'")
    .bind(status, reason, Date.now(), id).run();
}

const photoOut = r => ({ id: r.id, name: r.name, status: r.status, reason: r.reason, created: r.created });

async function guestApi(req, env, ctx, p, url) {
  const db = env.DB, now = Date.now(), ip = req.headers.get('CF-Connecting-IP') || '';
  const c = await config(db);
  const q = url.searchParams;

  if (p === '/api/info') {
    return json({ open: c.open === '1', limit: c.limit, from: c.from, codeOk: q.get('code') === c.code });
  }

  // The slideshow: approved photos changed since a time (status included, so removals show).
  if (p === '/api/feed') {
    if (q.get('code') !== c.code) return fail('wrong code', 403);
    const since = Number(q.get('since')) || 0;
    const rows = (await db.prepare(
      "SELECT id,name,status,created,ts FROM photos WHERE ts>=? AND status IN ('ok','hidden','rejected','deleted','review') ORDER BY created"
    ).bind(since).all()).results;
    return json({ now, open: c.open === '1', photos: rows.map(r => [r.id, r.name, r.status === 'ok' ? 1 : 0, r.created]) });
  }

  if (p.startsWith('/api/photo/')) {
    const id = p.slice(11).replace(/[^a-z0-9]/g, '');
    const row = await db.prepare('SELECT store,status FROM photos WHERE id=?').bind(id).first();
    if (!row || row.status === 'deleted') return new Response('not found', { status: 404 });
    const body = await storage.get(env, id + (q.get('t') ? ':thumb' : ':full'), row.store);
    if (!body) return new Response('not found', { status: 404 });
    return new Response(body, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' } });
  }

  if (p === '/api/mine') {
    const g = await db.prepare('SELECT id,name,bonus FROM guests WHERE id=?').bind(q.get('guest') || '').first();
    if (!g) return fail('unknown guest', 404);
    const rows = (await db.prepare("SELECT id,name,status,reason,created FROM photos WHERE guest_id=? AND status!='deleted' ORDER BY created DESC").bind(g.id).all()).results;
    const used = rows.filter(r => ['checking', 'ok', 'review'].includes(r.status)).length;
    return json({ name: g.name, used, limit: c.limit + g.bonus, open: c.open === '1', photos: rows.map(photoOut) });
  }

  if (req.method !== 'POST') return fail('not found', 404);

  if (p === '/api/guest') {
    const b = await req.json().catch(() => ({}));
    if (b.code !== c.code) return fail('This link has expired. Please scan the QR code at the venue again.', 403);
    const name = text(b.name, 40);
    if (name.length < 2) return fail('Please enter your name');
    let id = text(b.guest, 40);
    const existing = id && await db.prepare('SELECT id FROM guests WHERE id=?').bind(id).first();
    if (existing) {
      await db.prepare('UPDATE guests SET name=? WHERE id=?').bind(name, id).run();
      await db.prepare('UPDATE photos SET name=?, ts=? WHERE guest_id=?').bind(name, now, id).run();
    } else {
      id = rid(20);
      await db.prepare('INSERT INTO guests(id,name,created,ip) VALUES(?,?,?,?)').bind(id, name, now, ip).run();
    }
    return json({ guest: id, name });
  }

  if (p === '/api/upload') {
    if (c.open !== '1') return fail('Uploads are closed right now.', 403);
    let form;
    try { form = await req.formData(); } catch (e) { return fail('Upload did not arrive whole, please try again'); }
    if (form.get('code') !== c.code) return fail('This link has expired. Please scan the QR code at the venue again.', 403);
    const g = await db.prepare('SELECT id,name,blocked,bonus FROM guests WHERE id=?').bind(form.get('guest') || '').first();
    if (!g) return fail('Please enter your name again', 401);
    if (g.blocked) return fail('Uploads are paused for you. Please ask the hosts.', 403);

    const full = form.get('full'), thumb = form.get('thumb');
    let meta = {};
    try { meta = JSON.parse(form.get('meta') || '{}'); } catch (e) { /* ignore */ }
    if (!full || !thumb || typeof full === 'string' || typeof thumb === 'string') return fail('Photo missing');
    const fb = new Uint8Array(await full.arrayBuffer()), tb = new Uint8Array(await thumb.arrayBuffer());
    if (!isJpeg(fb) || !isJpeg(tb)) return fail('That file is not a photo');
    if (fb.length > MAX_FULL || tb.length > MAX_THUMB) return fail('Photo is too large');
    if (fb.length < 20_000) return fail('Photo is too small');
    const w = Number(meta.w) | 0, h = Number(meta.h) | 0;
    if (Math.min(w, h) < 400) return fail('Photo is too small');
    const hash = /^[0-9a-f]{16}$/.test(meta.hash) ? meta.hash : null;

    const [mine, fromIp, hashes] = await db.batch([
      db.prepare(`SELECT COUNT(*) n FROM photos WHERE guest_id=? AND status IN ${COUNTED}`).bind(g.id),
      db.prepare('SELECT COUNT(*) n FROM photos WHERE ip=? AND created>?').bind(ip, now - 3600_000),
      db.prepare(`SELECT hash FROM photos WHERE hash IS NOT NULL AND status IN ${COUNTED}`)
    ]);
    const limit = c.limit + g.bonus;
    if (mine.results[0].n >= limit) return fail(`You've shared ${limit} photos, the most each guest can. Thank you!`, 429);
    if (fromIp.results[0].n >= IP_PER_HOUR) return fail('Too many uploads from this network, please try again in a while', 429);
    if (hash && hashes.results.some(r => hamming(r.hash, hash) <= 4)) return fail('This photo is already on the wall', 409);

    const id = rid(16), where = storage.where(env);
    await storage.put(env, id + ':full', fb);
    await storage.put(env, id + ':thumb', tb);
    const taken = Number(meta.taken) || null;
    await db.prepare(`INSERT INTO photos(id,guest_id,name,status,w,h,bytes,hash,taken,ip,store,created,ts)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, g.id, g.name, 'checking', w, h, fb.length, hash, taken, ip, where, now, now).run();
    ctx.waitUntil(moderate(env, id, tb, c.moderation));
    return json({ id, used: mine.results[0].n + 1, limit });
  }

  if (p === '/api/mine/delete') {
    const b = await req.json().catch(() => ({}));
    const r = await db.prepare("UPDATE photos SET status='deleted', ts=? WHERE id=? AND guest_id=?").bind(now, text(b.id, 40), text(b.guest, 40)).run();
    return json({ ok: r.meta.changes > 0 });
  }

  return fail('not found', 404);
}

// Admin password: stored in D1 (config key 'admin', so it is not in this public repo),
// or a KEY secret on the Worker if one is set.
function same(a, b) {
  if (!b || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function keyOk(req, env) {
  const a = (req.headers.get('X-Key') || '').trim();
  if (!a) return false;
  const row = await env.DB.prepare("SELECT value FROM config WHERE key='admin'").first();
  return same(a, String(row && row.value || '').trim()) || same(a, String(env.KEY || '').trim());
}

async function adminApi(req, env, p) {
  if (!(await keyOk(req, env))) return fail('Wrong password', 401);
  const db = env.DB, now = Date.now();
  const b = req.method === 'POST' ? await req.json().catch(() => ({})) : {};

  if (p === '/api/admin/state') {
    const c = await config(db);
    const [ph, gu, sz] = await db.batch([
      db.prepare("SELECT id,guest_id,name,status,reason,w,h,bytes,taken,store,created FROM photos WHERE status!='deleted' ORDER BY created DESC"),
      db.prepare('SELECT id,name,created,blocked,bonus FROM guests ORDER BY created DESC'),
      db.prepare("SELECT COALESCE(SUM(bytes),0) b, COUNT(*) n FROM photos WHERE status!='deleted'")
    ]);
    return json({ config: c, r2: !!env.PHOTOS, ai: !!env.AI, photos: ph.results, guests: gu.results, bytes: sz.results[0].b });
  }

  if (p === '/api/admin/config') {
    const c = await config(db);
    const next = {};
    if (b.limit != null) next.limit = String(Math.max(1, Math.min(500, Number(b.limit) | 0)));
    if (['ai', 'manual', 'off'].includes(b.moderation)) next.moderation = b.moderation;
    if (b.open != null) next.open = b.open ? '1' : '0';
    if (b.newCode) next.code = newCode();
    if (b.from != null) next.from = /^\d{4}-\d\d-\d\d$/.test(b.from) ? b.from : '';
    await db.batch(Object.entries(next).map(([k, v]) => db.prepare('INSERT OR REPLACE INTO config(key,value) VALUES(?,?)').bind(k, v)));
    return json({ ...c, ...next, limit: Number(next.limit || c.limit) });
  }

  if (p === '/api/admin/photo') {
    const ids = (Array.isArray(b.ids) ? b.ids : [b.id]).map(x => text(x, 40)).filter(Boolean);
    if (!['ok', 'hidden', 'deleted'].includes(b.status) || !ids.length) return fail('bad request');
    await db.batch(ids.map(id => db.prepare('UPDATE photos SET status=?, reason=?, ts=? WHERE id=?').bind(b.status, b.status === 'hidden' ? 'hidden by host' : null, now, id)));
    if (b.status === 'deleted') {
      for (const id of ids) {
        const row = await db.prepare('SELECT store FROM photos WHERE id=?').bind(id).first();
        if (row) await storage.del(env, [id + ':full', id + ':thumb'], row.store);
      }
    }
    return json({ ok: true });
  }

  if (p === '/api/admin/guest') {
    const id = text(b.id, 40);
    if (b.blocked != null) await db.prepare('UPDATE guests SET blocked=? WHERE id=?').bind(b.blocked ? 1 : 0, id).run();
    if (b.bonus != null) await db.prepare('UPDATE guests SET bonus=? WHERE id=?').bind(Math.max(0, Number(b.bonus) | 0), id).run();
    return json({ ok: true });
  }

  // Start over: removes every photo and guest (used after testing, before the wedding).
  if (p === '/api/admin/wipe') {
    if (b.confirm !== 'DELETE') return fail('confirm with DELETE');
    if (env.PHOTOS) {
      let cursor;
      do {
        const list = await env.PHOTOS.list({ cursor });
        if (list.objects.length) await env.PHOTOS.delete(list.objects.map(o => o.key));
        cursor = list.truncated ? list.cursor : null;
      } while (cursor);
    }
    await db.batch(['DELETE FROM blobs', 'DELETE FROM photos', 'DELETE FROM guests'].map(s => db.prepare(s)));
    return json({ ok: true });
  }

  return fail('not found', 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    if (!p.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      await setup(env.DB);
      if (p.startsWith('/api/admin/')) return await adminApi(req, env, p);
      return await guestApi(req, env, ctx, p, url);
    } catch (e) {
      return fail('Something went wrong: ' + (e && e.message || e), 500);
    }
  }
};
