// netlify/functions/api.js
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { randomBytes } from 'crypto'
import pg from 'pg'
import nodemailer from 'nodemailer'
import { v2 as cloudinary } from 'cloudinary'

const { Pool } = pg

// ─── DB ───────────────────────────────────────────────────────────────────────
let _pool = null
function getPool() {
  if (_pool) return _pool
  _pool = new Pool({
    connectionString: process.env.NETLIFY_DATABASE_URL || process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 3,
  })
  return _pool
}
async function dbq(sql, params = []) { return (await getPool().query(sql, params)).rows }
async function dbr(sql, params = []) { return getPool().query(sql, params) }
// Run several statements as one unit: all are saved, or none are
async function withTx(fn) {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const out = await fn((sql, params = []) => client.query(sql, params))
    await client.query('COMMIT')
    return out
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally { client.release() }
}
// Products belong to one restaurant. Returns the ids from `pids` that this owner may use.
async function ownedPids(ownerUid, pids) {
  const ids = [...new Set((pids || []).map(Number).filter(Boolean))]
  if (!ids.length) return new Set()
  const rows = await dbq('SELECT pid FROM product WHERE pid=ANY($1::int[]) AND owner_uid=$2', [ids, ownerUid])
  return new Set(rows.map(r => r.pid))
}
async function assertOwnPids(ownerUid, pids) {
  const ids = [...new Set((pids || []).map(Number).filter(Boolean))]
  const own = await ownedPids(ownerUid, ids)
  if (ids.some(id => !own.has(id))) { const e = new Error('Unknown product'); e.status = 400; throw e }
}

// ─── MARKETPLACE CATEGORIES ───────────────────────────────────────────────────
// One global tree for all restaurants. Items are linked to leaf categories (many-to-many).
const MARKET_TREE = [
  ['meals', 'Meals', [['combo', 'Combo meals'], ['main', 'Main dishes'], ['side', 'Side dishes'], ['sushi', 'Sushi'], ['other', 'Other']]],
  ['pastry', 'Pastry', [['cakes', 'Cakes'], ['bread', 'Bread'], ['cookies', 'Cookies'], ['other', 'Other']]],
  ['confectionery', 'Confectionery', [['candies', 'Candies'], ['chocolate', 'Chocolate'], ['torts', 'Torts'], ['other', 'Other']]],
  ['drinks', 'Drinks', [['coffee', 'Coffee'], ['tea', 'Tea'], ['soft', 'Soft'], ['other', 'Other']]],
  ['cheese', 'Cheese', []],
  ['honey', 'Honey', []],
  ['gift-sets', 'Gift sets', []],
  ['whole-foods', 'Whole foods', []],
]
async function ensureMarketCategories() {
  await dbr(`CREATE TABLE IF NOT EXISTS market_category (
    mcid SERIAL PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    parent_mcid INTEGER REFERENCES market_category(mcid), sort INTEGER NOT NULL DEFAULT 0)`)
  await dbr(`CREATE TABLE IF NOT EXISTS recipe_market_category (
    rid INTEGER NOT NULL REFERENCES recipe(rid) ON DELETE CASCADE,
    mcid INTEGER NOT NULL REFERENCES market_category(mcid) ON DELETE CASCADE,
    PRIMARY KEY (rid, mcid))`)
  await dbr(`CREATE TABLE IF NOT EXISTS market_notify_day (owner_uid INTEGER NOT NULL, day DATE NOT NULL, PRIMARY KEY (owner_uid, day))`)
  await dbr(`ALTER TABLE recipe ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW()`)
  const [{ n }] = await dbq('SELECT COUNT(*)::int AS n FROM market_category')
  if (n) return
  let sort = 0
  for (const [slug, name, kids] of MARKET_TREE) {
    const { rows: [top] } = await dbr(`INSERT INTO market_category (slug, name, sort) VALUES ($1,$2,$3)
      ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name RETURNING mcid`, [slug, name, sort++])
    for (const [ks, kn] of kids) {
      await dbr(`INSERT INTO market_category (slug, name, parent_mcid, sort) VALUES ($1,$2,$3,$4)
        ON CONFLICT (slug) DO NOTHING`, [`${slug}/${ks}`, kn, top.mcid, sort++])
    }
  }
}
// [{ mcid, slug, name, children:[...] }] in display order
async function marketCategoryTree() {
  const rows = await dbq('SELECT mcid, slug, name, parent_mcid FROM market_category ORDER BY sort, mcid')
  const tops = rows.filter(r => !r.parent_mcid).map(r => ({ mcid: r.mcid, slug: r.slug, name: r.name, children: [] }))
  for (const r of rows.filter(r => r.parent_mcid)) tops.find(t => t.mcid === r.parent_mcid)?.children.push({ mcid: r.mcid, slug: r.slug, name: r.name })
  return tops
}
// ─── CHECKOUT (one basket for the Board of Arrivals, the Marketplace and Online Order) ───────────
// Each basket line is an item and a number of steps (one step = one piece, or one MOQ of an item sold
// in sub-units). The quantity is split first-in-first-out: what is in stock now (minus what open orders
// already claim), then the output of running batches in order of their ETA, and — only for items the
// customer picked from a restaurant's menu — the rest is made to order.
// Every part becomes its own order: one per menu (or per restaurant for stock), one per batch.
const CHECKOUT_ETA_SQL = `COALESCE((SELECT SUM(CASE ps.duration_unit WHEN 'hours' THEN ps.duration*60
    WHEN 'seconds' THEN ps.duration/60 ELSE ps.duration END) FROM process_skill ps WHERE ps.procid=pr.procid), 0)`
async function planCheckout(run, rawLines, { lock = false } = {}) {
  // Merge lines of the same item (quantities are summed whichever page they came from)
  const merged = new Map()
  for (const l of Array.isArray(rawLines) ? rawLines : []) {
    const rid = Number(l?.rid), steps = Math.round(Number(l?.steps))
    if (!Number.isInteger(rid) || rid <= 0 || !(steps > 0)) continue
    const mid = Number(l?.mid) > 0 ? Number(l.mid) : null
    const cur = merged.get(rid)
    merged.set(rid, { rid, steps: Math.min(9999, (cur?.steps || 0) + steps), mid: mid || cur?.mid || null })
  }
  const lines = [...merged.values()]
  if (!lines.length) return { lines: [], orders: [] }
  const rids = lines.map(l => l.rid)
  const recs = new Map((await run(`
    SELECT r.rid, r.name, r.price, r.currency, r.allow_submultiples, r.moq, r.deliverable, r.owner_uid,
           r.image_thumb_url, r.image_url, u.name AS units, ow.business_name
    FROM recipe r JOIN "user" ow ON ow.uid=r.owner_uid AND ow.deleted_at IS NULL
    LEFT JOIN units u ON u.unid=r.unid
    WHERE r.rid=ANY($1::int[]) AND r.deleted=false`, [rids])).map(r => [r.rid, r]))
  if (lock) for (const uid of [...new Set([...recs.values()].map(r => r.owner_uid))].sort((a, b) => a - b))
    await run('SELECT pg_advisory_xact_lock(7311, $1)', [uid])        // one checkout per seller at a time
  const mids = [...new Set(lines.map(l => l.mid).filter(Boolean))]
  const menus = new Map(mids.length ? (await run(`
    SELECT m.mid, m.name, m.owner_uid, m.delivery_fee, ARRAY(SELECT mr.rid FROM menu_recipe mr WHERE mr.mid=m.mid) AS rids
    FROM menu m WHERE m.mid=ANY($1::int[]) AND m.available=true AND m.deleted=false`, [mids])).map(m => [m.mid, m]) : [])
  const stock = new Map((await run(`
    SELECT r.rid,
      GREATEST(COALESCE((SELECT SUM(rs.qty) FROM recipe_stock rs WHERE rs.rid=r.rid AND rs.owner_uid=r.owner_uid), 0), 0)
      - COALESCE((SELECT SUM(oi.qty * CASE WHEN r.allow_submultiples AND r.moq > 0
                     THEN r.moq / (CASE u.name WHEN 'kilograms' THEN 1000 WHEN 'litres' THEN 1000 WHEN 'pounds' THEN 16 ELSE 1 END) ELSE 1 END)
                  FROM order_item oi JOIN "order" o ON o.oid=oi.oid JOIN menu m ON m.mid=o.mid AND m.owner_uid=r.owner_uid
                  WHERE oi.rid=r.rid AND o.status IN ('New','Accepted','Preparing') AND COALESCE(o.fulfillment,'pickup') <> 'stock'), 0) AS free
    FROM recipe r LEFT JOIN units u ON u.unid=r.unid WHERE r.rid=ANY($1::int[])`, [rids])).map(r => [r.rid, Math.max(0, Number(r.free))]))
  const batches = (await run(`
    SELECT pr.prid, pri.rid, pri.qty, pr.started_at, pr.hold_secs, ${CHECKOUT_ETA_SQL} AS planned_mins,
      COALESCE((SELECT SUM(b.qty) FROM boa_reservation b WHERE b.prid=pr.prid AND b.rid=pri.rid AND b.status IN ('pending','confirmed')), 0) AS reserved
    FROM process_run pr JOIN process_run_item pri ON pri.prid=pr.prid
    JOIN recipe r ON r.rid=pri.rid AND r.owner_uid=pr.owner_uid
    WHERE pri.rid=ANY($1::int[]) AND pr.status IN ('in_progress','on_hold')`, [rids]))
    .map(b => ({ prid: b.prid, rid: b.rid, free: Math.max(0, Number(b.qty) - Number(b.reserved)),
      eta: new Date(new Date(b.started_at).getTime() + Number(b.planned_mins) * 60000 + (Number(b.hold_secs) || 0) * 1000) }))
    .sort((a, b) => a.eta - b.eta || a.prid - b.prid)

  const outLines = [], orders = new Map()
  const addTo = (key, base, rid, steps, price) => {
    if (!orders.has(key)) orders.set(key, { key, ...base, items: [] })
    orders.get(key).items.push({ rid, steps, price })
  }
  for (const l of lines) {
    const r = recs.get(l.rid)
    if (!r) { outLines.push({ rid: l.rid, steps: l.steps, ok: false, error: 'This item is no longer sold', max_steps: 0, parts: [] }); continue }
    let menu = l.mid ? menus.get(l.mid) : null
    if (menu && (menu.owner_uid !== r.owner_uid || !menu.rids.includes(r.rid))) menu = null
    const sub = !!(r.allow_submultiples && Number(r.moq) > 0)
    const stepU = sub ? Number(r.moq) / (UNIT_CONV[r.units] || 1) : 1
    const price = sub ? Math.round(Number(r.price) * stepU * 100) / 100 : Number(r.price)
    const fl = n => Math.floor(n / stepU + 1e-9)
    let left = l.steps
    const parts = []
    const stockSteps = fl(stock.get(r.rid) || 0)
    const fromStock = Math.min(left, stockSteps); left -= fromStock
    if (fromStock) parts.push({ kind: 'stock', steps: fromStock })
    let batchSteps = 0
    for (const b of batches.filter(b => b.rid === r.rid)) {
      const can = fl(b.free); batchSteps += can
      const take = Math.min(left, can)
      if (take) { parts.push({ kind: 'batch', steps: take, prid: b.prid, eta: b.eta.toISOString() }); left -= take }
    }
    const made = menu ? left : 0; left -= made
    if (made) parts.push({ kind: 'made', steps: made })
    const nowKey = menu ? `menu:${menu.mid}` : `stock:${r.owner_uid}`
    const nowBase = { kind: 'now', seller_uid: r.owner_uid, seller_name: r.business_name, mid: menu?.mid || null,
      menu_name: menu?.name || null, delivery_fee: menu ? Number(menu.delivery_fee) || 0 : 0 }
    if (fromStock + made) addTo(nowKey, nowBase, r.rid, fromStock + made, price)
    for (const p of parts.filter(p => p.kind === 'batch'))
      addTo(`batch:${p.prid}:${r.rid}`, { kind: 'batch', seller_uid: r.owner_uid, seller_name: r.business_name, prid: p.prid, eta: p.eta, delivery_fee: 0 }, r.rid, p.steps, price)
    outLines.push({
      rid: r.rid, name: r.name, steps: l.steps, mid: menu?.mid || null, ok: left === 0,
      max_steps: menu ? 9999 : stockSteps + batchSteps, short_steps: left, step_units: stepU, price_per_step: price,
      currency: r.currency || 'AMD', units: r.units || 'pcs', allow_submultiples: !!r.allow_submultiples, moq: r.moq ? Number(r.moq) : null,
      deliverable: r.deliverable !== false, seller_uid: r.owner_uid, seller_name: r.business_name,
      image: r.image_thumb_url || r.image_url || null, parts,
      error: left ? (stockSteps + batchSteps ? 'Not enough available' : 'Out of stock') : null,
    })
  }
  return { lines: outLines, orders: [...orders.values()] }
}

// Marketplace search: every word of the query must match a word of the item's names, either as a
// prefix/substring ("past" → "pastry") or within one edit ("pastri" → "pastry"; "passstri" does not match)
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 1) return 2
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1))
  return d[a.length][b.length]
}
const searchWords = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
// Returns a rank (0 best: every word found in the item's own name; 1: found as written somewhere;
// 2: needed the one-typo allowance) or -1 for no match
function marketMatch(query, texts) {
  const qw = searchWords(query)
  if (!qw.length) return -1
  const own = searchWords(texts[0]); const words = texts.flatMap(searchWords)
  const fuzzy = (q, w) => q.length >= 3 && (editDistance(q, w) <= 1 || (w.length > q.length && editDistance(q, w.slice(0, q.length)) <= 1))
  if (!qw.every(q => words.some(w => w.includes(q) || fuzzy(q, w)))) return -1
  if (qw.every(q => own.some(w => w.includes(q)))) return 0
  return qw.every(q => words.some(w => w.includes(q))) ? 1 : 2
}

// Only leaves can be assigned (a top-level node with sub-categories is a group)
async function saveMarketCategories(rid, ids) {
  if (!Array.isArray(ids)) return
  const want = [...new Set(ids.map(Number).filter(Boolean))]
  const leaves = want.length ? await dbq(`SELECT c.mcid FROM market_category c WHERE c.mcid=ANY($1::int[])
    AND NOT EXISTS (SELECT 1 FROM market_category k WHERE k.parent_mcid=c.mcid)`, [want]) : []
  await dbr('DELETE FROM recipe_market_category WHERE rid=$1', [rid])
  for (const { mcid } of leaves) await dbr('INSERT INTO recipe_market_category (rid, mcid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [rid, mcid])
}
// "The following items do not belong to any category: …" — one fresh notification per working day
function marketUnassignedText(names) {
  if (!names.length) return null
  const shown = names.slice(0, 5).join(', ')
  const more = names.length - 5
  return `The following items do not belong to any category: ${shown}${more > 0 ? ` ... +${more} item${more === 1 ? '' : 's'}` : ''}. Please revise your menu to offer these items in the marketplace.`
}
async function unassignedMarketItems(ownerUid) {
  return (await dbq(`SELECT r.name FROM recipe r WHERE r.owner_uid=$1 AND r.deleted=false
    AND NOT EXISTS (SELECT 1 FROM recipe_market_category x WHERE x.rid=r.rid) ORDER BY lower(r.name)`, [ownerUid])).map(r => r.name)
}
// Called at :05 and :35: on a working day, once the restaurant has been open 5 minutes, once per day
async function runMarketDailyJob(now = Date.now()) {
  const owners = await dbq(`SELECT uid, schedule FROM "user" WHERE is_manufacturer=true AND employer_uid IS NULL AND deleted_at IS NULL`)
  for (const o of owners) {
    try {
      const sch = typeof o.schedule === 'string' ? JSON.parse(o.schedule) : (o.schedule || {})
      const tz = sch.timezone || 'UTC'
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' })
        .formatToParts(new Date(now)).map(p => [p.type, p.value]))
      const date = `${parts.year}-${parts.month}-${parts.day}`
      const mins = (Number(parts.hour) % 24) * 60 + Number(parts.minute)
      const periods = sch.schedule?.[parts.weekday.slice(0, 3).toLowerCase()]?.periods || []
      const from = periods.map(p => p.from).filter(Boolean).sort()[0]
      if (!from) continue // closed today: not a working day
      const openMins = Number(from.split(':')[0]) * 60 + Number(from.split(':')[1] || 0)
      if (mins < openMins + 5) continue
      const claimed = await dbq(`INSERT INTO market_notify_day (owner_uid, day) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING owner_uid`, [o.uid, date])
      if (!claimed.length) continue
      // A new notification every working day (shows as unread again), the previous one is closed
      const [cur] = await dbq(`SELECT nid FROM stock_notification WHERE owner_uid=$1 AND kind='market' AND pid=0 AND resolved_at IS NULL`, [o.uid])
      if (cur) await dbr('UPDATE stock_notification SET resolved_at=NOW() WHERE nid=$1', [cur.nid])
      const names = await unassignedMarketItems(o.uid)
      if (names.length) await upsertNotification(o.uid, 'market', 0, `market:${date}`, marketUnassignedText(names), { count: names.length })
    } catch (e) { console.error('market daily job failed for', o.uid, e.message) }
  }
}
// Once every item has a category, today's reminder is closed
async function resolveMarketNotificationIfDone(ownerUid) {
  if ((await unassignedMarketItems(ownerUid)).length) return
  await dbr(`UPDATE stock_notification SET resolved_at=NOW() WHERE owner_uid=$1 AND kind='market' AND resolved_at IS NULL`, [ownerUid])
}

// Items (recipes) belong to one restaurant, like products
async function ownedRids(ownerUid, rids) {
  const ids = [...new Set((rids || []).map(Number).filter(Boolean))]
  if (!ids.length) return new Set()
  const rows = await dbq('SELECT rid FROM recipe WHERE rid=ANY($1::int[]) AND owner_uid=$2', [ids, ownerUid])
  return new Set(rows.map(r => r.rid))
}
async function assertOwnRids(ownerUid, rids) {
  const ids = [...new Set((rids || []).map(Number).filter(Boolean))]
  const own = await ownedRids(ownerUid, ids)
  if (ids.some(id => !own.has(id))) { const e = new Error('Unknown item'); e.status = 400; throw e }
}
// Copies of an item share its Cloudinary image: delete the image only when no other item uses it
async function releaseRecipeImage(cloudinaryId, rid) {
  if (!cloudinaryId) return
  const [other] = await dbq('SELECT 1 FROM recipe WHERE cloudinary_id=$1 AND rid<>$2 AND deleted=false LIMIT 1', [cloudinaryId, rid])
  if (!other) await cloudinaryDelete(cloudinaryId)
}

// One-off: give every item an owner. Same approach as products: an item used by several restaurants is
// copied per restaurant (with its ingredients mapped to that restaurant's products), and that restaurant's
// menus, processes, equipment, packages, stock, orders, runs and reservations switch to its copy.
async function backfillRecipeOwners() {
  await withTx(async q => {
    const flag = await q(`INSERT INTO migration_flag (key) VALUES ('recipe_owner_v1') ON CONFLICT DO NOTHING RETURNING key`)
    if (!flag.rows.length) return
    const uses = (await q(`
      SELECT r.rid, x.owner FROM recipe r JOIN (
        SELECT mr.rid, m.owner_uid AS owner FROM menu_recipe mr JOIN menu m ON m.mid=mr.mid
        UNION SELECT pi.rid, pr.owner_uid FROM process_item pi JOIN process pr ON pr.procid=pi.procid
        UNION SELECT r2.rid, pr.owner_uid FROM recipe r2 JOIN process pr ON pr.procid=r2.procid
        UNION SELECT rid, owner_uid FROM recipe_stock
        UNION SELECT ei.rid, e.owner_uid FROM equipment_item ei JOIN equipment e ON e.eid=ei.eid
        UNION SELECT pk.rid, p.owner_uid FROM package_item pk JOIN product p ON p.pid=pk.pid
        UNION SELECT oi.rid, m.owner_uid FROM order_item oi JOIN "order" o ON o.oid=oi.oid JOIN menu m ON m.mid=o.mid
        UNION SELECT oi.rid, pr.owner_uid FROM order_item oi JOIN "order" o ON o.oid=oi.oid JOIN process_run pr ON pr.prid=o.prid
        UNION SELECT pri.rid, pr.owner_uid FROM process_run_item pri JOIN process_run pr ON pr.prid=pri.prid
        UNION SELECT rid, owner_uid FROM boa_reservation
      ) x ON x.rid=r.rid
      WHERE r.owner_uid IS NULL AND x.owner IS NOT NULL
      ORDER BY r.rid, x.owner`)).rows
    const byRid = new Map()
    for (const u of uses) { if (!byRid.has(u.rid)) byRid.set(u.rid, []); byRid.get(u.rid).push(u.owner) }
    const { rows: rests } = await q(`SELECT uid FROM "user" WHERE is_manufacturer=true AND employer_uid IS NULL ORDER BY uid`)
    // Items nobody uses yet can't be traced to a restaurant: every restaurant keeps a copy
    const { rows: unused } = await q('SELECT rid FROM recipe WHERE owner_uid IS NULL AND deleted=false')
    for (const { rid } of unused) if (!byRid.has(rid) && rests.length) byRid.set(rid, rests.map(r => r.uid))

    // The restaurant's own product with the same name (copied for it when missing)
    const productFor = async (pid, owner) => {
      const { rows: [own] } = await q('SELECT pid FROM product WHERE pid=$1 AND owner_uid=$2', [pid, owner])
      if (own) return pid
      const { rows: [same] } = await q(`SELECT p2.pid FROM product p1 JOIN product p2 ON lower(p2.name)=lower(p1.name)
        AND p2.owner_uid=$2 AND p2.deleted=false AND p2.is_package=p1.is_package WHERE p1.pid=$1 ORDER BY p2.pid LIMIT 1`, [pid, owner])
      if (same) return same.pid
      const { rows: [np] } = await q(`INSERT INTO product (name, caid, unid, deleted, expiry_hours, sku, is_package, owner_uid)
        SELECT name, caid, unid, deleted, expiry_hours, sku, is_package, $2 FROM product WHERE pid=$1 RETURNING pid`, [pid, owner])
      return np.pid
    }
    const { rows: rcols } = await q(`SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name='recipe' AND column_name NOT IN ('rid','owner_uid','procid')`)
    const cols = rcols.map(c => `"${c.column_name}"`).join(', ')
    let assigned = 0, copied = 0
    for (const [rid, owners] of byRid) {
      await q('UPDATE recipe SET owner_uid=$1 WHERE rid=$2', [owners[0], rid]); assigned++
      // ingredients of the first owner's item must be its own products too
      for (const { pid } of (await q('SELECT pid FROM recipe_product WHERE rid=$1', [rid])).rows) {
        const np = await productFor(pid, owners[0])
        if (np !== pid) await q('UPDATE recipe_product SET pid=$1 WHERE rid=$2 AND pid=$3', [np, rid, pid])
      }
      for (const o of owners.slice(1)) {
        const { rows: [nr] } = await q(`INSERT INTO recipe (${cols}, owner_uid, procid)
          SELECT ${cols}, $2, (SELECT pr.procid FROM process pr WHERE pr.procid=recipe.procid AND pr.owner_uid=$2)
          FROM recipe WHERE rid=$1 RETURNING rid`, [rid, o])
        copied++
        for (const c of (await q('SELECT pid, qty FROM recipe_product WHERE rid=$1', [rid])).rows) {
          await q('INSERT INTO recipe_product (rid, pid, qty) VALUES ($1,$2,$3) ON CONFLICT (rid,pid) DO NOTHING', [nr.rid, await productFor(c.pid, o), c.qty])
        }
        const n = nr.rid
        await q(`UPDATE menu_recipe SET rid=$1 WHERE rid=$2 AND mid IN (SELECT mid FROM menu WHERE owner_uid=$3)`, [n, rid, o])
        await q(`UPDATE process_item SET rid=$1 WHERE rid=$2 AND procid IN (SELECT procid FROM process WHERE owner_uid=$3)`, [n, rid, o])
        await q(`UPDATE recipe_stock SET rid=$1 WHERE rid=$2 AND owner_uid=$3`, [n, rid, o])
        await q(`UPDATE equipment_item SET rid=$1 WHERE rid=$2 AND eid IN (SELECT eid FROM equipment WHERE owner_uid=$3)`, [n, rid, o])
        await q(`UPDATE package_item SET rid=$1 WHERE rid=$2 AND pid IN (SELECT pid FROM product WHERE owner_uid=$3)`, [n, rid, o])
        await q(`UPDATE order_item SET rid=$1 WHERE rid=$2 AND oid IN (
          SELECT o.oid FROM "order" o LEFT JOIN menu m ON m.mid=o.mid LEFT JOIN process_run pr ON pr.prid=o.prid
          WHERE COALESCE(m.owner_uid, pr.owner_uid)=$3)`, [n, rid, o])
        await q(`UPDATE process_run_item SET rid=$1 WHERE rid=$2 AND prid IN (SELECT prid FROM process_run WHERE owner_uid=$3)`, [n, rid, o])
        await q(`UPDATE boa_reservation SET rid=$1 WHERE rid=$2 AND owner_uid=$3`, [n, rid, o])
      }
    }
    console.log(`item owners: ${assigned} assigned, ${copied} copies made`)
  })
}

// One-off: give every product an owner. Products used to be a shared catalogue; each restaurant now
// gets its own copy of every product it uses, and its recipes, supplier links, stock, forecasts,
// purchase orders and notifications are re-pointed to that copy.
async function backfillProductOwners() {
  await withTx(async q => {
    const flag = await q(`INSERT INTO migration_flag (key) VALUES ('product_owner_v1') ON CONFLICT DO NOTHING RETURNING key`)
    if (!flag.rows.length) return
    // Which restaurants use a recipe (item): through their menus, processes or item stock
    const recipeOwners = `
      SELECT mr.rid, m.owner_uid AS owner FROM menu_recipe mr JOIN menu m ON m.mid=mr.mid
      UNION SELECT pi.rid, pr.owner_uid FROM process_item pi JOIN process pr ON pr.procid=pi.procid
      UNION SELECT rid, owner_uid FROM recipe_stock`
    const uses = (await q(`
      SELECT p.pid, x.owner FROM product p JOIN (
        SELECT rp.pid, ro.owner FROM recipe_product rp JOIN (${recipeOwners}) ro ON ro.rid=rp.rid
        UNION SELECT ps.pid, s.owner_uid FROM product_supplier ps JOIN supplier s ON s.sid=ps.sid
        UNION SELECT pid, owner_uid FROM product_stock
        UNION SELECT pid, owner_uid FROM product_forecast
        UNION SELECT soi.pid, so.owner_uid FROM supplier_order_item soi JOIN supplier_order so ON so.soid=soi.soid
        UNION SELECT pid, owner_uid FROM stock_notification
      ) x ON x.pid=p.pid
      WHERE p.owner_uid IS NULL AND x.owner IS NOT NULL
      ORDER BY p.pid, x.owner`)).rows
    const byPid = new Map()
    for (const u of uses) { if (!byPid.has(u.pid)) byPid.set(u.pid, []); byPid.get(u.pid).push(u.owner) }
    let assigned = 0, copied = 0
    for (const [pid, owners] of byPid) {
      await q('UPDATE product SET owner_uid=$1 WHERE pid=$2', [owners[0], pid]); assigned++
      for (const o of owners.slice(1)) {
        const { rows: [np] } = await q(`INSERT INTO product (name, caid, unid, deleted, expiry_hours, sku, is_package, owner_uid)
          SELECT name, caid, unid, deleted, expiry_hours, sku, is_package, $2 FROM product WHERE pid=$1 RETURNING pid`, [pid, o])
        copied++
        // Recipes used only by this restaurant switch to its copy (a recipe shared by several keeps the original)
        await q(`UPDATE recipe_product SET pid=$1 WHERE pid=$2 AND rid IN (
          SELECT rid FROM (${recipeOwners}) ro GROUP BY rid HAVING bool_and(owner=$3))`, [np.pid, pid, o])
        await q(`UPDATE product_supplier SET pid=$1 WHERE pid=$2 AND sid IN (SELECT sid FROM supplier WHERE owner_uid=$3)`, [np.pid, pid, o])
        await q(`UPDATE product_stock SET pid=$1 WHERE pid=$2 AND owner_uid=$3`, [np.pid, pid, o])
        await q(`UPDATE product_forecast SET pid=$1 WHERE pid=$2 AND owner_uid=$3`, [np.pid, pid, o])
        await q(`UPDATE supplier_order_item SET pid=$1 WHERE pid=$2 AND soid IN (SELECT soid FROM supplier_order WHERE owner_uid=$3)`, [np.pid, pid, o])
        await q(`UPDATE stock_notification SET pid=$1 WHERE pid=$2 AND owner_uid=$3`, [np.pid, pid, o])
      }
    }
    // Products nobody uses yet can't be traced to a restaurant, so every restaurant keeps its own copy
    // (nothing disappears from anyone's list; a restaurant can delete the ones it doesn't need)
    const { rows: rests } = await q(`SELECT uid FROM "user" WHERE is_manufacturer=true AND employer_uid IS NULL ORDER BY uid`)
    const { rows: orphans } = await q('SELECT pid FROM product WHERE owner_uid IS NULL AND deleted=false')
    if (rests.length) {
      for (const { pid } of orphans) {
        await q('UPDATE product SET owner_uid=$1 WHERE pid=$2', [rests[0].uid, pid]); assigned++
        for (const r of rests.slice(1)) {
          await q(`INSERT INTO product (name, caid, unid, deleted, expiry_hours, sku, is_package, owner_uid)
            SELECT name, caid, unid, deleted, expiry_hours, sku, is_package, $2 FROM product WHERE pid=$1`, [pid, r.uid]); copied++
        }
      }
    }
    console.log(`product owners: ${assigned} assigned, ${copied} copies made (${orphans.length} unused products copied to ${rests.length} restaurants)`)
  })
}

// Auto-migrate new columns so they exist before any query runs
let _migrated = false
async function ensureMigrations() {
  if (_migrated) return
  _migrated = true
  try {
    await dbr(`ALTER TABLE menu ADD COLUMN IF NOT EXISTS deleted BOOLEAN NOT NULL DEFAULT false`)
    // Menu names are unique per restaurant (not across the platform); hidden system menus don't count
    await dbr(`ALTER TABLE menu DROP CONSTRAINT IF EXISTS menu_name_key`)
    await dbr(`CREATE UNIQUE INDEX IF NOT EXISTS menu_owner_name_uq ON menu (owner_uid, name) WHERE deleted=false`)
    await dbr(`ALTER TABLE boa_reservation ADD COLUMN IF NOT EXISTS shortfall NUMERIC(10,3) NOT NULL DEFAULT 0`)
    await dbr(`ALTER TABLE boa_reservation ADD COLUMN IF NOT EXISTS shortfall_state VARCHAR(12)`)
    // Packaging: a package is a product row flagged is_package (so purchasing, supplier links and stock reuse the product machinery)
    await dbr(`ALTER TABLE product ADD COLUMN IF NOT EXISTS is_package BOOLEAN NOT NULL DEFAULT false`)
    await dbr(`ALTER TABLE product ADD COLUMN IF NOT EXISTS owner_uid INTEGER`)
    await dbr(`CREATE TABLE IF NOT EXISTS package_item (
      pid INTEGER NOT NULL, rid INTEGER NOT NULL, max_cap NUMERIC(10,3) NOT NULL DEFAULT 1,
      PRIMARY KEY (pid, rid))`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS source VARCHAR(20) DEFAULT 'app'`)
    await dbr(`ALTER TABLE recipe ADD COLUMN IF NOT EXISTS min_inventory NUMERIC(10,3)`)
    await dbr(`DELETE FROM menu_recipe WHERE rid IN (SELECT rid FROM recipe WHERE deleted=true)`)
    await dbr(`ALTER TABLE recipe ADD COLUMN IF NOT EXISTS procid INTEGER`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS lat NUMERIC(10,7)`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS lng NUMERIC(10,7)`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS address_display VARCHAR(300)`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS logo_url VARCHAR(500)`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS logo_cloudinary_id VARCHAR(200)`)
    await dbr(`CREATE TABLE IF NOT EXISTS recipe_stock (
      rsid SERIAL PRIMARY KEY, rid INTEGER NOT NULL, owner_uid INTEGER NOT NULL,
      qty NUMERIC(10,3) NOT NULL, source VARCHAR(20) NOT NULL DEFAULT 'manual',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
    // Item stock is a ledger: one idempotent row per (item, source, source_id) —
    // run (batch completed), stock_order, order (customer order Done), boa, unsold — plus wastage
    await dbr(`ALTER TABLE recipe_stock ADD COLUMN IF NOT EXISTS source_id INTEGER`)
    await dbr(`CREATE UNIQUE INDEX IF NOT EXISTS recipe_stock_src_uq ON recipe_stock (rid, owner_uid, source, source_id)`)
    await dbr(`CREATE TABLE IF NOT EXISTS recipe_stock_init (
      owner_uid INTEGER PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
    await dbr(`CREATE TABLE IF NOT EXISTS process_run_item (
      prid INTEGER NOT NULL, rid INTEGER NOT NULL, qty NUMERIC(10,3) NOT NULL DEFAULT 1,
      PRIMARY KEY (prid, rid)
    )`)
    await dbr(`CREATE TABLE IF NOT EXISTS boa_reservation (
      resid SERIAL PRIMARY KEY, prid INTEGER NOT NULL, rid INTEGER NOT NULL,
      owner_uid INTEGER NOT NULL, qty NUMERIC(10,3) NOT NULL,
      guest_name VARCHAR(100), guest_email VARCHAR(200), guest_phone VARCHAR(50),
      fulfillment VARCHAR(12) NOT NULL DEFAULT 'pickup', delivery_address VARCHAR(200),
      status VARCHAR(12) NOT NULL DEFAULT 'pending', oid INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS fulfillment VARCHAR(12) DEFAULT 'pickup'`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS guest_name VARCHAR(100)`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS guest_email VARCHAR(200)`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS guest_phone VARCHAR(50)`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS prid INTEGER`)
    // Phase 1: step-level progress management
    await dbr(`ALTER TABLE process_run_step ADD COLUMN IF NOT EXISTS actual_started_at TIMESTAMPTZ`)
    await dbr(`ALTER TABLE process_run_step ADD COLUMN IF NOT EXISTS actual_completed_at TIMESTAMPTZ`)
    await dbr(`ALTER TABLE process_run_step ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ`)
    await dbr(`ALTER TABLE process_run_step ADD COLUMN IF NOT EXISTS elapsed_secs INTEGER NOT NULL DEFAULT 0`)
    await dbr(`ALTER TABLE process_run_step ADD COLUMN IF NOT EXISTS delay_reason TEXT`)
    await dbr(`ALTER TABLE process_run_step ADD COLUMN IF NOT EXISTS is_delayed BOOLEAN NOT NULL DEFAULT false`)
    // Recurring steps
    await dbr(`ALTER TABLE process_skill ADD COLUMN IF NOT EXISTS recur_every INTEGER`)
    await dbr(`ALTER TABLE process_skill ADD COLUMN IF NOT EXISTS recur_unit VARCHAR(10) DEFAULT 'hours'`)
    await dbr(`ALTER TABLE process_skill ADD COLUMN IF NOT EXISTS recur_times INTEGER`)
    await dbr(`ALTER TABLE process_run_step ADD COLUMN IF NOT EXISTS recur_index INTEGER NOT NULL DEFAULT 0`)
    // BoA impact instrumentation: when an order became ready / was handed over,
    // unsold units per batch item, and daily Board of Arrivals page loads per seller
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS done_at TIMESTAMPTZ`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS handed_over_at TIMESTAMPTZ`)
    await dbr(`ALTER TABLE process_run_item ADD COLUMN IF NOT EXISTS wasted_qty NUMERIC(10,3)`)
    await dbr(`ALTER TABLE process_run_item ADD COLUMN IF NOT EXISTS accepted_qty NUMERIC(10,3)`)
    await dbr(`ALTER TABLE recipe ADD COLUMN IF NOT EXISTS expiry_hours NUMERIC(10,2)`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS notify_email BOOLEAN DEFAULT false`)
    await dbr(`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS notif_period VARCHAR(8) DEFAULT 'day'`)
    await dbr(`CREATE TABLE IF NOT EXISTS stock_notification (
      nid SERIAL PRIMARY KEY, owner_uid INTEGER NOT NULL, kind VARCHAR(16) NOT NULL, pid INTEGER NOT NULL,
      period VARCHAR(20) NOT NULL, text TEXT NOT NULL, payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), resolved_at TIMESTAMPTZ)`)
    await dbr(`CREATE UNIQUE INDEX IF NOT EXISTS stock_notification_active ON stock_notification (owner_uid, kind, pid, period) WHERE resolved_at IS NULL`)
    await dbr(`CREATE TABLE IF NOT EXISTS stock_notification_state (
      nid INTEGER NOT NULL, uid INTEGER NOT NULL, seen_at TIMESTAMPTZ, dismissed_at TIMESTAMPTZ, PRIMARY KEY (nid, uid))`)
    await dbr(`CREATE TABLE IF NOT EXISTS stock_autowaste_day (owner_uid INTEGER NOT NULL, day DATE NOT NULL, PRIMARY KEY (owner_uid, day))`)
    await dbr(`CREATE TABLE IF NOT EXISTS migration_flag (key TEXT PRIMARY KEY)`)
    const boaPrice = await dbq(`INSERT INTO migration_flag (key) VALUES ('boa_unit_price') ON CONFLICT DO NOTHING RETURNING key`)
    if (boaPrice.length) {
      await dbr(`UPDATE order_item oi SET price = ROUND(oi.price / oi.qty)
                 FROM "order" o
                 WHERE o.oid=oi.oid AND o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL
                   AND oi.qty > 0 AND oi.price > 0`)
    }
    await dbr(`CREATE TABLE IF NOT EXISTS stock_notif_calc (owner_uid INTEGER PRIMARY KEY, computed_at TIMESTAMPTZ NOT NULL)`)
    await dbr(`CREATE TABLE IF NOT EXISTS boa_view_day (
      day DATE NOT NULL, owner_uid INTEGER NOT NULL, views INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, owner_uid)
    )`)
    await dbr(`ALTER TABLE recipe ADD COLUMN IF NOT EXISTS owner_uid INTEGER REFERENCES "user"(uid)`)
    await dbr(`CREATE INDEX IF NOT EXISTS recipe_owner_idx ON recipe(owner_uid)`)
    await backfillProductOwners()
    await backfillRecipeOwners()
    await ensureMarketCategories()
  } catch(e) { console.error('Migration error:', e.message) }
}

// ─── CLOUDINARY ───────────────────────────────────────────────────────────────
function initCloudinary() {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key:    process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  })
}

async function cloudinaryUpload(dataUri, publicId) {
  initCloudinary()
  const full = await cloudinary.uploader.upload(dataUri, {
    public_id: publicId, overwrite: true,
    transformation: [{ width: 1200, height: 900, crop: 'limit', fetch_format: 'webp', quality: 'auto' }],
  })
  const thumb = await cloudinary.uploader.upload(dataUri, {
    public_id: `${publicId}_thumb`, overwrite: true,
    transformation: [{ width: 80, height: 80, crop: 'pad', background: 'white', fetch_format: 'webp', quality: 'auto' }],
  })
  return { url: full.secure_url, thumb_url: thumb.secure_url }
}

async function cloudinaryDelete(publicId) {
  initCloudinary()
  await Promise.all([
    cloudinary.uploader.destroy(publicId).catch(() => {}),
    cloudinary.uploader.destroy(`${publicId}_thumb`).catch(() => {}),
  ])
}

// ─── AUTH ─────────────────────────────────────────────────────────────────────
const SECRET = process.env.JWT_SECRET || 'puncotta-dev-secret'
const signToken = p => jwt.sign(p, SECRET, { expiresIn: '7d' })
function getUser(headers) {
  try {
    const h = headers['authorization'] || ''
    if (!h.startsWith('Bearer ')) return null
    return jwt.verify(h.slice(7), SECRET)
  } catch { return null }
}
// After getUser, call enrichUser(decoded, db) to add employer_uid etc.
async function enrichUser(user) {
  if (!user) return null
  const [row] = await dbq(
    `SELECT u.employer_uid, u.is_employee, u.is_manufacturer, u.email,
            (SELECT o.deleted_at FROM "user" o WHERE o.uid = CASE WHEN u.is_manufacturer THEN u.uid ELSE u.employer_uid END) AS rest_deleted_at
     FROM "user" u WHERE u.uid=$1`, [user.uid])
  if (!row) return user
  return { ...user, employer_uid: row.employer_uid, is_employee: row.is_employee, is_manufacturer: row.is_manufacturer, email: row.email, rest_deleted_at: row.rest_deleted_at }
}
function safe(u) { const { password_hash, ...r } = u; return r }

// ─── MAIL ─────────────────────────────────────────────────────────────────────
const BASE_URL = process.env.APP_URL || process.env.URL || 'https://tanelu.com'
// App URL for hash-routed pages (avoids landing page redirect at root)
const APP_URL = (process.env.APP_URL || process.env.URL || 'https://tanelu.com') + '/app'

async function sendMail(to, subject, text, html) {
  // Skip sending to obviously fake/test domains — log instead
  const skipDomains = ['example.com','example.org','example.net','test.com','localhost']
  const domain = to?.split('@')[1]?.toLowerCase()
  if (!domain || skipDomains.includes(domain)) {
    console.log(`📧 [SKIP] Not sending to "${to}" (test/fake domain) | ${subject}`)
    return
  }
  // Option 1: Resend API — set RESEND_API_KEY in Netlify environment variables
  // Sign up free at resend.com, create an API key, add it to Netlify env vars.
  // Without a verified domain, emails can only be sent to your own Resend account email.
  // To send to any address, verify your domain at resend.com/domains.
  if (process.env.RESEND_API_KEY) {
    const from = process.env.SMTP_FROM || 'Pun&Cotta <onboarding@resend.dev>'
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        text,
        html: html || text.replace(/\n/g, '<br>'),
      }),
    })
    const data = await res.json().catch(()=>({}))
    if (!res.ok) {
      // Don't throw — log and continue so the main operation isn't blocked by email failure
      console.error(`Email send failed to ${to}: ${data.message || res.status}`)
      return
    }
    console.log(`📧 Sent via Resend to ${to}: ${data.id}`)
    return
  }

  // Option 2: SMTP — set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS in Netlify env vars
  // Works with Gmail app passwords: SMTP_HOST=smtp.gmail.com SMTP_PORT=587
  if (process.env.SMTP_HOST) {
    const t = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      secure: Number(process.env.SMTP_PORT) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
    await t.sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to, subject, text, html: html || text.replace(/\n/g, '<br>'),
    })
    console.log(`📧 Sent via SMTP to ${to}`)
    return
  }

  // No mail config — log the link so you can still use it from Netlify function logs
  console.warn(`📧 [NO MAIL CONFIG] To: ${to} | Subject: ${subject}\n${text}`)
}

function mailHtml(title, body, cta_url, cta_label) {
  return `<!DOCTYPE html><html><body style="font-family:sans-serif;max-width:500px;margin:40px auto;color:#2c1810">
  <h2 style="font-family:Georgia,serif;color:#c8873a">${title}</h2>
  <p style="line-height:1.6;color:#8b7355">${body}</p>
  ${cta_url ? `<a href="${cta_url}" style="display:inline-block;margin:20px 0;padding:12px 28px;background:#c8873a;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">${cta_label}</a>` : ''}
  <p style="font-size:12px;color:#bbb;margin-top:32px">Pun&amp;Cotta · If you didn't request this, ignore this email.</p>
  </body></html>`
}

// ─── RECIPE SELECT ────────────────────────────────────────────────────────────
const RECIPE_SEL = `
  SELECT r.rid, r.name, r.description, r.price, r.currency, r.available,
         r.deliverable, r.image_url, r.image_thumb_url, r.cloudinary_id,
         r.allow_submultiples, r.moq, r.procid, r.min_inventory, r.expiry_hours,
         u.name AS units, u.unid, c.name AS category, c.caid,
         COALESCE((SELECT array_agg(x.mcid ORDER BY x.mcid) FROM recipe_market_category x WHERE x.rid=r.rid), '{}') AS market_category_ids
  FROM recipe r
  LEFT JOIN units u ON u.unid=r.unid
  LEFT JOIN recipe_category c ON c.caid=r.caid`

async function attachContents(rows) {
  if (!rows.length) return rows
  const rids = rows.map(r=>r.rid)
  const contents = await dbq(`
    SELECT rp.rid, rp.pid, rp.qty,
           p.name AS product_name, u.name AS units
    FROM recipe_product rp
    JOIN product p ON p.pid=rp.pid
    LEFT JOIN units u ON u.unid=p.unid
    WHERE rp.rid=ANY($1::int[])
    ORDER BY p.name`, [rids])
  return rows.map(r=>({
    ...r,
    contents: contents
      .filter(c=>c.rid===r.rid)
      .map(c=>({ pid:c.pid, label:`${c.product_name}${c.units?', '+c.units:''}`, qty:Number(c.qty) }))
  }))
}

// ─── MENU HELPER ──────────────────────────────────────────────────────────────
async function fetchMenu(mid) {
  const [menu] = await dbq('SELECT m.*, u.business_name FROM menu m LEFT JOIN "user" u ON u.uid=m.owner_uid WHERE m.mid = $1', [mid])
  if (!menu) return null
  const recipes = await dbq(`
    SELECT r.rid, r.name, r.description, r.price, r.currency,
           r.deliverable, r.image_url, r.image_thumb_url,
           r.allow_submultiples, r.moq,
           u.name AS units, u.unid,
           c.name AS category
    FROM menu_recipe mr
    JOIN recipe r ON r.rid = mr.rid
    LEFT JOIN recipe_category c ON c.caid = r.caid
    LEFT JOIN units u ON u.unid = r.unid
    WHERE mr.mid = $1 AND r.deleted = false ORDER BY c.name, r.name`, [mid])
  return { ...menu, recipes }
}

// ─── ORDER HELPER ─────────────────────────────────────────────────────────────
async function fetchOrder(oid) {
  const [order] = await dbq('SELECT * FROM "order" WHERE oid = $1', [oid])
  if (!order) return null
  const items = await dbq(`
    SELECT oi.oiid, oi.qty, oi.price, r.name, r.rid, r.deliverable
    FROM order_item oi JOIN recipe r ON r.rid = oi.rid
    WHERE oi.oid = $1`, [oid])
  let customer = null
  const isBoa = !order.mid && order.prid && order.guest_email
  if (isBoa) customer = { first_name: order.guest_name || 'Guest', last_name: '', email: order.guest_email, uid: null }
  else if (order.owner_uid) {
    const [c] = await dbq(
      'SELECT uid, first_name, last_name, email FROM "user" WHERE uid = $1', [order.owner_uid])
    customer = c || null
  }
  if (!customer && order.guest_name) customer = { first_name: order.guest_name, last_name: '', email: order.guest_email, uid: null }
  if (!customer && order.walkin_name) {
    customer = { first_name: order.walkin_name, last_name: '', email: null, uid: null }
  }
  const allNonDeliverable = items.length > 0 && items.every(i => i.deliverable === false)
  const doneIsTerminal = order.pickup || order.fulfillment === 'pickup' || allNonDeliverable
  let seller_name = null
  if (isBoa && order.owner_uid) {
    const [sl] = await dbq('SELECT business_name FROM "user" WHERE uid=$1', [order.owner_uid])
    seller_name = sl?.business_name || null
  } else if (order.source === 'market' && order.mid) {
    const [sl] = await dbq('SELECT u.business_name FROM menu m JOIN "user" u ON u.uid=m.owner_uid WHERE m.mid=$1', [order.mid])
    seller_name = sl?.business_name || null
  }
  return { ...order, items, customer, allNonDeliverable: doneIsTerminal, is_boa: !!isBoa, seller_name }
}

// ─── MULTIPART PARSER ─────────────────────────────────────────────────────────
function parseMultipart(event) {
  const ct = event.headers['content-type'] || ''
  const boundary = ct.split('boundary=')[1]?.split(';')[0]
  if (!boundary) return null

  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('binary')
    : event.body

  const parts = raw.split(`--${boundary}`).slice(1, -1)
  const fields = {}

  for (const part of parts) {
    const sep = part.indexOf('\r\n\r\n')
    if (sep === -1) continue
    const header = part.slice(0, sep)
    const bodyRaw = part.slice(sep + 4).replace(/\r\n$/, '')
    const nameMatch = header.match(/name="([^"]+)"/)
    if (!nameMatch) continue
    const name = nameMatch[1]
    if (header.includes('filename=')) {
      const mimeMatch = header.match(/Content-Type:\s*([^\r\n]+)/)
      const mime = mimeMatch ? mimeMatch[1].trim() : 'image/jpeg'
      const b64 = Buffer.from(bodyRaw, 'binary').toString('base64')
      fields[name] = `data:${mime};base64,${b64}`
    } else {
      fields[name] = bodyRaw
    }
  }
  return fields
}

// ─── ITEM STOCK LEDGER ────────────────────────────────────────────────────────
// Items-tab stock = SUM(recipe_stock.qty). Rows:
//   run         +  batch quantity when a run completes (minus units pre-sold through the Board of Arrivals)
//   stock_order +  a manual "Stock" order reaching Done (run-created Stock orders are credited by their run)
//   order       −  a customer order reaching Done, capped at what is in stock
//   boa         −  a Board of Arrivals order placed after its batch was already completed
//   unsold      −  unsold / wasted units logged for a batch in Reports
//   wastage     −  manual wastage from the Items tab
// Every row except wastage is keyed by (item, source, source_id), so replays never double count.
const UNIT_CONV = { kilograms: 1000, litres: 1000, pounds: 16 }
// Order lines for submultiple items are stored as MOQ steps; convert to the item's own unit
const lineUnits = (qty, r) =>
  r.allow_submultiples && Number(r.moq) > 0
    ? Number(qty) * Number(r.moq) / (UNIT_CONV[r.unit_name] || 1)
    : Number(qty)

async function setStockEntry(ownerUid, rid, source, sourceId, qty) {
  if (!qty) {
    await dbr(`DELETE FROM recipe_stock WHERE rid=$1 AND owner_uid=$2 AND source=$3 AND source_id=$4`,
      [rid, ownerUid, source, sourceId])
    return
  }
  await dbr(
    `INSERT INTO recipe_stock (rid, owner_uid, qty, source, source_id, created_at)
     VALUES ($1,$2,$3,$4,$5,NOW())
     ON CONFLICT (rid, owner_uid, source, source_id) DO UPDATE SET qty=$3`,
    [rid, ownerUid, qty, source, sourceId])
}

// Stock on hand for an item, ignoring one ledger entry (so a recalculation never counts itself)
async function stockOnHand(ownerUid, rid, exclSource, exclId) {
  const [row] = await dbq(
    `SELECT COALESCE(SUM(qty),0) AS qty FROM recipe_stock
     WHERE rid=$1 AND owner_uid=$2 AND NOT (source=$3 AND source_id IS NOT DISTINCT FROM $4::int)`,
    [rid, ownerUid, exclSource, exclId])
  return Math.max(0, Number(row.qty))
}

async function applyRunAcceptance(prid, accepted) {
  // Accepted quantities (default: as declared), clamped to [0, declared]. Shortfall counts as wasted.
  const runItems = await dbq('SELECT rid, qty FROM process_run_item WHERE prid=$1', [prid])
  const acc = new Map((Array.isArray(accepted) ? accepted : []).map(a => [Number(a.rid), Number(a.qty)]))
  for (const it of runItems) {
    const declared = Number(it.qty)
    let q = acc.has(Number(it.rid)) ? acc.get(Number(it.rid)) : declared
    if (!Number.isFinite(q)) q = declared
    q = Math.min(declared, Math.max(0, q))
    await dbr('UPDATE process_run_item SET accepted_qty=$3, wasted_qty=$4 WHERE prid=$1 AND rid=$2',
      [prid, it.rid, q, Math.max(0, declared - q)])
  }
}

// Units of an order line (order_item.qty counts MOQ steps for submultiple items): needs aliases oi, r, un
const OIU = `(oi.qty * CASE WHEN r.allow_submultiples AND COALESCE(r.moq,0) > 0
  THEN r.moq / CASE un.name WHEN 'kilograms' THEN 1000 WHEN 'litres' THEN 1000 WHEN 'pounds' THEN 16 ELSE 1 END ELSE 1 END)`

async function creditRunStock(prid) {
  const [run] = await dbq('SELECT owner_uid FROM process_run WHERE prid=$1', [prid])
  if (!run) return
  const items = await dbq(
    `SELECT pri.rid, COALESCE(pri.accepted_qty, pri.qty) AS qty,
            COALESCE((SELECT SUM(${OIU}) FROM boa_reservation br
                      JOIN "order" o ON o.oid=br.oid AND o.status NOT IN ('Declined','Cancelled')
                      JOIN order_item oi ON oi.oid=o.oid AND oi.rid=br.rid
                      JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
                      WHERE br.prid=pri.prid AND br.rid=pri.rid AND br.status='confirmed'), 0) AS boa_qty
     FROM process_run_item pri WHERE pri.prid=$1`, [prid])
  for (const it of items)
    await setStockEntry(run.owner_uid, it.rid, 'run', prid, Math.max(0, Number(it.qty) - Number(it.boa_qty)))
}


// ─── PACKAGING WRITE-OFFS ─────────────────────────────────────────────────────
// A package (product row with is_package) lists the items it can hold, each with a "max capacity" M
// in the item's own units: q units of that item fill q/M of one package. Items of one order share
// packages (2/6 + 4/8 fit one box). When the remainder does not fit, the cheapest way to cover it
// wins (price first, then the smaller capacity). Only packages in stock are considered, if any are.
//   packages: [{pid, price, stock, caps: {rid: M}}]   lines: [{rid, qty}]   -> Map pid -> count
function planPackaging(lines, packages) {
  const EPS = 1e-9
  const capOf = (pk, rid) => Number(pk.caps[rid]) || 0
  const cand = rid => packages.filter(pk => capOf(pk, rid) > 0)
  const todo = lines.map(l => ({ rid: Number(l.rid), left: Number(l.qty) }))
    .filter(l => l.left > EPS && cand(l.rid).length)
    .sort((a, b) => cand(a.rid).length - cand(b.rid).length || b.left - a.left || a.rid - b.rid)
  const bins = []                                  // {pk, free}
  const used = new Map()
  for (const l of todo) {
    // 1) top up bins already open
    for (const b of bins) {
      if (l.left <= EPS) break
      const M = capOf(b.pk, l.rid)
      if (!M || b.free <= EPS) continue
      const take = Math.min(l.left, b.free * M)
      l.left -= take; b.free -= take / M
    }
    // 2) open new packages for what is left
    while (l.left > EPS) {
      let cs = cand(l.rid)
      const instock = cs.filter(pk => Number(pk.stock) > 0)
      if (instock.length) cs = instock
      let best = null
      for (const pk of cs) {
        const M = capOf(pk, l.rid)
        const n = Math.ceil(l.left / M - EPS)
        const cost = n * (Number(pk.price) || 0)
        if (!best || cost < best.cost - EPS || (Math.abs(cost - best.cost) <= EPS && (M < best.M || (M === best.M && pk.pid < best.pk.pid))))
          best = { pk, M, cost }
      }
      const take = Math.min(l.left, best.M)
      bins.push({ pk: best.pk, free: 1 - take / best.M })
      used.set(best.pk.pid, (used.get(best.pk.pid) || 0) + 1)
      l.left -= take
    }
  }
  return used
}

async function loadPackages(ownerUid, exclOid) {
  const pk = await dbq(
    `SELECT p.pid,
            COALESCE((SELECT SUM(COALESCE(soi.qty_actual, soi.qty_ordered) * soi.unit_price)
                             / NULLIF(SUM(COALESCE(soi.qty_actual, soi.qty_ordered)),0)
                      FROM supplier_order_item soi JOIN supplier_order so ON so.soid=soi.soid
                      WHERE soi.pid=p.pid AND so.owner_uid=$1 AND so.status='Accepted'),
                     (SELECT MIN(x.price) FROM product_supplier x WHERE x.pid=p.pid), 0) AS price,
            COALESCE((SELECT SUM(qty) FROM product_stock ps WHERE ps.pid=p.pid AND ps.owner_uid=$1
                      AND NOT (ps.source='pack' AND ps.source_id IS NOT DISTINCT FROM $2::int)), 0) AS stock
     FROM product p WHERE p.is_package=true AND p.deleted=false AND p.owner_uid=$1`, [ownerUid, exclOid ?? null])
  if (!pk.length) return []
  const caps = await dbq(
    `SELECT pi.pid, pi.rid, pi.max_cap FROM package_item pi JOIN recipe r ON r.rid=pi.rid AND r.deleted=false
     WHERE pi.pid = ANY($1::int[])`, [pk.map(p => p.pid)])
  return pk.map(p => ({ pid: p.pid, price: Number(p.price), stock: Number(p.stock),
    caps: Object.fromEntries(caps.filter(c => c.pid === p.pid).map(c => [c.rid, Number(c.max_cap)])) }))
}

// Packages written off for a Done order, recorded in product_stock (source 'pack', source_id = order).
async function applyPackagingForOrder(oid, ownerUid, items) {
  const packages = await loadPackages(ownerUid, oid)
  const used = packages.length ? planPackaging(items.map(i => ({ rid: i.rid, qty: i.units })), packages) : new Map()
  await dbr(`DELETE FROM product_stock WHERE source='pack' AND source_id=$1 AND owner_uid=$2`, [oid, ownerUid])
  for (const [pid, n] of used) {
    const have = Math.max(0, packages.find(p => p.pid === pid)?.stock || 0)
    const q = Math.min(n, have)                    // like items: never below zero stock
    if (q > 0)
      await dbr(`INSERT INTO product_stock (pid, owner_uid, qty, source, source_id, created_at) VALUES ($1,$2,$3,'pack',$4,NOW())`,
        [pid, ownerUid, -q, oid])
  }
}

// ── Restaurant administrators ────────────────────────────────────────────────
// "Administrator" is a skill every restaurant has. Its holders may publish/unpublish/approve the roster.
// The restaurant's owner holds it by default, and at least one active holder must always remain.
const ADMIN_SKILL = 'Administrator'

async function ensureAdminSkill(ownerUid) {
  let [sk] = await dbq('SELECT skid FROM skill WHERE owner_uid=$1 AND name=$2', [ownerUid, ADMIN_SKILL])
  if (!sk) {
    const ins = await dbr(
      `INSERT INTO skill (owner_uid,name,color) VALUES ($1,$2,'#4a1d57')
       ON CONFLICT (owner_uid,name) DO UPDATE SET name=EXCLUDED.name RETURNING skid`, [ownerUid, ADMIN_SKILL])
    sk = ins.rows[0]
  }
  const [held] = await dbq('SELECT 1 AS x FROM employee_skill WHERE skid=$1 LIMIT 1', [sk.skid])
  if (!held) await dbr('INSERT INTO employee_skill (uid,skid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [ownerUid, sk.skid])
  return sk.skid
}

async function isRosterAdmin(uid, ownerUid) {
  if (!uid || !ownerUid) return false
  await ensureAdminSkill(ownerUid)
  const [row] = await dbq(
    `SELECT 1 AS x FROM employee_skill es JOIN skill s ON s.skid=es.skid
     WHERE es.uid=$1 AND s.owner_uid=$2 AND s.name=$3
       AND ($1=$2 OR EXISTS (SELECT 1 FROM "user" u WHERE u.uid=$1 AND u.employer_uid=$2))`,
    [uid, ownerUid, ADMIN_SKILL])
  return !!row
}

// Administrators that can actually sign in (the owner, or an employee with a verified account), optionally ignoring one person
async function activeAdminCount(ownerUid, exceptUid = null) {
  const [row] = await dbq(
    `SELECT COUNT(DISTINCT u.uid) AS n
     FROM employee_skill es
     JOIN skill s ON s.skid=es.skid AND s.owner_uid=$1 AND s.name=$2
     JOIN "user" u ON u.uid=es.uid
     WHERE (u.uid=$1 OR (u.employer_uid=$1 AND u.email_verified=true))
       AND ($3::int IS NULL OR u.uid <> $3)`, [ownerUid, ADMIN_SKILL, exceptUid])
  return Number(row?.n || 0)
}

async function applyOrderDoneStock(oid) {
  const [o] = await dbq(
    `SELECT o.oid, o.mid, o.prid, o.fulfillment, m.owner_uid AS seller, o.owner_uid, o.guest_email, o.status
     FROM "order" o LEFT JOIN menu m ON m.mid=o.mid WHERE o.oid=$1`, [oid])
  if (!o) return
  const items = await dbq(
    `SELECT oi.rid, oi.qty, r.allow_submultiples, r.moq, un.name AS unit_name
     FROM order_item oi JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
     WHERE oi.oid=$1`, [oid])
  if (!o.seller) {
    // Board of Arrivals order (guest order tied to a batch): its units are handled with the batch,
    // but the packaging it needs is written off when it is handed over like any other order.
    if (!o.mid && o.prid && o.guest_email && o.owner_uid && ['Done', 'Dispatched', 'Delivered'].includes(o.status))
      await applyPackagingForOrder(oid, o.owner_uid, items.map(it => ({ rid: it.rid, units: lineUnits(it.qty, it) })))
    return
  }
  if (o.fulfillment === 'stock') {
    if (o.prid) return                           // created by a run: credited when the run completes
    for (const it of items) await setStockEntry(o.seller, it.rid, 'stock_order', oid, lineUnits(it.qty, it))
    return
  }
  for (const it of items) {
    const want = lineUnits(it.qty, it)
    const have = await stockOnHand(o.seller, it.rid, 'order', oid)
    await setStockEntry(o.seller, it.rid, 'order', oid, -Math.min(want, have))
  }
  await applyPackagingForOrder(oid, o.seller, items.map(it => ({ rid: it.rid, units: lineUnits(it.qty, it) })))
}

// Walk-in (counter) sale: a Done order on the seller's hidden "Walk-in sales" menu.
// lines: [{rid, qty}] in order units. Returns the new oid.
async function createWalkinSale(ownerUid, lines, soldAt) {
  let [wm] = await dbq(`SELECT mid FROM menu WHERE owner_uid=$1 AND name='Walk-in sales' AND deleted=true ORDER BY mid LIMIT 1`, [ownerUid])
  if (!wm) {
    const ins = await dbr(
      `INSERT INTO menu (name, available, delivery_fee, owner_uid, deleted) VALUES ('Walk-in sales', false, 0, $1, true) RETURNING mid`, [ownerUid])
    wm = { mid: ins.rows[0].mid }
  }
  const res = await dbr(
    `INSERT INTO "order" (owner_uid, mid, pickup, fulfillment, status, walkin_name, source, created_at, done_at, handed_over_at)
     VALUES (NULL,$1,true,'pickup','Done','Walk-in','walkin',$2,$2,$2) RETURNING oid`, [wm.mid, soldAt])
  const oid = res.rows[0].oid
  for (const l of lines) {
    const [rec] = await dbq('SELECT price FROM recipe WHERE rid=$1 AND deleted=false AND owner_uid=$2', [l.rid, ownerUid])
    if (!rec) continue
    await dbr('INSERT INTO order_item (oid,rid,qty,price) VALUES ($1,$2,$3,$4)', [oid, l.rid, l.qty, rec.price])
  }
  await applyOrderDoneStock(oid)
  return oid
}

async function reverseOrderStock(oid) {          // a Done order was declined or cancelled
  await dbr(`DELETE FROM recipe_stock WHERE source IN ('order','stock_order') AND source_id=$1`, [oid])
  await dbr(`DELETE FROM product_stock WHERE source='pack' AND source_id=$1`, [oid])
}

// A Board of Arrivals order is placed as a guest (owner_uid = seller). It belongs to the
// customer whose verified account email matches the guest email.
// Orders placed by email rather than by account: Board of Arrivals orders, and guest checkouts
function isOwnBoaOrder(o, user) {
  return !!(o && ((!o.mid && o.prid) || !o.owner_uid) && o.guest_email && user?.email
    && String(o.guest_email).trim().toLowerCase() === String(user.email).trim().toLowerCase())
}

// Cancelling / declining a BoA order frees its reservation and puts reserved units back in stock
async function releaseBoaOrder(oid) {
  await dbr(`UPDATE boa_reservation SET status='cancelled' WHERE oid=$1 AND status IN ('pending','confirmed')`, [oid])
  await dbr(`DELETE FROM recipe_stock WHERE source IN ('boa','boa_short') AND source_id=$1`, [oid])
  await dbr(`UPDATE boa_reservation SET shortfall=0, shortfall_state=NULL WHERE oid=$1`, [oid])
}

async function logUnsoldStock(ownerUid, prid, rid, wasted) {
  const have = await stockOnHand(ownerUid, rid, 'unsold', prid)
  await setStockEntry(ownerUid, rid, 'unsold', prid, -Math.min(Number(wasted) || 0, have))
}

// One-time per seller: rebuild stock from the last year of history, oldest event first,
// so the caps behave as they would have live. Guarded by recipe_stock_init.
async function backfillRecipeStock(ownerUid) {
  const marked = await dbq(
    `INSERT INTO recipe_stock_init (owner_uid) VALUES ($1) ON CONFLICT DO NOTHING RETURNING owner_uid`, [ownerUid])
  if (!marked.length) return
  const events = [
    ...(await dbq(
      `SELECT 'run' AS kind, prid AS id, completed_at AS t FROM process_run
       WHERE owner_uid=$1 AND status='completed' AND completed_at >= NOW() - INTERVAL '365 days'`, [ownerUid])),
    ...(await dbq(
      `SELECT 'order' AS kind, o.oid AS id, COALESCE(o.done_at, o.created_at) AS t
       FROM "order" o JOIN menu m ON m.mid=o.mid AND m.owner_uid=$1
       WHERE o.status IN ('Done','Dispatched','Delivered')
         AND COALESCE(o.done_at, o.created_at) >= NOW() - INTERVAL '365 days'`, [ownerUid])),
    ...(await dbq(
      `SELECT 'unsold' AS kind, pri.prid AS id, pri.rid AS rid, pr.completed_at AS t, pri.wasted_qty AS qty
       FROM process_run_item pri JOIN process_run pr ON pr.prid=pri.prid
       WHERE pr.owner_uid=$1 AND pri.wasted_qty IS NOT NULL AND pr.status='completed'`, [ownerUid])),
  ].sort((a, b) => new Date(a.t) - new Date(b.t))
  for (const ev of events) {
    if (ev.kind === 'run') await creditRunStock(ev.id)
    else if (ev.kind === 'order') await applyOrderDoneStock(ev.id)
    else await logUnsoldStock(ownerUid, ev.id, ev.rid, ev.qty)
  }
}

// ─── STOCK NOTIFICATIONS (shortage / wastage) ─────────────────────────────────
// Actuals  A = AQS + AQSS − AQSO − AQSBA − AQSWE            (now → end of day today+P)
// Forecast F = A + FQSS − FQSO − FQSBA − FQSWE              (the next P days)
// P = 1 / 7 / 30 days for day / week / month. Product demand = (item demand not covered by
// item stock or by items already in running processes) × recipe contents.
const PERIOD_DAYS = { day: 1, week: 7, month: 30 }
const OPEN_ORDER = `('New','Accepted','Preparing')`
const fmtQ = n => String(parseFloat(Number(n).toFixed(2)))
const joinNames = a => a.length <= 1 ? (a[0] || '') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1]

async function notifOwnerUid(user) {
  if (!user) return null
  return user.is_manufacturer ? user.uid : (user.employer_uid || null)
}

// Remaining stock "lots" (FIFO): positive ledger rows net of all negative rows, oldest consumed first
function stockLots(rows) {
  const pos = rows.filter(r => Number(r.qty) > 0).map(r => ({ at: new Date(r.created_at).getTime(), qty: Number(r.qty) }))
    .sort((a, b) => a.at - b.at)
  let neg = rows.filter(r => Number(r.qty) < 0).reduce((s, r) => s - Number(r.qty), 0)
  for (const l of pos) { const t = Math.min(l.qty, neg); l.qty -= t; neg -= t }
  return pos.filter(l => l.qty > 1e-9)
}

async function computeStockPicture(ownerUid, period, now = Date.now()) {
  const P = PERIOD_DAYS[period] || 1
  const endOfDay = new Date(now); endOfDay.setHours(23, 59, 59, 999)
  const aEnd = endOfDay.getTime() + P * 86400000
  const fEnd = aEnd + P * 86400000
  const LA = Math.max((aEnd - now) / 86400000, 0.01)

  const products = await dbq(
    `SELECT DISTINCT p.pid, p.name, p.expiry_hours, u.name AS unit
     FROM recipe_product rp
     JOIN recipe r ON r.rid=rp.rid AND r.deleted=false
     JOIN product p ON p.pid=rp.pid AND p.deleted=false
     LEFT JOIN units u ON u.unid=p.unid
     WHERE rp.rid IN (
       SELECT mr.rid FROM menu_recipe mr JOIN menu m ON m.mid=mr.mid WHERE m.owner_uid=$1
       UNION SELECT pi.rid FROM process_item pi JOIN process pr ON pr.procid=pi.procid WHERE pr.owner_uid=$1
       UNION SELECT r2.rid FROM recipe r2 JOIN process pr2 ON pr2.procid=r2.procid WHERE pr2.owner_uid=$1)`, [ownerUid])
  if (!products.length) return []
  const pids = products.map(p => p.pid)

  const contents = await dbq(
    `SELECT rp.rid, rp.pid, rp.qty, r.name AS item_name
     FROM recipe_product rp JOIN recipe r ON r.rid=rp.rid AND r.deleted=false
     WHERE rp.pid = ANY($1::int[])`, [pids])
  const rids = [...new Set(contents.map(c => c.rid))]

  // Item side: stock, running output, open demand (stock channel / BoA channel)
  const num = rows => Object.fromEntries(rows.map(r => [r.rid, Number(r.q)]))
  const itemStock = num(await dbq(`SELECT rid, SUM(qty) AS q FROM recipe_stock WHERE owner_uid=$1 AND rid=ANY($2::int[]) GROUP BY rid`, [ownerUid, rids]))
  const running = num(await dbq(
    `SELECT pri.rid, SUM(pri.qty) AS q FROM process_run_item pri JOIN process_run pr ON pr.prid=pri.prid
     WHERE pr.owner_uid=$1 AND pr.status IN ('in_progress','on_hold') AND pri.rid=ANY($2::int[]) GROUP BY pri.rid`, [ownerUid, rids]))
  const lineQ = `CASE WHEN r.allow_submultiples AND r.moq > 0
       THEN oi.qty * r.moq / CASE un.name WHEN 'kilograms' THEN 1000 WHEN 'litres' THEN 1000 WHEN 'pounds' THEN 16 ELSE 1 END
       ELSE oi.qty END`
  const dStock = num(await dbq(
    `SELECT oi.rid, SUM(${lineQ}) AS q FROM order_item oi
     JOIN "order" o ON o.oid=oi.oid AND o.status IN ${OPEN_ORDER} AND o.prid IS NULL
     JOIN menu m ON m.mid=o.mid AND m.owner_uid=$1
     JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
     WHERE oi.rid=ANY($2::int[]) GROUP BY oi.rid`, [ownerUid, rids]))
  const dBoa = num(await dbq(
    `SELECT oi.rid, SUM(${lineQ}) AS q FROM order_item oi
     JOIN "order" o ON o.oid=oi.oid AND o.status IN ${OPEN_ORDER} AND o.mid IS NULL AND o.prid IS NOT NULL
          AND o.guest_email IS NOT NULL AND o.owner_uid=$1
     JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
     WHERE oi.rid=ANY($2::int[]) GROUP BY oi.rid`, [ownerUid, rids]))
  // Item demand that still has to be produced (ordered − item stock − already running)
  const needS = {}, needB = {}
  for (const rid of rids) {
    let supply = Math.max(0, itemStock[rid] || 0) + (running[rid] || 0)
    const cs = Math.min(dStock[rid] || 0, supply); supply -= cs
    const cb = Math.min(dBoa[rid] || 0, supply)
    needS[rid] = (dStock[rid] || 0) - cs
    needB[rid] = (dBoa[rid] || 0) - cb
  }

  // Sales history (last 28 days) → daily consumption per product and channel
  const histRows = async (boa) => dbq(
    `SELECT rp.pid, SUM(${lineQ} * rp.qty) AS q FROM order_item oi
     JOIN "order" o ON o.oid=oi.oid AND o.created_at >= NOW() - INTERVAL '28 days'
          AND o.status NOT IN ('Declined','Cancelled')
     ${boa ? `AND o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL AND o.owner_uid=$1`
           : `JOIN menu m ON m.mid=o.mid AND m.owner_uid=$1`}
     JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
     JOIN recipe_product rp ON rp.rid=oi.rid AND rp.pid=ANY($2::int[])
     GROUP BY rp.pid`, [ownerUid, pids])
  const hS = Object.fromEntries((await histRows(false)).map(r => [r.pid, Number(r.q) / 28]))
  const hB = Object.fromEntries((await histRows(true)).map(r => [r.pid, Number(r.q) / 28]))

  const stockRows = await dbq(`SELECT pid, qty, created_at FROM product_stock WHERE owner_uid=$1 AND pid=ANY($2::int[])`, [ownerUid, pids])
  const arrivals = await dbq(
    `SELECT soi.pid, soi.qty_ordered AS qty, so.etd FROM supplier_order_item soi
     JOIN supplier_order so ON so.soid=soi.soid
     WHERE so.owner_uid=$1 AND so.status='Submitted' AND soi.pid=ANY($2::int[])`, [ownerUid, pids])
  const sups = await dbq(
    `SELECT ps.pid, s.name FROM product_supplier ps JOIN supplier s ON s.sid=ps.sid
     WHERE s.owner_uid=$1 AND ps.pid=ANY($2::int[]) ORDER BY s.name`, [ownerUid, pids])

  const out = []
  for (const p of products) {
    const pid = p.pid
    const cont = contents.filter(c => c.pid === pid)
    const itemNames = [...new Set(cont.map(c => c.item_name))].sort()
    const supNames = [...new Set(sups.filter(s => s.pid === pid).map(s => s.name))]
    const lots = stockLots(stockRows.filter(r => r.pid === pid))
    const AQS = lots.reduce((s, l) => s + l.qty, 0)
    const expMs = p.expiry_hours ? Number(p.expiry_hours) * 3600000 : null
    const lotExp = expMs ? lots.map(l => ({ at: l.at + expMs, qty: l.qty })) : []

    const arr = arrivals.filter(a => a.pid === pid).map(a => ({
      at: a.etd ? new Date(a.etd).getTime() : now, qty: Number(a.qty) }))
    const AQSS = arr.filter(a => a.at <= aEnd).reduce((s, a) => s + a.qty, 0)
    const FQSS = arr.filter(a => a.at > aEnd && a.at <= fEnd).reduce((s, a) => s + a.qty, 0)

    const AQSO = cont.reduce((s, c) => s + (needS[c.rid] || 0) * Number(c.qty), 0)
    const AQSBA = cont.reduce((s, c) => s + (needB[c.rid] || 0) * Number(c.qty), 0)
    const AQSWE = lotExp.filter(l => l.at <= aEnd).reduce((s, l) => s + l.qty, 0)
    const A = AQS + AQSS - AQSO - AQSBA - AQSWE

    const FQSO = (hS[pid] || 0) * P, FQSBA = (hB[pid] || 0) * P
    const leftover = Math.max(0, A)
    const FQWSE = Math.min(leftover, lotExp.filter(l => l.at > aEnd && l.at <= fEnd).reduce((s, l) => s + l.qty, 0))
    const F = A + FQSS - FQSO - FQSBA - FQWSE

    // First moment the balance goes below zero (hourly walk; demand spread evenly inside each window)
    let balance = AQS, firstNeg = null
    const rateA = (AQSO + AQSBA) / (LA * 24), rateF = (FQSO + FQSBA) / (P * 24)
    for (let t = now, i = 0; t <= fEnd; t += 3600000, i++) {
      const rate = t <= aEnd ? rateA : rateF
      balance -= rate
      balance += arr.filter(a => a.at > t - 3600000 && a.at <= t).reduce((s, a) => s + a.qty, 0)
      balance -= lotExp.filter(l => l.at > t - 3600000 && l.at <= t).reduce((s, l) => s + Math.min(l.qty, Math.max(balance, 0)), 0)
      if (balance < -1e-9 && firstNeg === null) { firstNeg = t - now; break }
    }
    const firstExp = lotExp.filter(l => l.at > now && l.at <= aEnd).sort((a, b) => a.at - b.at)[0]
    out.push({ pid, name: p.name, unit: p.unit || '', itemNames, supNames,
      A, F, AQS, AQSS, AQSO, AQSBA, AQSWE, FQSS, FQSO, FQSBA, FQWSE, firstNegMs: firstNeg ?? ((A < 0 || F < 0) ? Math.max(0, aEnd - now) : null),
      shortage: Math.max(0, -Math.min(A, F)), wasteQty: AQSWE, wasteAt: firstExp ? firstExp.at : null })
  }
  return out
}

function shortageText(x) {
  const h = Math.max(0, Math.floor((x.firstNegMs ?? 0) / 3600000))
  const d = Math.floor(h / 24), hh = h % 24
  const when = `${d} day${d === 1 ? '' : 's'} and ${hh} hour${hh === 1 ? '' : 's'}`
  return `📉 You'll be running out of ${x.name} in ${when}. This product is used in ${joinNames(x.itemNames)}.` +
    ` Suppliers: ${x.supNames.length ? joinNames(x.supNames) : '—'}. Minimum required: ${fmtQ(x.shortage)} ${x.unit}`.trimEnd() + '.'
}
function wastageText(x) {
  const dt = new Date(x.wasteAt)
  const dm = `${String(dt.getDate()).padStart(2, '0')}.${String(dt.getMonth() + 1).padStart(2, '0')}`
  return `🗑️ You're about to waste ${fmtQ(x.wasteQty)} ${x.unit} ${x.name} on ${dm} due to expiration of shelf life, unless you utilize the stock. The product is used in ${joinNames(x.itemNames)}.`
}

async function notifRecipients(ownerUid) {
  return dbq(`SELECT uid, email, notify_email, notif_period FROM "user" WHERE uid=$1 OR employer_uid=$1`, [ownerUid])
}

async function emailNotification(ownerUid, n) {
  try {
    for (const u of await notifRecipients(ownerUid)) {
      if (!u.notify_email || !u.email) continue
      if (n.period && !String(n.period).startsWith('auto') && (u.notif_period || 'day') !== n.period) continue
      await sendMail(u.email, n.text.slice(0, 80), n.text,
        mailHtml('Tanelu notification', n.text, `${APP_URL}`, 'Open Tanelu'))
    }
  } catch (e) { console.error('notification email failed', e.message) }
}

// Insert or update an active notification. Returns true when it is new (or re-opened).
async function upsertNotification(ownerUid, kind, pid, period, text, payload) {
  const [cur] = await dbq(
    `SELECT nid, text FROM stock_notification WHERE owner_uid=$1 AND kind=$2 AND pid=$3 AND period=$4 AND resolved_at IS NULL`,
    [ownerUid, kind, pid, period])
  if (cur) {
    if (cur.text !== text) await dbr(`UPDATE stock_notification SET text=$2, payload=$3, updated_at=NOW() WHERE nid=$1`, [cur.nid, text, JSON.stringify(payload || {})])
    return false
  }
  await dbr(`INSERT INTO stock_notification (owner_uid, kind, pid, period, text, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
    [ownerUid, kind, pid, period, text, JSON.stringify(payload || {})])
  await emailNotification(ownerUid, { text, period })
  return true
}

// One notification per owner listing the items that sit on no menu (they can't sell from stock).
// The text changes with the list, so a changed list is a new notification (old one is closed).
async function refreshUnlistedNotification(ownerUid) {
  try {
    if (!ownerUid) return
    const rows = await dbq(
      `SELECT r.name FROM recipe r
       WHERE r.deleted=false AND r.owner_uid=$1
         AND NOT EXISTS (SELECT 1 FROM menu_recipe mr JOIN menu m ON m.mid=mr.mid AND m.deleted=false AND m.owner_uid=$1 WHERE mr.rid=r.rid)
       ORDER BY lower(r.name)`, [ownerUid])
    const [cur] = await dbq(
      `SELECT nid, text FROM stock_notification WHERE owner_uid=$1 AND kind='unlisted' AND pid=0 AND period='auto:unlisted' AND resolved_at IS NULL`, [ownerUid])
    if (!rows.length) {
      if (cur) await dbr(`UPDATE stock_notification SET resolved_at=NOW() WHERE nid=$1`, [cur.nid])
      return
    }
    const text = `💔 The following items won't sell from stock unless they are included in a menu (for stock orders) or a process (for pre-orders): ${rows.map(r => r.name).join(', ')}`
    if (cur && cur.text === text) return
    if (cur) await dbr(`UPDATE stock_notification SET resolved_at=NOW() WHERE nid=$1`, [cur.nid])
    await upsertNotification(ownerUid, 'unlisted', 0, 'auto:unlisted', text, { count: rows.length })
  } catch (e) { console.error('refreshUnlistedNotification failed', e.message) }
}

// ── Owner-local time helpers ──────────────────────────────────────────────────
async function ownerTimezone(ownerUid) {
  const [u] = await dbq('SELECT schedule FROM "user" WHERE uid=$1', [ownerUid])
  try {
    const sch = typeof u?.schedule === 'string' ? JSON.parse(u.schedule) : (u?.schedule || {})
    return sch.timezone || 'UTC'
  } catch { return 'UTC' }
}
// Local calendar parts for a timestamp in a time zone, plus the zone's UTC offset in ms
function tzParts(tz, ms = Date.now()) {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(ms)).map(x => [x.type, x.value]))
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second)
    return { y: +p.year, m: +p.month, d: +p.day, offset: Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000) * 60000 }
  } catch {
    const d = new Date(ms); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), offset: 0 }
  }
}
const localDateStr = (tz, ms = Date.now()) => { const t = tzParts(tz, ms); return `${t.y}-${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}` }

// Keep exactly one active notification for (owner, kind, period): a changed text closes the old one
// and opens a new one (so it shows as unread again); no text closes it.
async function syncSingleNotification(ownerUid, kind, period, text, payload) {
  const [cur] = await dbq(
    `SELECT nid, text FROM stock_notification WHERE owner_uid=$1 AND kind=$2 AND pid=0 AND period=$3 AND resolved_at IS NULL`,
    [ownerUid, kind, period])
  if (!text) { if (cur) await dbr(`UPDATE stock_notification SET resolved_at=NOW() WHERE nid=$1`, [cur.nid]); return }
  if (cur && cur.text === text) return
  if (cur) await dbr(`UPDATE stock_notification SET resolved_at=NOW() WHERE nid=$1`, [cur.nid])
  await upsertNotification(ownerUid, kind, 0, period, text, payload)
}

// ─── UNFULFILLED BOARD OF ARRIVALS ORDERS ─────────────────────────────────────
// When a batch ends (completed or stopped) with fewer units than were reserved, reservations are served
// first come, first served; the rest of the latest ones is the shortfall (state 'open') until the
// restaurant decides: cancel the order or re-produce the missing units.
async function settleRunShortfall(prid) {
  const items = await dbq('SELECT rid, COALESCE(accepted_qty, qty) AS made FROM process_run_item WHERE prid=$1', [prid])
  for (const it of items) {
    const res = await dbq(
      `SELECT br.resid, ${OIU} AS qty FROM boa_reservation br
       JOIN "order" o ON o.oid=br.oid AND o.status NOT IN ('Declined','Cancelled')
       JOIN order_item oi ON oi.oid=o.oid AND oi.rid=br.rid
       JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
       WHERE br.prid=$1 AND br.rid=$2 AND br.status='confirmed' ORDER BY br.resid`, [prid, it.rid])
    let left = Number(it.made)
    for (const r of res) {
      const give = Math.min(left, Number(r.qty)); left -= give
      const short = Math.round((Number(r.qty) - give) * 1000) / 1000
      await dbr(`UPDATE boa_reservation SET shortfall=$2, shortfall_state=$3 WHERE resid=$1`,
        [r.resid, short, short > 0 ? 'open' : null])
    }
  }
}

// 😰 One notification listing every order that could not be fully produced and still awaits a decision
async function refreshUnfulfilledNotification(ownerUid) {
  try {
    if (!ownerUid) return
    const rows = await dbq(
      `SELECT DISTINCT br.oid FROM boa_reservation br JOIN "order" o ON o.oid=br.oid
       WHERE br.owner_uid=$1 AND br.shortfall > 0 AND br.shortfall_state='open'
         AND o.status NOT IN ('Declined','Cancelled') ORDER BY br.oid`, [ownerUid])
    const ids = rows.map(r => `#${r.oid}`)
    const text = ids.length ? `😰 Order${ids.length > 1 ? 's' : ''} ${ids.join(', ')} unfulfilled.` : null
    await syncSingleNotification(ownerUid, 'unfulfilled', 'auto:unfulfilled', text, { count: ids.length })
  } catch (e) { console.error('refreshUnfulfilledNotification failed', e.message) }
}

// 🚛 One notification listing every submitted supply order whose expected delivery date is today
async function refreshDeliveriesNotification(ownerUid) {
  try {
    if (!ownerUid) return
    const today = localDateStr(await ownerTimezone(ownerUid))
    const rows = await dbq(
      `SELECT so.order_id, s.name AS supplier FROM supplier_order so JOIN supplier s ON s.sid=so.sid
       WHERE so.owner_uid=$1 AND so.status='Submitted' AND so.etd IS NOT NULL AND so.etd::date = $2::date
       ORDER BY lower(s.name), so.order_id`, [ownerUid, today])
    let text = null
    if (rows.length) {
      const by = new Map()
      for (const r of rows) by.set(r.supplier, [...(by.get(r.supplier) || []), r.order_id])
      text = `🚛 Deliveries expected: ${[...by].map(([sup, ids]) => `${ids.join(', ')} by ${sup}`).join('; ')}.`
    }
    await syncSingleNotification(ownerUid, 'deliveries', 'auto:deliveries', text, { count: rows.length })
  } catch (e) { console.error('refreshDeliveriesNotification failed', e.message) }
}

// 📉/📈 Equipment utilization per unit: busy hours of the latest finished period compared with the
// mean ± 1 standard deviation of up to 8 earlier periods (normal-distribution test). Runs are
// attributed to the units whose item list contains one of the run's items (split evenly).
async function refreshEquipmentUtilization(ownerUid) {
  try {
    if (!ownerUid) return
    const tz = await ownerTimezone(ownerUid)
    const t = tzParts(tz)
    const todayStart = Date.UTC(t.y, t.m - 1, t.d) - t.offset          // local midnight, as UTC ms
    const DAY = 86400000, BUCKETS = 9                                   // latest + 8 earlier
    const eqs = await dbq(`SELECT eid, name FROM equipment WHERE owner_uid=$1 AND COALESCE(status,'idle') <> 'inactive'`, [ownerUid])
    if (!eqs.length) return
    for (const [period, P] of Object.entries(PERIOD_DAYS)) {
      const from = todayStart - BUCKETS * P * DAY
      const runs = await dbq(
        `SELECT prid, started_at, COALESCE(completed_at, NOW()) AS ended_at FROM process_run
         WHERE owner_uid=$1 AND started_at < $3 AND COALESCE(completed_at, NOW()) > $2`,
        [ownerUid, new Date(from), new Date(todayStart)])
      const hours = new Map(eqs.map(e => [e.eid, new Array(BUCKETS).fill(0)]))
      if (runs.length) {
        const links = await dbq(
          `SELECT DISTINCT pri.prid, ei.eid FROM process_run_item pri
           JOIN equipment_item ei ON ei.rid=pri.rid JOIN equipment e ON e.eid=ei.eid AND e.owner_uid=$1
           WHERE pri.prid = ANY($2::int[])`, [ownerUid, runs.map(r => r.prid)])
        const unitsOf = new Map()
        for (const l of links) unitsOf.set(l.prid, [...(unitsOf.get(l.prid) || []), l.eid])
        for (const r of runs) {
          const units = (unitsOf.get(r.prid) || []).filter(e => hours.has(e))
          if (!units.length) continue
          const a = new Date(r.started_at).getTime(), b = new Date(r.ended_at).getTime()
          for (let k = 0; k < BUCKETS; k++) {
            const bs = todayStart - (k + 1) * P * DAY, be = todayStart - k * P * DAY
            const ov = Math.max(0, Math.min(b, be) - Math.max(a, bs)) / 3600000
            if (ov > 0) for (const e of units) hours.get(e)[k] += ov / units.length
          }
        }
      }
      const keep = new Set()
      for (const eq of eqs) {
        const v = hours.get(eq.eid), prevs = v.slice(1)
        if (prevs.filter(x => x > 0).length < 3 || !(v[1] > 0)) continue          // not enough history
        const mean = prevs.reduce((x, y) => x + y, 0) / prevs.length
        const sd = Math.sqrt(prevs.reduce((x, y) => x + (y - mean) ** 2, 0) / prevs.length)
        if (!(sd > 0) || Math.abs(v[0] - mean) <= sd) continue                    // within one SD: normal
        const up = v[0] > mean
        if ((v[0] > v[1]) !== up || v[0] === v[1]) continue                       // keep wording consistent
        const pct = Math.round(Math.abs(v[0] - v[1]) / v[1] * 100)
        if (pct < 1) continue
        keep.add(eq.eid)
        await upsertNotification(ownerUid, 'equip_util', eq.eid, period,
          `${up ? '📈' : '📉'} ${eq.name} utilization is **${up ? 'up' : 'down'}** ${pct}% compared with the previous period.`,
          { hours: v[0], prev: v[1], mean, sd })
      }
      await dbr(
        `UPDATE stock_notification SET resolved_at=NOW()
         WHERE owner_uid=$1 AND kind='equip_util' AND period=$2 AND resolved_at IS NULL AND NOT (pid = ANY($3::int[]))`,
        [ownerUid, period, [...keep]])
    }
  } catch (e) { console.error('refreshEquipmentUtilization failed', e.message) }
}

async function refreshStockNotifications(ownerUid) {
  try {
    if (!ownerUid) return
    await refreshUnlistedNotification(ownerUid)
    await refreshDeliveriesNotification(ownerUid)
    await refreshUnfulfilledNotification(ownerUid)
    await refreshEquipmentUtilization(ownerUid)
    for (const period of Object.keys(PERIOD_DAYS)) {
      const pic = await computeStockPicture(ownerUid, period)
      const keep = { shortage: new Set(), wastage: new Set() }
      for (const x of pic) {
        if (x.shortage > 1e-6) { keep.shortage.add(x.pid); await upsertNotification(ownerUid, 'shortage', x.pid, period, shortageText(x), { A: x.A, F: x.F }) }
        if (x.wasteQty > 1e-6 && x.wasteAt) { keep.wastage.add(x.pid); await upsertNotification(ownerUid, 'wastage', x.pid, period, wastageText(x), { qty: x.wasteQty }) }
      }
      for (const kind of ['shortage', 'wastage']) {
        await dbr(
          `UPDATE stock_notification SET resolved_at=NOW()
           WHERE owner_uid=$1 AND kind=$2 AND period=$3 AND resolved_at IS NULL AND NOT (pid = ANY($4::int[]))`,
          [ownerUid, kind, period, [...keep[kind]]])
      }
    }
    await dbr(`INSERT INTO stock_notif_calc (owner_uid, computed_at) VALUES ($1, NOW())
               ON CONFLICT (owner_uid) DO UPDATE SET computed_at=NOW()`, [ownerUid])
  } catch (e) { console.error('refreshStockNotifications failed', e.message) }
}

// Daily at the beginning of the work day: write off stock whose shelf life has run out
async function autoWasteForOwner(ownerUid, now = Date.now()) {
  const dayKey = Number(new Date(now).toISOString().slice(0, 10).replace(/-/g, ''))
  const prods = await dbq(
    `SELECT p.pid, p.name, p.expiry_hours, u.name AS unit FROM product p LEFT JOIN units u ON u.unid=p.unid
     WHERE p.deleted=false AND p.expiry_hours IS NOT NULL AND p.expiry_hours > 0
       AND p.pid IN (SELECT pid FROM product_stock WHERE owner_uid=$1)`, [ownerUid])
  for (const p of prods) {
    const rows = await dbq(`SELECT qty, created_at FROM product_stock WHERE owner_uid=$1 AND pid=$2`, [ownerUid, p.pid])
    const expired = stockLots(rows).filter(l => l.at + Number(p.expiry_hours) * 3600000 <= now).reduce((s, l) => s + l.qty, 0)
    if (expired <= 1e-6) continue
    await dbr(
      `INSERT INTO product_stock (pid, owner_uid, qty, source, source_id, created_at) VALUES ($1,$2,$3,'expiry',$4,NOW())
       ON CONFLICT (pid, owner_uid, source, source_id) DO NOTHING`, [p.pid, ownerUid, -expired, dayKey])
    const sups = await dbq(`SELECT DISTINCT s.name FROM product_supplier ps JOIN supplier s ON s.sid=ps.sid WHERE s.owner_uid=$1 AND ps.pid=$2 ORDER BY s.name`, [ownerUid, p.pid])
    const text = `🗑️ ${fmtQ(expired)} ${p.unit || ''} ${p.name} shall be wasted today due to expiration of shelf life. The stock levels have been adjusted automatically.` +
      (sups.length ? ` Restock, if required, from ${joinNames(sups.map(s => s.name))}.` : '')
    await upsertNotification(ownerUid, 'auto_wastage', p.pid, `auto:${dayKey}`, text.replace(/\s{2,}/g, ' '), { qty: expired })
  }
}

async function runDailyStockJob(now = Date.now()) {
  const owners = await dbq(`SELECT uid, schedule FROM "user" WHERE is_manufacturer=true AND deleted_at IS NULL`)
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
  for (const o of owners) {
    try {
      const sch = typeof o.schedule === 'string' ? JSON.parse(o.schedule) : (o.schedule || {})
      const tz = sch.timezone || 'UTC'
      let local
      try {
        const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' })
          .formatToParts(new Date(now)).map(p => [p.type, p.value]))
        local = { date: `${parts.year}-${parts.month}-${parts.day}`, mins: (Number(parts.hour) % 24) * 60 + Number(parts.minute), dow: parts.weekday.slice(0, 3).toLowerCase() }
      } catch { local = { date: new Date(now).toISOString().slice(0, 10), mins: new Date(now).getUTCHours() * 60, dow: DAYS[new Date(now).getUTCDay()] } }
      const periods = sch.schedule?.[local.dow]?.periods || []
      const from = periods.map(p => p.from).filter(Boolean).sort()[0]
      const startMins = from ? Number(from.split(':')[0]) * 60 + Number(from.split(':')[1] || 0) : 0
      if (local.mins < startMins) continue
      const claimed = await dbq(`INSERT INTO stock_autowaste_day (owner_uid, day) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING owner_uid`, [o.uid, local.date])
      if (!claimed.length) continue
      await autoWasteForOwner(o.uid, now)
      await refreshStockNotifications(o.uid)
    } catch (e) { console.error('daily stock job failed for', o.uid, e.message) }
  }
}

// Fire-and-forget safe wrapper for the triggering events
const notifyStockChange = ownerUid => refreshStockNotifications(ownerUid)
async function orderSellerUid(oid) {
  const [r] = await dbq(`SELECT COALESCE(m.owner_uid, o.owner_uid) AS uid FROM "order" o LEFT JOIN menu m ON m.mid=o.mid WHERE o.oid=$1`, [oid])
  return r?.uid || null
}


// ─── RESTAURANT DELETION (soft delete, purged after a grace period) ─────────────
const RESTAURANT_GRACE_DAYS = 7

// If the restaurant this user works for is marked as deleted: { restaurant_name, days_left, can_restore, owner_uid }
async function deletedRestaurantOf(u) {
  const ownerUid = u.is_manufacturer ? u.uid : u.employer_uid
  if (!ownerUid) return null
  const [o] = await dbq('SELECT business_name, deleted_at FROM "user" WHERE uid=$1', [ownerUid])
  if (!o?.deleted_at) return null
  const daysLeft = Math.max(1, Math.ceil((new Date(o.deleted_at).getTime() + RESTAURANT_GRACE_DAYS * 86400000 - Date.now()) / 86400000))
  return { restaurant_name: o.business_name || 'The restaurant', days_left: daysLeft, owner_uid: ownerUid, can_restore: await isRosterAdmin(u.uid, ownerUid) }
}

// Deletes rows of `table` where `col` is in `vals`, first dealing with everything that points at them:
// nullable references are cleared, mandatory ones are deleted (recursively). Runs inside the caller's transaction.
async function deleteCascade(client, table, col, vals, seen = new Set()) {
  if (!vals.length) return
  const key = `${table}.${col}:${vals.join(',')}`
  if (seen.has(key)) return
  seen.add(key)
  const fks = (await client.query(
    `SELECT c.conrelid::regclass::text AS child, ca.attname AS child_col, pa.attname AS parent_col, NOT ca.attnotnull AS nullable
     FROM pg_constraint c
     JOIN pg_attribute ca ON ca.attrelid=c.conrelid AND ca.attnum=c.conkey[1]
     JOIN pg_attribute pa ON pa.attrelid=c.confrelid AND pa.attnum=c.confkey[1]
     WHERE c.contype='f' AND c.confrelid=$1::regclass AND array_length(c.conkey,1)=1`, [`"${table}"`])).rows
  for (const fk of fks) {
    const parentVals = (await client.query(`SELECT "${fk.parent_col}" AS v FROM "${table}" WHERE "${col}" = ANY($1)`, [vals])).rows.map(r => r.v)
    if (!parentVals.length) continue
    const childTable = fk.child.replace(/^"|"$/g, '')
    if (fk.nullable) await client.query(`UPDATE "${childTable}" SET "${fk.child_col}"=NULL WHERE "${fk.child_col}" = ANY($1)`, [parentVals])
    else await deleteCascade(client, childTable, fk.child_col, parentVals, seen)
  }
  await client.query(`DELETE FROM "${table}" WHERE "${col}" = ANY($1)`, [vals])
}

// Permanently removes restaurants deleted more than RESTAURANT_GRACE_DAYS ago, with all their data and staff
async function purgeDeletedRestaurants() {
  const due = await dbq(`SELECT uid FROM "user" WHERE deleted_at IS NOT NULL AND deleted_at < NOW() - ($1 || ' days')::interval`, [String(RESTAURANT_GRACE_DAYS)])
  for (const { uid } of due) {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      const ownedTables = (await client.query(
        `SELECT DISTINCT table_name FROM information_schema.columns
         WHERE table_schema='public' AND column_name='owner_uid' AND table_name <> 'user'
           AND table_name IN (SELECT table_name FROM information_schema.tables WHERE table_type='BASE TABLE')`)).rows.map(r => r.table_name)
      for (const t of ownedTables) await deleteCascade(client, t, 'owner_uid', [uid])
      const staff = (await client.query('SELECT uid FROM "user" WHERE employer_uid=$1', [uid])).rows.map(r => r.uid)
      await deleteCascade(client, 'user', 'uid', staff)
      await deleteCascade(client, 'user', 'uid', [uid])
      await client.query('COMMIT')
      console.log(`🗑️ Purged deleted restaurant uid=${uid} (${staff.length} staff)`)
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      console.error(`Purge of restaurant uid=${uid} failed:`, e.message)
    } finally { client.release() }
  }
}

// ─── ROUTER ───────────────────────────────────────────────────────────────────
const TRANSITIONS = { New:'Accepted', Accepted:'Preparing', Preparing:'Done', Done:'Dispatched', Dispatched:'Delivered' }

async function route(method, segments, body, headers, event) {
  const user = await enrichUser(getUser(headers))
  const [r0, r1, r2] = segments
  // A restaurant marked as deleted is closed to everybody until an administrator restores it
  if (user?.rest_deleted_at && r0 !== 'auth') return [403, { error: 'restaurant_deleted' }]

  // ── STOCK NOTIFICATIONS ─────────────────────────────────────────────────────
  if (r0 === 'notifications') {
    if (!user) return [401, { error: 'Unauthorized' }]
    const ownerUid = await notifOwnerUid(user)
    if (r1 === 'period' && method === 'PATCH') {
      const period = PERIOD_DAYS[body?.period] ? body.period : 'day'
      await dbr('UPDATE "user" SET notif_period=$1 WHERE uid=$2', [period, user.uid])
      return [200, { period }]
    }
    if (r1 === 'stock') {
      const [me] = await dbq('SELECT notif_period FROM "user" WHERE uid=$1', [user.uid])
      const period = me?.notif_period || 'day'
      if (!ownerUid) return [200, { period, items: [] }]
      if (!r2 && method === 'GET') {
        const [calc] = await dbq('SELECT computed_at FROM stock_notif_calc WHERE owner_uid=$1', [ownerUid])
        if (!calc || Date.now() - new Date(calc.computed_at).getTime() > 15 * 60000) await refreshStockNotifications(ownerUid)
        else await refreshUnlistedNotification(ownerUid)
        await refreshDeliveriesNotification(ownerUid)
        await refreshUnfulfilledNotification(ownerUid)
        const rows = await dbq(
          `SELECT n.nid, n.kind, n.pid, n.text, n.created_at, s.seen_at
           FROM stock_notification n
           LEFT JOIN stock_notification_state s ON s.nid=n.nid AND s.uid=$2
           WHERE n.owner_uid=$1 AND s.dismissed_at IS NULL
             AND ((n.kind IN ('shortage','wastage','equip_util') AND n.period=$3 AND n.resolved_at IS NULL)
               OR (n.kind IN ('deliveries','unfulfilled') AND n.resolved_at IS NULL)
               OR (n.kind='auto_wastage' AND n.created_at >= NOW() - INTERVAL '3 days')
               OR (n.kind IN ('unlisted','market') AND n.resolved_at IS NULL))
           ORDER BY n.created_at DESC`, [ownerUid, user.uid, period])
        return [200, { period, items: rows }]
      }
      if (r2 === 'seen' && method === 'POST') {
        const ids = (Array.isArray(body?.nids) ? body.nids : []).map(Number).filter(Number.isFinite)
        for (const nid of ids)
          await dbr(`INSERT INTO stock_notification_state (nid, uid, seen_at) VALUES ($1,$2,NOW())
                     ON CONFLICT (nid, uid) DO UPDATE SET seen_at=COALESCE(stock_notification_state.seen_at, NOW())`, [nid, user.uid])
        return [200, { ok: true }]
      }
      if (r2 === 'dismiss' && method === 'POST') {
        const ids = (Array.isArray(body?.nids) ? body.nids : []).map(Number).filter(Number.isFinite)
        for (const nid of ids)
          await dbr(`INSERT INTO stock_notification_state (nid, uid, seen_at, dismissed_at) VALUES ($1,$2,NOW(),NOW())
                     ON CONFLICT (nid, uid) DO UPDATE SET dismissed_at=NOW()`, [nid, user.uid])
        return [200, { ok: true }]
      }
    }
  }

  // Called at :05 and :35 by market-scheduled.js (same token as the stock job)
  if (r0 === 'cron' && r1 === 'market-daily' && method === 'POST') {
    const { createHash } = await import('crypto')
    const want = createHash('sha256').update(String(process.env.NETLIFY_DATABASE_URL || process.env.DATABASE_URL || '')).digest('hex')
    if (!headers['x-cron-token'] || headers['x-cron-token'] !== want) return [401, { error: 'Unauthorized' }]
    await runMarketDailyJob()
    return [200, { ok: true }]
  }

  // Called hourly by stock-scheduled.js (token = hash of the database URL, known only to the functions)
  if (r0 === 'cron' && r1 === 'stock-daily' && method === 'POST') {
    const { createHash } = await import('crypto')
    const want = createHash('sha256').update(String(process.env.NETLIFY_DATABASE_URL || process.env.DATABASE_URL || '')).digest('hex')
    if (!headers['x-cron-token'] || headers['x-cron-token'] !== want) return [401, { error: 'Unauthorized' }]
    await runDailyStockJob()
    await purgeDeletedRestaurants().catch(e => console.error('purge failed', e.message))
    return [200, { ok: true }]
  }

  // ── PROFILE ──────────────────────────────────────────────────────────────────
  if (r0 === 'profile') {
    if (!user) return [401, { error: 'Unauthorized' }]

    if (method === 'GET') {
      const [row] = await dbq(
        `SELECT uid, first_name, last_name, email, phone,
                street_address, city, zip, business_name,
                logo_url, logo_cloudinary_id,
                lat, lng, address_display, notify_email,
                is_manufacturer, is_employee, employer_uid
         FROM "user" WHERE uid=$1`, [user.uid])
      // The restaurant this person administers (if any): its name is what has to be typed to delete it
      const restUid = user.is_manufacturer ? user.uid : user.employer_uid
      let restaurant = null
      if (restUid) {
        const [o] = await dbq('SELECT business_name FROM "user" WHERE uid=$1', [restUid])
        restaurant = { name: o?.business_name || '', can_delete: !!o?.business_name && await isRosterAdmin(user.uid, restUid) }
      }
      return [200, { ...(row || {}), restaurant }]
    }

    // POST /profile/delete-restaurant { name } — administrator only; marks the restaurant as deleted (purged after 7 days)
    if (r1 === 'delete-restaurant' && method === 'POST') {
      const restUid = user.is_manufacturer ? user.uid : user.employer_uid
      if (!restUid || !(await isRosterAdmin(user.uid, restUid))) return [403, { error: 'Only an administrator can delete the restaurant' }]
      const [o] = await dbq('SELECT business_name FROM "user" WHERE uid=$1', [restUid])
      if (!o?.business_name || String(body?.name || '').trim() !== o.business_name.trim())
        return [400, { error: 'The name does not match the name of the restaurant' }]
      await dbr('UPDATE "user" SET deleted_at=NOW() WHERE uid=$1', [restUid])
      return [200, { ok: true, days_left: RESTAURANT_GRACE_DAYS }]
    }

    // POST /profile/logo — upload logo image via Cloudinary
    if (r1 === 'logo' && method === 'POST') {
      const { data_uri } = body
      if (!data_uri) return [400, { error: 'data_uri required' }]
      const [existing] = await dbq('SELECT logo_cloudinary_id FROM "user" WHERE uid=$1', [user.uid])
      if (existing?.logo_cloudinary_id) await cloudinaryDelete(existing.logo_cloudinary_id).catch(()=>{})
      const publicId = `logos/user_${user.uid}`
      initCloudinary()
      const result = await cloudinary.uploader.upload(data_uri, {
        public_id: publicId, overwrite: true,
        transformation: [{ width: 480, height: 192, crop: 'limit', fetch_format: 'webp', quality: 'auto' }],
      })
      await dbr('UPDATE "user" SET logo_url=$1, logo_cloudinary_id=$2 WHERE uid=$3',
        [result.secure_url, publicId, user.uid])
      return [200, { logo_url: result.secure_url, logo_cloudinary_id: publicId }]
    }

    if (method === 'PATCH') {
      const { first_name, last_name, phone, street_address, city, zip,
              business_name, logo_url, logo_cloudinary_id,
              lat, lng, address_display } = body

      // Delete old Cloudinary image if replacing
      if (logo_cloudinary_id && user.logo_cloudinary_id && logo_cloudinary_id !== user.logo_cloudinary_id) {
        try {
          const timestamp = Math.floor(Date.now()/1000)
          const sigStr = `public_id=${user.logo_cloudinary_id}&timestamp=${timestamp}${process.env.CLOUDINARY_API_SECRET}`
          const { createHash } = await import('crypto')
          const signature = createHash('sha1').update(sigStr).digest('hex')
          await fetch(`https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/image/destroy`, {
            method:'POST', headers:{'Content-Type':'application/json'},
            body:JSON.stringify({ public_id:user.logo_cloudinary_id, signature, api_key:process.env.CLOUDINARY_API_KEY, timestamp })
          })
        } catch{}
      }

      await dbr(
        `UPDATE "user" SET
          first_name=$1, last_name=$2, phone=$3, street_address=$4, city=$5, zip=$6,
          business_name=$7, logo_url=$8, logo_cloudinary_id=$9, lat=$10, lng=$11, address_display=$12
         WHERE uid=$13`,
        [first_name||null, last_name||null, phone||null, street_address||null, city||null, zip||null,
         business_name||null, logo_url||null, logo_cloudinary_id||null,
         lat||null, lng||null, address_display||null, user.uid]
      )
      if (body.notify_email !== undefined)
        await dbr('UPDATE "user" SET notify_email=$1 WHERE uid=$2', [!!body.notify_email, user.uid])
      const [updated] = await dbq(
        `SELECT uid, first_name, last_name, email, phone, street_address, city, zip,
                business_name, logo_url, logo_cloudinary_id, lat, lng, address_display, notify_email
         FROM "user" WHERE uid=$1`, [user.uid])
      return [200, updated]
    }
  }

  // ── AUTH ──────────────────────────────────────────────────────────────────
  if (r0 === 'auth') {
    if (r1 === 'login' && method === 'POST') {
      const { email, password } = body
      const [u] = await dbq('SELECT * FROM "user" WHERE email = $1', [email?.toLowerCase()])
      if (!u || !(await bcrypt.compare(password, u.password_hash)))
        return [401, { error: 'Invalid email or password' }]
      // Check email verification
      if (!u.email_verified) {
        // Check if a verify token is still valid (i.e. sent within the last hour)
        const [recent] = await dbq(
          `SELECT tid FROM auth_token WHERE uid=$1 AND purpose='verify' AND used=false
           AND expires_at > NOW() ORDER BY expires_at DESC LIMIT 1`, [u.uid])
        if (recent) {
          return [403, { error: 'unverified_recent', message: 'Please verify your email. A message has been sent earlier for you to confirm registration.' }]
        }
        return [403, { error: 'unverified_expired', message: 'Your verification link has expired. Please register again.' }]
      }
      const gone = await deletedRestaurantOf(u)
      if (gone) return [403, { error: 'restaurant_deleted', ...gone }]
      return [200, { token: signToken({ uid:u.uid, email:u.email, is_manufacturer:u.is_manufacturer }), user: safe(u) }]
    }
    // POST /auth/restore { email, password } — an administrator brings a deleted restaurant back
    if (r1 === 'restore' && method === 'POST') {
      const { email, password } = body
      const [u] = await dbq('SELECT * FROM "user" WHERE email = $1', [email?.toLowerCase()])
      if (!u || !(await bcrypt.compare(password || '', u.password_hash)))
        return [401, { error: 'Invalid email or password' }]
      const gone = await deletedRestaurantOf(u)
      if (!gone) return [400, { error: 'This restaurant is not deleted' }]
      if (!gone.can_restore) return [403, { error: 'Only an administrator can restore the restaurant' }]
      await dbr('UPDATE "user" SET deleted_at=NULL WHERE uid=$1', [gone.owner_uid])
      return [200, { token: signToken({ uid:u.uid, email:u.email, is_manufacturer:u.is_manufacturer }), user: safe(u) }]
    }
    if (r1 === 'register' && method === 'POST') {
      const { first_name, last_name, email, phone, street_address, city, zip,
              password, is_manufacturer, business_name } = body
      if (!first_name || !last_name || !email || !password) return [400, { error: 'Missing required fields' }]
      if (password.trim().length < 6) return [400, { error: 'Password must be at least 6 characters' }]
      const [ex] = await dbq('SELECT uid, email_verified FROM "user" WHERE email = $1', [email.toLowerCase()])
      if (ex) {
        if (ex.email_verified) return [409, { error: 'A username with this email already exists. Please, login.' }]
        // Unverified — check if a recent token is still valid (not yet expired)
        const [recent] = await dbq(
          `SELECT tid FROM auth_token WHERE uid=$1 AND purpose='verify' AND used=false
           AND expires_at > NOW()`, [ex.uid])
        if (recent) return [409, { error: 'A verification email was recently sent to this address. Please check your inbox.' }]
        // Token expired — delete old user and allow re-registration
        await dbr('DELETE FROM auth_token WHERE uid=$1', [ex.uid])
        await dbr('DELETE FROM "user" WHERE uid=$1', [ex.uid])
      }
      const hash = await bcrypt.hash(password.trim(), 10)
      await dbr(
        `INSERT INTO "user" (first_name,last_name,email,phone,street_address,city,zip,password_hash,is_manufacturer,business_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [first_name, last_name, email.toLowerCase(), phone||null, street_address||null, city||null, zip||null,
         hash, !!is_manufacturer, is_manufacturer?(business_name||null):null])
      const [u] = await dbq('SELECT * FROM "user" WHERE email = $1', [email.toLowerCase()])
      const token = randomBytes(32).toString('hex')
      await dbr(`INSERT INTO auth_token (uid,token,purpose,expires_at) VALUES ($1,$2,'verify',$3)`,
        [u.uid, token, new Date(Date.now() + 3_600_000)])
      await sendMail(
        u.email,
        'Welcome to Pun&Cotta – confirm your email',
        `Hi ${u.first_name},\n\nPlease confirm your email:\n${APP_URL}#verify/${token}\n\nThis link expires in 1 hour.\n\nPun&Cotta`,
        mailHtml(
          'Welcome to Pun&Cotta 🎉',
          `Hi ${u.first_name}, thanks for signing up! Please confirm your email address to get started.`,
          `${APP_URL}#verify/${token}`,
          'Confirm my email'
        )
      )
      return [201, { message: 'Please check your email to find a welcome message.' }]
    }
    if (r1 === 'forgot' && method === 'POST') {
      const [u] = await dbq('SELECT * FROM "user" WHERE email = $1', [body.email?.toLowerCase()])
      if (u) {
        const token = randomBytes(32).toString('hex')
        await dbr(`INSERT INTO auth_token (uid,token,purpose,expires_at) VALUES ($1,$2,'reset',$3)`,
          [u.uid, token, new Date(Date.now() + 3_600_000)])
        await sendMail(
          u.email,
          'Pun&Cotta – reset your password',
          `Hi ${u.first_name},\n\nReset your password:\n${APP_URL}#reset/${token}\n\nThis link expires in 1 hour.\n\nPun&Cotta`,
          mailHtml(
            'Reset your password',
            `Hi ${u.first_name}, we received a request to reset your Pun&amp;Cotta password. Click the button below — the link is valid for 1 hour.`,
            `${APP_URL}#reset/${token}`,
            'Reset my password'
          )
        )
      }
      return [200, { message: 'If that email exists, a reset link has been sent.' }]
    }
    if (r1 === 'reset' && method === 'POST') {
      const { token, password } = body
      if (!password || password.trim().length < 6) return [400, { error: 'Password must be at least 6 characters' }]
      const [row] = await dbq(
        `SELECT * FROM auth_token WHERE token=$1 AND purpose='reset' AND used=false AND expires_at>now()`, [token])
      if (!row) return [400, { error: 'Invalid or expired link' }]
      await dbr('UPDATE "user" SET password_hash=$1, email_verified=true WHERE uid=$2', [await bcrypt.hash(password.trim(), 10), row.uid])
      await dbr('UPDATE auth_token SET used=true WHERE tid=$1', [row.tid])
      return [200, { message: 'Password updated. You can now log in.' }]
    }
    if (r1 === 'verify' && method === 'POST') {
      const [row] = await dbq(
        `SELECT * FROM auth_token WHERE token=$1 AND purpose='verify' AND used=false AND expires_at>now()`, [body.token])
      if (!row) return [400, { error: 'Invalid or expired link' }]
      await dbr('UPDATE "user" SET email_verified=true WHERE uid=$1', [row.uid])
      await dbr('UPDATE auth_token SET used=true WHERE tid=$1', [row.tid])
      const [u] = await dbq('SELECT * FROM "user" WHERE uid=$1', [row.uid])
      return [200, { token: signToken({ uid:u.uid, email:u.email, is_manufacturer:u.is_manufacturer }), user: safe(u) }]
    }
    if (r1 === 'me' && method === 'GET') {
      if (!user) return [401, { error: 'Unauthorized' }]
      const [u] = await dbq('SELECT * FROM "user" WHERE uid=$1', [user.uid])
      return u ? [200, safe(u)] : [404, { error: 'Not found' }]
    }
  }

  // ── IMAGES ────────────────────────────────────────────────────────────────
  if (r0 === 'images') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]

    if (r1 === 'upload' && method === 'POST') {
      const fields = parseMultipart(event)
      if (!fields?.image) return [400, { error: 'No image provided' }]
      const rid = fields.rid || `tmp_${Date.now()}`
      const publicId = `puncotta/recipes/r_${rid}`
      if (fields.rid) {
        await assertOwnRids(user.uid, [fields.rid])
        const [ex] = await dbq('SELECT cloudinary_id FROM recipe WHERE rid=$1', [fields.rid])
        if (ex?.cloudinary_id && ex.cloudinary_id !== publicId) await releaseRecipeImage(ex.cloudinary_id, fields.rid)
      }
      const { url, thumb_url } = await cloudinaryUpload(fields.image, publicId)
      return [200, { url, thumb_url, cloudinary_id: publicId }]
    }

    if (r1 === 'remove' && r2 && method === 'DELETE') {
      await assertOwnRids(user.uid, [r2])
      const [row] = await dbq('SELECT cloudinary_id FROM recipe WHERE rid=$1', [r2])
      await releaseRecipeImage(row?.cloudinary_id, r2)
      await dbr('UPDATE recipe SET image_url=null,image_thumb_url=null,cloudinary_id=null WHERE rid=$1', [r2])
      return [200, { removed: true }]
    }
  }

  // ── PACKAGES (packaging stock: product rows flagged is_package) ───────────────
  if (r0 === 'packages') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    const listSql = `
      SELECT p.pid, p.name, p.sku,
             COALESCE((SELECT json_agg(json_build_object('rid', pi.rid, 'name', r.name, 'unit', un.name, 'max_cap', pi.max_cap) ORDER BY r.name)
                       FROM package_item pi JOIN recipe r ON r.rid=pi.rid AND r.deleted=false
                       LEFT JOIN units un ON un.unid=r.unid WHERE pi.pid=p.pid), '[]') AS items
      FROM product p WHERE p.is_package=true AND p.deleted=false AND p.owner_uid=$1`
    const saveItems = async (pid, items) => {
      await assertOwnRids(user.uid, (Array.isArray(items) ? items : []).map(it => it.rid))
      await dbr('DELETE FROM package_item WHERE pid=$1', [pid])
      const seen = new Set()
      for (const it of (Array.isArray(items) ? items : [])) {
        const rid = Number(it.rid), cap = Number(it.max_cap)
        if (!rid || seen.has(rid)) continue
        seen.add(rid)
        await dbr('INSERT INTO package_item (pid,rid,max_cap) VALUES ($1,$2,$3)', [pid, rid, cap > 0 ? cap : 1])
      }
    }
    // GET /packages/forecast — daily write-offs of the last 14 days (series) and the projected balance
    // after 7 days: stock + submitted deliveries − average daily use × 7.
    if (r1 === 'forecast' && method === 'GET') {
      const rows = await dbq(
        `SELECT p.pid,
                COALESCE((SELECT SUM(qty) FROM product_stock ps WHERE ps.pid=p.pid AND ps.owner_uid=$1),0) AS stock,
                COALESCE((SELECT SUM(soi.qty_ordered) FROM supplier_order_item soi JOIN supplier_order so ON so.soid=soi.soid
                          WHERE soi.pid=p.pid AND so.owner_uid=$1 AND so.status='Submitted'),0) AS incoming,
                COALESCE((SELECT json_agg(x.q ORDER BY x.d) FROM (
                            SELECT g.d, COALESCE(-SUM(ps.qty) FILTER (WHERE ps.source IN ('pack','packcount')),0) AS q
                            FROM generate_series((NOW() - INTERVAL '13 days')::date, NOW()::date, '1 day') g(d)
                            LEFT JOIN product_stock ps ON ps.pid=p.pid AND ps.owner_uid=$1 AND ps.created_at::date = g.d::date
                            GROUP BY g.d) x), '[]') AS series
         FROM product p WHERE p.is_package=true AND p.deleted=false AND p.owner_uid=$1`, [user.uid])
      const map = {}
      for (const r of rows) {
        const series = (r.series || []).map(Number)
        const avg = series.reduce((a, b) => a + b, 0) / (series.length || 1)
        map[r.pid] = { series, tg: Number(r.stock) + Number(r.incoming) - avg * 7 }
      }
      return [200, map]
    }
    if (!r1 && method === 'GET') return [200, await dbq(listSql + ' ORDER BY p.name', [user.uid])]
    if (!r1 && method === 'POST') {
      const { name, sku, items } = body
      if (!name?.trim()) return [400, { error: 'Name required' }]
      await assertOwnRids(user.uid, (Array.isArray(items) ? items : []).map(it => it.rid))
      const r = await dbr('INSERT INTO product (name,sku,is_package,owner_uid) VALUES ($1,$2,true,$3) RETURNING pid',
        [name.trim(), sku?.trim() || null, user.uid])
      await saveItems(r.rows[0].pid, items)
      const [row] = await dbq(listSql + ' AND p.pid=$2', [user.uid, r.rows[0].pid])
      return [201, row]
    }
    if (!r1 && method === 'DELETE') {
      const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter(Boolean) : []
      if (!ids.length) return [400, { error: 'ids required' }]
      await dbr('UPDATE product SET deleted=true WHERE pid=ANY($1::int[]) AND is_package=true AND owner_uid=$2', [ids, user.uid])
      return [200, { deleted: ids }]
    }
    if (r1 && method === 'PATCH') {
      const [own] = await dbq('SELECT pid FROM product WHERE pid=$1 AND is_package=true AND owner_uid=$2', [r1, user.uid])
      if (!own) return [404, { error: 'Not found' }]
      const { name, sku, items } = body
      if (name !== undefined && !name?.trim()) return [400, { error: 'Name required' }]
      if (Array.isArray(items)) await assertOwnRids(user.uid, items.map(it => it.rid))
      if (name !== undefined) await dbr('UPDATE product SET name=$1 WHERE pid=$2', [name.trim(), r1])
      if (sku !== undefined) await dbr('UPDATE product SET sku=$1 WHERE pid=$2', [sku?.trim() || null, r1])
      if (items !== undefined) await saveItems(r1, items)
      const [row] = await dbq(listSql + ' AND p.pid=$2', [user.uid, r1])
      return [200, row]
    }
  }

  // ── PRODUCTS ──────────────────────────────────────────────────────────────
  if (r0 === 'products') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (r1 === 'lookups' && method === 'GET') {
      const [units, categories] = await Promise.all([
        dbq('SELECT * FROM units ORDER BY name'),
        dbq('SELECT * FROM product_category ORDER BY name'),
      ])
      return [200, { units, categories }]
    }
    if (!r1 || r1 === '') {
      if (method === 'GET') return [200, await dbq(`
        SELECT p.pid, p.name, p.sku, p.expiry_hours, u.name AS units, u.unid, c.name AS category, c.caid
        FROM product p
        LEFT JOIN units u ON u.unid=p.unid
        LEFT JOIN product_category c ON c.caid=p.caid
        WHERE p.deleted=false AND p.is_package=false AND p.owner_uid=$1 ORDER BY p.name`, [user.uid])]
      if (method === 'POST') {
        const { name, sku, unid, caid } = body
        if (!name?.trim()) return [400, { error: 'Name required' }]
        const r = await dbr('INSERT INTO product (name,sku,unid,caid,owner_uid) VALUES ($1,$2,$3,$4,$5) RETURNING pid',
          [name.trim(), sku?.trim()||null, unid||null, caid||null, user.uid])
        const [row] = await dbq(`
          SELECT p.pid, p.name, p.sku, p.expiry_hours, u.name AS units, u.unid, c.name AS category, c.caid
          FROM product p LEFT JOIN units u ON u.unid=p.unid
          LEFT JOIN product_category c ON c.caid=p.caid WHERE p.pid=$1`, [r.rows[0].pid])
        return [201, row]
      }
      if (method === 'DELETE') {
        const { ids, cascade_recipes } = body
        if (!Array.isArray(ids) || !ids.length) return [400, { error: 'ids required' }]
        await assertOwnPids(user.uid, ids)
        if (cascade_recipes) {
          const affected = await dbq(
            `SELECT DISTINCT rp.rid FROM recipe_product rp JOIN recipe r ON r.rid=rp.rid AND r.owner_uid=$2
             WHERE rp.pid=ANY($1::int[])`, [ids, user.uid])
          if (affected.length) {
            const rids = affected.map(r=>r.rid)
            for (const rid of rids) {
              const [rec] = await dbq('SELECT cloudinary_id FROM recipe WHERE rid=$1', [rid])
              await releaseRecipeImage(rec?.cloudinary_id, rid)
            }
            await dbr('DELETE FROM menu_recipe WHERE rid=ANY($1::int[])', [rids])
            await dbr('UPDATE recipe SET deleted=true WHERE rid=ANY($1::int[])', [rids])
          }
        }
        await dbr('UPDATE product SET deleted=true WHERE pid=ANY($1::int[])', [ids])
        return [200, { deleted: ids }]
      }
    }
    // PATCH /products/:pid — edit name/sku/units/category
    if (r1 && r1 !== 'lookups' && r1 !== 'usage' && method === 'PATCH') {
      const { name, sku, unid, caid } = body
      if (name !== undefined && !name?.trim()) return [400, { error: 'Name required' }]
      await assertOwnPids(user.uid, [r1])
      if (name  !== undefined) await dbr('UPDATE product SET name=$1 WHERE pid=$2',  [name.trim(), r1])
      if (sku   !== undefined) await dbr('UPDATE product SET sku=$1 WHERE pid=$2',   [sku?.trim()||null, r1])
      if (unid  !== undefined) await dbr('UPDATE product SET unid=$1 WHERE pid=$2',  [unid||null, r1])
      if (caid  !== undefined) await dbr('UPDATE product SET caid=$1 WHERE pid=$2',  [caid||null, r1])
      const [row] = await dbq(`
        SELECT p.pid, p.name, p.sku, p.expiry_hours, u.name AS units, u.unid, c.name AS category, c.caid
        FROM product p LEFT JOIN units u ON u.unid=p.unid
        LEFT JOIN product_category c ON c.caid=p.caid WHERE p.pid=$1`, [r1])
      return [200, row]
    }
    // GET /products/usage?ids=1,2,3  — returns recipes that use these products
    if (r1 === 'usage' && method === 'GET') {
      const own = await ownedPids(user.uid, (segments[2]||'').split(','))
      const ids = [...own]
      if (!ids.length) return [200, {}]
      const rows = await dbq(`
        SELECT rp.pid, r.rid, r.name AS recipe_name
        FROM recipe_product rp
        JOIN recipe r ON r.rid=rp.rid
        WHERE rp.pid=ANY($1::int[]) AND r.deleted=false
        ORDER BY r.name`, [ids])
      // Group by pid
      const map = {}
      for (const row of rows) {
        if (!map[row.pid]) map[row.pid] = []
        if (!map[row.pid].find(x=>x.rid===row.rid))
          map[row.pid].push({ rid:row.rid, name:row.recipe_name })
      }
      return [200, map]
    }
  }

  // ── RECIPES ───────────────────────────────────────────────────────────────
  // Helper: replace all recipe_product rows for a recipe
  async function saveContents(rid, contents) {
    await assertOwnPids(user.uid, (contents||[]).map(c => c.pid))
    await dbr('DELETE FROM recipe_product WHERE rid=$1', [rid])
    for (const c of (contents||[])) {
      if (!c.pid) continue
      await dbr(
        `INSERT INTO recipe_product (rid,pid,qty) VALUES ($1,$2,$3)
         ON CONFLICT (rid,pid) DO UPDATE SET qty=$3`,
        [rid, c.pid, parseFloat(c.qty)||1]
      )
    }
  }

  if (r0 === 'recipes') {
    if (r1 === 'available' && method === 'GET') {
      if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      return [200, await dbq(RECIPE_SEL + ' WHERE r.deleted=false AND r.available=true AND r.owner_uid=$1 ORDER BY r.name', [user.uid])]
    }
    if (r1 === 'lookups' && method === 'GET') {
      if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      const [units, categories, market_categories] = await Promise.all([
        dbq('SELECT * FROM units ORDER BY name'),
        dbq('SELECT * FROM recipe_category ORDER BY name'),
        marketCategoryTree(),
      ])
      return [200, { units, categories, market_categories }]
    }
    // POST /recipes/usage — which processes use these items
    if (r1 === 'usage' && method === 'POST') {
      if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      const ids = [...await ownedRids(user.uid, Array.isArray(body?.ids) ? body.ids : [])]
      const rows = ids.length ? await dbq(
        `SELECT x.rid, x.procid, p.name AS process_name FROM (
           SELECT pi.rid, pi.procid FROM process_item pi WHERE pi.rid = ANY($1::int[])
           UNION
           SELECT r.rid, r.procid FROM recipe r WHERE r.rid = ANY($1::int[]) AND r.procid IS NOT NULL
         ) x JOIN process p ON p.procid = x.procid ORDER BY p.name`, [ids]) : []
      const menus = ids.length ? await dbq(
        `SELECT mr.rid, m.mid, m.name AS menu_name FROM menu_recipe mr
         JOIN menu m ON m.mid = mr.mid AND m.deleted = false
         WHERE mr.rid = ANY($1::int[]) ORDER BY m.name`, [ids]) : []
      return [200, [...rows, ...menus]]
    }
    // PUT /recipes/:rid — full update
    if (r1 && method === 'PUT') {
      if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      const { name, description, unid, caid, price, currency, available,
              deliverable, image_url, image_thumb_url, cloudinary_id,
              allow_submultiples, moq, procid, expiry_hours, contents } = body
      if (!name?.trim()) return [400, { error: 'Name required' }]
      await assertOwnRids(user.uid, [r1])
      if (Array.isArray(contents)) await assertOwnPids(user.uid, contents.map(c => c.pid))
      await dbr(`UPDATE recipe SET name=$1,description=$2,unid=$3,caid=$4,price=$5,currency=$6,
                 available=$7,deliverable=$8,image_url=$9,image_thumb_url=$10,cloudinary_id=$11,
                 allow_submultiples=$12,moq=$13,procid=$14,expiry_hours=$16 WHERE rid=$15`,
        [name.trim(), description||null, unid||null, caid||null,
         Number(price)||0, currency||'AMD', available!==false, deliverable!==false,
         image_url||null, image_thumb_url||null, cloudinary_id||null,
         !!allow_submultiples, moq?Number(moq):null, procid||null, r1,
         expiry_hours!==''&&expiry_hours!=null&&Number(expiry_hours)>0?Number(expiry_hours):null])
      if (Array.isArray(contents)) await saveContents(r1, contents)
      if (Array.isArray(body.market_category_ids)) { await saveMarketCategories(r1, body.market_category_ids); await resolveMarketNotificationIfDone(user.uid) }
      const rows = await dbq(RECIPE_SEL + ' WHERE r.rid=$1', [r1])
      return [200, (await attachContents(rows))[0]]
    }
    // PATCH /recipes/:rid — partial update
    if (r1 && method === 'PATCH') {
      if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      await assertOwnRids(user.uid, [r1])
      if (body.available !== undefined)
        await dbr('UPDATE recipe SET available=$1 WHERE rid=$2', [!!body.available, r1])
      if (body.deliverable !== undefined)
        await dbr('UPDATE recipe SET deliverable=$1 WHERE rid=$2', [!!body.deliverable, r1])
      const [row] = await dbq(RECIPE_SEL + ' WHERE r.rid=$1', [r1])
      return [200, row]
    }
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (method === 'GET') {
      const rows = await dbq(RECIPE_SEL + ' WHERE r.deleted=false AND r.owner_uid=$1 ORDER BY r.name', [user.uid])
      return [200, await attachContents(rows)]
    }
    if (method === 'POST') {
      const { name, description, unid, caid, price, currency, available,
              deliverable, image_url, image_thumb_url, cloudinary_id,
              allow_submultiples, moq, procid, expiry_hours, contents } = body
      if (!name?.trim()) return [400, { error: 'Name required' }]
      if (Array.isArray(contents)) await assertOwnPids(user.uid, contents.map(c => c.pid))
      const res = await dbr(
        `INSERT INTO recipe (name,description,unid,caid,price,currency,available,deliverable,
                             image_url,image_thumb_url,cloudinary_id,allow_submultiples,moq,procid,expiry_hours,owner_uid)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING rid`,
        [name.trim(), description||null, unid||null, caid||null,
         Number(price)||0, currency||'AMD', available!==false, deliverable!==false,
         image_url||null, image_thumb_url||null, cloudinary_id||null,
         !!allow_submultiples, moq?Number(moq):null, procid||null,
         expiry_hours!==''&&expiry_hours!=null&&Number(expiry_hours)>0?Number(expiry_hours):null, user.uid])
      const rid = res.rows[0].rid
      if (Array.isArray(contents)) await saveContents(rid, contents)
      if (Array.isArray(body.market_category_ids)) await saveMarketCategories(rid, body.market_category_ids)
      const rows = await dbq(RECIPE_SEL + ' WHERE r.rid=$1', [rid])
      return [201, (await attachContents(rows))[0]]
    }
    if (method === 'DELETE') {
      const { ids } = body
      if (!Array.isArray(ids) || !ids.length) return [400, { error: 'ids required' }]
      await assertOwnRids(user.uid, ids)
      for (const rid of ids) {
        const [r] = await dbq('SELECT cloudinary_id FROM recipe WHERE rid=$1', [rid])
        await releaseRecipeImage(r?.cloudinary_id, rid)
        await dbr('DELETE FROM recipe_product WHERE rid=$1', [rid])
        await dbr('DELETE FROM process_item WHERE rid=$1', [rid])
        await dbr('DELETE FROM menu_recipe WHERE rid=$1', [rid])
        await dbr('UPDATE recipe SET procid=NULL WHERE rid=$1', [rid])
      }
      await dbr('UPDATE recipe SET deleted=true WHERE rid=ANY($1::int[])', [ids])
      return [200, { deleted: ids }]
    }
  }

  // ── SCHEDULE ──────────────────────────────────────────────────────────────
  if (r0 === 'schedule') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (method === 'GET') {
      const [row] = await dbq('SELECT schedule, lat, lng, address_display FROM "user" WHERE uid=$1', [user.uid])
      const stored = row?.schedule
      const location = { lat: row?.lat||null, lng: row?.lng||null, address_display: row?.address_display||null }
      if (stored && typeof stored === 'object' && stored.schedule) {
        return [200, { ...stored, ...location }]
      }
      return [200, {
        schedule: {
          monday:[{start:"09:00",end:"21:00"}], tuesday:[{start:"09:00",end:"21:00"}],
          wednesday:[{start:"09:00",end:"21:00"}], thursday:[{start:"09:00",end:"21:00"}],
          friday:[{start:"09:00",end:"21:00"}], saturday:[{start:"10:00",end:"18:00"}],
          sunday:[]
        },
        timezone: 'Asia/Yerevan',
        latest_order_before: '01:00',
        ...location
      }]
    }
    if (method === 'PUT') {
      const { schedule, timezone, latest_order_before, lat, lng, address_display } = body
      await dbr(
        'UPDATE "user" SET schedule=$1 WHERE uid=$2',
        [JSON.stringify({ schedule, timezone, latest_order_before }), user.uid]
      )
      if (lat !== undefined || lng !== undefined || address_display !== undefined) {
        await dbr(
          'UPDATE "user" SET lat=$1, lng=$2, address_display=$3 WHERE uid=$4',
          [lat||null, lng||null, address_display||null, user.uid]
        )
      }
      return [200, { schedule, timezone, latest_order_before, lat, lng, address_display }]
    }
  }

  // ── MENUS ─────────────────────────────────────────────────────────────────
  if (r0 === 'menus') {
    if (!user) return [401, { error: 'Unauthorized' }]
    if (r1 && r2 === 'recipes') {
      if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      if (method === 'POST') {
        await assertOwnRids(user.uid, body.recipe_ids||[])
        for (const rid of body.recipe_ids||[])
          await dbr('INSERT INTO menu_recipe (mid,rid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [r1, rid])
        return [200, await fetchMenu(r1)]
      }
      if (method === 'DELETE') {
        for (const rid of body.recipe_ids||[])
          await dbr('DELETE FROM menu_recipe WHERE mid=$1 AND rid=$2', [r1, rid])
        return [200, await fetchMenu(r1)]
      }
    }
    // POST /menus/:mid/duplicate
    if (r1 && r2 === 'duplicate' && method === 'POST') {
      if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      const src = await fetchMenu(r1)
      if (!src) return [404, { error: 'Menu not found' }]
      // Find next available copy name: "Name (1)", "Name (2)", ...
      const baseName = src.name.replace(/\s*\(\d+\)$/, '')
      const existing = await dbq(
        `SELECT name FROM menu WHERE owner_uid=$1 AND name LIKE $2`,
        [user.uid, `${baseName}%`]
      )
      let n = 1
      while (existing.find(r => r.name === `${baseName} (${n})`)) n++
      const newName = `${baseName} (${n})`
      const res = await dbr(
        'INSERT INTO menu (name,available,delivery_fee,owner_uid) VALUES ($1,false,$2,$3) RETURNING mid',
        [newName, src.delivery_fee, user.uid]
      )
      const newMid = res.rows[0].mid
      for (const r of src.recipes||[])
        await dbr('INSERT INTO menu_recipe (mid,rid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [newMid, r.rid])
      return [201, await fetchMenu(newMid)]
    }
    if (r1) {
      if (method === 'GET') { const m = await fetchMenu(r1); return m ? [200, m] : [404, { error: 'Not found' }] }
      if (method === 'PATCH') {
        if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
        const { name, available, delivery_fee, hours_from, hours_until, hours_days } = body
        if (name !== undefined) await dbr('UPDATE menu SET name=$1 WHERE mid=$2', [name.trim(), r1])
        if (available !== undefined) await dbr('UPDATE menu SET available=$1 WHERE mid=$2', [!!available, r1])
        if (delivery_fee !== undefined) await dbr('UPDATE menu SET delivery_fee=$1 WHERE mid=$2', [Number(delivery_fee), r1])
        if (hours_from !== undefined) await dbr('UPDATE menu SET hours_from=$1 WHERE mid=$2', [hours_from||null, r1])
        if (hours_until !== undefined) await dbr('UPDATE menu SET hours_until=$1 WHERE mid=$2', [hours_until||null, r1])
        if (hours_days !== undefined) await dbr('UPDATE menu SET hours_days=$1 WHERE mid=$2', [hours_days||[], r1])
        return [200, await fetchMenu(r1)]
      }
      if (method === 'DELETE') {
        if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
        const [m] = await dbq('SELECT mid FROM menu WHERE mid=$1 AND owner_uid=$2', [r1, user.uid])
        if (!m) return [404, { error: 'Menu not found' }]
        const [{ n }] = await dbq('SELECT COUNT(*)::int AS n FROM "order" WHERE mid=$1', [r1])
        await dbr('DELETE FROM menu_recipe WHERE mid=$1', [r1])
        if (n > 0) {
          // Orders reference this menu: archive it (hidden everywhere, history and reports intact)
          await dbr('UPDATE menu SET deleted=true, available=false WHERE mid=$1', [r1])
        } else {
          await dbr('DELETE FROM menu WHERE mid=$1', [r1])
        }
        return [200, { deleted: Number(r1), archived: n > 0 }]
      }
    }
    if (method === 'GET') {
      const rows = user.is_manufacturer
        ? await dbq('SELECT mid FROM menu WHERE owner_uid=$1 AND deleted=false ORDER BY mid', [user.uid])
        : await dbq('SELECT mid FROM menu WHERE available=true ORDER BY mid')
      return [200, await Promise.all(rows.map(r => fetchMenu(r.mid)))]
    }
    if (method === 'POST') {
      if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      const { name, available, delivery_fee, recipe_ids } = body
      if (!name?.trim()) return [400, { error: 'Name required' }]
      await assertOwnRids(user.uid, recipe_ids||[])
      const res = await dbr(
        'INSERT INTO menu (name,available,delivery_fee,owner_uid) VALUES ($1,$2,$3,$4) RETURNING mid',
        [name.trim(), !!available, Number(delivery_fee)||0, user.uid])
      const mid = res.rows[0].mid
      for (const rid of recipe_ids||[])
        await dbr('INSERT INTO menu_recipe (mid,rid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [mid, rid])
      return [201, await fetchMenu(mid)]
    }
  }

  // ── ADDRESSES (customer saved delivery addresses) ─────────────────────────
  if (r0 === 'addresses') {
    if (!user) return [401, { error: 'Unauthorized' }]
    if (method === 'GET') {
      // Return 2 most recent distinct delivery addresses from orders, plus profile address
      const recent = await dbq(`
        SELECT DISTINCT delivery_address
        FROM "order"
        WHERE owner_uid = $1
          AND delivery_address IS NOT NULL
          AND delivery_address != ''
        ORDER BY MAX(created_at) DESC
        LIMIT 2`,
        [user.uid]
      ).catch(async () => {
        // fallback without window function if needed
        return dbq(`
          SELECT delivery_address
          FROM "order"
          WHERE owner_uid = $1
            AND delivery_address IS NOT NULL
            AND delivery_address != ''
          GROUP BY delivery_address
          ORDER BY MAX(created_at) DESC
          LIMIT 2`, [user.uid])
      })

      const addresses = []
      // Most recent is index 0 — mark first as Default
      for (let i = 0; i < recent.length; i++) {
        addresses.push({
          display: recent[i].delivery_address,
          label: i === 0 ? 'Default' : ''
        })
      }
      // If no saved addresses, fall back to profile
      if (addresses.length === 0) {
        const [u] = await dbq('SELECT street_address, city, zip FROM "user" WHERE uid=$1', [user.uid])
        const profileAddr = [u?.street_address, u?.city, u?.zip].filter(Boolean).join(', ')
        if (profileAddr) addresses.push({ display: profileAddr, label: 'Default' })
      }
      return [200, addresses]
    }
  }

  // ── CUSTOMERS (search) ────────────────────────────────────────────────────
  if (r0 === 'customers') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (method === 'GET') {
      const q = (segments[1] || '').toLowerCase()
      if (!q || q.length < 2) return [200, []]
      const rows = await dbq(`
        SELECT uid, first_name, last_name, email, phone, street_address, city, zip
        FROM "user"
        WHERE is_manufacturer = false
          AND (
            LOWER(first_name) LIKE $1 OR
            LOWER(last_name)  LIKE $1 OR
            LOWER(email)      LIKE $1 OR
            phone             LIKE $1 OR
            LOWER(CONCAT(first_name,' ',last_name)) LIKE $1
          )
        ORDER BY first_name, last_name
        LIMIT 10`,
        [`%${q}%`]
      )
      return [200, rows]
    }
  }

  // ── ORDERS ────────────────────────────────────────────────────────────────
  if (r0 === 'orders') {
    if (!user) return [401, { error: 'Unauthorized' }]
    if (r1 && r2) {
      // PATCH /orders/:oid/items — restaurant edits item quantities (Accepted status)
      if (r2 === 'items' && method === 'PATCH') {
        if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
        const [o] = await dbq('SELECT * FROM "order" WHERE oid=$1', [r1])
        if (!o) return [404, { error: 'Not found' }]
        if (o.status !== 'Accepted') return [400, { error: 'Only Accepted orders can be edited' }]
        const { items } = body // [{oiid, qty, price}]
        for (const it of (items||[])) {
          await dbr('UPDATE order_item SET qty=$1 WHERE oiid=$2 AND oid=$3',
            [Number(it.qty), it.oiid, r1])
        }
        return [200, await fetchOrder(r1)]
      }
      if (r2 === 'advance') {
        if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
        const [o] = await dbq('SELECT * FROM "order" WHERE oid=$1', [r1])
        if (!o) return [404, { error: 'Not found' }]
        // Done is terminal for: pickup orders OR orders where all items are non-deliverable
        const items = await dbq(`
          SELECT r.deliverable FROM order_item oi
          JOIN recipe r ON r.rid=oi.rid WHERE oi.oid=$1`, [r1])
        const allNonDeliverable = items.length > 0 && items.every(i => i.deliverable === false)
        const doneIsTerminal = o.pickup || o.fulfillment === 'pickup' || allNonDeliverable
        const transitions = doneIsTerminal
          ? { New:'Accepted', Accepted:'Preparing', Preparing:'Done' }
          : { New:'Accepted', Accepted:'Preparing', Preparing:'Done', Done:'Dispatched', Dispatched:'Delivered' }
        const next = transitions[o.status]
        if (!next) return [400, { error: 'Cannot advance from this status' }]
        await dbr('UPDATE "order" SET status=$1 WHERE oid=$2', [next, r1])
        if (next === 'Done') {
          await dbr('UPDATE "order" SET done_at=COALESCE(done_at,NOW()) WHERE oid=$1', [r1])
          await applyOrderDoneStock(r1)
        }
        if (next === 'Delivered') await dbr('UPDATE "order" SET handed_over_at=COALESCE(handed_over_at,NOW()) WHERE oid=$1', [r1])
        notifyStockChange(await orderSellerUid(r1))
        return [200, await fetchOrder(r1)]
      }
      if (r2 === 'decline') {
        if (!user.is_manufacturer) return [403, { error: 'Manufacturers only' }]
        const [o] = await dbq('SELECT * FROM "order" WHERE oid=$1', [r1])
        if (!o) return [404, { error: 'Not found' }]
        if (['Declined','Delivered'].includes(o.status)) return [400, { error: 'Cannot decline' }]
        await dbr("UPDATE \"order\" SET status='Declined' WHERE oid=$1", [r1])
        await reverseOrderStock(r1)
        if (!o.mid && o.prid) await releaseBoaOrder(r1)
        await notifyStockChange(await orderSellerUid(r1))
        return [200, await fetchOrder(r1)]
      }
      if (r2 === 'cancel') {
        const [o] = await dbq('SELECT * FROM "order" WHERE oid=$1', [r1])
        if (!o || !(o.owner_uid === user.uid || isOwnBoaOrder(o, user))) return [404, { error: 'Not found' }]
        if (['Declined','Delivered'].includes(o.status)) return [400, { error: 'Cannot cancel' }]
        await dbr("UPDATE \"order\" SET status='Declined' WHERE oid=$1", [r1])
        await reverseOrderStock(r1)
        if (!o.mid && o.prid) await releaseBoaOrder(r1)
        await notifyStockChange(await orderSellerUid(r1))
        return [200, await fetchOrder(r1)]
      }
      if (r2 === 'confirm-delivery') {
        const [o] = await dbq('SELECT * FROM "order" WHERE oid=$1', [r1])
        if (!o || !(o.owner_uid === user.uid || isOwnBoaOrder(o, user))) return [404, { error: 'Not found' }]
        if (!['Done','Dispatched'].includes(o.status)) return [400, { error: 'Cannot confirm' }]
        await dbr("UPDATE \"order\" SET status='Delivered', handed_over_at=COALESCE(handed_over_at,NOW()) WHERE oid=$1", [r1])
        return [200, await fetchOrder(r1)]
      }
    }
    if (method === 'GET') {
      const rows = user.is_manufacturer
        ? await dbq(`SELECT o.oid FROM "order" o LEFT JOIN menu m ON m.mid=o.mid
                     WHERE m.owner_uid=$1
                        OR (o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL AND o.owner_uid=$1)
                     ORDER BY o.created_at DESC`, [user.uid])
        : await dbq(`SELECT oid FROM "order"
                     WHERE owner_uid=$1
                        OR (guest_email IS NOT NULL AND lower(guest_email)=lower($2)
                            AND ((mid IS NULL AND prid IS NOT NULL) OR owner_uid IS NULL))
                     ORDER BY created_at DESC`, [user.uid, user.email || ''])
      return [200, await Promise.all(rows.map(r => fetchOrder(r.oid)))]
    }
    if (method === 'POST') {
      const { mid, pickup, fulfillment, items, delivery_address, customer_uid, walkin_name, delivery_comments } = body
      if (!Array.isArray(items) || !items.length) return [400, { error: 'Order must have at least one item' }]

      // Manufacturer placing on behalf of customer
      const isManualOrder = user.is_manufacturer && (customer_uid || walkin_name)
      if (user.is_manufacturer && !isManualOrder)
        return [403, { error: 'Specify a customer or walk-in name' }]

      // For menu check: manufacturer can order from their own menu even if unavailable=false
      const [menu] = user.is_manufacturer
        ? await dbq('SELECT * FROM menu WHERE mid=$1', [mid])
        : await dbq('SELECT * FROM menu WHERE mid=$1 AND available=true', [mid])
      if (!menu) return [400, { error: 'Menu not found' }]

      for (const item of items) {
        const [mr] = await dbq('SELECT 1 FROM menu_recipe WHERE mid=$1 AND rid=$2', [mid, item.rid])
        if (!mr) return [400, { error: `Recipe ${item.rid} not in menu` }]
      }

      // Determine owner_uid — use customer account if found, else null (walk-in)
      const ownerUid = isManualOrder ? (customer_uid || null) : user.uid
      const fulfillmentVal = fulfillment || (pickup ? 'pickup' : 'delivery')

      const res = await dbr(
        `INSERT INTO "order" (owner_uid, mid, pickup, fulfillment, delivery_address, walkin_name, delivery_comments, source)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING oid`,
        [ownerUid, mid, fulfillmentVal!=='delivery', fulfillmentVal, delivery_address||null,
         isManualOrder && !customer_uid ? (walkin_name||'Walk-in') : null,
         delivery_comments||null, isManualOrder ? 'manual' : 'app']
      )
      const oid = res.rows[0].oid

      for (const item of items) {
        const [recipe] = await dbq('SELECT price FROM recipe WHERE rid=$1', [item.rid])
        await dbr('INSERT INTO order_item (oid,rid,qty,price) VALUES ($1,$2,$3,$4)',
          [oid, item.rid, item.qty, recipe.price])
      }

      if (!pickup && delivery_address && ownerUid)
        await dbr('UPDATE "user" SET street_address=$1 WHERE uid=$2', [delivery_address, ownerUid])

      const full = await fetchOrder(oid)

      // Email only for registered customers
      if (ownerUid && !isManualOrder) {
        const [manuf] = await dbq('SELECT business_name FROM "user" WHERE uid=$1', [menu.owner_uid])
        const [cust]  = await dbq('SELECT * FROM "user" WHERE uid=$1', [ownerUid])
        if (cust?.email) await sendMail(cust.email,
          `Your order #${oid} is heading to the kitchen`,
          `Hi, ${cust.first_name} ${cust.last_name},\n\nYour order #${oid} is on its way to the kitchen.\n\nKind regards,\n${manuf?.business_name||'Pun&Cotta'}`)
      }

      await notifyStockChange(menu.owner_uid)
      return [201, full]
    }
  }

  // ── MARKETPLACE (tanelu.com/market) ─────────────────────────────────────────
  // Public browsing; ordering needs an account. An item is listed when it is available, has at least
  // one marketplace category and something to sell: stock on hand + what running processes will output
  // (minus Board of Arrivals reservations).
  if (r0 === 'market') {
    const LISTED_SQL = `
      WITH listed AS (
        SELECT r.rid, r.name, r.description, r.price, r.currency, r.image_url, r.image_thumb_url,
               r.allow_submultiples, r.moq, r.deliverable, r.created_at, r.owner_uid,
               u.name AS units, ow.business_name AS restaurant,
               GREATEST(COALESCE((SELECT SUM(rs.qty) FROM recipe_stock rs WHERE rs.rid=r.rid AND rs.owner_uid=r.owner_uid), 0), 0) AS stock_qty,
               COALESCE((SELECT SUM(GREATEST(pri.qty - COALESCE((SELECT SUM(b.qty) FROM boa_reservation b
                            WHERE b.prid=pr.prid AND b.rid=r.rid AND b.status IN ('pending','confirmed')), 0), 0))
                         FROM process_run pr JOIN process_run_item pri ON pri.prid=pr.prid AND pri.rid=r.rid
                         WHERE pr.owner_uid=r.owner_uid AND pr.status IN ('in_progress','on_hold')), 0) AS coming_qty,
               -- already promised to open orders (stock is only written off when an order is Done)
               COALESCE((SELECT SUM(oi.qty * CASE WHEN r.allow_submultiples AND r.moq > 0
                                 THEN r.moq / (CASE u.name WHEN 'kilograms' THEN 1000 WHEN 'litres' THEN 1000 WHEN 'pounds' THEN 16 ELSE 1 END) ELSE 1 END)
                         FROM order_item oi JOIN "order" o ON o.oid=oi.oid JOIN menu m ON m.mid=o.mid AND m.owner_uid=r.owner_uid
                         WHERE oi.rid=r.rid AND o.status IN ('New','Accepted','Preparing') AND COALESCE(o.fulfillment,'pickup') <> 'stock'), 0) AS open_qty,
               ARRAY(SELECT x.mcid FROM recipe_market_category x WHERE x.rid=r.rid ORDER BY x.mcid) AS mcids
        FROM recipe r
        JOIN "user" ow ON ow.uid=r.owner_uid AND ow.deleted_at IS NULL
        LEFT JOIN units u ON u.unid=r.unid
        WHERE r.deleted=false AND r.available=true
          AND EXISTS (SELECT 1 FROM recipe_market_category x WHERE x.rid=r.rid)
      )
      SELECT *, stock_qty + coming_qty - open_qty AS available_qty FROM listed WHERE stock_qty + coming_qty - open_qty > 0`
    const card = r => ({
      rid: r.rid, name: r.name, description: r.description || null, price: Number(r.price), currency: r.currency || 'AMD',
      units: r.units || 'pcs', image_url: r.image_url || null, image_thumb_url: r.image_thumb_url || r.image_url || null,
      allow_submultiples: !!r.allow_submultiples, moq: r.moq ? Number(r.moq) : null, deliverable: r.deliverable !== false,
      restaurant: { uid: r.owner_uid, name: r.restaurant || 'Restaurant' },
      stock_qty: Number(r.stock_qty), coming_qty: Number(r.coming_qty), available_qty: Number(r.available_qty),
      mcids: r.mcids || [], created_at: r.created_at,
    })
    const listed = async () => (await dbq(LISTED_SQL + ' ORDER BY created_at DESC NULLS LAST, rid DESC LIMIT 5000')).map(card)
    const soldMap = async rids => {
      if (!rids.length) return new Map()
      const rows = await dbq(`SELECT oi.rid, SUM(oi.qty) AS sold FROM order_item oi JOIN "order" o ON o.oid=oi.oid
        WHERE oi.rid=ANY($1::int[]) AND o.status <> 'Declined' AND COALESCE(o.fulfillment,'pickup') <> 'stock'
          AND o.created_at >= NOW() - INTERVAL '90 days' GROUP BY oi.rid`, [rids])
      return new Map(rows.map(r => [r.rid, Number(r.sold)]))
    }
    const tree = await marketCategoryTree()
    // mcid → ids of itself and its sub-categories
    const subtree = new Map(tree.flatMap(t => [[t.mcid, [t.mcid, ...t.children.map(c => c.mcid)]], ...t.children.map(c => [c.mcid, [c.mcid]])]))
    const inCat = (it, mcid) => it.mcids.some(id => (subtree.get(mcid) || []).includes(id))

    if (r1 === 'categories' && method === 'GET') return [200, tree]

    // GET /market/home — Popular (most sold, last 90 days) + the 10 latest items of every top-level category
    if (r1 === 'home' && method === 'GET') {
      const items = await listed()
      const sold = await soldMap(items.map(i => i.rid))
      const popular = items.filter(i => sold.get(i.rid) > 0).sort((a, b) => sold.get(b.rid) - sold.get(a.rid)).slice(0, 10)
      const rows = [{ slug: 'popular', name: 'Popular', items: popular }]
      for (const t of tree) rows.push({ mcid: t.mcid, slug: t.slug, name: t.name, items: items.filter(i => inCat(i, t.mcid)).slice(0, 10) })
      return [200, { categories: tree, rows }]
    }

    // GET /market/category/<slug>[/<sub>] — everything listed in a category (newest first)
    if (r1 === 'category' && method === 'GET') {
      const slug = segments.slice(2).join('/')
      const node = tree.find(t => t.slug === slug) || tree.flatMap(t => t.children).find(c => c.slug === slug)
      if (slug === 'popular') {
        const items = await listed(); const sold = await soldMap(items.map(i => i.rid))
        return [200, { slug, name: 'Popular', items: items.filter(i => sold.get(i.rid) > 0).sort((a, b) => sold.get(b.rid) - sold.get(a.rid)).slice(0, 60) }]
      }
      if (!node) return [404, { error: 'Unknown category' }]
      const parent = tree.find(t => t.children.some(c => c.mcid === node.mcid))
      return [200, { slug, name: node.name, parent: parent ? { slug: parent.slug, name: parent.name } : null,
        items: (await listed()).filter(i => inCat(i, node.mcid)) }]
    }

    // GET /market/search/<query> — partial and fuzzy (one typo) over item, category and restaurant names
    if (r1 === 'search' && method === 'GET') {
      const q = decodeURIComponent(segments.slice(2).join('/') || event?.queryStringParameters?.q || '')
      const items = await listed()
      const catNames = new Map(tree.flatMap(t => [[t.mcid, [t.name]], ...t.children.map(c => [c.mcid, [t.name, c.name]])]))
      const hits = items.map(it => ({ it, rank: marketMatch(q, [it.name, it.restaurant.name, ...it.mcids.flatMap(id => catNames.get(id) || [])]) }))
        .filter(h => h.rank >= 0).sort((a, b) => a.rank - b.rank)
      return [200, { q, items: hits.slice(0, 60).map(h => h.it) }]
    }

    // GET /market/items/:rid — full info + 5 items most often bought together with it (in stock)
    if (r1 === 'items' && r2 && method === 'GET') {
      const all = await listed()
      const it = all.find(i => i.rid === Number(r2))
      if (!it) return [404, { error: 'This item is not available right now' }]
      const [owner] = await dbq('SELECT business_name, logo_url, address_display, city FROM "user" WHERE uid=$1', [it.restaurant.uid])
      const contents = await dbq(`SELECT p.name, rp.qty, u.name AS units FROM recipe_product rp JOIN product p ON p.pid=rp.pid
        LEFT JOIN units u ON u.unid=p.unid WHERE rp.rid=$1 ORDER BY p.name`, [it.rid])
      const together = await dbq(`SELECT oi2.rid, COUNT(DISTINCT oi.oid) AS n FROM order_item oi
        JOIN order_item oi2 ON oi2.oid=oi.oid AND oi2.rid<>oi.rid
        JOIN "order" o ON o.oid=oi.oid AND o.status <> 'Declined'
        WHERE oi.rid=$1 GROUP BY oi2.rid ORDER BY n DESC LIMIT 50`, [it.rid])
      const byRid = new Map(all.map(i => [i.rid, i]))
      const also = together.map(t => byRid.get(t.rid)).filter(Boolean).slice(0, 5)
      if (also.length < 5) { // top up with the restaurant's best sellers
        const sold = await soldMap(all.filter(i => i.restaurant.uid === it.restaurant.uid).map(i => i.rid))
        for (const x of all.filter(i => i.restaurant.uid === it.restaurant.uid && i.rid !== it.rid && !also.includes(i))
          .sort((a, b) => (sold.get(b.rid) || 0) - (sold.get(a.rid) || 0))) { if (also.length >= 5) break; also.push(x) }
      }
      return [200, { ...it,
        restaurant: { ...it.restaurant, name: owner?.business_name || it.restaurant.name, logo_url: owner?.logo_url || null, address: owner?.address_display || owner?.city || null },
        contents: contents.map(c => ({ name: c.name, qty: Number(c.qty), units: c.units || null })),
        categories: it.mcids.map(id => { const t = tree.find(t => t.mcid === id) || tree.find(t => t.children.some(c => c.mcid === id)); const c = t?.children.find(c => c.mcid === id); return c ? `${t.name} › ${c.name}` : t?.name }).filter(Boolean),
        also_bought: also }]
    }

    return [404, { error: 'Not found' }]
  }

  // ── CHECKOUT ─────────────────────────────────────────────────────────────────
  // POST /checkout/quote { items:[{rid, steps, mid?}] } — public: how the basket would be split
  // POST /checkout { items, fulfillment, delivery_address, delivery_comments, guest:{name,email,phone} }
  //   Account or guest (guests can't order from restaurant menus). All orders are created together, or none.
  if (r0 === 'checkout' && method === 'POST') {
    if (r1 === 'quote') return [200, await planCheckout(dbq, body?.items)]
    if (r1) return [404, { error: 'Not found' }]
    const fulfillment = body?.fulfillment === 'delivery' ? 'delivery' : 'pickup'
    const address = fulfillment === 'delivery' ? String(body?.delivery_address || '').trim() : ''
    if (fulfillment === 'delivery' && !address) return [400, { error: 'Delivery address required' }]
    const comments = String(body?.delivery_comments || '').trim().slice(0, 1000) || null
    let guest = null
    if (!user) {
      const g = body?.guest || {}
      guest = { name: String(g.name || '').trim().slice(0, 100), email: String(g.email || '').trim().slice(0, 200), phone: String(g.phone || '').trim().slice(0, 50) || null }
      if (!guest.name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guest.email)) return [400, { error: 'Name and email required' }]
      if (guest.phone && guest.phone.replace(/\D/g, '').length < 5) guest.phone = null   // just the country code
    }
    // Board of Arrivals orders are tied to the customer by name and email
    let who = guest
    if (user) {
      const [me] = await dbq('SELECT first_name, last_name, email, phone FROM "user" WHERE uid=$1', [user.uid])
      who = { name: `${me?.first_name || ''} ${me?.last_name || ''}`.trim() || me?.email, email: me?.email, phone: me?.phone || null }
    }
    let plan
    const created = await withTx(async q => {
      const run = async (sql, p) => (await q(sql, p)).rows
      plan = await planCheckout(run, body?.items, { lock: true })
      if (!plan.lines.length) { const e = new Error('Your basket is empty'); e.status = 400; throw e }
      const bad = plan.lines.find(l => !l.ok)
      if (bad) {
        const e = new Error(bad.max_steps ? `Only ${Math.round(bad.max_steps * (bad.step_units || 1) * 1000) / 1000} ${bad.units} of ${bad.name || 'an item'} available` : `${bad.name || 'An item'} is sold out`)
        e.status = 409; e.extra = { rid: bad.rid, max_steps: bad.max_steps }; throw e
      }
      if (!user && plan.lines.some(l => l.mid)) { const e = new Error('Please log in to order from a restaurant menu'); e.status = 401; throw e }
      const nd = plan.lines.find(l => !l.deliverable)
      if (fulfillment === 'delivery' && nd) { const e = new Error(`${nd.name} is available for pickup only`); e.status = 400; e.extra = { rid: nd.rid }; throw e }
      const out = []
      for (const o of plan.orders) {
        let oid
        if (o.kind === 'now') {
          let mid = o.mid
          if (!mid) {   // stock sales hang off a hidden per-restaurant menu, like walk-in sales
            let { rows: [mm] } = await q(`SELECT mid FROM menu WHERE owner_uid=$1 AND name='Marketplace' AND deleted=true ORDER BY mid LIMIT 1`, [o.seller_uid])
            if (!mm) mm = (await q(`INSERT INTO menu (name, available, delivery_fee, owner_uid, deleted) VALUES ('Marketplace', false, 0, $1, true) RETURNING mid`, [o.seller_uid])).rows[0]
            mid = mm.mid
          }
          oid = (await q(`INSERT INTO "order" (owner_uid, mid, pickup, fulfillment, delivery_address, delivery_comments, source, guest_name, guest_email, guest_phone)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING oid`,
            [user?.uid || null, mid, fulfillment === 'pickup', fulfillment, address || null, comments, o.mid ? 'app' : 'market',
             guest?.name || null, guest?.email || null, guest?.phone || null])).rows[0].oid
          for (const it of o.items) await q('INSERT INTO order_item (oid,rid,qty,price) VALUES ($1,$2,$3,$4)', [oid, it.rid, it.steps, it.price])
        } else {        // a share of a running batch: a Board of Arrivals reservation + order, as that page makes them
          const it = o.items[0], line = plan.lines.find(l => l.rid === it.rid)
          const qty = Math.round(it.steps * line.step_units * 1000) / 1000
          const { rows: [res] } = await q(`INSERT INTO boa_reservation (prid,rid,owner_uid,qty,guest_name,guest_email,guest_phone,fulfillment,delivery_address,status)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'confirmed') RETURNING resid`,
            [o.prid, it.rid, o.seller_uid, qty, who.name, who.email, who.phone, fulfillment, address || null])
          oid = (await q(`INSERT INTO "order" (owner_uid, status, pickup, fulfillment, guest_name, guest_email, guest_phone, delivery_address, delivery_comments, prid)
              VALUES ($1,'New',$2,$3,$4,$5,$6,$7,$8,$9) RETURNING oid`,
            [o.seller_uid, fulfillment === 'pickup', fulfillment, who.name, who.email, who.phone, address || null, comments, o.prid])).rows[0].oid
          await q('INSERT INTO order_item (oid,rid,qty,price) VALUES ($1,$2,$3,$4)', [oid, it.rid, it.steps, it.price])
          await q('UPDATE boa_reservation SET oid=$1 WHERE resid=$2', [oid, res.resid])
        }
        out.push({ oid, kind: o.kind, eta: o.eta || null, seller_uid: o.seller_uid, seller_name: o.seller_name, menu_name: o.menu_name || null, delivery_fee: fulfillment === 'delivery' ? o.delivery_fee : 0 })
      }
      return out
    })
    for (const uid of new Set(created.map(o => o.seller_uid))) await notifyStockChange(uid)
    const orders = await Promise.all(created.map(async c => ({ ...(await fetchOrder(c.oid)), seller_name: c.seller_name, kind: c.kind, eta: c.eta, menu_name: c.menu_name, delivery_fee: c.delivery_fee })))
    if (who.email) {
      const list = orders.map(o => `#${o.oid} · ${o.seller_name || ''}${o.kind === 'batch' ? ' (from a batch in the oven)' : ''}`).join('\n')
      sendMail(who.email, orders.length > 1 ? `Your ${orders.length} orders are on their way to the kitchens` : `Your order #${orders[0].oid} is heading to the kitchen`,
        `Hi, ${who.name},\n\nThank you for your order. Some items come from different restaurants or batches, so they are separate orders:\n\n${list}\n\nKind regards,\nTanelu`).catch(() => {})
    }
    return [201, { orders }]
  }

  // ── QUICK SALE (walk-in / counter sales: one step, created as Done) ──────────
  // Walk-in orders hang off a hidden per-seller menu ("Walk-in sales", archived) so that stock,
  // Orders and every report treat them like any other menu order.
  if (r0 === 'quicksale') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    const orderTotals = async oids => oids.length ? await dbq(
      `SELECT o.oid, o.created_at, o.status,
              COALESCE(json_agg(json_build_object('name', r.name, 'qty', oi.qty, 'price', oi.price) ORDER BY r.name), '[]') AS items,
              COALESCE(SUM(oi.qty * oi.price), 0) AS total
       FROM "order" o JOIN order_item oi ON oi.oid=o.oid JOIN recipe r ON r.rid=oi.rid
       WHERE o.oid = ANY($1::int[]) GROUP BY o.oid ORDER BY o.created_at DESC`, [oids]) : []

    // GET /quicksale — tiles (most sold first, with stock on hand) + today's recent sales
    if (!r1 && method === 'GET') {
      const items = await dbq(
        `SELECT r.rid, r.name, r.price, r.currency, r.image_thumb_url, c.name AS category,
                COALESCE((SELECT SUM(qty) FROM recipe_stock rs WHERE rs.rid=r.rid AND rs.owner_uid=$1), 0) AS stock,
                COALESCE((SELECT SUM(oi.qty) FROM order_item oi JOIN "order" o ON o.oid=oi.oid
                          WHERE oi.rid=r.rid AND o.created_at >= NOW() - INTERVAL '30 days'
                            AND o.status NOT IN ('Declined') AND COALESCE(o.fulfillment,'pickup') <> 'stock'), 0) AS sold_30d
         FROM recipe r LEFT JOIN recipe_category c ON c.caid=r.caid
         WHERE r.deleted=false
         ORDER BY sold_30d DESC, lower(r.name)`, [user.uid])
      const recent = await dbq(
        `SELECT o.oid FROM "order" o JOIN menu m ON m.mid=o.mid AND m.owner_uid=$1
         WHERE o.source='walkin' AND o.created_at >= NOW() - INTERVAL '24 hours'
         ORDER BY o.created_at DESC LIMIT 15`, [user.uid])
      const packages = await dbq(
        `SELECT p.pid, p.name, COALESCE((SELECT SUM(qty) FROM product_stock ps WHERE ps.pid=p.pid AND ps.owner_uid=$1),0) AS stock
         FROM product p WHERE p.is_package=true AND p.deleted=false AND p.owner_uid=$1 ORDER BY lower(p.name)`, [user.uid])
      return [200, { packages: packages.map(p => ({ ...p, stock: Math.max(0, Number(p.stock)) })),
                     items: items.map(i => ({ ...i, stock: Math.max(0, Number(i.stock)), sold_30d: Number(i.sold_30d) })),
                     recent: await orderTotals(recent.map(r => r.oid)) }]
    }

    // POST /quicksale { items:[{rid,qty}], sold_at? }
    if (!r1 && method === 'POST') {
      const lines = (Array.isArray(body?.items) ? body.items : [])
        .map(i => ({ rid: Number(i.rid), qty: Number(i.qty) })).filter(i => i.rid && i.qty > 0)
      if (!lines.length) return [400, { error: 'Nothing to sell' }]
      let soldAt = new Date()
      if (body?.sold_at) {
        const d = new Date(body.sold_at)
        if (isNaN(d) || d.getTime() > Date.now() + 5 * 60000) return [400, { error: 'Invalid sale time' }]
        soldAt = d
      }
      const oid = await createWalkinSale(user.uid, lines, soldAt)
      await notifyStockChange(user.uid)
      return [201, (await orderTotals([oid]))[0]]
    }

    // POST /quicksale/count { counts:[{rid, counted, wasted?}], sold_at? } — closing count.
    // Missing units become one walk-in sale (minus those marked wasted, which are logged as item
    // wastage); surplus raises the stock. Untouched items (counted = expected) change nothing.
    if (r1 === 'count' && method === 'POST') {
      const counts = (Array.isArray(body?.counts) ? body.counts : [])
        .map(c => ({ rid: Number(c.rid), counted: Number(c.counted), wasted: Math.max(0, Number(c.wasted) || 0) }))
        .filter(c => c.rid && Number.isFinite(c.counted) && c.counted >= 0)
      const pcounts = (Array.isArray(body?.package_counts) ? body.package_counts : [])
        .map(c => ({ pid: Number(c.pid), counted: Number(c.counted) }))
        .filter(c => c.pid && Number.isFinite(c.counted) && c.counted >= 0)
      if (!counts.length && !pcounts.length) return [400, { error: 'Nothing counted' }]
      let soldAt = new Date()
      if (body?.sold_at) {
        const d = new Date(body.sold_at)
        if (isNaN(d) || d.getTime() > Date.now() + 5 * 60000) return [400, { error: 'Invalid sale time' }]
        soldAt = d
      }
      const saleLines = [], wasted = [], surplus = []
      for (const c of counts) {
        const [r] = await dbq(
          `SELECT r.rid, r.name, r.price, r.allow_submultiples, r.moq, un.name AS unit_name,
                  COALESCE((SELECT SUM(qty) FROM recipe_stock rs WHERE rs.rid=r.rid AND rs.owner_uid=$2), 0) AS stock
           FROM recipe r LEFT JOIN units un ON un.unid=r.unid WHERE r.rid=$1 AND r.deleted=false AND r.owner_uid=$2`, [c.rid, user.uid])
        if (!r) continue
        const expected = Math.max(0, Number(r.stock))
        const diff = Math.round((expected - c.counted) * 1000) / 1000
        if (diff > 0) {
          const w = Math.min(c.wasted, diff)
          const sold = Math.round((diff - w) * 1000) / 1000
          if (w > 0) {
            await dbr(`INSERT INTO recipe_stock (rid, owner_uid, qty, source, created_at) VALUES ($1,$2,$3,'wastage',$4)`,
              [r.rid, user.uid, -w, soldAt])
            wasted.push({ rid: r.rid, name: r.name, qty: w })
          }
          if (sold > 0) {
            const perLine = lineUnits(1, r) || 1                      // stock units per order unit
            saleLines.push({ rid: r.rid, qty: Math.round(sold / perLine * 1000) / 1000, name: r.name, sold })
          }
        } else if (diff < 0) {
          const add = -diff
          await dbr(`INSERT INTO recipe_stock (rid, owner_uid, qty, source, created_at) VALUES ($1,$2,$3,'count',$4)`,
            [r.rid, user.uid, add, soldAt])
          surplus.push({ rid: r.rid, name: r.name, qty: add })
        }
      }
      // Packaging: fewer than expected = used differently from the app's logic -> written off ('packcount',
      // shown in the P&L); more than expected raises the stock.
      const packs = []
      for (const c of pcounts) {
        const [pk] = await dbq(
          `SELECT p.pid, p.name, COALESCE((SELECT SUM(qty) FROM product_stock ps WHERE ps.pid=p.pid AND ps.owner_uid=$2),0) AS stock
           FROM product p WHERE p.pid=$1 AND p.is_package=true AND p.deleted=false AND p.owner_uid=$2`, [c.pid, user.uid])
        if (!pk) continue
        const diff = Math.round((Math.max(0, Number(pk.stock)) - c.counted) * 1000) / 1000
        if (!diff) continue
        await dbr(`INSERT INTO product_stock (pid, owner_uid, qty, source, created_at) VALUES ($1,$2,$3,$4,$5)`,
          [pk.pid, user.uid, -diff, diff > 0 ? 'packcount' : 'count', soldAt])
        packs.push({ pid: pk.pid, name: pk.name, diff })
      }
      let sale = null
      if (saleLines.length) {
        const oid = await createWalkinSale(user.uid, saleLines, soldAt)
        sale = (await orderTotals([oid]))[0]
      }
      await notifyStockChange(user.uid)
      return [201, { sale, wasted, surplus, packs }]
    }

    // DELETE /quicksale/:oid — undo a walk-in sale (kept in history as Declined, stock restored)
    if (r1 && method === 'DELETE') {
      const [o] = await dbq(
        `SELECT o.oid, o.status FROM "order" o JOIN menu m ON m.mid=o.mid AND m.owner_uid=$1
         WHERE o.oid=$2 AND o.source='walkin'`, [user.uid, r1])
      if (!o) return [404, { error: 'Sale not found' }]
      if (o.status !== 'Declined') {
        await dbr(`UPDATE "order" SET status='Declined' WHERE oid=$1`, [r1])
        await reverseOrderStock(r1)
        await notifyStockChange(user.uid)
      }
      return [200, { undone: Number(r1) }]
    }
  }

  // ── SUPPLIERS ─────────────────────────────────────────────────────────────
  if (r0 === 'suppliers') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (r1 && r2 === 'products') {
      const [own] = await dbq('SELECT sid FROM supplier WHERE sid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!own) return [404, { error:'Not found' }]
    }

    // GET /suppliers/:sid/products — products linked to this supplier
    if (r1 && r2 === 'products' && method === 'GET') {
      const rows = await dbq(`
        SELECT ps.psid, ps.pid, ps.price, ps.currency,
               p.name AS product_name, u.name AS units
        FROM product_supplier ps
        JOIN product p ON p.pid=ps.pid
        LEFT JOIN units u ON u.unid=p.unid
        WHERE ps.sid=$1 AND p.deleted=false
        ORDER BY p.name`, [r1])
      return [200, rows]
    }
    // POST /suppliers/:sid/products — link product to supplier
    if (r1 && r2 === 'products' && method === 'POST') {
      const { pid, price, currency } = body
      await assertOwnPids(user.uid, [pid])
      await dbr(`INSERT INTO product_supplier (pid,sid,price,currency) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (pid,sid) DO UPDATE SET price=$3,currency=$4`,
        [pid, r1, price||null, currency||'AMD'])
      return [200, { ok:true }]
    }
    // DELETE /suppliers/:sid/products/:psid
    if (r1 && r2 === 'products' && segments[3] && method === 'DELETE') {
      await dbr('DELETE FROM product_supplier WHERE psid=$1 AND sid=$2', [segments[3], r1])
      return [200, { ok:true }]
    }

    if (r1 && method === 'GET') {
      const [s] = await dbq('SELECT * FROM supplier WHERE sid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!s) return [404, { error:'Not found' }]
      return [200, s]
    }
    if (r1 && method === 'PATCH') {
      const { name,contact_fname,contact_lname,contact_title,email,phone,street_address,city,zip,schedule } = body
      await dbr(`UPDATE supplier SET name=$1,contact_fname=$2,contact_lname=$3,contact_title=$4,
                 email=$5,phone=$6,street_address=$7,city=$8,zip=$9,schedule=$10 WHERE sid=$11 AND owner_uid=$12`,
        [name,contact_fname||null,contact_lname||null,contact_title||null,
         email||null,phone||null,street_address||null,city||null,zip||null,
         schedule?JSON.stringify(schedule):null,r1,user.uid])
      const [s] = await dbq('SELECT * FROM supplier WHERE sid=$1', [r1])
      return [200, s]
    }
    if (r1 && method === 'DELETE') {
      await dbr('DELETE FROM product_supplier WHERE sid=$1', [r1])
      await dbr('DELETE FROM supplier WHERE sid=$1 AND owner_uid=$2', [r1, user.uid])
      return [200, { ok:true }]
    }
    if (method === 'GET') {
      const rows = await dbq('SELECT * FROM supplier WHERE owner_uid=$1 ORDER BY name', [user.uid])
      return [200, rows]
    }
    if (method === 'POST') {
      const { name,contact_fname,contact_lname,contact_title,email,phone,street_address,city,zip,schedule } = body
      if (!name?.trim()) return [400, { error:'Name required' }]
      const res = await dbr(`INSERT INTO supplier
        (owner_uid,name,contact_fname,contact_lname,contact_title,email,phone,street_address,city,zip,schedule)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING sid`,
        [user.uid,name.trim(),contact_fname||null,contact_lname||null,contact_title||null,
         email||null,phone||null,street_address||null,city||null,zip||null,
         schedule?JSON.stringify(schedule):null])
      const [s] = await dbq('SELECT * FROM supplier WHERE sid=$1', [res.rows[0].sid])
      return [201, s]
    }
  }

  // ── PROCUREMENT (supplier orders) ────────────────────────────────────────
  if (r0 === 'procurement') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]

    // ── Helper: fetch full supplier order ──────────────────────────────────
    async function fetchSO(soid) {
      const [o] = await dbq('SELECT so.*, s.name AS supplier_name, s.contact_fname, s.contact_lname, s.email AS supplier_email, s.phone AS supplier_phone, s.street_address AS supplier_street, s.city AS supplier_city, s.zip AS supplier_zip, s.schedule AS supplier_schedule FROM supplier_order so JOIN supplier s ON s.sid=so.sid WHERE so.soid=$1', [soid])
      if (!o) return null
      const items = await dbq(`SELECT soi.*, p.name AS product_name, p.sku FROM supplier_order_item soi JOIN product p ON p.pid=soi.pid WHERE soi.soid=$1 ORDER BY soi.soiid`, [soid])
      return { ...o, items }
    }

    // ── Helper: generate order_id ──────────────────────────────────────────
    async function generateOrderId(sid, uid, mm) {
      const supplier = (await dbq('SELECT name, sid, created_at FROM supplier WHERE sid=$1', [sid]))[0]
      if (!supplier) throw new Error('Supplier not found')

      // Get initials for this supplier
      const words = supplier.name.trim().split(/\s+/)
      let initials = words.length === 1
        ? supplier.name.slice(0, 2).toUpperCase()
        : (words[0][0] + words[1][0]).toUpperCase()

      // Check for collision with same initials among this user's suppliers
      const allSuppliers = await dbq('SELECT sid, name, created_at FROM supplier WHERE owner_uid=$1 ORDER BY created_at', [uid])
      const sameInitials = allSuppliers.filter(s => {
        const w = s.name.trim().split(/\s+/)
        const ini = w.length === 1 ? s.name.slice(0,2).toUpperCase() : (w[0][0]+w[1][0]).toUpperCase()
        return ini === initials && s.sid !== sid
      })
      if (sameInitials.length > 0) {
        // Append sequential number for the later-created supplier
        const laterIdx = allSuppliers.filter(s => {
          const w = s.name.trim().split(/\s+/)
          const ini = w.length === 1 ? s.name.slice(0,2).toUpperCase() : (w[0][0]+w[1][0]).toUpperCase()
          return ini === initials
        }).findIndex(s => s.sid === sid)
        if (laterIdx > 0) initials = initials + laterIdx
      }

      // Global sequence across all supplier orders for this user
      const [{ count }] = await dbq('SELECT COUNT(*) AS count FROM supplier_order WHERE owner_uid=$1', [uid])
      const seq = parseInt(count) + 1
      const mmStr = String(mm).padStart(2, '0')
      return `${seq}-${initials}-${mmStr}`
    }

    // ── Helper: calculate ETD ──────────────────────────────────────────────
    function calcETD(supplierSchedule, termName, now) {
      const delivery = supplierSchedule?.delivery || []
      const term = delivery.find(t => t.name === termName)
      if (!term) return null
      const nowMins = now.getHours() * 60 + now.getMinutes()
      const [ch, cm] = (term.cutoff || '12:00').split(':').map(Number)
      const cutoffMins = ch * 60 + cm
      const days = nowMins < cutoffMins ? (term.days_before ?? 0) : (term.days_after ?? term.days_before + 1 ?? 1)
      const etd = new Date(now)
      etd.setDate(etd.getDate() + days)
      return etd.toISOString().split('T')[0]
    }

    // ── Helper: generate PDF (purchase order or reconciliation) ─────────────
    async function generatePDF(type, order, user) {
      const { PDFDocument, rgb, StandardFonts } = await import('pdf-lib')
      const doc = await PDFDocument.create()
      const page = doc.addPage([595, 842]) // A4
      const font = await doc.embedFont(StandardFonts.Helvetica)
      const bold = await doc.embedFont(StandardFonts.HelveticaBold)
      const { height } = page.getSize()

      // Transliterate non-WinAnsi characters so Helvetica can render them
      const CYR = {
        'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'yo','ж':'zh','з':'z',
        'и':'i','й':'j','к':'k','л':'l','м':'m','н':'n','о':'o','п':'p','р':'r',
        'с':'s','т':'t','у':'u','ф':'f','х':'kh','ц':'ts','ч':'ch','ш':'sh',
        'щ':'sch','ъ':"'",'ы':'y','ь':"'",'э':'e','ю':'yu','я':'ya',
        'А':'A','Б':'B','В':'V','Г':'G','Д':'D','Е':'E','Ё':'Yo','Ж':'Zh','З':'Z',
        'И':'I','Й':'J','К':'K','Л':'L','М':'M','Н':'N','О':'O','П':'P','Р':'R',
        'С':'S','Т':'T','У':'U','Ф':'F','Х':'Kh','Ц':'Ts','Ч':'Ch','Ш':'Sh',
        'Щ':'Sch','Ъ':"'",'Ы':'Y','Ь':"'",'Э':'E','Ю':'Yu','Я':'Ya',
      }
      const safe = (str) => String(str||'').split('').map(c => {
        if (CYR[c]) return CYR[c]
        // Keep anything in WinAnsi range (0x00-0xFF), replace others with '?'
        return c.charCodeAt(0) <= 255 ? c : '?'
      }).join('')

      const fmtDate = (d) => {
        if (!d) return ''
        const dt = new Date(d)
        return `${String(dt.getDate()).padStart(2,'0')}-${String(dt.getMonth()+1).padStart(2,'0')}-${dt.getFullYear()} ${String(dt.getHours()).padStart(2,'0')}:${String(dt.getMinutes()).padStart(2,'0')}`
      }

      let y = height - 50
      const L = 40, R = 555, MID = 300

      const drawText = (text, x, yPos, sz=10, f=font, col=rgb(0,0,0)) => {
        const s = safe(text)
        if (!s) return
        page.drawText(s, { x, y:yPos, size:sz, font:f, color:col })
      }
      const drawLine = (yPos) => {
        page.drawLine({ start:{x:L,y:yPos}, end:{x:R,y:yPos}, thickness:0.5, color:rgb(0.8,0.8,0.8) })
      }

      const title = type === 'po'
        ? `PURCHASE ORDER #${order.order_id}`
        : `RECONCILIATION REPORT #${order.order_id}RR`
      drawText(title, MID, y, 13, bold)
      y -= 30

      // Customer (left) + Supplier (right)
      const u = await dbq('SELECT * FROM "user" WHERE uid=$1', [user.uid])
      const cu = u[0] || {}
      drawText('Customer', L, y, 9, bold); drawText('Supplier', MID, y, 9, bold); y -= 14
      drawText(cu.business_name || `${cu.first_name} ${cu.last_name}`, L, y); drawText(order.supplier_name, MID, y); y -= 12
      drawText(`${cu.first_name} ${cu.last_name}`, L, y); drawText(`${order.contact_fname||''} ${order.contact_lname||''}`.trim(), MID, y); y -= 12
      drawText(cu.email||'', L, y); drawText(order.supplier_email||'', MID, y); y -= 12
      drawText(cu.phone||'', L, y); drawText(order.supplier_phone||'', MID, y); y -= 12
      drawText([cu.street_address,cu.city,cu.zip].filter(Boolean).join(', '), L, y)
      drawText([order.supplier_street,order.supplier_city,order.supplier_zip].filter(Boolean).join(', '), MID, y)
      y -= 12
      drawText('Date', L, y, 9, bold); drawText(fmtDate(order.submitted_at||order.created_at), L+50, y); y -= 20
      drawLine(y); y -= 10

      // Shipping terms + ETD
      if (order.delivery_term) {
        drawText('Shipping Terms', L, y, 9, bold); drawText('ETD', L+150, y, 9, bold); y -= 12
        drawText(order.delivery_term, L, y); drawText(order.etd ? fmtDate(order.etd).split(' ')[0] : '', L+150, y); y -= 20
        drawLine(y); y -= 10
      }

      // Reconciliation comments
      if (type === 'recon' && order.comments) {
        drawText('Comments', L, y, 9, bold); y -= 12
        drawText(order.comments, L, y); y -= 20
        drawLine(y); y -= 10
      }

      // Table header
      const cols = type === 'po'
        ? [['#',L],['SKU',L+25],['Name',L+90],['Qty',L+270],['Unit Price',L+320],['Total',L+400]]
        : [['#',L],['SKU',L+25],['Name',L+90],['Qty ord/act',L+240],['Unit Price',L+320],['Total ord/act',L+390]]
      cols.forEach(([h,x]) => drawText(h, x, y, 9, bold))
      y -= 5; drawLine(y); y -= 12

      // Items
      let subtotalOrig = 0, subtotalAct = 0
      order.items.forEach((it, idx) => {
        const tot = (it.qty_ordered||0) * (it.unit_price||0)
        const totAct = (it.qty_actual!==null&&it.qty_actual!==undefined ? it.qty_actual : it.qty_ordered) * (it.unit_price||0)
        subtotalOrig += tot; subtotalAct += totAct
        if (type === 'po') {
          [String(idx+1),it.sku||'',it.product_name||'',String(it.qty_ordered),`${it.unit_price} ${it.currency}`,`${tot.toFixed(2)}`]
            .forEach((v,i) => drawText(v, cols[i][1], y, 9))
        } else {
          const qtyDisp = `${it.qty_ordered} / ${it.qty_actual!==null&&it.qty_actual!==undefined?it.qty_actual:it.qty_ordered}`
          const totDisp = `${tot.toFixed(2)} / ${totAct.toFixed(2)}`
          const rowColor = it.qty_actual===0 ? rgb(1,0.79,0.73) : rgb(1,1,1)
          if (it.qty_actual===0) page.drawRectangle({ x:L, y:y-2, width:R-L, height:14, color:rowColor })
          ;[String(idx+1),it.sku||'',it.product_name||'',qtyDisp,`${it.unit_price} ${it.currency}`,totDisp]
            .forEach((v,i) => drawText(v, cols[i][1], y, 9))
        }
        y -= 13
      })

      drawLine(y); y -= 12
      const deliv = Number(order.delivery_fee||0)
      const vatOrig = (subtotalOrig + deliv) * 0.2
      const vatAct  = (subtotalAct  + deliv) * 0.2

      const summaryRows = type === 'po'
        ? [['Subtotal', subtotalOrig.toFixed(2)], ['Delivery', deliv.toFixed(2)], ['VAT (20%)', vatOrig.toFixed(2)], ['Total', (subtotalOrig+deliv+vatOrig).toFixed(2)]]
        : [
            ['Subtotal (orig / act)', `${subtotalOrig.toFixed(2)} / ${subtotalAct.toFixed(2)}`],
            ['Delivery', deliv.toFixed(2)],
            ['VAT (orig / act)', `${vatOrig.toFixed(2)} / ${vatAct.toFixed(2)}`],
            ['Total (orig / act)', `${(subtotalOrig+deliv+vatOrig).toFixed(2)} / ${(subtotalAct+deliv+vatAct).toFixed(2)}`],
          ]
      summaryRows.forEach(([label, val]) => {
        drawText(label, MID, y, 9, bold); drawText(val, R-80, y, 9)
        y -= 13
      })

      y -= 10
      drawText('Signature: ________________________', L, y, 9)
      drawText('Signed by: ________________________', MID, y, 9)

      const pdfBytes = await doc.save()
      return Buffer.from(pdfBytes).toString('base64')
    }

    // GET /procurement/orders — list all supplier orders
    if (r1 === 'orders' && !r2 && method === 'GET') {
      const rows = await dbq(`
        SELECT so.*, s.name AS supplier_name
        FROM supplier_order so
        JOIN supplier s ON s.sid=so.sid
        WHERE so.owner_uid=$1
        ORDER BY so.soid DESC`, [user.uid])
      return [200, rows]
    }

    // GET /procurement/orders/:soid — single order
    if (r1 === 'orders' && r2 && !segments[3] && method === 'GET') {
      const o = await fetchSO(r2)
      if (!o || o.owner_uid !== user.uid) return [404, { error:'Not found' }]
      return [200, o]
    }

    // POST /procurement/orders — create new order
    if (r1 === 'orders' && !r2 && method === 'POST') {
      const { sid, items, delivery_term, delivery_fee, currency } = body
      if (!sid) return [400, { error:'Supplier required' }]
      const [sup] = await dbq('SELECT * FROM supplier WHERE sid=$1 AND owner_uid=$2', [sid, user.uid])
      if (!sup) return [400, { error:'Unknown supplier' }]
      if (!Array.isArray(items) || !items.length) return [400, { error:'Add at least one product' }]
      if (items.some(it => !Number(it.pid))) return [400, { error:'Select a product in every row' }]
      await assertOwnPids(user.uid, items.map(it => it.pid))
      const now = new Date()
      const order_id = await generateOrderId(sid, user.uid, now.getMinutes())
      const etd = sup.schedule ? calcETD(sup.schedule, delivery_term, now) : null
      // The order and its lines are saved together: a failure leaves nothing behind
      const soid = await withTx(async q => {
        const res = await q(`INSERT INTO supplier_order (owner_uid,sid,order_id,status,delivery_term,delivery_fee,currency,etd)
          VALUES ($1,$2,$3,'New',$4,$5,$6,$7) RETURNING soid`,
          [user.uid, sid, order_id, delivery_term||null, Number(delivery_fee)||0, currency||'AMD', etd])
        const id = res.rows[0].soid
        for (const it of items) {
          await q('INSERT INTO supplier_order_item (soid,pid,qty_ordered,unit_price,currency) VALUES ($1,$2,$3,$4,$5)',
            [id, it.pid, it.qty_ordered||1, it.unit_price||0, it.currency||currency||'AMD'])
        }
        return id
      })
      return [201, await fetchSO(soid)]
    }

    // PATCH /procurement/orders/:soid — update (New status only)
    if (r1 === 'orders' && r2 && !segments[3] && method === 'PATCH') {
      const { items, delivery_term, delivery_fee, currency } = body
      const [o] = await dbq('SELECT * FROM supplier_order WHERE soid=$1 AND owner_uid=$2', [r2, user.uid])
      if (!o) return [404, { error:'Not found' }]
      if (o.status !== 'New') return [400, { error:'Only New orders can be edited' }]
      if (Array.isArray(items)) {
        if (items.some(it => !Number(it.pid))) return [400, { error:'Select a product in every row' }]
        await assertOwnPids(user.uid, items.map(it => it.pid))
      }
      await withTx(async q => {
        if (delivery_term !== undefined) await q('UPDATE supplier_order SET delivery_term=$1 WHERE soid=$2', [delivery_term, r2])
        if (delivery_fee !== undefined) await q('UPDATE supplier_order SET delivery_fee=$1 WHERE soid=$2', [Number(delivery_fee)||0, r2])
        if (currency !== undefined)     await q('UPDATE supplier_order SET currency=$1 WHERE soid=$2', [currency, r2])
        if (Array.isArray(items)) {
          await q('DELETE FROM supplier_order_item WHERE soid=$1', [r2])
          for (const it of items) {
            await q('INSERT INTO supplier_order_item (soid,pid,qty_ordered,unit_price,currency) VALUES ($1,$2,$3,$4,$5)',
              [r2, it.pid, it.qty_ordered||1, it.unit_price||0, it.currency||o.currency||'AMD'])
          }
        }
      })
      return [200, await fetchSO(r2)]
    }

    // POST /procurement/orders/forecast — auto-create New orders from forecast deficit
    if (r1 === 'orders' && r2 === 'draft' && method === 'POST') {
      await syncDraftOrders(user.uid)
      const rows = await dbq(`SELECT so.*, s.name AS supplier_name FROM supplier_order so
        JOIN supplier s ON s.sid=so.sid WHERE so.owner_uid=$1 AND so.status='New' ORDER BY so.soid DESC`, [user.uid])
      return [200, rows]
    }


    if (r1 === 'orders' && r2 && segments[3] === 'submit' && method === 'POST') {
      const [o] = await dbq('SELECT * FROM supplier_order WHERE soid=$1 AND owner_uid=$2', [r2, user.uid])
      if (!o) return [404, { error:'Not found' }]
      if (o.status !== 'New') return [400, { error:'Only New orders can be submitted' }]
      const now = new Date()
      // Recalculate order_id minutes from current time
      const [sup] = await dbq('SELECT * FROM supplier WHERE sid=$1', [o.sid])
      const etd = sup?.schedule ? calcETD(sup.schedule, o.delivery_term, now) : o.etd
      // Update order_id to use submission minutes
      const baseId = o.order_id.slice(0, -2) + String(now.getMinutes()).padStart(2,'0')
      await dbr(`UPDATE supplier_order SET status='Submitted', submitted_at=$1, etd=$2, order_id=$3 WHERE soid=$4`,
        [now.toISOString(), etd, baseId, r2])
      const full = await fetchSO(r2)
      const pdfB64 = await generatePDF('po', full, user)
      await dbr('UPDATE supplier_order SET po_pdf_url=$1 WHERE soid=$2', [pdfB64, r2])
      await notifyStockChange(user.uid)
      return [200, { ...full, po_pdf_url: pdfB64, status:'Submitted' }]
    }

    // POST /procurement/orders/:soid/cancel
    if (r1 === 'orders' && r2 && segments[3] === 'cancel' && method === 'POST') {
      const [o] = await dbq('SELECT * FROM supplier_order WHERE soid=$1 AND owner_uid=$2', [r2, user.uid])
      if (!o) return [404, { error:'Not found' }]
      if (['Accepted','Cancelled'].includes(o.status)) return [400, { error:'Cannot cancel' }]
      await dbr(`UPDATE supplier_order SET status='Cancelled' WHERE soid=$1`, [r2])
      await notifyStockChange(user.uid)
      return [200, await fetchSO(r2)]
    }

    // DELETE /procurement/orders/:soid — hard delete New orders only
    if (r1 === 'orders' && r2 && !segments[3] && method === 'DELETE') {
      const [o] = await dbq('SELECT * FROM supplier_order WHERE soid=$1 AND owner_uid=$2', [r2, user.uid])
      if (!o) return [404, { error:'Not found' }]
      if (o.status !== 'New') return [400, { error:'Only New orders can be deleted' }]
      await dbr('DELETE FROM supplier_order_item WHERE soid=$1', [r2])
      await dbr('DELETE FROM supplier_order WHERE soid=$1', [r2])
      return [200, { deleted: true }]
    }

    // POST /procurement/orders/:soid/accept — accept with reconciliation
    if (r1 === 'orders' && r2 && segments[3] === 'accept' && method === 'POST') {
      const { items_actual, items_added, comments } = body
      const [o] = await dbq('SELECT * FROM supplier_order WHERE soid=$1 AND owner_uid=$2', [r2, user.uid])
      if (!o) return [404, { error:'Not found' }]
      if (o.status !== 'Submitted') return [400, { error:'Only Submitted orders can be accepted' }]
      const added = (items_added||[]).filter(it => it.pid)
      await assertOwnPids(user.uid, added.map(it => it.pid))
      const now = new Date()
      // Quantities, substitutions, the status change and the stock receipt are saved together
      await withTx(async q => {
        for (const it of (items_actual||[])) {
          await q('UPDATE supplier_order_item SET qty_actual=$1 WHERE soiid=$2 AND soid=$3', [it.qty_actual, it.soiid, r2])
        }
        for (const it of added) {
          await q(`INSERT INTO supplier_order_item (soid,pid,qty_ordered,qty_actual,unit_price,currency)
            VALUES ($1,$2,0,$3,$4,$5)`, [r2, it.pid, it.qty_actual||0, it.unit_price||0, it.currency||o.currency||'AMD'])
        }
        await q(`UPDATE supplier_order SET status='Accepted', accepted_at=$1, comments=$2 WHERE soid=$3`,
          [now.toISOString(), comments||null, r2])
        const { rows: lines } = await q('SELECT pid, qty_ordered, qty_actual FROM supplier_order_item WHERE soid=$1', [r2])
        for (const it of lines) {
          const qty = Number(it.qty_actual ?? it.qty_ordered)
          if (qty > 0) {
            await q(`INSERT INTO product_stock (pid, owner_uid, qty, source, source_id, created_at)
              VALUES ($1,$2,$3,'supplier_order',$4,$5)
              ON CONFLICT (pid, owner_uid, source, source_id) DO UPDATE SET qty=$3`,
              [it.pid, user.uid, qty, r2, now.toISOString()])
          }
        }
      })
      const full = await fetchSO(r2)
      // Check for discrepancies
      const hasDiscrepancy = full.items.some(it =>
        it.qty_actual !== null && Number(it.qty_actual) !== Number(it.qty_ordered)
      )
      let reconB64 = null
      if (hasDiscrepancy) {
        reconB64 = await generatePDF('recon', full, user)
        await dbr('UPDATE supplier_order SET recon_pdf_url=$1 WHERE soid=$2', [reconB64, r2])
      }
      return [200, { ...full, status:'Accepted', has_discrepancy:hasDiscrepancy, recon_pdf_url:reconB64 }]
    }

    // GET /procurement/orders/:soid/pdf — serve PO or recon PDF as base64
    if (r1 === 'orders' && r2 && segments[3] === 'pdf' && method === 'GET') {
      const col = segments[4] === 'recon' ? 'recon_pdf_url' : 'po_pdf_url'
      const [row] = await dbq(`SELECT ${col} FROM supplier_order WHERE soid=$1 AND owner_uid=$2`, [r2, user.uid])
      if (!row?.[col]) return [404, { error:'PDF not found' }]
      return [200, { pdf: row[col] }]
    }

    // GET /procurement — product-supplier links for ProductsPage
    if (method === 'GET' && !r1) {
      const products = await dbq(`
        SELECT p.pid, p.name, p.sku, p.expiry_hours,
               u.name AS units, c.name AS category
        FROM product p
        LEFT JOIN units u ON u.unid=p.unid
        LEFT JOIN product_category c ON c.caid=p.caid
        WHERE p.deleted=false AND p.is_package=false AND p.owner_uid=$1 ORDER BY p.name`, [user.uid])
      const links = await dbq(`
        SELECT ps.psid, ps.pid, ps.price, ps.currency,
               s.sid, s.name AS supplier_name
        FROM product_supplier ps
        JOIN supplier s ON s.sid=ps.sid
        WHERE s.owner_uid=$1`, [user.uid])
      const packages = await dbq(`SELECT p.pid, p.name, p.sku, NULL::numeric AS expiry_hours, NULL::text AS units, NULL::text AS category, true AS is_package
        FROM product p WHERE p.is_package=true AND p.deleted=false AND p.owner_uid=$1 ORDER BY p.name`, [user.uid])
      return [200, { products, links, packages }]
    }
    // PATCH /procurement/:pid — update expiry_hours
    if (r1 && method === 'PATCH') {
      const { expiry_hours } = body
      await assertOwnPids(user.uid, [r1])
      await dbr('UPDATE product SET expiry_hours=$1 WHERE pid=$2', [expiry_hours||null, r1])
      return [200, { ok:true }]
    }
  }

  // ── STAFF ─────────────────────────────────────────────────────────────────
  // ── INVITE ─────────────────────────────────────────────────────────────────
  // GET  /invite/:token  — validate token, return {email, employer_name, already_registered}
  // POST /invite/:token  — complete registration (set password + names), auto-link
  if (r0 === 'invite') {
    const crypto = await import('crypto')

    if (r1 && method === 'GET') {
      const [tok] = await dbq(
        `SELECT at.*, u.email, u.employer_uid AS emp_uid,
                (SELECT business_name FROM "user" WHERE uid=u.employer_uid) AS employer_name
         FROM auth_token at JOIN "user" u ON u.uid=at.uid
         WHERE at.token=$1 AND at.purpose='invite' AND at.used=false AND at.expires_at>NOW()`, [r1])
      if (!tok) return [404, { error: 'Invite link is invalid or has expired.' }]
      // Check if a registered (email-verified) account already exists with this email
      const [existing] = await dbq(`SELECT uid, email_verified FROM "user" WHERE email=$1`, [tok.email])
      return [200, {
        email: tok.email,
        employer_name: tok.employer_name || 'your restaurant',
        already_registered: !!(existing?.email_verified),
        uid: tok.uid,
      }]
    }

    if (r1 && method === 'POST') {
      const { first_name, last_name, password } = body
      const [tok] = await dbq(
        `SELECT at.*, u.uid, u.email, u.employer_uid, u.email_verified
         FROM auth_token at JOIN "user" u ON u.uid=at.uid
         WHERE at.token=$1 AND at.purpose='invite' AND at.used=false AND at.expires_at>NOW()`, [r1])
      if (!tok) return [400, { error: 'Invite link is invalid or has expired.' }]

      const empUid = tok.uid  // the employee's own user row (auth_token.uid = the employee)

      if (tok.email_verified) {
        // Already a full account — just mark token used and return a login token
        await dbr('UPDATE auth_token SET used=true WHERE tid=$1', [tok.tid])
        const jwt = signToken({ uid:empUid, email:tok.email, is_manufacturer:false })
        const [u] = await dbq('SELECT * FROM "user" WHERE uid=$1', [empUid])
        return [200, { token:jwt, user:safe(u) }]
      }

      if (!first_name?.trim() || !last_name?.trim()) return [400, { error: 'Name required' }]
      if (!password || password.trim().length < 6) return [400, { error: 'Password must be at least 6 characters' }]

      const hash = await bcrypt.hash(password.trim(), 10)
      await dbr(
        `UPDATE "user" SET first_name=$1, last_name=$2, password_hash=$3,
         email_verified=true, is_employee=true WHERE uid=$4`,
        [first_name.trim(), last_name.trim(), hash, empUid])
      await dbr('UPDATE auth_token SET used=true WHERE tid=$1', [tok.tid])

      const jwt = signToken({ uid:empUid, email:tok.email, is_manufacturer:false })
      const [u] = await dbq('SELECT * FROM "user" WHERE uid=$1', [empUid])
      return [200, { token:jwt, user:safe(u) }]
    }
  }

  if (r0 === 'staff') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]

    const fetchEmployee = async (uid) => {
      const [emp] = await dbq(`SELECT uid, first_name, last_name, email, phone, street_address, city, zip, is_employee, employee_seq FROM "user" WHERE uid=$1`, [uid])
      if (!emp) return null
      const roles  = await dbq(`SELECT r.rid, r.name FROM employee_role er JOIN role r ON r.rid=er.rid WHERE er.uid=$1 ORDER BY r.name`, [uid])
      const skills = await dbq(`SELECT s.skid, s.name FROM employee_skill es JOIN skill s ON s.skid=es.skid WHERE es.uid=$1 ORDER BY s.name`, [uid])
      return { ...emp, roles, skills }
    }

    // GET/POST /staff/self-skills — owner assigns skills to themselves
    if (r1 === 'self-skills') {
      if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
      if (method === 'GET') {
        await ensureAdminSkill(user.uid)
        const rows = await dbq(
          `SELECT s.skid, s.name, s.color FROM employee_skill es
           JOIN skill s ON s.skid=es.skid WHERE es.uid=$1`, [user.uid])
        return [200, rows]
      }
      if (method === 'POST') {
        const { skill_ids } = body
        const admSkid = await ensureAdminSkill(user.uid)
        const [holds] = await dbq('SELECT 1 AS x FROM employee_skill WHERE uid=$1 AND skid=$2', [user.uid, admSkid])
        if (holds && !(skill_ids||[]).map(Number).includes(admSkid) && (await activeAdminCount(user.uid, user.uid)) < 1)
          return [400, { error: 'At least one active administrator is required. Give the Administrator skill to someone else first.' }]
        await dbr('DELETE FROM employee_skill WHERE uid=$1', [user.uid])
        for (const skid of (skill_ids||[])) {
          await dbr('INSERT INTO employee_skill (uid,skid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [user.uid, skid])
        }
        const rows = await dbq(
          `SELECT s.skid, s.name, s.color FROM employee_skill es
           JOIN skill s ON s.skid=es.skid WHERE es.uid=$1`, [user.uid])
        return [200, rows]
      }
    }

    // GET /staff/lookup?email=... — check if a Tanelu user exists with this email
    if (r1 === 'lookup' && method === 'GET') {
      const email = event?.queryStringParameters?.email
      if (!email) return [400, { error: 'email required' }]
      const [found] = await dbq(
        `SELECT uid, first_name, last_name, email, phone, street_address, city, zip, email_verified
         FROM "user" WHERE email=$1 AND employer_uid IS NULL`, [email.toLowerCase()])
      return [200, found || null]
    }

    if (!r1 && method === 'GET') {
      await ensureAdminSkill(user.uid)
      const emps = await dbq(`SELECT uid, first_name, last_name, email, is_employee, employee_seq, email_verified FROM "user" WHERE employer_uid=$1 ORDER BY first_name, last_name`, [user.uid])
      const result = []
      for (const e of emps) {
        const roles  = await dbq(`SELECT r.name FROM employee_role er JOIN role r ON r.rid=er.rid WHERE er.uid=$1 ORDER BY r.name`, [e.uid])
        const skills = await dbq(`SELECT s.name FROM employee_skill es JOIN skill s ON s.skid=es.skid WHERE es.uid=$1 ORDER BY s.name`, [e.uid])
        result.push({ ...e, roles: roles.map(r=>r.name), skills: skills.map(s=>s.name), email_verified: e.email_verified })
      }
      return [200, result]
    }

    if (!r1 && method === 'POST') {
      const { first_name, last_name, email, phone, street_address, city, zip, is_employee: isEmp, role_ids, skill_ids } = body
      if (!first_name || !last_name) return [400, { error: 'First and last name required' }]
      const [{ max }] = await dbq(`SELECT COALESCE(MAX(employee_seq),0) AS max FROM "user" WHERE employer_uid=$1`, [user.uid])
      const seq = Number(max) + 1

      let newUid

      // If email provided, check for any existing user with this email (verified or not)
      if (email) {
        const [existing] = await dbq(`SELECT uid, employer_uid FROM "user" WHERE email=$1`, [email.toLowerCase()])
        if (existing) {
          if (existing.employer_uid && String(existing.employer_uid) !== String(user.uid)) {
            return [409, { error: 'This email is already linked to a different restaurant' }]
          }
          // Link existing user — do NOT create a new row
          await dbr(`UPDATE "user" SET employer_uid=$1, employee_seq=$2, is_employee=true WHERE uid=$3`,
            [user.uid, seq, existing.uid])
          newUid = existing.uid
        }
      }

      if (!newUid) {
        // No existing user found — create a brand new employee-only record
        const res = await dbr(
          `INSERT INTO "user" (first_name,last_name,email,phone,street_address,city,zip,is_employee,employer_uid,employee_seq,password_hash,email_verified)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'$2b$10$xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',false) RETURNING uid`,
          [first_name, last_name, email||null, phone||null, street_address||null, city||null, zip||null, !!isEmp, user.uid, seq])
        newUid = res.rows[0].uid
      }

      for (const rid  of (role_ids  ||[])) await dbr('INSERT INTO employee_role  (uid,rid)  VALUES ($1,$2) ON CONFLICT DO NOTHING', [newUid, rid])
      for (const skid of (skill_ids ||[])) await dbr('INSERT INTO employee_skill (uid,skid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [newUid, skid])

      // Send invite email if this is a new (unverified) employee with an email address
      const [newEmp] = await dbq('SELECT email_verified, email FROM "user" WHERE uid=$1', [newUid])
      if (newEmp?.email && !newEmp.email_verified) {
        const inviteToken = randomBytes(32).toString('hex')
        await dbr(
          `INSERT INTO auth_token (uid, token, purpose, expires_at)
           VALUES ($1, $2, 'invite', NOW() + INTERVAL '7 days')`,
          [newUid, inviteToken])
        const [owner] = await dbq('SELECT business_name, first_name FROM "user" WHERE uid=$1', [user.uid])
        const restaurantName = owner?.business_name || owner?.first_name || 'your restaurant'
        await sendMail(
          newEmp.email,
          `You've been invited to join ${restaurantName} on Tanelu`,
          `Hi,\n\nYou've been added as a team member at ${restaurantName}.\n\nClick the link below to set up your account:\n${APP_URL}#invite/${inviteToken}\n\nThis link expires in 7 days.\n\nTanelu`,
          mailHtml(
            `You're invited to join ${restaurantName}`,
            `You've been added as a team member at <strong>${restaurantName}</strong> on Tanelu. Click below to set up your account and access your roster and schedule.`,
            `${APP_URL}#invite/${inviteToken}`,
            'Set up my account'
          )
        )
      }

      return [201, await fetchEmployee(newUid)]
    }

    // POST /staff/:uid/invite — resend invite to an unverified employee
    if (r1 && r2 === 'invite' && method === 'POST') {
      const [emp] = await dbq('SELECT * FROM "user" WHERE uid=$1 AND employer_uid=$2', [r1, user.uid])
      if (!emp) return [404, { error: 'Employee not found' }]
      if (emp.email_verified) return [400, { error: 'This employee already has a verified account' }]
      if (!emp.email) return [400, { error: 'No email address on file for this employee' }]
      await dbr(`UPDATE auth_token SET used=true WHERE uid=$1 AND purpose='invite'`, [r1])
      const inviteToken = randomBytes(32).toString('hex')
      await dbr(`INSERT INTO auth_token (uid,token,purpose,expires_at) VALUES ($1,$2,'invite',NOW()+INTERVAL '7 days')`, [r1, inviteToken])
      const [owner] = await dbq('SELECT business_name, first_name FROM "user" WHERE uid=$1', [user.uid])
      const restaurantName = owner?.business_name || owner?.first_name || 'your restaurant'
      await sendMail(emp.email,
        `Invitation to join ${restaurantName} on Tanelu`,
        `Hi,\n\nHere is your updated invite link:\n${APP_URL}#invite/${inviteToken}\n\nThis link expires in 7 days.\n\nTanelu`,
        mailHtml(`Join ${restaurantName} on Tanelu`,
          `You've been added as a team member at <strong>${restaurantName}</strong>. Click below to set up your account.`,
          `${APP_URL}#invite/${inviteToken}`, 'Set up my account'))
      return [200, { sent: true }]
    }

    if (r1 && method === 'PATCH') {
      const { first_name, last_name, email, phone, street_address, city, zip, is_employee: isEmp, role_ids, skill_ids } = body
      const [emp] = await dbq('SELECT uid FROM "user" WHERE uid=$1 AND employer_uid=$2', [r1, user.uid])
      if (!emp) return [404, { error: 'Employee not found' }]
      const sets = { first_name, last_name, email, phone, street_address, city, zip }
      for (const [col, val] of Object.entries(sets)) {
        if (val !== undefined) await dbr(`UPDATE "user" SET ${col}=$1 WHERE uid=$2`, [val||null, r1])
      }
      if (isEmp !== undefined) await dbr('UPDATE "user" SET is_employee=$1 WHERE uid=$2', [!!isEmp, r1])
      if (Array.isArray(role_ids)) {
        await dbr('DELETE FROM employee_role WHERE uid=$1', [r1])
        for (const rid  of role_ids)  await dbr('INSERT INTO employee_role  (uid,rid)  VALUES ($1,$2) ON CONFLICT DO NOTHING', [r1, rid])
      }
      if (Array.isArray(skill_ids)) {
        const admSkid = await ensureAdminSkill(user.uid)
        const [holds] = await dbq('SELECT 1 AS x FROM employee_skill WHERE uid=$1 AND skid=$2', [r1, admSkid])
        if (holds && !skill_ids.map(Number).includes(admSkid) && (await activeAdminCount(user.uid, Number(r1))) < 1)
          return [400, { error: 'At least one active administrator is required. Give the Administrator skill to someone else first.' }]
        await dbr('DELETE FROM employee_skill WHERE uid=$1', [r1])
        for (const skid of skill_ids) await dbr('INSERT INTO employee_skill (uid,skid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [r1, skid])
      }
      return [200, await fetchEmployee(r1)]
    }

    if (!r1 && method === 'DELETE') {
      const { ids } = body
      if (!Array.isArray(ids)||!ids.length) return [400, { error: 'ids required' }]
      for (const uid of ids) {
        const [emp] = await dbq('SELECT uid, email_verified, password_hash FROM "user" WHERE uid=$1 AND employer_uid=$2', [uid, user.uid])
        if (!emp) continue
        const admSkid = await ensureAdminSkill(user.uid)
        const [isAdm] = await dbq('SELECT 1 AS x FROM employee_skill WHERE uid=$1 AND skid=$2', [uid, admSkid])
        if (isAdm && (await activeAdminCount(user.uid, uid)) < 1)
          return [400, { error: 'This person is the only active administrator. Give the Administrator skill to someone else before removing them.' }]
        await dbr('DELETE FROM employee_role  WHERE uid=$1', [uid])
        await dbr('DELETE FROM employee_skill WHERE uid=$1', [uid])
        // If this is a real Tanelu account (email verified), just unlink — don't delete the row
        if (emp.email_verified || (emp.password_hash && !emp.password_hash.includes('xxxxxxxxxxx'))) {
          await dbr('UPDATE "user" SET employer_uid=NULL, employee_seq=NULL, is_employee=false WHERE uid=$1', [uid])
        } else {
          // Employee-only record (invited, never signed up): remove what points at it, then delete the row.
          // If something else still references it (e.g. past orders), just unlink it instead of failing.
          try {
            await dbr('DELETE FROM auth_token WHERE uid=$1', [uid])
            await dbr('DELETE FROM roster_slot WHERE uid=$1', [uid])
            await dbr('DELETE FROM address_book WHERE uid=$1', [uid])
            await dbr('UPDATE process_run_step SET uid=NULL WHERE uid=$1', [uid])
            await dbr('UPDATE process_run SET started_by=NULL WHERE started_by=$1', [uid])
            await dbr('DELETE FROM "user" WHERE uid=$1', [uid])
          } catch (e) {
            if (e?.code !== '23503') throw e
            await dbr('UPDATE "user" SET employer_uid=NULL, employee_seq=NULL, is_employee=false WHERE uid=$1', [uid])
          }
        }
      }
      return [200, { deleted: ids }]
    }
  }

  // ── ROLES ──────────────────────────────────────────────────────────────────
  if (r0 === 'roles') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    const PALETTE = ['#7c3aed','#0891b2','#059669','#dc2626','#d97706','#db2777','#2563eb','#65a30d']
    const fetchRole = async (rid) => {
      const [role] = await dbq('SELECT * FROM role WHERE rid=$1', [rid])
      if (!role) return null
      const skills = await dbq(`SELECT s.skid, s.name, s.duration, s.duration_unit, s.dep_type, s.dep_skid, s.color FROM role_skill rs JOIN skill s ON s.skid=rs.skid WHERE rs.rid=$1 ORDER BY s.name`, [rid])
      return { ...role, skills }
    }
    if (method === 'GET') {
      const roles = await dbq('SELECT * FROM role WHERE owner_uid=$1 ORDER BY name', [user.uid])
      const result = []
      for (const ro of roles) {
        const skills = await dbq(`SELECT s.skid, s.name, s.duration, s.duration_unit, s.dep_type, s.dep_skid, s.color FROM role_skill rs JOIN skill s ON s.skid=rs.skid WHERE rs.rid=$1 ORDER BY s.name`, [ro.rid])
        result.push({ ...ro, skills })
      }
      return [200, result]
    }
    if (!r1 && method === 'POST') {
      const { name, skill_ids } = body
      if (!name?.trim()) return [400, { error: 'Role name required' }]
      // Auto-assign color from palette
      const existing = await dbq('SELECT color FROM role WHERE owner_uid=$1', [user.uid])
      const usedColors = existing.map(r=>r.color)
      const color = PALETTE.find(c=>!usedColors.includes(c)) || PALETTE[existing.length % PALETTE.length]
      const res = await dbr('INSERT INTO role (owner_uid,name,color) VALUES ($1,$2,$3) ON CONFLICT (owner_uid,name) DO UPDATE SET name=EXCLUDED.name RETURNING rid', [user.uid, name.trim(), color])
      const rid = res.rows[0].rid
      if (Array.isArray(skill_ids)) {
        await dbr('DELETE FROM role_skill WHERE rid=$1', [rid])
        for (const skid of skill_ids) {
          await dbr('INSERT INTO role_skill (rid,skid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [rid, skid])
          // Assign role color to skill if skill has no color yet
          await dbr('UPDATE skill SET color=$1 WHERE skid=$2 AND color IS NULL', [color, skid])
        }
      }
      return [201, await fetchRole(rid)]
    }
    if (r1 && method === 'PATCH') {
      const { name, skill_ids } = body
      const [role] = await dbq('SELECT * FROM role WHERE rid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!role) return [404, { error: 'Role not found' }]
      if (name !== undefined) await dbr('UPDATE role SET name=$1 WHERE rid=$2', [name.trim(), r1])
      if (Array.isArray(skill_ids)) {
        await dbr('DELETE FROM role_skill WHERE rid=$1', [r1])
        for (const skid of skill_ids) {
          await dbr('INSERT INTO role_skill (rid,skid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [r1, skid])
          await dbr('UPDATE skill SET color=$1 WHERE skid=$2 AND color IS NULL', [role.color, skid])
        }
      }
      return [200, await fetchRole(r1)]
    }
    if (method === 'DELETE') {
      const { ids } = body
      if (!Array.isArray(ids)||!ids.length) return [400, { error: 'ids required' }]
      for (const rid of ids) {
        await dbr('DELETE FROM role_skill    WHERE rid=$1', [rid])
        await dbr('DELETE FROM employee_role WHERE rid=$1', [rid])
        await dbr('DELETE FROM role WHERE rid=$1 AND owner_uid=$2', [rid, user.uid])
      }
      await dbr(`DELETE FROM skill WHERE owner_uid=$1 AND skid NOT IN (SELECT skid FROM role_skill) AND skid NOT IN (SELECT skid FROM employee_skill) AND created_at < NOW() - INTERVAL '30 days'`, [user.uid])
      return [200, { deleted: ids }]
    }
  }

  // ── SKILLS ─────────────────────────────────────────────────────────────────
  // GET /my-skills — the signed-in user's own skills (staff can't list the restaurant's skills)
  if (r0 === 'my-skills' && method === 'GET') {
    if (!user) return [401, { error: 'Unauthorized' }]
    return [200, await dbq(`SELECT s.* FROM employee_skill es JOIN skill s ON s.skid=es.skid WHERE es.uid=$1 ORDER BY s.name`, [user.uid])]
  }

  if (r0 === 'skills') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (method === 'GET') {
      await ensureAdminSkill(user.uid)
      return [200, await dbq('SELECT * FROM skill WHERE owner_uid=$1 ORDER BY name', [user.uid])]
    }
    if (method === 'POST') {
      const { name, duration, duration_unit, dep_type, dep_skid } = body
      if (!name?.trim()) return [400, { error: 'Skill name required' }]
      if (duration != null && Number(duration) < 0) return [400, { error: 'Duration may not be negative' }]
      const res = await dbr(
        `INSERT INTO skill (owner_uid,name,duration,duration_unit,dep_type,dep_skid)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (owner_uid,name) DO UPDATE SET name=EXCLUDED.name RETURNING *`,
        [user.uid, name.trim(), duration||null, duration_unit||'minutes', dep_type||null, dep_skid||null])
      return [201, res.rows[0]]
    }
    if (r1 && method === 'PATCH') {
      const { name, duration, duration_unit, dep_type, dep_skid } = body
      if (duration != null && Number(duration) < 0) return [400, { error: 'Duration may not be negative' }]
      const [cur] = await dbq('SELECT name FROM skill WHERE skid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!cur) return [404, { error: 'Not found' }]
      if (cur.name === ADMIN_SKILL) return [400, { error: 'The Administrator skill is built in and cannot be edited' }]
      if (name !== undefined && String(name).trim() === ADMIN_SKILL) return [400, { error: '"Administrator" is a reserved skill name' }]
      const sets = [], vals = [r1]
      if (name          !== undefined) { sets.push(`name=$${vals.length+1}`);          vals.push(name.trim()) }
      if (duration      !== undefined) { sets.push(`duration=$${vals.length+1}`);      vals.push(duration||null) }
      if (duration_unit !== undefined) { sets.push(`duration_unit=$${vals.length+1}`); vals.push(duration_unit) }
      if (dep_type      !== undefined) { sets.push(`dep_type=$${vals.length+1}`);      vals.push(dep_type||null) }
      if (dep_skid      !== undefined) { sets.push(`dep_skid=$${vals.length+1}`);      vals.push(dep_skid||null) }
      if (sets.length) await dbr(`UPDATE skill SET ${sets.join(',')} WHERE skid=$1`, vals)
      const [s] = await dbq('SELECT * FROM skill WHERE skid=$1', [r1])
      return [200, s]
    }
    if (method === 'DELETE') {
      const { ids, force } = body
      if (!Array.isArray(ids)||!ids.length) return [400, { error: 'ids required' }]
      const blocked = []
      for (const skid of ids) {
        const [sk0] = await dbq('SELECT name FROM skill WHERE skid=$1 AND owner_uid=$2', [skid, user.uid])
        if (sk0?.name === ADMIN_SKILL) { blocked.push({ skid, reason: 'The Administrator skill is built in and cannot be deleted' }); continue }
        // Check usage in process steps
        const [inProcess] = await dbq(
          `SELECT p.name FROM process_skill ps JOIN process p ON p.procid=ps.procid WHERE ps.skid=$1 LIMIT 1`, [skid])
        if (inProcess) { blocked.push({ skid, reason: `Used in process "${inProcess.name}"` }); continue; }
        // Check usage by employees (excluding owner self-assignment)
        const [inEmployee] = await dbq(
          `SELECT u.first_name, u.last_name FROM employee_skill es
           JOIN "user" u ON u.uid=es.uid
           WHERE es.skid=$1 AND u.employer_uid=$2 LIMIT 1`, [skid, user.uid])
        if (inEmployee && !force) {
          blocked.push({ skid, reason: `Assigned to ${inEmployee.first_name} ${inEmployee.last_name}` }); continue;
        }
        await dbr('DELETE FROM role_skill     WHERE skid=$1', [skid])
        await dbr('DELETE FROM employee_skill WHERE skid=$1', [skid])
        await dbr('DELETE FROM skill WHERE skid=$1 AND owner_uid=$2', [skid, user.uid])
      }
      if (blocked.length) return [409, { error: 'Some skills are in use', blocked }]
      return [200, { deleted: ids }]
    }
  }

  // ── PROCESSES (v12) ────────────────────────────────────────────────────────
  if (r0 === 'processes') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    const fetchProcess = async (procid) => {
      const [proc] = await dbq('SELECT * FROM process WHERE procid=$1', [procid])
      if (!proc) return null
      const skills = await dbq(
        `SELECT ps.psid, ps.seq, ps.duration, ps.duration_unit, ps.dep_type, ps.dep_psid,
                ps.recur_every, ps.recur_unit, ps.recur_times,
                s.skid, s.name, s.color
         FROM process_skill ps JOIN skill s ON s.skid=ps.skid
         WHERE ps.procid=$1 ORDER BY ps.seq`, [procid])
      const items = await dbq(
        `SELECT pi.piid, pi.rid, r.name AS item_name, r.price, r.currency,
                u.name AS units
         FROM process_item pi
         JOIN recipe r ON r.rid=pi.rid AND r.deleted=false
         LEFT JOIN units u ON u.unid=r.unid
         WHERE pi.procid=$1 ORDER BY r.name`, [procid])
      return { ...proc, skills, items }
    }
    if (!r1 && method === 'GET') {
      const procs = await dbq('SELECT * FROM process WHERE owner_uid=$1 ORDER BY name', [user.uid])
      const result = []
      for (const p of procs) {
        const skills = await dbq(
          `SELECT ps.psid, ps.seq, ps.duration, ps.duration_unit, ps.dep_type, ps.dep_psid,
                  ps.recur_every, ps.recur_unit, ps.recur_times,
                  s.skid, s.name, s.color
           FROM process_skill ps JOIN skill s ON s.skid=ps.skid WHERE ps.procid=$1 ORDER BY ps.seq`, [p.procid])
        result.push({ ...p, skills })
      }
      return [200, result]
    }
    if (!r1 && method === 'POST') {
      const { name } = body
      if (!name?.trim()) return [400, { error: 'Name required' }]
      const res = await dbr('INSERT INTO process (owner_uid,name) VALUES ($1,$2) RETURNING *', [user.uid, name.trim()])
      return [201, await fetchProcess(res.rows[0].procid)]
    }
    if (r1 && method === 'PATCH') {
      const { name, skills } = body
      const [proc] = await dbq('SELECT * FROM process WHERE procid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!proc) return [404, { error: 'Not found' }]
      if (name !== undefined) await dbr('UPDATE process SET name=$1 WHERE procid=$2', [name.trim(), r1])
      if (Array.isArray(skills)) {
        // Block step changes if an active run exists — changes apply to future runs only
        const [activeRun] = await dbq(
          `SELECT prid FROM process_run WHERE procid=$1 AND status IN ('running','paused') LIMIT 1`, [r1])
        if (activeRun) return [409, { error: 'This process has an active run. Stop it before editing its steps.' }]
        // Validate durations before touching the DB
        for (const s of skills) {
          if (s.duration != null && Number(s.duration) < 0)
            return [400, { error: `Duration for step "${s.name||s.skid}" may not be negative` }]
        }
        // Remove step history for non-active runs so the FK won't block the skill delete
        // (active runs are already blocked above; stopped/completed runs are safe to clean up)
        await dbr(`DELETE FROM process_run_step WHERE psid IN (
          SELECT psid FROM process_skill WHERE procid=$1)`, [r1])
        await dbr('DELETE FROM process_skill WHERE procid=$1', [r1])
        // First pass: insert all rows to get psids
        const inserted = []
        for (const [i, s] of skills.entries()) {
          const res = await dbr(
            `INSERT INTO process_skill (procid,skid,seq,duration,duration_unit,recur_every,recur_unit,recur_times) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING psid`,
            [r1, s.skid, i+1, s.duration||null, s.duration_unit||'minutes', s.recur_every||null, s.recur_unit||'hours', s.recur_times||null])
          inserted.push({ ...s, psid: res.rows[0].psid, idx: i })
        }
        // Second pass: set dep_psid by matching dep_seq reference
        for (const [i, s] of skills.entries()) {
          if (s.dep_type && s.dep_seq != null) {
            const depRow = inserted.find(x=>x.idx===Number(s.dep_seq)-1)
            if (depRow) {
              await dbr('UPDATE process_skill SET dep_type=$1, dep_psid=$2 WHERE psid=$3',
                [s.dep_type, depRow.psid, inserted[i].psid])
            }
          }
        }
      }
      return [200, await fetchProcess(r1)]
    }
    // GET /processes/:procid/suggested-items
    if (r1 && r2 === 'suggested-items' && method === 'GET') {
      const ownerUid = user?.is_manufacturer ? user.uid : user?.employer_uid
      if (!ownerUid) return [403, { error: 'Not associated with a restaurant' }]
      const byProcid = await dbq(
        `SELECT r.rid, r.name, r.price, r.currency, u.name AS units, NULL AS volume, NULL AS equipment_name
         FROM recipe r LEFT JOIN units u ON u.unid=r.unid
         WHERE r.procid=$1 AND r.deleted=false ORDER BY r.name`, [r1])
      const byEquipment = await dbq(
        `SELECT DISTINCT r.rid, r.name, r.price, r.currency, u.name AS units,
                ei.volume, eq.name AS equipment_name
         FROM equipment_item ei
         JOIN recipe r ON r.rid=ei.rid AND r.deleted=false
         JOIN equipment eq ON eq.eid=ei.eid
         LEFT JOIN units u ON u.unid=r.unid
         WHERE eq.owner_uid=$1 ORDER BY r.name`, [ownerUid])
      const seen = new Set(); const items = []
      for (const row of [...byProcid, ...byEquipment]) {
        if (!seen.has(row.rid)) { seen.add(row.rid); items.push(row); }
      }
      return [200, items]
    }

    if (r1 && method === 'DELETE') {
      // process_run_step → process_run → process_skill → process_item → process
      // Null out order.prid first to avoid FK violation
      await dbr(`UPDATE "order" SET prid=NULL WHERE prid IN (
        SELECT prid FROM process_run WHERE procid=$1)`, [r1])
      await dbr(`DELETE FROM process_run_step WHERE prid IN (
        SELECT prid FROM process_run WHERE procid=$1)`, [r1])
      await dbr('DELETE FROM process_run   WHERE procid=$1', [r1])
      await dbr('DELETE FROM process_skill WHERE procid=$1', [r1])
      await dbr('DELETE FROM process_item  WHERE procid=$1', [r1])
      await dbr('DELETE FROM process WHERE procid=$1 AND owner_uid=$2', [r1, user.uid])
      return [200, { deleted: Number(r1) }]
    }

    // PATCH /processes/:procid/items — set items for a process
    if (r1 && r2 === 'items' && method === 'PATCH') {
      const [proc] = await dbq('SELECT procid FROM process WHERE procid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!proc) return [404, { error: 'Not found' }]
      // Ensure table exists (safe to run every time)
      await dbr(`CREATE TABLE IF NOT EXISTS process_item (
        piid   SERIAL PRIMARY KEY,
        procid INTEGER NOT NULL REFERENCES process(procid) ON DELETE CASCADE,
        rid    INTEGER NOT NULL REFERENCES recipe(rid) ON DELETE CASCADE,
        UNIQUE(procid, rid)
      )`)
      const { item_ids } = body
      await assertOwnRids(user.uid, item_ids||[])
      await dbr('DELETE FROM process_item WHERE procid=$1', [r1])
      for (const rid of (item_ids||[])) {
        await dbr('INSERT INTO process_item (procid,rid) VALUES ($1,$2) ON CONFLICT DO NOTHING', [r1, Number(rid)])
      }
      const result = await fetchProcess(r1)
      console.log('process_item result items=%j', result?.items)
      return [200, result]
    }

    // POST /processes/:procid/run — start a process execution
    if (r1 && r2 === 'run' && method === 'POST') {
      if (!user) return [401, { error: 'Unauthorized' }]
      const ownerUid = user.is_manufacturer ? user.uid : user.employer_uid
      if (!ownerUid) return [403, { error: 'Not associated with a restaurant' }]
      const { scheduled_at, ignore_hours } = body

      const [proc] = await dbq('SELECT * FROM process WHERE procid=$1 AND owner_uid=$2', [r1, ownerUid])
      if (!proc) {
        // Debug: check if process exists at all
        const [any] = await dbq('SELECT procid, owner_uid FROM process WHERE procid=$1', [r1])
        console.error(`Process not found: procid=${r1} ownerUid=${ownerUid} user.uid=${user.uid} user.is_manufacturer=${user.is_manufacturer} user.employer_uid=${user.employer_uid} foundAny=${JSON.stringify(any)}`)
        return [404, { error: `Process not found (procid=${r1}, ownerUid=${ownerUid})` }]
      }

      // Get all steps with their skill requirements
      const steps = await dbq(
        `SELECT ps.*, s.name AS skill_name, s.dep_skid, s.color
         FROM process_skill ps JOIN skill s ON s.skid=ps.skid
         WHERE ps.procid=$1 ORDER BY ps.seq`, [r1])
      if (!steps.length) return [400, { error: 'Process has no steps' }]

      const startAt = scheduled_at ? new Date(scheduled_at) : new Date()
      const todayStr = startAt.toISOString().split('T')[0]
      const warnings = []

      // ── Validation 1: Employee availability ───────────────────────────────────
      for (const step of steps) {
        // Tier 1: employees with this skill who have an approved roster slot today
        const onRoster = await dbq(
          `SELECT DISTINCT rs.uid FROM roster_slot rs
           JOIN employee_skill es ON es.uid=rs.uid
           WHERE es.skid=$1 AND rs.slot_date=$2
             AND rs.roid IN (SELECT roid FROM roster WHERE owner_uid=$3 AND status='approved')
           UNION
           SELECT DISTINCT er.uid FROM employee_role er
           JOIN role_skill rs2 ON rs2.rid=er.rid
           JOIN roster_slot rsl ON rsl.uid=er.uid
           WHERE rs2.skid=$1 AND rsl.slot_date=$2
             AND rsl.roid IN (SELECT roid FROM roster WHERE owner_uid=$3 AND status='approved')`,
          [step.skid, todayStr, ownerUid])

        if (onRoster.length) continue  // someone is on roster with this skill — OK

        // Tier 2: any employee OR the owner linked to this restaurant who has the skill
        const anyEmployee = await dbq(
          `SELECT DISTINCT u.uid FROM "user" u
           JOIN employee_skill es ON es.uid=u.uid
           WHERE es.skid=$1 AND (u.employer_uid=$2 OR u.uid=$2)
           UNION
           SELECT DISTINCT u.uid FROM "user" u
           JOIN employee_role er ON er.uid=u.uid
           JOIN role_skill rs2 ON rs2.rid=er.rid
           WHERE rs2.skid=$1 AND (u.employer_uid=$2 OR u.uid=$2)`,
          [step.skid, ownerUid])

        if (!anyEmployee.length) {
          warnings.push({
            type: 'employee_unavailable',
            message: `No employee with the skill "${step.skill_name}" is linked to this restaurant.`,
            action: 'schedule_or_cancel',
            step: step.skill_name,
          })
        } else {
          // Employees exist but none have a roster slot today — softer warning
          warnings.push({
            type: 'employee_no_slot',
            message: `No employee with the skill "${step.skill_name}" has a roster slot for today. ${anyEmployee.length} employee(s) have this skill.`,
            action: 'schedule_or_ignore_or_cancel',
            step: step.skill_name,
          })
        }
      }

      // ── Validation 2: Working hours ───────────────────────────────────────────
      if (!ignore_hours) {
        const [owner] = await dbq('SELECT schedule FROM "user" WHERE uid=$1', [ownerUid])
        const schedule = owner?.schedule || {}
        const DAY_NAMES = ['sun','mon','tue','wed','thu','fri','sat']
        const dow = new Date(todayStr+'T00:00:00Z').getUTCDay()
        const dayKey = DAY_NAMES[dow]
        const periods = schedule[dayKey]?.periods || []
        if (periods.length) {
          const lastClose = periods[periods.length-1].to || '23:59'
          const [closeH, closeM] = lastClose.split(':').map(Number)
          const closeMinutes = closeH*60 + closeM
          const totalDuration = steps.reduce((s,st)=>{
            const d = Number(st.duration)||0
            if (st.duration_unit==='hours') return s+d*60
            if (st.duration_unit==='seconds') return s+d/60
            return s+d
          }, 0)
          const startMinutes = startAt.getUTCHours()*60 + startAt.getUTCMinutes()
          if (startMinutes + totalDuration > closeMinutes) {
            warnings.push({
              type: 'exceeds_hours',
              message: `The process is due to complete after closing time (${lastClose}). The process will take ${Math.round(totalDuration)} minutes.`,
              action: 'schedule_or_ignore_or_cancel',
              suggested_start: new Date(new Date(todayStr+'T00:00:00Z').getTime() + (closeMinutes-totalDuration)*60000).toISOString(),
            })
          }
        }
      }

      // Return warnings without starting if blocking conditions exist
      if (warnings.length && !body.confirmed) {
        return [200, { warnings, requires_confirmation: true }]
      }

      if (Array.isArray(body.run_items)) await assertOwnRids(ownerUid, body.run_items.map(it => it.rid))
      // Create the run
      const runRes = await dbr(
        `INSERT INTO process_run (procid,owner_uid,started_by,status,scheduled_at,started_at)
         VALUES ($1,$2,$3,'in_progress',$4,NOW()) RETURNING prid`,
        [r1, ownerUid, user.uid, scheduled_at||null])
      const prid = runRes.rows[0].prid

      // Create pending steps
      for (const step of steps) {
        // Assign employee: find one with this skill on roster
        const [assignee] = await dbq(
          `SELECT DISTINCT rs.uid FROM roster_slot rs
           JOIN employee_skill es ON es.uid=rs.uid
           WHERE es.skid=$1 AND rs.slot_date=$2
             AND rs.roid IN (SELECT roid FROM roster WHERE owner_uid=$3 AND status='approved')
           LIMIT 1`, [step.skid, todayStr, ownerUid])
        const assignedUid = assignee?.uid || null

        // First step with no dependency starts immediately
        const stepStatus = (!step.dep_psid && step.seq===1) ? 'in_progress' : 'pending'
        const startedAt = stepStatus==='in_progress' ? 'NOW()' : 'NULL'
        await dbr(
          `INSERT INTO process_run_step (prid,psid,uid,status,started_at)
           VALUES ($1,$2,$3,$4,${stepStatus==='in_progress'?'NOW()':'NULL'})`,
          [prid, step.psid, assignedUid, stepStatus])
      }

      // Notify first step assignee
      const firstStep = steps[0]
      const [firstAssignee] = await dbq(
        `SELECT prs.uid, u.email, u.first_name FROM process_run_step prs
         JOIN process_skill ps ON ps.psid=prs.psid
         JOIN "user" u ON u.uid=prs.uid WHERE prs.prid=$1 AND ps.seq=1
         AND prs.uid IS NOT NULL LIMIT 1`,
        [prid])

      const [runData] = await dbq('SELECT pr.*, p.name AS process_name FROM process_run pr JOIN process p ON p.procid=pr.procid WHERE pr.prid=$1', [prid])
      const allSteps = await dbq(
        `SELECT prs.*, ps.seq, ps.duration, ps.duration_unit, s.name AS skill_name, s.color,
                u.first_name, u.last_name
         FROM process_run_step prs
         JOIN process_skill ps ON ps.psid=prs.psid
         JOIN skill s ON s.skid=ps.skid
         LEFT JOIN "user" u ON u.uid=prs.uid
         WHERE prs.prid=$1 ORDER BY ps.seq`, [prid])

      // Store selected items + quantities for this run
      const { run_items } = body  // [{rid, qty}]
      if (Array.isArray(run_items) && run_items.length) {
        await dbr(`CREATE TABLE IF NOT EXISTS process_run_item (
          prid INTEGER NOT NULL REFERENCES process_run(prid) ON DELETE CASCADE,
          rid  INTEGER NOT NULL REFERENCES recipe(rid) ON DELETE CASCADE,
          qty  NUMERIC(10,3) NOT NULL DEFAULT 1,
          PRIMARY KEY (prid, rid)
        )`)
        for (const it of run_items) {
          await dbr('INSERT INTO process_run_item (prid,rid,qty) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
            [prid, it.rid, it.qty||1])
        }
        // Products are consumed when the process starts (declared quantity × recipe contents)
        await dbr(
          `INSERT INTO product_stock (pid, owner_uid, qty, source, source_id, created_at)
           SELECT rp.pid, $2, -SUM(pri.qty * rp.qty), 'run', $1, NOW()
           FROM process_run_item pri JOIN recipe_product rp ON rp.rid=pri.rid
           WHERE pri.prid=$1 GROUP BY rp.pid
           ON CONFLICT (pid, owner_uid, source, source_id) DO UPDATE SET qty=EXCLUDED.qty`, [prid, ownerUid])

        // Create a Stock order automatically for this run
        // Calculate ETA = sum of all step durations in this process
        const totalMins = allSteps.reduce((sum, s) => {
          const d = Number(s.duration)||0
          if (s.duration_unit==='hours')   return sum + d*60
          if (s.duration_unit==='seconds') return sum + d/60
          return sum + d
        }, 0)
        const etaMs = new Date(runData.started_at).getTime() + totalMins*60000
        const etaTime = new Date(etaMs).toTimeString().slice(0,5)

        // Find the first menu owned by this restaurant to attach the order to
        const [menu] = await dbq(
          `SELECT mid FROM menu WHERE owner_uid=$1 AND available=true ORDER BY mid LIMIT 1`,
          [ownerUid])

        if (menu) {
          // Create stock order
          const orderRes = await dbr(
            `INSERT INTO "order" (owner_uid, mid, pickup, fulfillment, status, prid, walkin_name)
             VALUES ($1,$2,true,'stock','Preparing',$3,'Stock order') RETURNING oid`,
            [ownerUid, menu.mid, prid])
          const oid = orderRes.rows[0].oid

          // Add order items
          for (const it of run_items) {
            const [recipe] = await dbq('SELECT price FROM recipe WHERE rid=$1', [it.rid])
            await dbr(
              `INSERT INTO order_item (oid, rid, qty, price) VALUES ($1,$2,$3,$4)
               ON CONFLICT DO NOTHING`,
              [oid, it.rid, it.qty||1, recipe?.price||0])
          }
        }
      }

      await notifyStockChange(ownerUid)
      return [201, { ...runData, steps: allSteps, warnings }]
    }
  }

  // ── PRODUCTION (capacity chart on the Orders tab) ───────────────────────────────
  if (r0 === 'production') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]

    // GET /production — running batches (plus recently finished ones with a shortfall), the equipment each
    // item is made on, and the Board of Arrivals reservations against every item.
    if (!r1 && method === 'GET') {
      const runs = await dbq(
        `SELECT pr.prid, pr.procid, pr.status, pr.started_at, pr.completed_at, p.name AS process_name
         FROM process_run pr JOIN process p ON p.procid=pr.procid
         WHERE pr.owner_uid=$1 AND (pr.status IN ('in_progress','on_hold')
            OR (pr.completed_at >= NOW() - INTERVAL '24 hours' AND EXISTS (
                  SELECT 1 FROM boa_reservation b WHERE b.prid=pr.prid AND b.shortfall > 0 AND b.shortfall_state='open')))
         ORDER BY pr.prid`, [user.uid])
      const prids = runs.map(r => r.prid)
      const items = prids.length ? await dbq(
        `SELECT pri.prid, pri.rid, pri.qty, pri.accepted_qty, r.name, un.name AS unit
         FROM process_run_item pri JOIN recipe r ON r.rid=pri.rid LEFT JOIN units un ON un.unid=r.unid
         WHERE pri.prid = ANY($1::int[]) ORDER BY r.name`, [prids]) : []
      const rids = [...new Set(items.map(i => i.rid))]
      const eq = rids.length ? await dbq(
        `SELECT ei.rid, ei.eid, ei.volume, e.name FROM equipment_item ei
         JOIN equipment e ON e.eid=ei.eid AND e.owner_uid=$2 AND COALESCE(e.status,'idle') <> 'inactive'
         WHERE ei.rid = ANY($1::int[]) ORDER BY ei.eid`, [rids, user.uid]) : []
      const resv = prids.length ? await dbq(
        `SELECT br.resid, br.prid, br.rid, br.oid, ${OIU} AS qty, br.shortfall, br.shortfall_state,
                br.guest_name, br.guest_email, br.guest_phone, o.status
         FROM boa_reservation br
         JOIN "order" o ON o.oid=br.oid AND o.status NOT IN ('Declined','Cancelled')
         JOIN order_item oi ON oi.oid=o.oid AND oi.rid=br.rid
         JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
         WHERE br.prid = ANY($1::int[]) AND br.status='confirmed' ORDER BY br.resid`, [prids]) : []
      const out = runs.map(run => {
        const finished = !['in_progress', 'on_hold'].includes(run.status)
        return {
          ...run, finished,
          items: items.filter(i => i.prid === run.prid).map(i => {
            const cands = eq.filter(e => e.rid === i.rid && Number(e.volume) > 0)
            const e = cands[0] || null                        // first unit (by id) that can make this item
            return {
              rid: i.rid, name: i.name, unit: i.unit, declared: Number(i.qty),
              made: finished ? Number(i.accepted_qty ?? i.qty) : null,
              eid: e?.eid || null, equipment: e?.name || null, volume: e ? Number(e.volume) : null,
              reservations: resv.filter(r => r.prid === run.prid && r.rid === i.rid).map(r => ({
                resid: r.resid, oid: r.oid, qty: Number(r.qty), short: finished ? Number(r.shortfall) : 0,
                state: r.shortfall_state, customer: r.guest_name,
              })),
            }
          }),
        }
      })
      // Every shortfall still waiting for a decision (whatever the age of its batch)
      const open = await dbq(
        `SELECT br.resid, br.oid, br.prid, br.rid, br.shortfall, br.guest_name, br.guest_email, br.guest_phone,
                r.name AS item_name, un.name AS unit, p.name AS process_name, pr.procid
         FROM boa_reservation br
         JOIN "order" o ON o.oid=br.oid AND o.status NOT IN ('Declined','Cancelled')
         JOIN recipe r ON r.rid=br.rid LEFT JOIN units un ON un.unid=r.unid
         JOIN process_run pr ON pr.prid=br.prid JOIN process p ON p.procid=pr.procid
         WHERE br.owner_uid=$1 AND br.shortfall > 0 AND br.shortfall_state='open' ORDER BY br.oid`, [user.uid])
      return [200, { runs: out, unfulfilled: open.map(o => ({ ...o, shortfall: Number(o.shortfall) })) }]
    }

    // POST /production/shortfall/:resid { action: 'cancel' | 'reproduce' }
    if (r1 === 'shortfall' && r2 && method === 'POST') {
      const [br] = await dbq(
        `SELECT br.*, pr.procid FROM boa_reservation br JOIN process_run pr ON pr.prid=br.prid
         WHERE br.resid=$1 AND br.owner_uid=$2`, [r2, user.uid])
      if (!br || br.shortfall_state !== 'open') return [404, { error: 'Nothing to resolve' }]
      if (body?.action === 'cancel') {
        await dbr(`UPDATE "order" SET status='Declined' WHERE oid=$1`, [br.oid])
        await releaseBoaOrder(br.oid)
        await dbr(`UPDATE boa_reservation SET shortfall_state='cancelled' WHERE resid=$1`, [br.resid])
      } else if (body?.action === 'reproduce') {
        // The missing units will come from a new batch: reserve them in the item ledger up front
        await dbr(`UPDATE boa_reservation SET shortfall_state='reproduce' WHERE resid=$1`, [br.resid])
        await dbr(
          `INSERT INTO recipe_stock (rid, owner_uid, qty, source, source_id, created_at) VALUES ($1,$2,$3,'boa_short',$4,NOW())
           ON CONFLICT (rid, owner_uid, source, source_id) DO UPDATE SET qty=$3`,
          [br.rid, user.uid, -Number(br.shortfall), br.oid])
      } else return [400, { error: 'Unknown action' }]
      await refreshUnfulfilledNotification(user.uid)
      await notifyStockChange(user.uid)
      return [200, { ok: true, procid: br.procid }]
    }
  }

  // ── EQUIPMENT ─────────────────────────────────────────────────────────────────
  if (r0 === 'equipment') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]

    const fetchEquipment = async (eid) => {
      const [eq] = await dbq('SELECT * FROM equipment WHERE eid=$1', [eid])
      if (!eq) return null
      const items = await dbq(
        `SELECT ei.erid, ei.eid, ei.rid, ei.volume,
                r.name AS item_name, u.name AS unit_name, u.unid
         FROM equipment_item ei
         JOIN recipe r ON r.rid=ei.rid
         LEFT JOIN units u ON u.unid=r.unid
         WHERE ei.eid=$1 ORDER BY r.name`, [eid])
      return { ...eq, items }
    }

    // Assign a unique name using the next vacant sequence slot
    const assignName = async (ownerUid, baseName) => {
      const existing = await dbq(
        `SELECT seq FROM equipment WHERE owner_uid=$1 AND base_name=$2 ORDER BY seq NULLS FIRST`,
        [ownerUid, baseName])
      if (!existing.length) return { name: baseName, seq: null }
      // Find first vacant slot
      const usedSeqs = new Set(existing.map(e => e.seq))
      if (!usedSeqs.has(null)) return { name: baseName, seq: null }
      let slot = 1
      while (usedSeqs.has(slot)) slot++
      return { name: `${baseName} (${slot})`, seq: slot }
    }

    if (!r1 && method === 'GET') {
      const rows = await dbq(
        `SELECT e.*, COUNT(ei.erid) AS item_count
         FROM equipment e LEFT JOIN equipment_item ei ON ei.eid=e.eid
         WHERE e.owner_uid=$1 GROUP BY e.eid ORDER BY e.name`, [user.uid])
      return [200, rows]
    }

    if (!r1 && method === 'POST') {
      const { name: inputName, items } = body
      if (!inputName?.trim()) return [400, { error: 'Name required' }]
      const baseName = inputName.trim()
      await assertOwnRids(user.uid, (items||[]).map(it => it.rid))
      const { name, seq } = await assignName(user.uid, baseName)
      const res = await dbr(
        `INSERT INTO equipment (owner_uid,name,base_name,seq) VALUES ($1,$2,$3,$4) RETURNING eid`,
        [user.uid, name, baseName, seq])
      const eid = res.rows[0].eid
      for (const it of (items||[])) {
        await dbr(
          'INSERT INTO equipment_item (eid,rid,volume) VALUES ($1,$2,$3) ON CONFLICT (eid,rid) DO UPDATE SET volume=$3',
          [eid, it.rid, it.volume||null])
      }
      return [201, await fetchEquipment(eid)]
    }

    if (r1 && method === 'GET') {
      const eq = await fetchEquipment(r1)
      return eq ? [200, eq] : [404, { error: 'Not found' }]
    }

    if (r1 && method === 'PATCH') {
      const { status, items } = body
      const [eq] = await dbq('SELECT * FROM equipment WHERE eid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!eq) return [404, { error: 'Not found' }]
      // Status transitions: idle ↔ inactive; in_use is set by process runs only
      if (status !== undefined) {
        if (status === 'inactive' && eq.status === 'idle')
          await dbr('UPDATE equipment SET status=$1 WHERE eid=$2', ['inactive', r1])
        else if (status === 'idle' && eq.status === 'inactive')
          await dbr('UPDATE equipment SET status=$1 WHERE eid=$2', ['idle', r1])
        else if (status === 'idle' && eq.status === 'in_use')
          return [400, { error: 'Equipment is in use — cannot change status manually' }]
      }
      if (Array.isArray(items)) {
        await assertOwnRids(user.uid, items.map(it => it.rid))
        await dbr('DELETE FROM equipment_item WHERE eid=$1', [r1])
        for (const it of items) {
          if (!it.rid) continue
          await dbr(
            'INSERT INTO equipment_item (eid,rid,volume) VALUES ($1,$2,$3) ON CONFLICT (eid,rid) DO UPDATE SET volume=$3',
            [r1, it.rid, it.volume||null])
        }
      }
      return [200, await fetchEquipment(r1)]
    }

    if (r1 && method === 'DELETE') {
      const [eq] = await dbq('SELECT * FROM equipment WHERE eid=$1 AND owner_uid=$2', [r1, user.uid])
      if (!eq) return [404, { error: 'Not found' }]
      if (eq.status === 'in_use') return [400, { error: 'Cannot delete equipment that is in use' }]
      await dbr('DELETE FROM equipment_item WHERE eid=$1', [r1])
      await dbr('DELETE FROM equipment WHERE eid=$1', [r1])
      return [200, { deleted: Number(r1) }]
    }
  }

  // ── PROCESS RUNS ─────────────────────────────────────────────────────────────
  if (r0 === 'process-runs') {
    if (!user) return [401, { error: 'Unauthorized' }]
    const ownerUid = user.is_manufacturer ? user.uid : user.employer_uid
    if (!ownerUid) return [403, { error: 'Not associated with a restaurant' }]

    const fetchRun = async (prid) => {
      const [run] = await dbq('SELECT pr.*, p.name AS process_name FROM process_run pr JOIN process p ON p.procid=pr.procid WHERE pr.prid=$1', [prid])
      if (!run) return null
      const steps = await dbq(
        `SELECT prs.*, ps.seq, ps.duration, ps.duration_unit, ps.dep_type, ps.dep_psid,
                ps.recur_every, ps.recur_unit, ps.recur_times,
                s.name AS skill_name, s.color, s.skid,
                u.first_name, u.last_name
         FROM process_run_step prs
         JOIN process_skill ps ON ps.psid=prs.psid
         JOIN skill s ON s.skid=ps.skid
         LEFT JOIN "user" u ON u.uid=prs.uid
         WHERE prs.prid=$1 ORDER BY ps.seq`, [prid])
      const items = await dbq(
        `SELECT pri.rid, pri.qty, pri.accepted_qty, pri.wasted_qty, r.name, un.name AS units
         FROM process_run_item pri JOIN recipe r ON r.rid=pri.rid LEFT JOIN units un ON un.unid=r.unid
         WHERE pri.prid=$1 ORDER BY r.name`, [prid])
      return { ...run, steps, items }
    }

    // GET /process-runs — list all runs for this restaurant (with steps when ?steps=1)
    if (!r1 && method === 'GET') {
      const runs = await dbq(
        `SELECT pr.*, p.name AS process_name
         FROM process_run pr JOIN process p ON p.procid=pr.procid
         WHERE pr.owner_uid=$1 ORDER BY pr.started_at DESC`, [ownerUid])
      if (event?.queryStringParameters?.steps === '1') {
        // Attach steps to each run (for notification polling)
        const prids = runs.map(r => r.prid)
        if (prids.length > 0) {
          const allSteps = await dbq(
            `SELECT prs.*, ps.seq, ps.duration, ps.duration_unit, ps.dep_type, ps.dep_psid,
                    s.name AS step_name, s.color, s.skid,
                    u.first_name, u.last_name
             FROM process_run_step prs
             JOIN process_skill ps ON ps.psid=prs.psid
             JOIN skill s ON s.skid=ps.skid
             LEFT JOIN "user" u ON u.uid=prs.uid
             WHERE prs.prid=ANY($1) ORDER BY ps.seq`, [prids])
          const stepsByPrid = {}
          for (const s of allSteps) {
            if (!stepsByPrid[s.prid]) stepsByPrid[s.prid] = []
            stepsByPrid[s.prid].push(s)
          }
          for (const r of runs) r.steps = stepsByPrid[r.prid] || []
        }
      }
      return [200, runs]
    }

    // GET /process-runs/:prid — single run with steps
    if (r1 && r2 === 'usage' && method === 'GET') {
      const [{ employee_count }] = await dbq(
        `SELECT COUNT(*)::int AS employee_count FROM employee_skill es
         JOIN "user" u ON u.uid=es.uid WHERE es.skid=$1 AND u.employer_uid=$2`,
        [r1, user.uid])
      const [{ process_count }] = await dbq(
        `SELECT COUNT(*)::int AS process_count FROM process_skill ps
         JOIN process p ON p.procid=ps.procid WHERE ps.skid=$1 AND p.owner_uid=$2`,
        [r1, user.uid])
      return [200, { employee_count, process_count }]
    }
    if (r1 && !r2 && method === 'GET') {
      const run = await fetchRun(r1)
      if (!run) return [404, { error: 'Not found' }]
      return [200, run]
    }

    // Helper: sync order status when process run status changes
    const syncOrderStatus = async (prid, runStatus) => {
      const orderStatus =
        runStatus === 'in_progress' || runStatus === 'on_hold' ? 'Preparing' :
        runStatus === 'completed' ? 'Done' :
        runStatus === 'cancelled' ? 'Declined' : null
      if (orderStatus) {
        await dbr(
          `UPDATE "order" SET status=$1 WHERE prid=$2`,
          [orderStatus, prid])
        // Remember when the batch became ready, for freshness reporting
        if (orderStatus === 'Done') {
          await dbr(`UPDATE "order" SET done_at=COALESCE(done_at,NOW()) WHERE prid=$1`, [prid])
        }
      }
      // Batch finished → its units go into item stock first, then customer orders tied to it deduct theirs
      if (runStatus === 'completed' || runStatus === 'cancelled') {
        await settleRunShortfall(prid)
        await refreshUnfulfilledNotification(ownerUid)
      }
      if (runStatus === 'completed') {
        await creditRunStock(prid)
        const linked = await dbq(`SELECT oid FROM "order" WHERE prid=$1`, [prid])
        for (const { oid } of linked) await applyOrderDoneStock(oid)
      }
    }

    // POST /process-runs/:prid/pause
    if (r1 && r2 === 'pause' && method === 'POST') {
      const [run] = await dbq('SELECT * FROM process_run WHERE prid=$1 AND owner_uid=$2', [r1, ownerUid])
      if (!run) return [404, { error: 'Not found' }]
      if (run.status !== 'in_progress') return [400, { error: 'Can only pause an in-progress run' }]
      await dbr('UPDATE process_run SET status=$1, held_at=NOW() WHERE prid=$2', ['on_hold', r1])
      await dbr(`UPDATE process_run_step SET status='on_hold' WHERE prid=$1 AND status='in_progress'`, [r1])
      await syncOrderStatus(r1, 'on_hold')
      return [200, await fetchRun(r1)]
    }

    // POST /process-runs/:prid/resume
    if (r1 && r2 === 'resume' && method === 'POST') {
      const [run] = await dbq('SELECT * FROM process_run WHERE prid=$1 AND owner_uid=$2', [r1, ownerUid])
      if (!run) return [404, { error: 'Not found' }]
      if (run.status !== 'on_hold') return [400, { error: 'Can only resume an on-hold run' }]
      const holdSecs = run.held_at
        ? Math.floor((Date.now() - new Date(run.held_at).getTime()) / 1000) : 0
      await dbr(
        'UPDATE process_run SET status=$1, held_at=NULL, hold_secs=hold_secs+$2 WHERE prid=$3',
        ['in_progress', holdSecs, r1])
      await dbr(`UPDATE process_run_step SET status='in_progress' WHERE prid=$1 AND status='on_hold'`, [r1])
      await syncOrderStatus(r1, 'in_progress')
      return [200, await fetchRun(r1)]
    }

    // POST /process-runs/:prid/stop
    if (r1 && r2 === 'stop' && method === 'POST') {
      const [run] = await dbq('SELECT * FROM process_run WHERE prid=$1 AND owner_uid=$2', [r1, ownerUid])
      if (!run) return [404, { error: 'Not found' }]
      if (['cancelled','completed'].includes(run.status)) return [400, { error: 'Already finished' }]
      await applyRunAcceptance(r1, body?.accepted)
      await dbr('UPDATE process_run SET status=$1, completed_at=NOW() WHERE prid=$2', ['cancelled', r1])
      await creditRunStock(r1)
      await dbr(`UPDATE process_run_step SET status='skipped' WHERE prid=$1 AND status IN ('pending','in_progress','on_hold')`, [r1])
      await syncOrderStatus(r1, 'cancelled')
      await notifyStockChange(ownerUid)
      return [200, await fetchRun(r1)]
    }

    // POST /process-runs/:prid/steps/:psrid/start — employee starts a step
    if (r1 && r2 === 'steps' && segments[3] && segments[4] === 'start' && method === 'POST') {
      const psrid = segments[3]
      const [step] = await dbq('SELECT * FROM process_run_step WHERE psrid=$1 AND prid=$2', [psrid, r1])
      if (!step) return [404, { error: 'Step not found' }]
      if (step.status !== 'pending') return [400, { error: 'Step is not pending' }]
      await dbr(
        `UPDATE process_run_step
         SET status='in_progress', started_at=NOW(), actual_started_at=NOW(), uid=$1
         WHERE psrid=$2`,
        [user.uid, psrid])
      return [200, await fetchRun(r1)]
    }

    // POST /process-runs/:prid/steps/:psrid/pause
    if (r1 && r2 === 'steps' && segments[3] && segments[4] === 'pause' && method === 'POST') {
      const psrid = segments[3]
      const [step] = await dbq('SELECT * FROM process_run_step WHERE psrid=$1 AND prid=$2', [psrid, r1])
      if (!step) return [404, { error: 'Step not found' }]
      if (step.status !== 'in_progress') return [400, { error: 'Step is not in progress' }]
      // Accumulate elapsed seconds since last start
      const addSecs = step.actual_started_at
        ? Math.floor((Date.now() - new Date(step.actual_started_at).getTime()) / 1000)
        : 0
      await dbr(
        `UPDATE process_run_step
         SET status='on_hold', paused_at=NOW(), elapsed_secs=elapsed_secs+$1
         WHERE psrid=$2`,
        [addSecs, psrid])
      return [200, await fetchRun(r1)]
    }

    // POST /process-runs/:prid/steps/:psrid/resume
    if (r1 && r2 === 'steps' && segments[3] && segments[4] === 'resume' && method === 'POST') {
      const psrid = segments[3]
      const [step] = await dbq('SELECT * FROM process_run_step WHERE psrid=$1 AND prid=$2', [psrid, r1])
      if (!step) return [404, { error: 'Step not found' }]
      if (step.status !== 'on_hold') return [400, { error: 'Step is not on hold' }]
      await dbr(
        `UPDATE process_run_step
         SET status='in_progress', actual_started_at=NOW(), paused_at=NULL
         WHERE psrid=$1`,
        [psrid])
      return [200, await fetchRun(r1)]
    }

    // POST /process-runs/:prid/steps/:psrid/complete
    if (r1 && r2 === 'steps' && segments[3] && segments[4] === 'complete' && method === 'POST') {
      const psrid = segments[3]
      const [step] = await dbq(
        `SELECT prs.*, ps.recur_every, ps.recur_unit, prs.recur_index
         FROM process_run_step prs
         JOIN process_skill ps ON ps.psid=prs.psid
         WHERE prs.psrid=$1 AND prs.prid=$2`, [psrid, r1])
      if (!step) return [404, { error: 'Step not found' }]
      // Add elapsed from last start if currently running
      const addSecs = (step.status === 'in_progress' && step.actual_started_at)
        ? Math.floor((Date.now() - new Date(step.actual_started_at).getTime()) / 1000)
        : 0
      await dbr(
        `UPDATE process_run_step
         SET status='completed', actual_completed_at=NOW(), completed_at=NOW(),
             elapsed_secs=elapsed_secs+$1
         WHERE psrid=$2 AND prid=$3`,
        [addSecs, psrid, r1])
      // If recurring: spawn the next occurrence as a new pending step
      if (step.recur_every) {
        const intervalSecs = step.recur_unit === 'days'
          ? step.recur_every * 86400
          : step.recur_every * 3600
        const nextIndex = (step.recur_index || 0) + 1
        await dbr(
          `INSERT INTO process_run_step
             (prid, psid, uid, status, started_at, recur_index)
           VALUES ($1, $2, $3, 'pending', NOW() + ($4 || ' seconds')::interval, $5)`,
          [r1, step.psid, step.uid || null, String(intervalSecs), nextIndex])
        return [200, await fetchRun(r1)]
      }
      // Non-recurring: check if all steps done → complete the run
      const remaining = await dbq(
        `SELECT psrid FROM process_run_step WHERE prid=$1 AND status NOT IN ('completed','skipped')`, [r1])
      if (!remaining.length) {
        await applyRunAcceptance(r1, body?.accepted)
        await dbr('UPDATE process_run SET status=$1, completed_at=NOW() WHERE prid=$2', ['completed', r1])
        await syncOrderStatus(r1, 'completed')
      } else {
        await activateDependentSteps(r1, psrid)
      }
      if (!remaining.length) await notifyStockChange(ownerUid)
      return [200, await fetchRun(r1)]
    }

    // POST /process-runs/:prid/steps/:psrid/skip
    if (r1 && r2 === 'steps' && segments[3] && segments[4] === 'skip' && method === 'POST') {
      const psrid = segments[3]
      const { delay_reason } = body || {}
      const [step] = await dbq('SELECT * FROM process_run_step WHERE psrid=$1 AND prid=$2', [psrid, r1])
      if (!step) return [404, { error: 'Step not found' }]
      if (['completed','skipped'].includes(step.status)) return [400, { error: 'Step already finished' }]
      await dbr(
        `UPDATE process_run_step
         SET status='skipped', actual_completed_at=NOW(),
             delay_reason=$1, is_delayed=true
         WHERE psrid=$2 AND prid=$3`,
        [delay_reason || null, psrid, r1])
      // Activate next steps that were waiting on this one
      await activateDependentSteps(r1, psrid)
      // Check if all steps done now
      const remaining = await dbq(
        `SELECT psrid FROM process_run_step WHERE prid=$1 AND status NOT IN ('completed','skipped')`, [r1])
      if (!remaining.length) {
        await dbr('UPDATE process_run SET status=$1, completed_at=NOW() WHERE prid=$2', ['completed', r1])
        await syncOrderStatus(r1, 'completed')
      }
      return [200, await fetchRun(r1)]
    }
  }

  // Helper: activate steps that depend on a just-completed step
  async function activateDependentSteps(prid, completedPsrid) {
    // Find the psid of the completed step
    const [cs] = await dbq('SELECT psid FROM process_run_step WHERE psrid=$1', [completedPsrid])
    if (!cs) return
    // Find steps in this run whose dep_psid = completed step's psid
    const deps = await dbq(
      `SELECT prs.psrid, prs.uid, ps.dep_type, s.name AS skill_name
       FROM process_run_step prs
       JOIN process_skill ps ON ps.psid=prs.psid
       JOIN skill s ON s.skid=ps.skid
       WHERE prs.prid=$1 AND prs.status='pending' AND ps.dep_psid=$2`, [prid, cs.psid])
    for (const dep of deps) {
      if (dep.dep_type === 'FS') {
        // Unlock: move to pending-ready (still pending but notifiable)
        if (dep.uid) {
          const [emp] = await dbq('SELECT email, first_name FROM "user" WHERE uid=$1', [dep.uid])
          if (emp?.email) {
            await sendMail(emp.email,
              `Your step "${dep.skill_name}" is ready to start`,
              `Hi ${emp.first_name},\n\nThe preceding step has finished. You can now start "${dep.skill_name}".\n\nTanelu`,
              mailHtml('Step ready', `The preceding step has finished. You can now start <strong>${dep.skill_name}</strong>.`,
                `${APP_URL}#roster`, 'Open Tanelu'))
          }
        }
      }
    }
  }

  // ── RECIPE STOCK ──────────────────────────────────────────────────────────
  if (r0 === 'recipe-stock') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]

    if (method === 'GET') {
      // First visit after stock tracking went live: rebuild from past runs and orders (once)
      try { await backfillRecipeStock(user.uid) }
      catch (e) { console.error('recipe stock backfill:', e.message) }
      const rows = await dbq(
        `SELECT rid, SUM(qty) AS qty FROM recipe_stock WHERE owner_uid=$1 GROUP BY rid`,
        [user.uid])
      return [200, rows]
    }

    // POST /recipe-stock/wastage
    if (r1 === 'wastage' && method === 'POST') {
      await dbr(`CREATE TABLE IF NOT EXISTS recipe_stock (
        rsid SERIAL PRIMARY KEY, rid INTEGER NOT NULL, owner_uid INTEGER NOT NULL,
        qty NUMERIC(10,3) NOT NULL, source VARCHAR(20) NOT NULL DEFAULT 'manual',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`)
      const { changes } = body // [{rid, delta}]
      if (!Array.isArray(changes) || !changes.length) return [400, { error: 'No changes' }]
      await assertOwnRids(user.uid, changes.map(c => c.rid))
      for (const { rid, delta } of changes) {
        if (delta >= 0) continue
        await dbr(
          `INSERT INTO recipe_stock (rid, owner_uid, qty, source, created_at)
           VALUES ($1, $2, $3, 'wastage', NOW())`,
          [rid, user.uid, delta]
        )
      }
      const rows = await dbq(
        `SELECT rid, SUM(qty) AS qty FROM recipe_stock WHERE owner_uid=$1 GROUP BY rid`,
        [user.uid])
      await notifyStockChange(user.uid)
      return [200, rows]
    }

    // PATCH /recipe-stock/min — set min_inventory per recipe
    if (r1 === 'min' && method === 'PATCH') {
      const { rid, min_inventory } = body
      await assertOwnRids(user.uid, [rid])
      await dbr(`ALTER TABLE recipe ADD COLUMN IF NOT EXISTS min_inventory NUMERIC(10,3)`)
      await dbr(`UPDATE recipe SET min_inventory=$1 WHERE rid=$2`,
        [Math.max(0, Number(min_inventory) || 0), rid])
      return [200, { rid, min_inventory }]
    }
  }

  // ── ROSTER ─────────────────────────────────────────────────────────────────
  if (r0 === 'roster') {
    if (!user) return [401, { error: 'Unauthorized' }]

    async function getRosterByWeek(ownerUid, weekStart) {
      const [r] = await dbq('SELECT * FROM roster WHERE owner_uid=$1 AND week_start=$2', [ownerUid, weekStart])
      return r || null
    }

    // Everyone in the restaurant: its owner plus the employees linked to it
    const rosterPeople = (ownerUid) => dbq(
      `SELECT u.uid, u.first_name, u.last_name, (u.uid=$1) AS is_owner,
              (SELECT r2.name FROM employee_role er JOIN role r2 ON r2.rid=er.rid WHERE er.uid=u.uid ORDER BY r2.name LIMIT 1) AS role_name
       FROM "user" u WHERE u.employer_uid=$1 OR u.uid=$1 ORDER BY u.first_name`, [ownerUid])

    async function fetchRoster(roid) {
      const [r] = await dbq('SELECT * FROM roster WHERE roid=$1', [roid])
      if (!r) return null
      const slots = await dbq(
        `SELECT rs.rsid, rs.roid, rs.uid, rs.finalized,
                TO_CHAR(rs.slot_date, 'YYYY-MM-DD') AS slot_date,
                TO_CHAR(rs.start_time, 'HH24:MI') AS start_time,
                TO_CHAR(rs.end_time,   'HH24:MI') AS end_time,
                u.first_name, u.last_name,
                (SELECT r2.name FROM employee_role er JOIN role r2 ON r2.rid=er.rid WHERE er.uid=rs.uid ORDER BY r2.name LIMIT 1) AS role_name
         FROM roster_slot rs JOIN "user" u ON u.uid=rs.uid
         WHERE rs.roid=$1 ORDER BY rs.slot_date, rs.start_time`, [roid])
      const employees = await rosterPeople(r.owner_uid)
      return { ...r, slots, employees, is_admin: await isRosterAdmin(user.uid, r.owner_uid) }
    }

    // Which restaurant's roster this request is about. A person who owns a restaurant AND is staff
    // at another one picks a side with ?as=manager (own restaurant) or ?as=employee (their employer).
    const asSide = event?.queryStringParameters?.as || body?.as
    const ownerUid = (user.employer_uid && (!user.is_manufacturer || asSide === 'employee'))
      ? user.employer_uid
      : (user.is_manufacturer ? user.uid : null)

    // A roster row the caller may act on (member of that restaurant); admin = holds the Administrator skill
    const loadRoster = async (roid) => {
      const [r] = await dbq('SELECT * FROM roster WHERE roid=$1', [roid])
      if (!r) return {}
      const member = r.owner_uid === user.uid || user.employer_uid === r.owner_uid
      if (!member) return {}
      return { r, admin: await isRosterAdmin(user.uid, r.owner_uid) }
    }
    const ADMIN_ONLY = [403, { error: 'Only a roster administrator can do this' }]

    if (method === 'GET' && !r1) {
      const week = event?.queryStringParameters?.week
      if (!week) return [400, { error: 'week required' }]
      if (!ownerUid) return [403, { error: 'Not associated with a restaurant' }]
      const roster = await getRosterByWeek(ownerUid, week)
      if (!roster) {
        return [200, { week_start:week, status:'unpublished', slots:[], employees: await rosterPeople(ownerUid),
                       owner_uid: ownerUid, is_admin: await isRosterAdmin(user.uid, ownerUid) }]
      }
      return [200, await fetchRoster(roster.roid)]
    }

    if (method === 'POST' && !r1) {
      if (!ownerUid) return [403, { error: 'Not associated with a restaurant' }]
      if (!(await isRosterAdmin(user.uid, ownerUid))) return ADMIN_ONLY
      const { week_start, auto_clone, auto_approve } = body
      if (!week_start) return [400, { error: 'week_start required' }]
      const res = await dbr(
        `INSERT INTO roster (owner_uid,week_start,auto_clone,auto_approve)
         VALUES ($1,$2,$3,$4) ON CONFLICT (owner_uid,week_start)
         DO UPDATE SET auto_clone=EXCLUDED.auto_clone,auto_approve=EXCLUDED.auto_approve RETURNING *`,
        [ownerUid, week_start, !!auto_clone, !!auto_approve])
      return [200, await fetchRoster(res.rows[0].roid)]
    }

    if (r1 && r2 === 'publish' && method === 'POST') {
      const { r, admin } = await loadRoster(r1)
      if (!r) return [404, { error: 'Not found' }]
      if (!admin) return ADMIN_ONLY
      await dbr(`UPDATE roster SET status='published',published_at=NOW() WHERE roid=$1`, [r1])
      const emps = await dbq(`SELECT email, first_name FROM "user" WHERE employer_uid=$1 AND email IS NOT NULL`, [r.owner_uid])
      const wk = new Date(r.week_start).toLocaleDateString('en-GB',{day:'numeric',month:'short'})
      for (const e of emps) {
        await sendMail(e.email, `Roster published — week of ${wk}`,
          `Hi ${e.first_name}, the roster for week of ${wk} is now open. Please post your availability.`,
          mailHtml('Roster published', `The roster for the week of ${wk} is now open for editing. Please log in and post your available time slots.`, `${APP_URL}#roster`, 'Open roster'))
      }
      return [200, await fetchRoster(r1)]
    }

    if (r1 && r2 === 'unpublish' && method === 'POST') {
      const { r, admin } = await loadRoster(r1)
      if (!r) return [404, { error: 'Not found' }]
      if (!admin) return ADMIN_ONLY
      const weekStart = new Date(r.week_start)
      const deadline = new Date(weekStart); deadline.setDate(deadline.getDate()-1); deadline.setHours(23,59,59)
      if (new Date() > deadline) return [400, { error: 'Cannot unpublish after roster week starts' }]
      await dbr(`UPDATE roster SET status='unpublished' WHERE roid=$1`, [r1])
      return [200, await fetchRoster(r1)]
    }

    if (r1 && r2 === 'approve' && method === 'POST') {
      const { r, admin } = await loadRoster(r1)
      if (!r) return [404, { error: 'Not found' }]
      if (!admin) return ADMIN_ONLY
      if (!['published','unapproved'].includes(r.status)) return [400, { error: 'Must be published first' }]
      await dbr(`UPDATE roster SET status='approved',approved_at=NOW() WHERE roid=$1`, [r1])
      const emps = await dbq(`SELECT email, first_name FROM "user" WHERE employer_uid=$1 AND email IS NOT NULL`, [r.owner_uid])
      const wk = new Date(r.week_start).toLocaleDateString('en-GB',{day:'numeric',month:'short'})
      for (const e of emps) {
        await sendMail(e.email, `Roster approved — week of ${wk}`,
          `Hi ${e.first_name}, the roster for week of ${wk} has been approved. Your schedule is now final.`,
          mailHtml('Roster approved', `The roster for the week of ${wk} is approved and mandatory.`, `${APP_URL}#roster`, 'View roster'))
      }
      return [200, await fetchRoster(r1)]
    }

    if (r1 && r2 === 'unapprove' && method === 'POST') {
      const { r, admin } = await loadRoster(r1)
      if (!r) return [404, { error: 'Not found' }]
      if (!admin) return ADMIN_ONLY
      if (r.status !== 'approved') return [400, { error: 'Roster is not approved' }]
      await dbr(`UPDATE roster SET status='unapproved' WHERE roid=$1`, [r1])
      return [200, await fetchRoster(r1)]
    }

    // POST /roster/clone-past — clone previous week's roster into a specified week
    if (r1 === 'clone-past' && method === 'POST') {
      if (!ownerUid) return [403, { error: 'Not associated with a restaurant' }]
      if (!(await isRosterAdmin(user.uid, ownerUid))) return ADMIN_ONLY
      const { week_start } = body
      if (!week_start) return [400, { error: 'week_start required' }]
      // Find previous week
      const tgt = new Date(week_start+'T00:00:00Z')
      const prev = new Date(tgt); prev.setUTCDate(prev.getUTCDate()-7)
      const prevStr = prev.toISOString().split('T')[0]
      const [prevRoster] = await dbq('SELECT * FROM roster WHERE owner_uid=$1 AND week_start=$2', [ownerUid, prevStr])
      if (!prevRoster) return [404, { error: 'No roster found for the previous week to clone from' }]
      // Create or get target roster
      const res = await dbr(
        `INSERT INTO roster (owner_uid,week_start,cloned_from,auto_clone,auto_approve)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (owner_uid,week_start)
         DO UPDATE SET cloned_from=$3 RETURNING *`,
        [ownerUid, week_start, prevRoster.roid, prevRoster.auto_clone, prevRoster.auto_approve])
      const newRoid = res.rows[0].roid
      // Clear any existing slots and copy from previous week
      await dbr('DELETE FROM roster_slot WHERE roid=$1', [newRoid])
      const slots = await dbq('SELECT * FROM roster_slot WHERE roid=$1', [prevRoster.roid])
      for (const s of slots) {
        const d = new Date(String(s.slot_date).slice(0,10)+'T00:00:00Z')
        d.setUTCDate(d.getUTCDate()+7)
        await dbr('INSERT INTO roster_slot (roid,uid,slot_date,start_time,end_time) VALUES ($1,$2,$3,$4,$5)',
          [newRoid, s.uid, d.toISOString().split('T')[0], s.start_time, s.end_time])
      }
      return [201, await fetchRoster(newRoid)]
    }

    if (r1 && r2 === 'clone' && method === 'POST') {
      const { r, admin } = await loadRoster(r1)
      if (!r) return [404, { error: 'Not found' }]
      if (!admin) return ADMIN_ONLY
      const tgtDate = new Date(r.week_start); tgtDate.setDate(tgtDate.getDate()+7)
      const tgtStr = tgtDate.toISOString().split('T')[0]
      const [existing] = await dbq('SELECT roid FROM roster WHERE owner_uid=$1 AND week_start=$2', [r.owner_uid, tgtStr])
      if (existing) {
        const [hasSlots] = await dbq('SELECT rsid FROM roster_slot WHERE roid=$1 LIMIT 1', [existing.roid])
        if (hasSlots) return [400, { error: 'Target week already has slots — cannot overwrite' }]
      }
      const res = await dbr(
        `INSERT INTO roster (owner_uid,week_start,cloned_from,auto_clone,auto_approve)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (owner_uid,week_start) DO UPDATE SET cloned_from=$3 RETURNING *`,
        [r.owner_uid, tgtStr, r.roid, r.auto_clone, r.auto_approve])
      const newRoid = res.rows[0].roid
      const slots = await dbq('SELECT * FROM roster_slot WHERE roid=$1', [r.roid])
      for (const s of slots) {
        const d = new Date(s.slot_date); d.setDate(d.getDate()+7)
        await dbr('INSERT INTO roster_slot (roid,uid,slot_date,start_time,end_time) VALUES ($1,$2,$3,$4,$5)',
          [newRoid, s.uid, d.toISOString().split('T')[0], s.start_time, s.end_time])
      }
      return [201, await fetchRoster(newRoid)]
    }

    if (r1 && r2 === 'slots' && method === 'POST') {
      const { r, admin } = await loadRoster(r1)
      if (!r) return [404, { error: 'Not found' }]
      // Everyone edits their own slots while the roster is open; an administrator may also edit any time
      if (r.status !== 'published' && !admin) return [400, { error: 'Roster not open for editing' }]
      const { slots, finalize, uid: slotUid } = body
      let empUid = user.uid
      if (admin && slotUid && Number(slotUid) !== user.uid) {
        const [who] = await dbq('SELECT uid FROM "user" WHERE uid=$1 AND (employer_uid=$2 OR uid=$2)', [slotUid, r.owner_uid])
        if (!who) return [400, { error: 'That person is not on this restaurant\'s staff' }]
        empUid = who.uid
      }
      await dbr('DELETE FROM roster_slot WHERE roid=$1 AND uid=$2', [r1, empUid])
      for (const s of (slots||[])) {
        await dbr('INSERT INTO roster_slot (roid,uid,slot_date,start_time,end_time,finalized) VALUES ($1,$2,$3,$4,$5,$6)',
          [r1, empUid, s.slot_date, s.start_time, s.end_time, !!finalize])
      }
      if (r.owner_uid !== user.uid && empUid === user.uid) {
        const [owner] = await dbq(`SELECT email FROM "user" WHERE uid=$1`, [r.owner_uid])
        const wk = new Date(r.week_start).toLocaleDateString('en-GB',{day:'numeric',month:'short'})
        if (owner?.email) {
          await sendMail(owner.email, `${user.first_name} posted roster slots — week of ${wk}`,
            `${user.first_name} saved their roster for week of ${wk}.`,
            mailHtml('Roster slots posted', `${user.first_name} saved their availability for the week of ${wk}.`, `${BASE_URL}/`, 'View roster'))
        }
        if (finalize) {
          const allEmps = await dbq('SELECT uid FROM "user" WHERE employer_uid=$1', [r.owner_uid])
          const fin = await dbq('SELECT DISTINCT uid FROM roster_slot WHERE roid=$1 AND finalized=true', [r1])
          if (fin.length >= allEmps.length && allEmps.length > 0 && owner?.email) {
            await sendMail(owner.email, `All employees finalized — week of ${wk}`,
              `All employees have posted their roster for week of ${wk}.`,
              mailHtml('All slots finalized', `All employees have finalized their availability for the week of ${wk}.`, `${BASE_URL}/`, 'View roster'))
          }
        }
      }
      return [200, await fetchRoster(r1)]
    }

    if (r1 && r2 === 'slots' && method === 'DELETE') {
      const { rsid } = body
      if (!rsid) return [200, { deleted: rsid }]
      const [sl] = await dbq('SELECT uid, roid FROM roster_slot WHERE rsid=$1', [rsid])
      if (!sl) return [200, { deleted: rsid }]
      const { r, admin } = await loadRoster(sl.roid)
      if (!r || (!admin && sl.uid !== user.uid)) return [404, { error: 'Not found' }]
      await dbr('DELETE FROM roster_slot WHERE rsid=$1', [rsid])
      return [200, { deleted: rsid }]
    }

    if (r1 && !r2 && method === 'PATCH') {
      const { r, admin } = await loadRoster(r1)
      if (!r) return [404, { error: 'Not found' }]
      if (!admin) return ADMIN_ONLY
      const { auto_clone, auto_approve } = body
      if (auto_clone  !== undefined) await dbr('UPDATE roster SET auto_clone=$1  WHERE roid=$2', [!!auto_clone,  r1])
      if (auto_approve !== undefined) await dbr('UPDATE roster SET auto_approve=$1 WHERE roid=$2', [!!auto_approve, r1])
      return [200, await fetchRoster(r1)]
    }
  }

  // ── BOARD OF ARRIVALS (public) ────────────────────────────────────────────────
  // GET /arrivals — list items currently in production or recently completed
  if (r0 === 'arrivals' && !r1 && method === 'GET') {
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 3600000);

    // Find active/recently completed runs with associated items
    // Try with location columns first, fall back without them if not migrated yet
    let rows
    try {
      rows = await dbq(`
        SELECT
          r.rid, r.name AS item_name, r.price, r.currency, r.allow_submultiples, r.moq,
          u.name AS units,
          owner.business_name AS sold_by,
          owner.uid AS owner_uid,
          owner.lat AS owner_lat,
          owner.lng AS owner_lng,
          owner.address_display AS owner_address,
          pr.prid, pr.status AS run_status,
          pr.started_at, pr.completed_at, pr.hold_secs,
          pri.qty AS run_qty,
        COALESCE((
          SELECT SUM(r2.qty) FROM boa_reservation r2
          WHERE r2.prid=pr.prid AND r2.rid=r.rid
            AND r2.status IN ('pending','confirmed')
        ), 0) AS reserved_qty,
          COALESCE((
            SELECT SUM(
              CASE ps.duration_unit
                WHEN 'hours'   THEN ps.duration * 60
                WHEN 'seconds' THEN ps.duration / 60
                ELSE ps.duration
              END
            )
            FROM process_skill ps WHERE ps.procid=pr.procid
          ), 0) AS planned_mins,
          COALESCE((
            SELECT SUM(ps2.qty)
            FROM product_stock ps2
            JOIN recipe_product rp ON rp.pid=ps2.pid
            WHERE rp.rid=r.rid
          ), 0) AS stock_qty
        FROM process_run pr
        JOIN process_run_item pri ON pri.prid=pr.prid
        JOIN recipe r ON r.rid=pri.rid
        LEFT JOIN units u ON u.unid=r.unid
        JOIN "user" owner ON owner.uid=pr.owner_uid AND owner.deleted_at IS NULL
        WHERE pr.status IN ('in_progress','on_hold','completed')
          AND (
            pr.status IN ('in_progress','on_hold')
            OR pr.completed_at > $1
          )
        ORDER BY r.name, pr.started_at
      `, [oneHourAgo.toISOString()])
    } catch(e) {
      if (e.message?.includes('lat') || e.message?.includes('lng') || e.message?.includes('address_display')) {
        // Columns not yet migrated — run without location fields
        rows = await dbq(`
          SELECT
            r.rid, r.name AS item_name, r.price, r.currency, r.allow_submultiples, r.moq,
            u.name AS units,
            owner.business_name AS sold_by,
            owner.uid AS owner_uid,
            NULL AS owner_lat, NULL AS owner_lng, NULL AS owner_address,
            pr.prid, pr.status AS run_status,
            pr.started_at, pr.completed_at, pr.hold_secs,
            pri.qty AS run_qty,
        COALESCE((
          SELECT SUM(r2.qty) FROM boa_reservation r2
          WHERE r2.prid=pr.prid AND r2.rid=r.rid
            AND r2.status IN ('pending','confirmed')
        ), 0) AS reserved_qty,
            COALESCE((
              SELECT SUM(
                CASE ps.duration_unit
                  WHEN 'hours'   THEN ps.duration * 60
                  WHEN 'seconds' THEN ps.duration / 60
                  ELSE ps.duration
                END
              )
              FROM process_skill ps WHERE ps.procid=pr.procid
            ), 0) AS planned_mins,
            COALESCE((
              SELECT SUM(ps2.qty)
              FROM product_stock ps2
              JOIN recipe_product rp ON rp.pid=ps2.pid
              WHERE rp.rid=r.rid
            ), 0) AS stock_qty
          FROM process_run pr
          JOIN process_run_item pri ON pri.prid=pr.prid
          JOIN recipe r ON r.rid=pri.rid
          LEFT JOIN units u ON u.unid=r.unid
          JOIN "user" owner ON owner.uid=pr.owner_uid AND owner.deleted_at IS NULL
          WHERE pr.status IN ('in_progress','on_hold','completed')
            AND (
              pr.status IN ('in_progress','on_hold')
              OR pr.completed_at > $1
            )
          ORDER BY r.name, pr.started_at
        `, [oneHourAgo.toISOString()])
      } else {
        throw e
      }
    }

    // Calculate ETA for each row
    const results = rows.map(row => {
      const startedAt = new Date(row.started_at);
      const plannedMs = row.planned_mins * 60000;
      const holdMs    = (row.hold_secs||0) * 1000;
      const etaMs     = startedAt.getTime() + plannedMs + holdMs;
      const eta       = new Date(etaMs);
      const minsLeft  = Math.max(0, Math.round((etaMs - now.getTime()) / 60000));
      const etaHHMM   = eta.toISOString();
      // Delivery ETA = pickup + 30min estimated
      const etaDelivery = new Date(etaMs + 1800000).toISOString();
      // Freshness 0=just started, 1=ready/overdue
      const freshness = row.run_status==='completed'
        ? Math.min(1, (now.getTime()-new Date(row.completed_at).getTime()) / 3600000)
        : 0;

      return {
        rid:         row.rid,
        item_name:   row.item_name,
        sold_by:     row.sold_by||'Restaurant',
        owner_uid:   row.owner_uid,
        owner_lat:   row.owner_lat ? Number(row.owner_lat) : null,
        owner_lng:   row.owner_lng ? Number(row.owner_lng) : null,
        owner_address: row.owner_address||null,
        price:       row.price,
        currency:    row.currency||'AMD',
        units:       row.units||'pcs',
        allow_submultiples: !!row.allow_submultiples,
        moq:         row.moq ? Number(row.moq) : null,
        eta_pickup:  etaHHMM,
        eta_delivery:etaDelivery,
        mins_left:   minsLeft,
        run_status:  row.run_status,
        freshness,
        run_qty:     Number(row.run_qty)||0,
        reserved_qty:Number(row.reserved_qty)||0,
        remaining_qty:Math.max(0, (Number(row.run_qty)||0) - (Number(row.reserved_qty)||0)),
        stock_qty:   Number(row.stock_qty)||0,
        prid:        row.prid,
      };
    });

    return [200, results];
  }

  // POST /arrivals/view { owner_uids: [..] } — the page calls this once per visit (not on its
  // 60 s refresh) so Reports can show the board-load → reservation funnel per seller
  if (r0 === 'arrivals' && r1 === 'view' && method === 'POST') {
    const uids = [...new Set((Array.isArray(body?.owner_uids) ? body.owner_uids : [])
      .map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 50)
    try {
      for (const uid of uids) {
        await dbr(
          `INSERT INTO boa_view_day (day, owner_uid, views) VALUES (CURRENT_DATE, $1, 1)
           ON CONFLICT (day, owner_uid) DO UPDATE SET views = boa_view_day.views + 1`, [uid])
      }
    } catch (e) { console.error('boa view count:', e.message) }
    return [200, { ok: true }]
  }

  // GET /arrivals/lookup?email=... — prefill the guest checkout form. Public, so it returns only
  // the name only — no phone or address — from a registered account, else the
  // most recent guest order with that email.
  if (r0 === 'arrivals' && r1 === 'lookup' && method === 'GET') {
    const email = String(event?.queryStringParameters?.email || '').trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return [200, null]
    const [u] = await dbq(
      `SELECT first_name, last_name FROM "user" WHERE lower(email)=$1 LIMIT 1`, [email])
    if (u) return [200, { name: `${u.first_name || ''} ${u.last_name || ''}`.trim() }]
    const [g] = await dbq(
      `SELECT guest_name FROM "order"
       WHERE lower(guest_email)=$1 AND guest_name IS NOT NULL ORDER BY created_at DESC LIMIT 1`, [email])
    return [200, g ? { name: g.guest_name } : null]
  }

  // ── BOARD OF ARRIVALS — PLACE ORDER ──────────────────────────────────────────
  if (r0 === 'arrivals' && r1 === 'order' && method === 'POST') {
    const { items, guest_name, guest_email, guest_phone, fulfillment, delivery_address } = body
    // items: [{prid, rid, qty, owner_uid}]
    if (!items?.length) return [400, { error: 'No items' }]
    if (!guest_name?.trim() || !guest_email?.trim()) return [400, { error: 'Name and email required' }]

    // Auto-create boa_reservation table if not yet migrated
    await dbr(`CREATE TABLE IF NOT EXISTS boa_reservation (
      resid SERIAL PRIMARY KEY, prid INTEGER NOT NULL, rid INTEGER NOT NULL,
      owner_uid INTEGER NOT NULL, qty NUMERIC(10,3) NOT NULL,
      guest_name VARCHAR(100), guest_email VARCHAR(200), guest_phone VARCHAR(50),
      fulfillment VARCHAR(12) NOT NULL DEFAULT 'pickup', delivery_address VARCHAR(200),
      status VARCHAR(12) NOT NULL DEFAULT 'pending', oid INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

    const results = []
    for (const it of items) {
      const { prid, rid, owner_uid } = it
      // Submultiple items (e.g. 250 g steps of an item counted in kg): the customer buys whole steps.
      const [rec0] = await dbq(
        `SELECT r.price, r.allow_submultiples, r.moq, un.name AS unit_name FROM recipe r LEFT JOIN units un ON un.unid=r.unid WHERE r.rid=$1`, [rid])
      const sub = !!(rec0?.allow_submultiples && Number(rec0.moq) > 0)
      const stepU = sub ? Number(rec0.moq) / (UNIT_CONV[rec0.unit_name] || 1) : 1       // item units per step
      const qty = sub
        ? Math.round((it.steps != null ? Number(it.steps) : Number(it.qty) / stepU)) * stepU
        : Number(it.qty)
      if (!(qty > 0)) { results.push({ prid, rid, status:'invalid_qty' }); continue }
      // Check remaining capacity
      const [runItem] = await dbq('SELECT qty FROM process_run_item WHERE prid=$1 AND rid=$2', [prid, rid])
      if (!runItem) { results.push({ prid, rid, status:'not_found' }); continue; }
      const [resRow] = await dbq(
        `SELECT COALESCE(SUM(qty),0) AS reserved FROM boa_reservation
         WHERE prid=$1 AND rid=$2 AND status IN ('pending','confirmed')`, [prid, rid])
      const remaining = Number(runItem.qty) - Number(resRow.reserved)
      let canFulfill = Math.min(Number(qty), Math.max(0, remaining))
      if (sub) canFulfill = Math.floor(canFulfill / stepU + 1e-9) * stepU                // whole steps only
      canFulfill = Math.round(canFulfill * 1000) / 1000
      const waiting = Math.round((Number(qty) - canFulfill) * 1000) / 1000

      // Create reservation
      const resRes = await dbr(
        `INSERT INTO boa_reservation (prid,rid,owner_uid,qty,guest_name,guest_email,guest_phone,fulfillment,delivery_address,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING resid`,
        [prid, rid, owner_uid, qty, guest_name, guest_email, guest_phone||null,
         fulfillment||'pickup', delivery_address||null, canFulfill>0?'confirmed':'pending'])
      const resid = resRes.rows[0].resid

      // Create order in existing orders table
      // order_item.qty counts steps for submultiple items, at the price of one step (as menu orders do)
      const price = sub ? Math.round((rec0?.price||0) * stepU) : (rec0?.price||0)
      const orderRes = await dbr(
        `INSERT INTO "order" (owner_uid, status, fulfillment, guest_name, guest_email, guest_phone, delivery_address, prid)
         VALUES ($1,'New',$2,$3,$4,$5,$6,$7) RETURNING oid`,
        [owner_uid, fulfillment||'pickup', guest_name, guest_email, guest_phone||null, delivery_address||null, prid])
      const oid = orderRes.rows[0].oid
      await dbr(`INSERT INTO order_item (oid,rid,qty,price) VALUES ($1,$2,$3,$4)`,
        [oid, rid, sub ? Math.round(canFulfill / stepU) : Math.ceil(canFulfill), price])
      await dbr(`UPDATE boa_reservation SET oid=$1 WHERE resid=$2`, [oid, resid])

      // Reserved after the batch was already finished: those units were credited to item stock,
      // so take them out now (earlier reservations were never credited in the first place)
      if (canFulfill > 0) {
        const [pr] = await dbq('SELECT status FROM process_run WHERE prid=$1', [prid])
        if (pr?.status === 'completed') {
          const have = await stockOnHand(owner_uid, rid, 'boa', oid)
          await setStockEntry(owner_uid, rid, 'boa', oid, -Math.min(canFulfill, have))
        }
      }

      results.push({ prid, rid, qty_confirmed:canFulfill, qty_waiting:waiting,
        resid, oid, needs_split: waiting > 0 })
    }
    for (const sellerUid of new Set(items.map(i => Number(i.owner_uid)).filter(Boolean))) await notifyStockChange(sellerUid)
    return [201, { results }]
  }

  // ── EMBED SETTINGS (authenticated, manufacturer only) ─────────────────────
  if (r0 === 'embed' && r1 === 'settings') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    // Ensure table exists (safe to run every time)
    await dbr(`CREATE TABLE IF NOT EXISTS embed_settings (
      esid SERIAL PRIMARY KEY, uid INTEGER NOT NULL UNIQUE REFERENCES "user"(uid),
      enabled BOOLEAN NOT NULL DEFAULT false, allow_order BOOLEAN NOT NULL DEFAULT false,
      checkout_mode VARCHAR(10) NOT NULL DEFAULT 'inline', allowed_domains TEXT[],
      api_key VARCHAR(64) NOT NULL DEFAULT encode(gen_random_bytes(32),'hex'),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS source VARCHAR(20) DEFAULT 'app'`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS delivery_street TEXT`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS delivery_city TEXT`)
    await dbr(`ALTER TABLE "order" ADD COLUMN IF NOT EXISTS delivery_zip TEXT`)
    if (method === 'GET') {
      const [s] = await dbq('SELECT * FROM embed_settings WHERE uid=$1', [user.uid])
      if (!s) {
        // Auto-create on first access
        const [created] = await dbq(
          `INSERT INTO embed_settings (uid) VALUES ($1) RETURNING *`, [user.uid])
        return [200, created]
      }
      return [200, s]
    }
    if (method === 'PATCH') {
      const { enabled, allow_order, checkout_mode, allowed_domains } = body
      await dbq(`INSERT INTO embed_settings (uid) VALUES ($1) ON CONFLICT (uid) DO NOTHING`, [user.uid])
      const sets = [], vals = []
      if (enabled       !== undefined) { sets.push(`enabled=$${vals.length+2}`);       vals.push(!!enabled) }
      if (allow_order   !== undefined) { sets.push(`allow_order=$${vals.length+2}`);   vals.push(!!allow_order) }
      if (checkout_mode !== undefined) { sets.push(`checkout_mode=$${vals.length+2}`); vals.push(checkout_mode) }
      if (allowed_domains !== undefined) { sets.push(`allowed_domains=$${vals.length+2}`); vals.push(allowed_domains) }
      if (sets.length) {
        sets.push(`updated_at=NOW()`)
        await dbq(`UPDATE embed_settings SET ${sets.join(',')} WHERE uid=$1`, [user.uid, ...vals])
      }
      const [s] = await dbq('SELECT * FROM embed_settings WHERE uid=$1', [user.uid])
      return [200, s]
    }
    if (method === 'POST' && r2 === 'rotate-key') {
      await dbq(`INSERT INTO embed_settings (uid) VALUES ($1) ON CONFLICT (uid) DO NOTHING`, [user.uid])
      const [s] = await dbq(
        `UPDATE embed_settings SET api_key=encode(gen_random_bytes(32),'hex'), updated_at=NOW()
         WHERE uid=$1 RETURNING *`, [user.uid])
      return [200, s]
    }
    if (method === 'POST' && r2 === 'test') {
      // Connectivity test — just return OK with embed endpoint URL
      const [s] = await dbq('SELECT * FROM embed_settings WHERE uid=$1', [user.uid])
      return [200, { ok: true, enabled: s?.enabled, endpoint: `${BASE_URL}/api/embed/menu` }]
    }
  }

  // ── PUBLIC EMBED API (no auth, CORS-open, checks api_key param) ─────────────
  if (r0 === 'embed' && r1 !== 'settings') {
    // All embed routes require ?key=API_KEY
    const apiKey = event?.queryStringParameters?.key
    if (!apiKey) return [401, { error: 'API key required (?key=...)' }]
    const [settings] = await dbq(
      `SELECT es.*, u.first_name, u.last_name, u.business_name
       FROM embed_settings es JOIN "user" u ON u.uid=es.uid AND u.deleted_at IS NULL
       WHERE es.api_key=$1`, [apiKey])
    if (!settings) return [401, { error: 'Invalid API key' }]
    if (!settings.enabled) return [403, { error: 'Embedded menu is disabled' }]

    // Check origin against allowed_domains
    const origin = event?.headers?.origin || event?.headers?.referer || ''
    if (settings.allowed_domains && settings.allowed_domains.length > 0) {
      const allowed = settings.allowed_domains.some(d => origin.includes(d))
      if (!allowed) return [403, { error: `Origin not allowed: ${origin}` }]
    }

    const ownerUid = settings.uid

    // GET /embed/menu — list available menus
    if (r1 === 'menu' && !r2 && method === 'GET') {
      const { from, to } = event?.queryStringParameters || {}
      let query = `SELECT mid, name, available, delivery_fee, currency, hours_from, hours_until, hours_days FROM menu WHERE owner_uid=$1 AND available=true`
      const params = [ownerUid]
      const menus = await dbq(query, params)
      return [200, { menus, settings: { allow_order: settings.allow_order, checkout_mode: settings.checkout_mode, owner_name: settings.business_name || `${settings.first_name} ${settings.last_name}` } }]
    }

    // GET /embed/menu/:mid — full menu with recipes
    if (r1 === 'menu' && r2 && method === 'GET') {
      const menu = await fetchMenu(r2)
      if (!menu || menu.owner_uid !== ownerUid) return [404, { error: 'Menu not found' }]
      return [200, { menu, settings: { allow_order: settings.allow_order, checkout_mode: settings.checkout_mode } }]
    }

    // GET /embed/item/:rid — single item
    if (r1 === 'item' && r2 && method === 'GET') {
      const rows = await dbq(RECIPE_SEL + ' WHERE r.rid=$1 AND r.deleted=false', [r2])
      if (!rows.length) return [404, { error: 'Item not found' }]
      return [200, { item: rows[0], settings: { allow_order: settings.allow_order, checkout_mode: settings.checkout_mode } }]
    }

    // POST /embed/orders — place guest order
    if (r1 === 'orders' && method === 'POST') {
      if (!settings.allow_order) return [403, { error: 'Ordering is disabled for this embed' }]
      const { mid, items, guest_name, guest_email, guest_phone, pickup, delivery_address } = body
      if (!mid || !items?.length) return [400, { error: 'mid and items required' }]
      if (!guest_name) return [400, { error: 'guest_name required' }]
      // Validate menu belongs to owner
      const [menu] = await dbq('SELECT * FROM menu WHERE mid=$1 AND owner_uid=$2', [mid, ownerUid])
      if (!menu) return [404, { error: 'Menu not found' }]
      for (const it of items) {
        const [mr] = await dbq('SELECT 1 FROM menu_recipe WHERE mid=$1 AND rid=$2', [mid, it.rid])
        if (!mr) return [400, { error: 'Item not in menu' }]
      }
      // Create order
      const res = await dbr(
        `INSERT INTO "order" (owner_uid, mid, pickup, walkin_name, delivery_street, delivery_city, delivery_zip, source, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'embed','New') RETURNING oid`,
        [ownerUid, mid, !!pickup,
         `${guest_name}${guest_email?' <'+guest_email+'>':''}${guest_phone?' '+guest_phone:''}`,
         delivery_address?.street||null, delivery_address?.city||null, delivery_address?.zip||null])
      const oid = res.rows[0].oid
      for (const it of items) {
        const [recipe] = await dbq('SELECT price FROM recipe WHERE rid=$1', [it.rid])
        if (!recipe) continue
        await dbr('INSERT INTO order_item (oid, rid, qty, price) VALUES ($1,$2,$3,$4)',
          [oid, it.rid, it.qty, recipe.price])
      }
      return [201, { oid, message: 'Order placed successfully' }]
    }

    // GET /embed/orders/:oid — check order status (for guest tracking)
    if (r1 === 'orders' && r2 && method === 'GET') {
      const [order] = await dbq(
        `SELECT o.oid, o.status, o.created_at, o.walkin_name FROM "order" o WHERE o.oid=$1 AND o.owner_uid=$2`,
        [r2, ownerUid])
      if (!order) return [404, { error: 'Order not found' }]
      return [200, order]
    }
  }


  if (r0 === 'stock') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (method === 'GET') {
      const rows = await dbq(
        `SELECT pid, SUM(qty) AS qty FROM product_stock WHERE owner_uid=$1 GROUP BY pid`,
        [user.uid])
      return [200, rows]
    }
    // POST /stock/wastage — apply negative stock adjustments
    if (r1 === 'wastage' && method === 'POST') {
      const { changes } = body // [{pid, delta}] — delta is negative
      if (!Array.isArray(changes) || !changes.length) return [400, { error: 'No changes' }]
      for (const { pid, delta } of changes) {
        if (delta >= 0) continue // only allow negative
        await dbr(
          `INSERT INTO product_stock (pid, owner_uid, qty, source, created_at)
           VALUES ($1, $2, $3, 'wastage', NOW())`,
          [pid, user.uid, delta]
        )
      }
      // Return updated stock map
      const rows = await dbq(
        `SELECT pid, SUM(qty) AS qty FROM product_stock WHERE owner_uid=$1 GROUP BY pid`,
        [user.uid])
      await notifyStockChange(user.uid)
      return [200, rows]
    }
  }

  // ── FORECAST ─────────────────────────────────────────────────────────────
  if (r0 === 'forecast') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]
    if (method === 'GET') {
      const rows = await dbq(
        `SELECT pid, tg, ts, td, tf, series, period_start, period_end
         FROM product_forecast WHERE owner_uid=$1`, [user.uid])
      const map = {}
      rows.forEach(r => { map[r.pid] = { ...r, series: r.series || [] } })
      return [200, map]
    }
    if (method === 'POST') {
      // Run forecast computation
      await runForecast(user.uid)
      const rows = await dbq(
        `SELECT pid, tg, ts, td, tf, series, period_start, period_end
         FROM product_forecast WHERE owner_uid=$1`, [user.uid])
      const map = {}
      rows.forEach(r => { map[r.pid] = { ...r, series: r.series || [] } })
      return [200, map]
    }
  }

  // ── REPORTS ───────────────────────────────────────────────────────────────
  if (r0 === 'reports') {
    if (!user?.is_manufacturer) return [403, { error: 'Manufacturers only' }]

    // GET /reports/sales?period=week|month|year
    if (r1 === 'sales' && method === 'GET') {
      const period = segments[2] || 'week'
      const intervals = { week:'7 days', month:'30 days', year:'365 days' }
      const interval = intervals[period] || '7 days'
      // qty in order_item is stored in MOQ subunits when allow_submultiples=true
      // Convert back to full units using moq for revenue calc: revenue = price * (qty * moq / conversion)
      // But price is per full unit. Simple: revenue = oi.price * oi.qty (price was stored per MOQ unit already)
      const rows = await dbq(`
        SELECT DATE(o.created_at) AS day,
               SUM(oi.price * oi.qty) AS revenue
        FROM "order" o
        JOIN order_item oi ON oi.oid = o.oid
        LEFT JOIN menu m ON m.mid = o.mid
        WHERE (m.owner_uid = $1 OR (o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL AND o.owner_uid = $1))
          AND COALESCE(o.fulfillment,'pickup') <> 'stock'
          AND o.status NOT IN ('Declined','Cancelled')
          AND o.created_at >= NOW() - INTERVAL '${interval}'
        GROUP BY DATE(o.created_at)
        ORDER BY day ASC`, [user.uid])
      return [200, rows]
    }

    // GET /reports/pnl/:period — revenue by category/item and expenses (delivery, product wastage, item wastage)
    if (r1 === 'pnl' && method === 'GET') {
      const period = segments[2] || 'week'
      const interval = ({ week:'7 days', month:'30 days', year:'365 days' })[period] || '7 days'
      const uid = user.uid
      const revenue = await dbq(`
        SELECT r.rid, r.name AS item, COALESCE(c.name,'Uncategorized') AS category, COALESCE(c.caid,0) AS caid,
               SUM(oi.price * oi.qty) AS revenue
        FROM order_item oi
        JOIN "order" o ON o.oid = oi.oid
        LEFT JOIN menu m ON m.mid = o.mid
        JOIN recipe r ON r.rid = oi.rid
        LEFT JOIN recipe_category c ON c.caid = r.caid
        WHERE (m.owner_uid = $1 OR (o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL AND o.owner_uid = $1))
          AND COALESCE(o.fulfillment,'pickup') <> 'stock'
          AND o.status NOT IN ('Declined','Cancelled')
          AND o.created_at >= NOW() - INTERVAL '${interval}'
        GROUP BY r.rid, r.name, c.caid, c.name
        HAVING SUM(oi.price * oi.qty) > 0
        ORDER BY revenue DESC`, [uid])

      // Supplier orders accepted in the period: goods + delivery fees
      const [goods] = await dbq(`
        SELECT COALESCE(SUM(COALESCE(soi.qty_actual, soi.qty_ordered) * soi.unit_price),0) AS v
        FROM supplier_order_item soi JOIN supplier_order so ON so.soid = soi.soid
        WHERE so.owner_uid=$1 AND so.status='Accepted' AND so.accepted_at >= NOW() - INTERVAL '${interval}'`, [uid])
      const [fees] = await dbq(`
        SELECT COALESCE(SUM(delivery_fee),0) AS v FROM supplier_order
        WHERE owner_uid=$1 AND status='Accepted' AND accepted_at >= NOW() - INTERVAL '${interval}'`, [uid])

      // Unit cost per product = weighted average of accepted deliveries, else cheapest supplier price
      const COST = `WITH cost AS (
          SELECT soi.pid, SUM(COALESCE(soi.qty_actual, soi.qty_ordered) * soi.unit_price)
                          / NULLIF(SUM(COALESCE(soi.qty_actual, soi.qty_ordered)),0) AS unit_cost
          FROM supplier_order_item soi JOIN supplier_order so ON so.soid = soi.soid
          WHERE so.owner_uid=$1 AND so.status='Accepted' GROUP BY soi.pid)`
      // Wasted products only (manual wastage + expiry); products consumed by processes are not counted
      const productWaste = await dbq(`${COST}
        SELECT ps.pid, p.name, -SUM(ps.qty) AS qty,
               COALESCE(c.unit_cost, (SELECT MIN(x.price) FROM product_supplier x WHERE x.pid = ps.pid), 0) AS unit_cost
        FROM product_stock ps JOIN product p ON p.pid = ps.pid LEFT JOIN cost c ON c.pid = ps.pid
        WHERE ps.owner_uid=$1 AND ps.source IN ('wastage','expiry') AND ps.qty < 0
          AND ps.created_at >= NOW() - INTERVAL '${interval}'
        GROUP BY ps.pid, p.name, c.unit_cost ORDER BY p.name`, [uid])
      // Wasted items valued at their material cost
      const itemWaste = await dbq(`${COST},
        mat AS (SELECT rp.rid, SUM(rp.qty * COALESCE(c.unit_cost, (SELECT MIN(x.price) FROM product_supplier x WHERE x.pid = rp.pid), 0)) AS m
                FROM recipe_product rp LEFT JOIN cost c ON c.pid = rp.pid GROUP BY rp.rid)
        SELECT w.rid, r.name, SUM(w.q) AS qty, COALESCE(mat.m,0) AS unit_cost
        FROM (
          SELECT rid, -qty AS q FROM recipe_stock
            WHERE owner_uid=$1 AND source IN ('wastage','unsold') AND qty < 0
              AND created_at >= NOW() - INTERVAL '${interval}'
          UNION ALL
          SELECT pri.rid, pri.wasted_qty FROM process_run_item pri JOIN process_run pr ON pr.prid = pri.prid
            WHERE pr.owner_uid=$1 AND pri.accepted_qty IS NOT NULL AND pri.wasted_qty > 0
              AND pr.completed_at >= NOW() - INTERVAL '${interval}'
        ) w JOIN recipe r ON r.rid = w.rid LEFT JOIN mat ON mat.rid = w.rid
        GROUP BY w.rid, r.name, mat.m ORDER BY r.name`, [uid])
      // Packaging written off with sales (and closing-count corrections)
      const packRows = await dbq(`${COST}
        SELECT ps.pid, p.name, -SUM(ps.qty) AS qty,
               COALESCE(c.unit_cost, (SELECT MIN(x.price) FROM product_supplier x WHERE x.pid = ps.pid), 0) AS unit_cost
        FROM product_stock ps JOIN product p ON p.pid = ps.pid LEFT JOIN cost c ON c.pid = ps.pid
        WHERE ps.owner_uid=$1 AND ps.source IN ('pack','packcount')
          AND ps.created_at >= NOW() - INTERVAL '${interval}'
        GROUP BY ps.pid, p.name, c.unit_cost HAVING -SUM(ps.qty) > 0 ORDER BY p.name`, [uid])
      const money = rows => rows.map(r => ({ ...r, qty: Number(r.qty), unit_cost: Number(r.unit_cost), cost: Number(r.qty) * Number(r.unit_cost) }))
      const pw = money(productWaste), iw = money(itemWaste), pk = money(packRows)

      // ── Profit by channel: BoA | Offline (Quick Sale + orders created by the restaurant) | Online ──
      // Revenue is exact. Packaging written off with an order goes to that order's channel. The remaining
      // expenses (deliveries, wastage, closing-count packaging) are shared between channels in proportion to
      // the material cost of what each channel sold (by revenue when that cost is unknown).
      const CH = `CASE WHEN o.mid IS NULL THEN 'boa'
                       WHEN o.source IN ('walkin','manual') OR o.walkin_name IS NOT NULL THEN 'offline'
                       ELSE 'online' END`
      const ORD = `(m.owner_uid = $1 OR (o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL AND o.owner_uid = $1))
          AND COALESCE(o.fulfillment,'pickup') <> 'stock' AND o.status NOT IN ('Declined','Cancelled')
          AND o.created_at >= NOW() - INTERVAL '${interval}'`
      const chRev = await dbq(`
        SELECT ${CH} AS ch, SUM(oi.price * oi.qty) AS revenue,
               SUM(CASE WHEN r.allow_submultiples AND COALESCE(r.moq,0) > 0
                        THEN oi.qty * r.moq / CASE un.name WHEN 'kilograms' THEN 1000 WHEN 'litres' THEN 1000 WHEN 'pounds' THEN 16 ELSE 1 END
                        ELSE oi.qty END * COALESCE(mat.m,0)) AS cogs
        FROM order_item oi JOIN "order" o ON o.oid=oi.oid LEFT JOIN menu m ON m.mid=o.mid
        JOIN recipe r ON r.rid=oi.rid LEFT JOIN units un ON un.unid=r.unid
        LEFT JOIN (SELECT rp.rid, SUM(rp.qty * COALESCE((SELECT SUM(COALESCE(soi.qty_actual, soi.qty_ordered) * soi.unit_price)
                                   / NULLIF(SUM(COALESCE(soi.qty_actual, soi.qty_ordered)),0)
                            FROM supplier_order_item soi JOIN supplier_order so ON so.soid=soi.soid
                            WHERE soi.pid=rp.pid AND so.owner_uid=$1 AND so.status='Accepted'),
                           (SELECT MIN(x.price) FROM product_supplier x WHERE x.pid=rp.pid), 0)) AS m
                   FROM recipe_product rp GROUP BY rp.rid) mat ON mat.rid=oi.rid
        WHERE ${ORD} GROUP BY 1`, [uid])
      const chPack = await dbq(`
        SELECT ${CH} AS ch, SUM(-ps.qty * COALESCE((SELECT SUM(COALESCE(soi.qty_actual, soi.qty_ordered) * soi.unit_price)
                                   / NULLIF(SUM(COALESCE(soi.qty_actual, soi.qty_ordered)),0)
                            FROM supplier_order_item soi JOIN supplier_order so ON so.soid=soi.soid
                            WHERE soi.pid=ps.pid AND so.owner_uid=$1 AND so.status='Accepted'),
                           (SELECT MIN(x.price) FROM product_supplier x WHERE x.pid=ps.pid), 0)) AS cost
        FROM product_stock ps JOIN "order" o ON o.oid=ps.source_id LEFT JOIN menu m ON m.mid=o.mid
        WHERE ps.owner_uid=$1 AND ps.source='pack' AND ps.created_at >= NOW() - INTERVAL '${interval}' GROUP BY 1`, [uid])
      const totalExp = Number(goods?.v || 0) + Number(fees?.v || 0) + pw.reduce((a, r) => a + r.cost, 0)
        + iw.reduce((a, r) => a + r.cost, 0) + pk.reduce((a, r) => a + r.cost, 0)
      const chKeys = ['boa', 'offline', 'online']
      const rv = k => Number(chRev.find(r => r.ch === k)?.revenue || 0)
      const cg = k => Number(chRev.find(r => r.ch === k)?.cogs || 0)
      const pc = k => Number(chPack.find(r => r.ch === k)?.cost || 0)
      const shared = totalExp - chKeys.reduce((a, k) => a + pc(k), 0)
      const cogsSum = chKeys.reduce((a, k) => a + cg(k), 0), revSum = chKeys.reduce((a, k) => a + rv(k), 0)
      const channels = chKeys.map(k => {
        const w = cogsSum > 0 ? cg(k) / cogsSum : revSum > 0 ? rv(k) / revSum : 0
        return { key: k, revenue: rv(k), packaging: pc(k), shared: shared * w, profit: rv(k) - pc(k) - shared * w }
      })
      return [200, {
        period,
        revenue: revenue.map(r => ({ ...r, revenue: Number(r.revenue) })),
        channels,
        expenses: {
          delivery: Number(goods?.v || 0) + Number(fees?.v || 0),
          product_waste: { total: pw.reduce((a, r) => a + r.cost, 0), rows: pw },
          item_waste:    { total: iw.reduce((a, r) => a + r.cost, 0), rows: iw },
          packaging:     { total: pk.reduce((a, r) => a + r.cost, 0), rows: pk },
        },
      }]
    }

    // GET /reports/abc
    if (r1 === 'abc' && method === 'GET') {
      // ABC by revenue contribution
      const items = await dbq(`
        SELECT r.rid, r.name,
               SUM(oi.qty * oi.price) AS revenue,
               COUNT(DISTINCT o.oid) AS order_count,
               STDDEV(oi.qty * oi.price) AS revenue_stddev,
               AVG(oi.qty * oi.price) AS revenue_avg
        FROM order_item oi
        JOIN recipe r ON r.rid = oi.rid
        JOIN "order" o ON o.oid = oi.oid
        LEFT JOIN menu m ON m.mid = o.mid
        WHERE (m.owner_uid = $1 OR (o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL AND o.owner_uid = $1))
          AND COALESCE(o.fulfillment,'pickup') <> 'stock'
          AND o.status NOT IN ('Declined','Cancelled')
          AND o.created_at >= NOW() - INTERVAL '365 days'
        GROUP BY r.rid, r.name
        ORDER BY revenue DESC`, [user.uid])

      // ABC classification: A=top 80%, B=next 15%, C=bottom 5%
      const total = items.reduce((s, r) => s + Number(r.revenue), 0)
      let cumulative = 0
      const classified = items.map(r => {
        cumulative += Number(r.revenue)
        const pct = total > 0 ? cumulative / total : 0
        const abc = pct <= 0.8 ? 'A' : pct <= 0.95 ? 'B' : 'C'
        // XYZ: coefficient of variation — X(stable)<0.5, Y(variable)0.5-1, Z(erratic)>1
        const cv = r.revenue_avg > 0 ? Number(r.revenue_stddev||0) / Number(r.revenue_avg) : 0
        const xyz = cv < 0.5 ? 'X' : cv < 1 ? 'Y' : 'Z'
        return { ...r, revenue: Number(r.revenue), abc, xyz, cv: Math.round(cv*100)/100 }
      })

      // Association rules (basket analysis) — orders as transactions
      const orderItems = await dbq(`
        SELECT o.oid, r.name AS item
        FROM order_item oi
        JOIN recipe r ON r.rid = oi.rid
        JOIN "order" o ON o.oid = oi.oid
        LEFT JOIN menu m ON m.mid = o.mid
        WHERE (m.owner_uid = $1 OR (o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL AND o.owner_uid = $1))
          AND COALESCE(o.fulfillment,'pickup') <> 'stock'
          AND o.status NOT IN ('Declined','Cancelled')
          AND o.created_at >= NOW() - INTERVAL '365 days'
        ORDER BY o.oid, r.name`, [user.uid])

      // Group by order → transactions
      const transactions = {}
      orderItems.forEach(({ oid, item }) => {
        if (!transactions[oid]) transactions[oid] = new Set()
        transactions[oid].add(item)
      })
      const txList = Object.values(transactions).map(s => [...s])
      const nTx = txList.length
      const rules = []

      if (nTx >= 5) {
        // Find all items with support >= 0.05
        const itemFreq = {}
        txList.forEach(tx => tx.forEach(item => { itemFreq[item] = (itemFreq[item]||0)+1 }))
        const freqItems = Object.keys(itemFreq).filter(i => itemFreq[i]/nTx >= 0.05)

        // Generate 2-item association rules
        for (let i = 0; i < freqItems.length; i++) {
          for (let j = i+1; j < freqItems.length; j++) {
            const a = freqItems[i], b = freqItems[j]
            const both = txList.filter(tx => tx.includes(a) && tx.includes(b)).length
            const supp = both / nTx
            if (supp < 0.05) continue
            const confAB = both / itemFreq[a]
            const confBA = both / itemFreq[b]
            if (confAB >= 0.2) rules.push({ antecedent:a, consequent:b, support:supp, confidence:confAB, lift:confAB/(itemFreq[b]/nTx) })
            if (confBA >= 0.2) rules.push({ antecedent:b, consequent:a, support:supp, confidence:confBA, lift:confBA/(itemFreq[a]/nTx) })
          }
        }
        rules.sort((a,b) => b.confidence - a.confidence)
      }

      // Same rules restricted to items currently in inventory (stock > 0), whether or not a menu lists them
      const stockRows = await dbq(
        `SELECT r.rid, r.name FROM recipe r
         JOIN (SELECT rid, SUM(qty) AS q FROM recipe_stock WHERE owner_uid=$1 GROUP BY rid) s ON s.rid=r.rid
         WHERE s.q > 0 AND COALESCE(r.deleted,false)=false`, [user.uid])
      const inStock = new Set(stockRows.map(x => x.name))
      const inStockRids = new Set(stockRows.map(x => x.rid))
      const rulesAvailable = rules.filter(x => inStock.has(x.antecedent) && inStock.has(x.consequent)).slice(0,10)

      return [200, { items: classified, rules: rules.slice(0,10), rules_available: rulesAvailable,
                    items_available: classified.filter(x => inStockRids.has(x.rid)) }]
    }

    // ── BoA IMPACT ─────────────────────────────────────────────────────────
    // Does pre-selling through the Board of Arrivals (BoA) complement stock sales?
    //   GET  /reports/boa-impact/:days       aggregated series for the three charts
    //   POST /reports/boa-impact/handover    { oid }                    log handover time
    //   POST /reports/boa-impact/waste       { prid, rid, wasted_qty }  log unsold units
    // A BoA order = no menu, tied to a run, placed by a guest with an email.
    // 'stock' orders are production placeholders created when a run starts, not sales.
    if (r1 === 'boa-impact') {
      if (segments[2] === 'handover' && method === 'POST') {
        const oid = Number(body?.oid)
        if (!oid) return [400, { error: 'oid required' }]
        const [o] = await dbq(
          `SELECT o.oid FROM "order" o LEFT JOIN menu m ON m.mid=o.mid
           WHERE o.oid=$1 AND (m.owner_uid=$2 OR (o.mid IS NULL AND o.owner_uid=$2))`,
          [oid, user.uid])
        if (!o) return [404, { error: 'Order not found' }]
        await dbr(`UPDATE "order" SET handed_over_at=COALESCE(handed_over_at, NOW()) WHERE oid=$1`, [oid])
        return [200, { ok: true }]
      }

      if (segments[2] === 'waste' && method === 'POST') {
        const prid = Number(body?.prid), rid = Number(body?.rid)
        const wasted = Number(body?.wasted_qty)
        if (!prid || !rid || !Number.isFinite(wasted) || wasted < 0)
          return [400, { error: 'prid, rid and wasted_qty (≥ 0) required' }]
        const [row] = await dbq(
          `SELECT pri.qty FROM process_run_item pri
           JOIN process_run pr ON pr.prid=pri.prid
           WHERE pri.prid=$1 AND pri.rid=$2 AND pr.owner_uid=$3`, [prid, rid, user.uid])
        if (!row) return [404, { error: 'Batch item not found' }]
        if (wasted > Number(row.qty)) return [400, { error: `Cannot exceed batch quantity (${Number(row.qty)})` }]
        await dbr(`UPDATE process_run_item SET wasted_qty=$3 WHERE prid=$1 AND rid=$2`, [prid, rid, wasted])
        await logUnsoldStock(user.uid, prid, rid, wasted)   // unsold units leave item stock
        return [200, { ok: true }]
      }

      if (method === 'GET') {
        const days = Math.min(365, Math.max(7, parseInt(segments[2], 10) || 182))
        const uid = user.uid
        const BOA  = `o.mid IS NULL AND o.prid IS NOT NULL AND o.guest_email IS NOT NULL`
        const LIVE = `o.status NOT IN ('Declined','Cancelled')`
        const SALE = `COALESCE(o.fulfillment,'pickup') <> 'stock'`
        const SINCE = `make_interval(days => $2::int)`

        const [
          boaAges, convAges, weeklyBoa, weeklyConv, leadRows, batches,
          [views], [resv], [collected], buyers, pending, [firstBoa],
        ] = await Promise.all([
          // Age of a BoA order's batch at the moment of handover
          dbq(`SELECT EXTRACT(EPOCH FROM (o.handed_over_at - pr.completed_at))/3600 AS age_h
               FROM "order" o
               JOIN process_run pr ON pr.prid=o.prid
               WHERE ${BOA} AND o.owner_uid=$1 AND ${LIVE}
                 AND o.handed_over_at IS NOT NULL AND pr.completed_at IS NOT NULL
                 AND o.handed_over_at >= pr.completed_at
                 AND o.created_at >= NOW() - ${SINCE}`, [uid, days]),

          // Stock-model sales: age of the most recent finished batch of the same item.
          // Batches are not linked to stock sales, so this is an estimate. "Most recent batch"
          // is the youngest stock could be (FIFO would be older), i.e. it favours stock.
          dbq(`SELECT EXTRACT(EPOCH FROM (o.handed_over_at - lr.completed_at))/3600 AS age_h
               FROM "order" o
               JOIN menu m ON m.mid=o.mid AND m.owner_uid=$1
               JOIN order_item oi ON oi.oid=o.oid
               JOIN LATERAL (
                 SELECT pr.completed_at FROM process_run pr
                 JOIN process_run_item pri ON pri.prid=pr.prid AND pri.rid=oi.rid
                 WHERE pr.owner_uid=$1 AND pr.status='completed'
                   AND pr.completed_at <= o.handed_over_at
                 ORDER BY pr.completed_at DESC LIMIT 1
               ) lr ON true
               WHERE ${SALE} AND ${LIVE} AND o.handed_over_at IS NOT NULL
                 AND o.created_at >= NOW() - ${SINCE}`, [uid, days]),

          // Weekly revenue (order_item.price is per unit for both models)
          dbq(`SELECT to_char(date_trunc('week', o.created_at), 'YYYY-MM-DD') AS wk,
                      COUNT(DISTINCT o.oid)::int AS orders, COALESCE(SUM(oi.price*oi.qty),0) AS revenue
               FROM "order" o JOIN order_item oi ON oi.oid=o.oid
               WHERE ${BOA} AND o.owner_uid=$1 AND ${LIVE}
                 AND o.created_at >= NOW() - ${SINCE}
               GROUP BY 1 ORDER BY 1`, [uid, days]),

          dbq(`SELECT to_char(date_trunc('week', o.created_at), 'YYYY-MM-DD') AS wk,
                      COUNT(DISTINCT o.oid)::int AS orders, COALESCE(SUM(oi.price*oi.qty),0) AS revenue
               FROM "order" o
               JOIN menu m ON m.mid=o.mid AND m.owner_uid=$1
               JOIN order_item oi ON oi.oid=o.oid
               WHERE ${SALE} AND ${LIVE} AND o.created_at >= NOW() - ${SINCE}
               GROUP BY 1 ORDER BY 1`, [uid, days]),

          // How long before the batch was ready did each confirmed reservation arrive?
          dbq(`SELECT EXTRACT(EPOCH FROM (pr.completed_at - br.created_at))/3600 AS lead_h
               FROM boa_reservation br
               JOIN process_run pr ON pr.prid=br.prid
               WHERE br.owner_uid=$1 AND br.status='confirmed' AND pr.status <> 'cancelled'
                 AND br.created_at >= NOW() - ${SINCE}`, [uid, days]),

          // Per finished batch item: share reserved before ready vs logged waste
          dbq(`SELECT pr.prid, pri.rid, r.name AS item, pr.completed_at,
                      pri.qty AS run_qty, pri.wasted_qty,
                      COALESCE(SUM(${OIU}) FILTER (WHERE br.created_at < pr.completed_at), 0) AS pre_qty,
                      COALESCE(SUM(${OIU}), 0) AS boa_qty
               FROM process_run pr
               JOIN process_run_item pri ON pri.prid=pr.prid
               JOIN recipe r ON r.rid=pri.rid LEFT JOIN units un ON un.unid=r.unid
               LEFT JOIN boa_reservation br ON br.prid=pr.prid AND br.rid=pri.rid AND br.status='confirmed'
               LEFT JOIN "order" o ON o.oid=br.oid AND o.status NOT IN ('Declined','Cancelled')
               LEFT JOIN order_item oi ON oi.oid=o.oid AND oi.rid=pri.rid
               WHERE pr.owner_uid=$1 AND pr.status='completed'
                 AND pr.completed_at >= NOW() - ${SINCE}
               GROUP BY pr.prid, pri.rid, r.name, pr.completed_at, pri.qty, pri.wasted_qty
               ORDER BY pr.completed_at DESC`, [uid, days]),

          // Funnel: board loads → reservations → handed over
          dbq(`SELECT COALESCE(SUM(views),0)::int AS views, to_char(MIN(day), 'YYYY-MM-DD') AS since
               FROM boa_view_day WHERE owner_uid=$1 AND day >= CURRENT_DATE - $2::int`, [uid, days]),
          dbq(`SELECT COUNT(*) FILTER (WHERE status='confirmed')::int AS confirmed,
                      COUNT(*) FILTER (WHERE status='pending')::int AS waitlisted,
                      COALESCE(SUM(qty) FILTER (WHERE status='pending'),0) AS waitlist_units
               FROM boa_reservation WHERE owner_uid=$1 AND created_at >= NOW() - ${SINCE}`, [uid, days]),
          dbq(`SELECT COUNT(*)::int AS n FROM "order" o
               WHERE ${BOA} AND o.owner_uid=$1 AND ${LIVE} AND o.handed_over_at IS NOT NULL
                 AND o.created_at >= NOW() - ${SINCE}`, [uid, days]),

          // Who buys through BoA: new to the seller, a known stock-model customer, or a repeat BoA buyer.
          // Guests of other channels have no matchable email, so "new" is an upper bound.
          dbq(`WITH boa AS (
                 SELECT lower(br.guest_email) AS email, MIN(br.created_at) AS first_at
                 FROM boa_reservation br
                 WHERE br.owner_uid=$1 AND br.status='confirmed' AND br.guest_email IS NOT NULL
                   AND br.created_at >= NOW() - ${SINCE}
                 GROUP BY 1)
               SELECT
                 EXISTS (SELECT 1 FROM boa_reservation b2
                         WHERE b2.owner_uid=$1 AND lower(b2.guest_email)=boa.email
                           AND b2.created_at < boa.first_at) AS prior_boa,
                 EXISTS (SELECT 1 FROM "order" o2
                         JOIN menu m2 ON m2.mid=o2.mid AND m2.owner_uid=$1
                         JOIN "user" u2 ON u2.uid=o2.owner_uid
                         WHERE lower(u2.email)=boa.email AND o2.created_at < boa.first_at
                           AND COALESCE(o2.fulfillment,'pickup') <> 'stock') AS prior_stock
               FROM boa`, [uid, days]),

          // Orders that are ready but have no handover time yet (for the logging panel)
          dbq(`SELECT o.oid, o.done_at, o.created_at, (o.mid IS NULL) AS is_boa,
                      COALESCE(o.guest_name, o.walkin_name, TRIM(COALESCE(cu.first_name,'')||' '||COALESCE(cu.last_name,''))) AS customer,
                      (SELECT string_agg(r.name||' ×'||oi.qty, ', ')
                         FROM order_item oi JOIN recipe r ON r.rid=oi.rid WHERE oi.oid=o.oid) AS items
               FROM "order" o
               LEFT JOIN menu m ON m.mid=o.mid
               LEFT JOIN "user" cu ON cu.uid=o.owner_uid AND o.mid IS NOT NULL
               WHERE (m.owner_uid=$1 OR (o.mid IS NULL AND o.owner_uid=$1 AND o.guest_email IS NOT NULL))
                 AND o.status IN ('Done','Dispatched') AND ${SALE}
                 AND o.handed_over_at IS NULL
                 AND o.created_at >= NOW() - ${SINCE}
               ORDER BY o.created_at DESC LIMIT 25`, [uid, days]),

          dbq(`SELECT MIN(o.created_at) AS first_at FROM "order" o WHERE ${BOA} AND o.owner_uid=$1`, [uid]),
        ])

        const median = a => {
          if (!a.length) return null
          const s = [...a].sort((x, y) => x - y), m = Math.floor(s.length / 2)
          return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
        }
        const bin = (vals, edges) => {                 // counts per [edge[i], edge[i+1]) + overflow
          const out = new Array(edges.length).fill(0)
          vals.forEach(v => {
            let i = edges.length - 1
            for (let k = 0; k < edges.length - 1; k++) if (v < edges[k + 1]) { i = k; break }
            out[i]++
          })
          return out
        }
        const ageEdges = [0, 1, 2, 4, 8, 12, 24, 48]
        const boaH  = boaAges.map(r => Number(r.age_h)).filter(Number.isFinite)
        const convH = convAges.map(r => Number(r.age_h)).filter(Number.isFinite)

        // Reservation lead time: negative = reserved after the batch was ready
        const leads = leadRows.map(r => r.lead_h === null ? null : Number(r.lead_h))
        const inProduction = leads.filter(v => v === null).length
        const known = leads.filter(v => v !== null)
        const after = known.filter(v => v <= 0).length
        const leadBins = [
          after,
          ...bin(known.filter(v => v > 0), [0, 1, 4, 12, 24]),
        ]
        const beforeReady = known.filter(v => v > 0).length + inProduction

        const batchRows = batches.map(b => {
          const q = Number(b.run_qty) || 0
          return {
            prid: b.prid, rid: b.rid, item: b.item, completed_at: b.completed_at,
            run_qty: q,
            wasted_qty: b.wasted_qty === null ? null : Number(b.wasted_qty),
            pre_share:   q ? Math.min(1, Number(b.pre_qty) / q) : 0,
            boa_share:   q ? Math.min(1, Number(b.boa_qty) / q) : 0,
          }
        })

        return [200, {
          days,
          boa_first_at: firstBoa?.first_at || null,
          freshness: {
            labels: ['<1 h','1–2 h','2–4 h','4–8 h','8–12 h','12–24 h','24–48 h','48 h+'],
            boa:  { counts: bin(boaH, ageEdges),  n: boaH.length,  median_h: median(boaH) },
            stock:{ counts: bin(convH, ageEdges), n: convH.length, median_h: median(convH) },
          },
          weekly: { boa: weeklyBoa.map(w => ({ ...w, revenue: Number(w.revenue) })),
                    stock: weeklyConv.map(w => ({ ...w, revenue: Number(w.revenue) })) },
          lead: {
            labels: ['After ready','0–1 h','1–4 h','4–12 h','12–24 h','24 h+'],
            counts: leadBins, in_production: inProduction,
            n: known.length + inProduction, before_ready: beforeReady,
          },
          batches: batchRows,
          funnel: {
            views: views?.views || 0, views_since: views?.since || null,
            reservations: resv?.confirmed || 0, waitlisted: resv?.waitlisted || 0,
            waitlist_units: Number(resv?.waitlist_units) || 0,
            handed_over: collected?.n || 0,
          },
          buyers: {
            new: buyers.filter(b => !b.prior_boa && !b.prior_stock).length,
            stock_customers: buyers.filter(b => !b.prior_boa && b.prior_stock).length,
            repeat_boa: buyers.filter(b => b.prior_boa).length,
          },
          pending_handover: pending,
        }]
      }
    }
  }

  return [404, { error: 'Not found' }]
}

// ─── SYNC DRAFT ORDERS FROM FORECAST ─────────────────────────────────────────
async function syncDraftOrders(ownerUid) {
  // Get current forecast deficits per product
  const forecasts = await dbq(
    `SELECT pid, tg FROM product_forecast WHERE owner_uid=$1 AND tg < 0`, [ownerUid])
  if (!forecasts.length) {
    // No deficits — delete all existing Draft orders
    await dbr(`DELETE FROM supplier_order_item WHERE soid IN (
      SELECT soid FROM supplier_order WHERE owner_uid=$1 AND status='New')`, [ownerUid])
    await dbr(`DELETE FROM supplier_order WHERE owner_uid=$1 AND status='New'`, [ownerUid])
    return
  }

  // Group deficit products by cheapest supplier
  const supplierGroups = {} // sid → [{pid, qty_needed, unit_price, currency}]
  for (const { pid, tg } of forecasts) {
    const qtyNeeded = Math.abs(Number(tg))
    // Find cheapest supplier link for this product
    const links = await dbq(`
      SELECT ps.sid, ps.price, ps.currency FROM product_supplier ps
      JOIN supplier s ON s.sid=ps.sid
      WHERE ps.pid=$1 AND s.owner_uid=$2
      ORDER BY ps.price ASC NULLS LAST LIMIT 1`, [pid, ownerUid])
    if (!links.length) continue
    const { sid, price, currency } = links[0]
    if (!supplierGroups[sid]) supplierGroups[sid] = []
    supplierGroups[sid].push({ pid, qty_needed: qtyNeeded, unit_price: price||0, currency: currency||'AMD' })
  }

  // Get or create a Draft order per supplier
  for (const [sid, items] of Object.entries(supplierGroups)) {
    const [existing] = await dbq(
      `SELECT soid FROM supplier_order WHERE owner_uid=$1 AND sid=$2 AND status='New'`,
      [ownerUid, sid])

    if (existing) {
      // Update existing draft items
      await dbr('DELETE FROM supplier_order_item WHERE soid=$1', [existing.soid])
      for (const it of items) {
        await dbr(`INSERT INTO supplier_order_item (soid,pid,qty_ordered,unit_price,currency)
          VALUES ($1,$2,$3,$4,$5)`, [existing.soid, it.pid, it.qty_needed, it.unit_price, it.currency])
      }
    } else {
      // Create new Draft order
      const sup = (await dbq('SELECT * FROM supplier WHERE sid=$1', [sid]))[0]
      // Pick cheapest delivery term
      const terms = sup?.schedule?.delivery || []
      const term = terms.sort((a,b)=>(a.days_before??99)-(b.days_before??99))[0]
      const now = new Date()
      const mm = String(now.getMinutes()).padStart(2,'0')
      // Simple order_id for draft
      const [{ count }] = await dbq('SELECT COUNT(*) AS count FROM supplier_order WHERE owner_uid=$1', [ownerUid])
      const seq = parseInt(count)+1
      const words = sup.name.trim().split(/\s+/)
      const initials = words.length===1 ? sup.name.slice(0,2).toUpperCase() : (words[0][0]+words[1][0]).toUpperCase()
      const orderId = `${seq}-${initials}-${mm}`
      const res = await dbr(`INSERT INTO supplier_order
        (owner_uid,sid,order_id,status,delivery_term,delivery_fee,currency)
        VALUES ($1,$2,$3,'New',$4,0,$5) RETURNING soid`,
        [ownerUid, sid, orderId, term?.name||null, 'AMD'])
      const soid = res.rows[0].soid
      for (const it of items) {
        await dbr(`INSERT INTO supplier_order_item (soid,pid,qty_ordered,unit_price,currency)
          VALUES ($1,$2,$3,$4,$5)`, [soid, it.pid, it.qty_needed, it.unit_price, it.currency])
      }
    }
  }

  // Delete Draft orders for suppliers that no longer have deficit products
  const activeSids = Object.keys(supplierGroups).map(Number)
  const allDrafts = await dbq(
    `SELECT soid, sid FROM supplier_order WHERE owner_uid=$1 AND status='New'`, [ownerUid])
  for (const draft of allDrafts) {
    if (!activeSids.includes(Number(draft.sid))) {
      await dbr('DELETE FROM supplier_order_item WHERE soid=$1', [draft.soid])
      await dbr('DELETE FROM supplier_order WHERE soid=$1', [draft.soid])
    }
  }
}
async function runForecast(ownerUid) {
  const now = new Date()
  const periodStart = new Date(now); periodStart.setHours(8,0,0,0)
  const periodEnd   = new Date(periodStart); periodEnd.setDate(periodEnd.getDate() + 7)

  // Get all products for this user's menus
  const products = await dbq(`
    SELECT DISTINCT rp.pid
    FROM recipe_product rp
    JOIN recipe r ON r.rid=rp.rid
    JOIN menu_recipe mr ON mr.rid=r.rid
    JOIN menu m ON m.mid=mr.mid
    WHERE m.owner_uid=$1 AND r.deleted=false`, [ownerUid])

  for (const { pid } of products) {
    // ── TS: current stock ──────────────────────────────────────────────────
    const [stockRow] = await dbq(
      `SELECT COALESCE(SUM(qty),0) AS ts FROM product_stock WHERE pid=$1 AND owner_uid=$2`,
      [pid, ownerUid])
    const ts = Number(stockRow?.ts || 0)

    // ── TD: qty in submitted supplier orders due within forecast period ────
    const tdRows = await dbq(`
      SELECT COALESCE(SUM(soi.qty_ordered),0) AS td
      FROM supplier_order_item soi
      JOIN supplier_order so ON so.soid=soi.soid
      WHERE soi.pid=$1 AND so.owner_uid=$2
        AND so.status='Submitted'
        AND so.etd IS NOT NULL
        AND so.etd >= $3 AND so.etd <= $4`,
      [pid, ownerUid, periodStart.toISOString().split('T')[0], periodEnd.toISOString().split('T')[0]])
    const td = Number(tdRows[0]?.td || 0)

    // ── TF: forecast demand using order history ────────────────────────────
    // Get daily sales (qty of this product consumed via menu orders) for last 90 days
    const salesRows = await dbq(`
      SELECT DATE(o.created_at) AS day, SUM(oi.qty * rp.qty) AS consumed
      FROM order_item oi
      JOIN recipe_product rp ON rp.rid=oi.rid AND rp.pid=$1
      JOIN "order" o ON o.oid=oi.oid
      JOIN menu m ON m.mid=o.mid
      WHERE m.owner_uid=$2
        AND o.created_at >= NOW() - INTERVAL '90 days'
        AND o.status NOT IN ('Declined','Cancelled')
      GROUP BY DATE(o.created_at)
      ORDER BY day`, [pid, ownerUid])

    let tfSeries = []
    if (salesRows.length >= 30) {
      // ARIMA: fit on training data, forecast 7 days
      tfSeries = arimaForecast(salesRows.map(r => Number(r.consumed)), 7)
    } else if (salesRows.length > 0) {
      // Weekly mean fallback
      const meanDaily = salesRows.reduce((s,r)=>s+Number(r.consumed),0) / salesRows.length
      tfSeries = Array(7).fill(meanDaily)
    } else {
      tfSeries = Array(7).fill(0)
    }
    const tf = tfSeries.reduce((a,b)=>a+b, 0)

    // ── TG series: daily grand total over 7-day period ─────────────────────
    const tg = td + ts - tf
    const series = tfSeries.map((f,i) => {
      const dayTD = i === 0 ? td : 0  // delivery arrives on first day
      return dayTD + ts - f
    })

    await dbq(`
      INSERT INTO product_forecast (pid, owner_uid, tg, ts, td, tf, series, period_start, period_end)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT (pid, owner_uid) DO UPDATE
        SET tg=$3,ts=$4,td=$5,tf=$6,series=$7,period_start=$8,period_end=$9,computed_at=NOW()`,
      [pid, ownerUid, tg, ts, td, tf, JSON.stringify(series),
       periodStart.toISOString(), periodEnd.toISOString()])
  }
}

// Simple ARIMA(1,1,1) in JS — fits on series, returns h-step forecast
function arimaForecast(series, h) {
  if (series.length < 3) return Array(h).fill(series[0]||0)
  // Difference once
  const diff = series.slice(1).map((v,i)=>v-series[i])
  // Estimate AR(1) coefficient via Yule-Walker
  const n = diff.length
  const mean = diff.reduce((a,b)=>a+b,0)/n
  const c = diff.map(v=>v-mean)
  const r0 = c.reduce((a,v)=>a+v*v,0)/n
  const r1 = c.slice(1).reduce((a,v,i)=>a+v*c[i],0)/(n-1)
  const phi = r0>0 ? Math.max(-0.99,Math.min(0.99, r1/r0)) : 0
  // Residuals and MA(1)
  const resid = c.map((v,i)=>i===0?0:v-phi*c[i-1])
  const theta = -0.3 // fixed MA coefficient
  // Forecast in differenced space
  let last = diff[diff.length-1] - mean
  let lastRes = resid[resid.length-1]
  const forecast = []
  for (let i=0;i<h;i++) {
    const next = mean + phi*last + theta*lastRes
    forecast.push(next)
    lastRes = 0 // future innovations = 0
    last = next
  }
  // Un-difference: start from last original value
  const result = []
  let prev = series[series.length-1]
  for (const f of forecast) {
    prev = prev + f
    result.push(Math.max(0, prev))
  }
  return result
}

// ─── NETLIFY HANDLER ──────────────────────────────────────────────────────────
export const handler = async (event) => {
  const method = event.httpMethod

  if (method === 'OPTIONS') {
    return { statusCode: 204, headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    }, body: '' }
  }

  // Ensure all new columns/tables exist (runs once per cold start)
  await ensureMigrations()

  const raw = event.path.replace('/.netlify/functions/api', '').replace('/api', '')
  const segments = raw.split('/').filter(Boolean)

  const ct = event.headers['content-type'] || ''
  let body = {}
  if (!ct.includes('multipart')) {
    try { body = event.body ? JSON.parse(event.body) : {} } catch {}
  }

  try {
    const [status, data] = await route(method, segments, body, event.headers, event)
    return {
      statusCode: status,
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify(data),
    }
  } catch (err) {
    if (err.code === '23505' && err.constraint === 'menu_owner_name_uq') { err.status = 400; err.message = 'You already have a menu with this name' }
    if (!err.status) console.error(err)
    return {
      statusCode: err.status || 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: err.message || 'Internal server error', ...(err.extra || {}) }),
    }
  }
}
