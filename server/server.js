// Chatter Sales Tracker - zero-dependency backend (Node 22+, built-in SQLite)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); }
catch {
  console.error(`This app needs Node.js 22.13 or newer (you have ${process.version}).\nDownload the LTS version from https://nodejs.org and try again.`);
  process.exit(1);
}

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || path.join(ROOT, 'data', 'tracker.db');
const PUBLIC_DIR = path.join(ROOT, 'public');
const ITEM_TYPES = ['bundle', 'video', 'picture', 'message', 'tip', 'custom', 'uncategorized'];
const { zip, buildXlsx } = require('./xlsx');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS shifts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    label TEXT NOT NULL,
    UNIQUE (date, label)
  );
  CREATE TABLE IF NOT EXISTS shift_models (
    shift_id INTEGER NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    model_id INTEGER NOT NULL REFERENCES models(id),
    PRIMARY KEY (shift_id, model_id)
  );
  CREATE TABLE IF NOT EXISTS sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shift_id INTEGER NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    model_id INTEGER NOT NULL REFERENCES models(id),
    buyer TEXT NOT NULL,
    item_type TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    commission_pct REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_sales_shift ON sales(shift_id);
  CREATE INDEX IF NOT EXISTS idx_sales_model ON sales(model_id);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS payout_bonuses (period_start TEXT PRIMARY KEY, amount_cents INTEGER NOT NULL);
  INSERT OR IGNORE INTO settings(key, value) VALUES ('commission', '20'), ('currency', 'USD');
`);

// ---------- helpers ----------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => new HttpError(400, msg);
const q = (sql, ...p) => db.prepare(sql).all(...p);
const q1 = (sql, ...p) => db.prepare(sql).get(...p);
const run = (sql, ...p) => db.prepare(sql).run(...p);
const tx = (fn) => {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};
const plain = (o) => (o ? { ...o } : o); // node:sqlite rows have null prototype
const money = (cents) => Math.round(cents) / 100;
const toCents = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw bad('Price must be a positive number');
  return Math.round(n * 100);
};
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const getSetting = (k) => q1('SELECT value FROM settings WHERE key=?', k).value;

// ---------- migrations (safe to run on an existing database) ----------
{
  const have = q('PRAGMA table_info(shifts)').map((c) => c.name);
  const add = {
    notes: "TEXT NOT NULL DEFAULT ''",
    split: 'INTEGER NOT NULL DEFAULT 0',            // 0 = solo, 1 = split the shift with another chatter
    split_with: "TEXT NOT NULL DEFAULT ''",          // name of the chatter you split with
  };
  for (const [col, def] of Object.entries(add)) {
    if (!have.includes(col)) db.exec(`ALTER TABLE shifts ADD COLUMN ${col} ${def}`);
  }
  db.exec("INSERT OR IGNORE INTO settings(key, value) VALUES ('platform_fee', '20'), ('writer', '')");
}
// Your earnings in the app = commission % of the GROSS amount ("Gross Payout" in the Excel sheet).
// The platform fee is only used for Total Net / Net Payout inside the Excel export.
const earn = (cents, pct) => (cents * pct) / 100 / 100; // -> currency units

const p2 = (n) => String(n).padStart(2, '0');
// DB stores UTC ('YYYY-MM-DD HH:MM:SS'); the server runs on the user's PC, so Date() gives local time.
const localParts = (utc) => {
  const d = new Date(utc.replace(' ', 'T') + 'Z');
  return { date: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, time: `${p2(d.getHours())}:${p2(d.getMinutes())}` };
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// A split shift is shared with another chatter, so your earnings from it are halved.
const SPLIT_SQL = 'CASE WHEN sh.split = 1 THEN 0.5 ELSE 1 END';
const splitFactor = (split) => (split ? 0.5 : 1);
function saleOut(r, split) {
  if (split === undefined) split = !!q1('SELECT split FROM shifts WHERE id=?', r.shift_id)?.split;
  return {
    id: r.id, shiftId: r.shift_id, modelId: r.model_id, buyer: r.buyer,
    itemType: r.item_type, price: money(r.price_cents),
    commissionPct: r.commission_pct, earnings: Math.round(earn(r.price_cents, r.commission_pct) * splitFactor(split) * 100) / 100,
    createdAt: new Date(r.created_at.replace(' ', 'T') + 'Z').toISOString(),
  };
}

function range(url) {
  const from = url.searchParams.get('from') || '0000-01-01';
  const to = url.searchParams.get('to') || '9999-12-31';
  if (!isDate(from) || !isDate(to)) throw bad('from/to must be YYYY-MM-DD');
  return { from, to };
}

// ---------- handlers ----------
const routes = [];
const route = (method, pattern, fn) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, fn });
};

// settings
const readSettings = () => ({
  commission: Number(getSetting('commission')), currency: getSetting('currency'),
  platformFee: Number(getSetting('platform_fee')), writer: getSetting('writer'),
});
route('GET', '/api/settings', () => readSettings());
// payout bonuses: an extra amount added to one payout period (the key is the period's first day)
route('GET', '/api/payout-bonuses', () => Object.fromEntries(q('SELECT period_start, amount_cents FROM payout_bonuses').map((r) => [r.period_start, money(r.amount_cents)])));
route('PUT', '/api/payout-bonuses/:start', ({ params, body }) => {
  if (!isDate(params.start)) throw bad('Invalid payout period');
  const amount = body.amount === '' || body.amount === null || body.amount === undefined ? 0 : Number(body.amount);
  if (!Number.isFinite(amount) || Math.abs(amount) > 1000000) throw bad('Enter a valid amount');
  const cents = Math.round(amount * 100);
  if (cents === 0) run('DELETE FROM payout_bonuses WHERE period_start=?', params.start);
  else run('INSERT INTO payout_bonuses(period_start, amount_cents) VALUES (?, ?) ON CONFLICT(period_start) DO UPDATE SET amount_cents=excluded.amount_cents', params.start, cents);
  return { ok: true };
});
route('PUT', '/api/settings', ({ body }) => tx(() => {
  if (body.commission !== undefined) {
    const c = Number(body.commission);
    if (!Number.isFinite(c) || c < 0 || c > 100) throw bad('Commission must be 0-100');
    run("UPDATE settings SET value=? WHERE key='commission'", String(c));
  }
  if (body.platformFee !== undefined) {
    const f = Number(body.platformFee);
    if (!Number.isFinite(f) || f < 0 || f > 100) throw bad('Platform fee must be 0-100');
    run("UPDATE settings SET value=? WHERE key='platform_fee'", String(f));
  }
  if (body.writer !== undefined) {
    run("UPDATE settings SET value=? WHERE key='writer'", String(body.writer).trim().slice(0, 60));
  }
  if (body.currency !== undefined) {
    const cur = String(body.currency).trim().slice(0, 8);
    if (!cur) throw bad('Currency required');
    run("UPDATE settings SET value=? WHERE key='currency'", cur);
  }
  return readSettings();
}));

// models
route('GET', '/api/models', () => {
  const rows = q(`
    SELECT m.id, m.name, m.active, COUNT(s.id) AS sales_count, COALESCE(SUM(s.price_cents),0) AS cents
    FROM models m LEFT JOIN sales s ON s.model_id = m.id
    GROUP BY m.id ORDER BY m.active DESC, m.name`);
  return rows.map((r) => ({ id: r.id, name: r.name, active: !!r.active, salesCount: r.sales_count, totalGross: money(r.cents) }));
});
route('POST', '/api/models', ({ body }) => {
  const name = String(body.name || '').trim();
  if (!name) throw bad('Name required');
  if (q1('SELECT id FROM models WHERE name=?', name)) throw new HttpError(409, 'Model already exists');
  const r = run('INSERT INTO models(name) VALUES (?)', name);
  return { id: Number(r.lastInsertRowid), name, active: true };
});
route('PUT', '/api/models/:id', ({ params, body }) => {
  const m = q1('SELECT * FROM models WHERE id=?', params.id);
  if (!m) throw new HttpError(404, 'Model not found');
  const name = body.name !== undefined ? String(body.name).trim() : m.name;
  const active = body.active !== undefined ? (body.active ? 1 : 0) : m.active;
  if (!name) throw bad('Name required');
  const dup = q1('SELECT id FROM models WHERE name=? AND id<>?', name, params.id);
  if (dup) throw new HttpError(409, 'Another model has that name');
  run('UPDATE models SET name=?, active=? WHERE id=?', name, active, params.id);
  return { id: m.id, name, active: !!active };
});
route('DELETE', '/api/models/:id', ({ params }) => {
  const used = q1('SELECT COUNT(*) c FROM sales WHERE model_id=?', params.id).c;
  if (used) throw new HttpError(409, 'This model has sales. Archive it instead of deleting.');
  tx(() => {
    run('DELETE FROM shift_models WHERE model_id=?', params.id);
    run('DELETE FROM models WHERE id=?', params.id);
  });
  return { ok: true };
});

// shifts
route('GET', '/api/shifts', ({ url }) => {
  const { from, to } = range(url);
  const fee = Number(getSetting('platform_fee'));
  const rows = q(`
    SELECT sh.id, sh.date, sh.label,
      (SELECT COUNT(*) FROM shift_models sm WHERE sm.shift_id = sh.id) AS models_count,
      (SELECT COUNT(*) FROM sales s WHERE s.shift_id = sh.id) AS sales_count,
      (SELECT COALESCE(SUM(price_cents),0) FROM sales s WHERE s.shift_id = sh.id) AS cents,
      (SELECT COALESCE(SUM(price_cents*commission_pct),0) FROM sales s WHERE s.shift_id = sh.id) * (CASE WHEN sh.split = 1 THEN 0.5 ELSE 1 END) AS earn_raw,
      sh.split AS split,
      (SELECT MIN(commission_pct) FROM sales s WHERE s.shift_id = sh.id) AS pct_min,
      (SELECT MAX(commission_pct) FROM sales s WHERE s.shift_id = sh.id) AS pct_max
    FROM shifts sh WHERE sh.date BETWEEN ? AND ?
    ORDER BY sh.date DESC, sh.id DESC`, from, to);
  return rows.map((r) => ({
    id: r.id, date: r.date, label: r.label, modelsCount: r.models_count, salesCount: r.sales_count,
    gross: money(r.cents), earnings: Math.round(r.earn_raw / 100) / 100, earnRaw: r.earn_raw, split: !!r.split, pctMin: r.pct_min, pctMax: r.pct_max,
    // your earnings after the platform fee (= "Net Payout" in the Excel file)
    netEarnings: Math.round((r.earn_raw / 100) * (1 - fee / 100)) / 100,
  }));
});
route('POST', '/api/shifts', ({ body }) => {
  const label = String(body.label || '').trim();
  if (!isDate(body.date)) throw bad('Date must be YYYY-MM-DD');
  if (!label) throw bad('Shift label required');
  const ex = q1('SELECT id FROM shifts WHERE date=? AND label=? COLLATE NOCASE', body.date, label);
  if (ex) return { id: ex.id, date: body.date, label, existing: true };
  const r = run('INSERT INTO shifts(date,label) VALUES (?,?)', body.date, label);
  return { id: Number(r.lastInsertRowid), date: body.date, label };
});
route('PUT', '/api/shifts/:id', ({ params, body }) => {
  const sh = q1('SELECT * FROM shifts WHERE id=?', params.id);
  if (!sh) throw new HttpError(404, 'Shift not found');
  const split = body.split === undefined ? sh.split : (body.split ? 1 : 0);
  const splitWith = body.splitWith === undefined ? sh.split_with : String(body.splitWith).trim().slice(0, 60);
  const notes = body.notes === undefined ? sh.notes : String(body.notes).slice(0, 2000);
  let date = sh.date;
  if (body.date !== undefined && body.date !== sh.date) {      // move the shift to another day
    if (!isDate(body.date)) throw bad('Date must be YYYY-MM-DD');
    const clash = q1('SELECT id FROM shifts WHERE date=? AND label=? COLLATE NOCASE AND id<>?', body.date, sh.label, params.id);
    if (clash) throw new HttpError(409, `You already have a ${sh.label} shift on ${body.date}`);
    date = body.date;
  }
  run('UPDATE shifts SET date=?, split=?, split_with=?, notes=? WHERE id=?', date, split, splitWith, notes, params.id);
  return { ok: true };
});
route('GET', '/api/shifts/:id', ({ params }) => {
  const sh = q1('SELECT * FROM shifts WHERE id=?', params.id);
  if (!sh) throw new HttpError(404, 'Shift not found');
  const models = q(`SELECT m.id, m.name FROM shift_models sm JOIN models m ON m.id = sm.model_id
                    WHERE sm.shift_id=? ORDER BY m.name`, params.id);
  const rawSales = q('SELECT * FROM sales WHERE shift_id=? ORDER BY id DESC', params.id);
  const sales = rawSales.map((r) => saleOut(r, !!sh.split));
  let gross = 0, earnings = 0;
  const out = models.map((m) => {
    const ms = sales.filter((s) => s.modelId === m.id);
    const g = ms.reduce((a, s) => a + Math.round(s.price * 100), 0);
    // add up the exact amounts and round once, so totals agree with the Reports tab and the Excel file
    const e = rawSales.filter((r) => r.model_id === m.id).reduce((a, r) => a + earn(r.price_cents, r.commission_pct) * splitFactor(sh.split), 0);
    gross += g; earnings += e;
    return { id: m.id, name: m.name, sales: ms, gross: money(g), earnings: Math.round(e * 100) / 100 };
  });
  return {
    shift: { id: sh.id, date: sh.date, label: sh.label, split: !!sh.split, splitWith: sh.split_with, notes: sh.notes }, models: out,
    total: { gross: money(gross), earnings: Math.round(earnings * 100) / 100, count: sales.length },
  };
});
route('DELETE', '/api/shifts/:id', ({ params }) => {
  run('DELETE FROM shifts WHERE id=?', params.id);
  return { ok: true };
});
route('POST', '/api/shifts/:id/models', ({ params, body }) => {
  if (!q1('SELECT id FROM shifts WHERE id=?', params.id)) throw new HttpError(404, 'Shift not found');
  if (!q1('SELECT id FROM models WHERE id=?', body.modelId)) throw new HttpError(404, 'Model not found');
  run('INSERT OR IGNORE INTO shift_models(shift_id, model_id) VALUES (?,?)', params.id, body.modelId);
  return { ok: true };
});
route('DELETE', '/api/shifts/:id/models/:modelId', ({ params }) => {
  const n = q1('SELECT COUNT(*) c FROM sales WHERE shift_id=? AND model_id=?', params.id, params.modelId).c;
  if (n) throw new HttpError(409, 'This model has sales in this shift. Delete those sales first.');
  run('DELETE FROM shift_models WHERE shift_id=? AND model_id=?', params.id, params.modelId);
  return { ok: true };
});

// ---------- export: one .xlsx per model, laid out like the "SALES TRACKER" template ----------
const GOLD = 'BD9B4B', DARK = '2A2A2A', BLACK = '000000', WHITE = 'FFFFFF';
const CURRENCY_SYMBOL = { USD: '$', EUR: '€', GBP: '£' };

function buildModelSheet({ model, shift, sales, settings }) {
  const sym = CURRENCY_SYMBOL[settings.currency.toUpperCase()] || `${settings.currency} `;
  const MONEY = `"${sym}"#,##0.00`;
  const n = sales.length;
  const T = Math.max(22, 7 + n);              // last row of the commissions table (always ends with one spare row)
  const boxEnd = Math.max(22, T);             // empty bordered boxes under the stats
  const notesRow = T + 2;                     // "Shift Notes" header row

  // styles
  const base = { border: true, h: 'center', v: 'center' };
  const goldB = { ...base, fill: GOLD, color: BLACK, b: true };
  const gold = { ...base, fill: GOLD, color: BLACK };
  const darkB = { ...base, fill: DARK, color: WHITE, b: true };
  const dark = { ...base, fill: DARK, color: WHITE };
  const blackB = { ...base, fill: BLACK, color: WHITE, b: true };

  // numbers (cached values for the formulas, so previews that don't recalculate still look right)
  const grossCents = sales.reduce((a, s) => a + s.price_cents, 0);
  const totalGross = grossCents / 100;
  const feeFrac = settings.platformFee / 100;
  const totalNet = totalGross * (1 - feeFrac);
  const rate = grossCents
    ? Math.round((sales.reduce((a, s) => a + s.price_cents * s.commission_pct, 0) / grossCents / 100) * 1e6) / 1e6
    : settings.commission / 100;
  const grossPayout = totalGross * rate;
  const netPayout = totalNet * rate;
  const unique = new Set(sales.map((s) => s.buyer.trim().toLowerCase()).filter(Boolean)).size;
  const splitName = shift.split ? (shift.split_with || 'Split') : ''; // any text in G8 switches the split on
  const avgSale = n ? totalGross / n : 0;
  const avgSpent = unique ? totalGross / unique : 0;

  const [y, mo, d] = shift.date.split('-').map(Number);
  const dateSerial = Date.UTC(y, mo - 1, d) / 86400000 + 25569; // Excel serial number

  const cells = {
    // title row
    A1: { v: 'SALES TRACKER', s: goldB }, E1: { v: 'Payout', s: goldB },
    // writer / date / clock
    A2: { v: 'Writer:', s: darkB }, B2: { v: settings.writer || '', s: dark },
    A3: { v: 'Date', s: goldB }, B3: { v: dateSerial, s: { ...gold, fmt: 'date' } },
    C3: { v: 'Model Name', s: goldB }, D3: { v: model.name, s: gold },
    A4: { v: 'Clock In:', s: darkB }, B4: { s: dark },     // clock times are filled in separately
    C4: { v: 'Clock Out:', s: darkB }, D4: { s: dark },
    A5: { v: 'Commissions', s: goldB },
    A6: { v: 'Subscriber Name', s: darkB }, C6: { v: 'Content Type', s: darkB }, D6: { v: 'Price', s: darkB },
    // payout block
    E2: { v: 'Rate', s: { ...base, fill: BLACK, color: GOLD } },
    F2: { v: 'Payout Statistics', s: blackB },
    E3: { v: rate, s: { ...darkB, fmt: '0.00%', sz: 12 } },
    F3: { v: 'Gross Payout', s: goldB }, G3: { v: 'Net Payout', s: goldB },
    F4: { v: grossPayout, f: 'E6*E3', s: { ...blackB, fmt: MONEY } },
    G4: { v: netPayout, f: 'F6*E3', s: { ...blackB, fmt: MONEY } },
    E5: { v: 'Total Gross', s: goldB }, F5: { v: 'Total Net', s: goldB }, G5: { v: 'Unique Subs', s: goldB },
    E6: { v: totalGross, f: `SUM(D7:D${T})`, s: { ...darkB, fmt: MONEY } },
    F6: { v: totalNet, f: `E6*(1-${feeFrac})`, s: { ...darkB, fmt: MONEY } },
    G6: { v: unique, f: `SUMPRODUCT((A7:A${T}<>"")/COUNTIF(A7:A${T},A7:A${T}&""))`, s: darkB },
    E7: { v: 'Payout Split Gross', s: goldB }, F7: { v: 'Payout Split Net', s: goldB }, G7: { v: 'Splitting With (chatter)', s: goldB },
    E8: { v: splitName ? grossPayout / 2 : 0, f: 'IF(G8="",0,F4/2)', s: { ...dark, fmt: MONEY } },
    F8: { v: splitName ? netPayout / 2 : 0, f: 'IF(G8="",0,G4/2)', s: { ...dark, fmt: MONEY } },
    G8: { v: splitName, s: dark },
    E9: { v: '# of sales', s: goldB }, F9: { v: 'avg. sale', s: goldB }, G9: { v: 'avg. spent', s: goldB },
    E10: { v: n, f: `COUNTA(C7:C${T})`, s: dark },
    F10: { v: avgSale, f: 'IF(E10=0,0,E6/E10)', s: { ...dark, fmt: '0.00' } },
    G10: { v: avgSpent, f: 'IF(G6=0,0,E6/G6)', s: { ...dark, fmt: '0.00' } },
    // what-if rate table
    H8: { v: 'Net Payout', s: goldB }, H10: { v: 'Payout Split Net', s: goldB },
  };
  const merges = ['A1:D1', 'E1:G1', 'B2:D2', 'F2:G2', 'E3:E4', 'A5:D5', 'A6:B6'];

  ['I', 'J', 'K', 'L'].forEach((col, i) => {
    const r = rate + 0.01 * i;
    cells[`${col}6`] = { v: 'Rate', s: { ...base, fill: BLACK, color: GOLD } };
    cells[`${col}7`] = { v: r, f: i === 0 ? 'E3' : `${['I', 'J', 'K'][i - 1]}7+0.01`, s: { ...gold, fmt: '0.00%' } };
    cells[`${col}8`] = { v: totalNet * r, f: `$F$6*${col}7`, s: { ...darkB, fmt: MONEY } };
    cells[`${col}10`] = { v: (totalNet * r) / 2, f: `${col}8/2`, s: { ...darkB, fmt: MONEY } };
  });

  // commissions table rows 7..T (sales first, then empty gold rows; last one is the spare row)
  for (let r = 7; r <= T; r++) {
    const s = sales[r - 7];
    cells[`A${r}`] = { v: s ? s.buyer : '', s: gold };
    cells[`C${r}`] = { v: s ? cap(s.item_type) : '', s: gold };
    cells[`D${r}`] = { v: s ? money(s.price_cents) : '', s: gold };
    merges.push(`A${r}:B${r}`);
  }
  // empty bordered boxes under the stats block
  for (let r = 11; r <= boxEnd; r++) for (const c of ['E', 'F', 'G']) cells[`${c}${r}`] = { s: { border: true } };

  // shift notes
  cells[`A${notesRow}`] = { v: 'Shift Notes', s: darkB };
  merges.push(`A${notesRow}:D${notesRow}`);
  cells[`A${notesRow + 1}`] = { v: shift.notes ? shift.notes : 'No notes for this shift.', s: { border: true, h: 'left', v: 'top', wrap: true } };
  merges.push(`A${notesRow + 1}:D${notesRow + 4}`);

  const widths = { A: 15, B: 15, C: 17, D: 15, E: 19, F: 19, G: 24, H: 17, I: 11, J: 11, K: 11, L: 11 };
  return buildXlsx({ sheetName: model.name, cells, merges, widths });
}

route('GET', '/api/shifts/:id/export', ({ params, url }) => {
  const sh = q1('SELECT * FROM shifts WHERE id=?', params.id);
  if (!sh) throw new HttpError(404, 'Shift not found');
  const onlyModel = url.searchParams.get('modelId'); // optional: export just this model
  // one chosen model: export it even with zero sales; whole shift: only models that have sales
  const models = onlyModel
    ? q(`SELECT m.id, m.name FROM shift_models sm JOIN models m ON m.id = sm.model_id
         WHERE sm.shift_id=? AND m.id=?`, params.id, onlyModel)
    : q(`SELECT DISTINCT m.id, m.name FROM sales s JOIN models m ON m.id = s.model_id
         WHERE s.shift_id=? ORDER BY m.name COLLATE NOCASE`, params.id);
  if (!models.length) throw bad(onlyModel ? 'That model is not in this shift' : 'This shift has no sales to export yet');

  const settings = {
    currency: getSetting('currency'),
    commission: Number(getSetting('commission')),
    platformFee: Number(getSetting('platform_fee')),
    writer: getSetting('writer'),
  };
  const clean = (t) => String(t).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim() || 'file';
  const squash = (t) => clean(t).replace(/\s+/g, '');
  const writerPart = settings.writer ? squash(settings.writer) : 'Writer';
  const used = new Set();

  const files = models.map((m) => {
    const sales = q('SELECT * FROM sales WHERE shift_id=? AND model_id=? ORDER BY id', params.id, m.id);
    const base = `${writerPart}_${squash(m.name)}_${sh.date}`;
    let name = `${base}.xlsx`;
    for (let k = 2; used.has(name.toLowerCase()); k++) name = `${base} (${k}).xlsx`;
    used.add(name.toLowerCase());
    return { name, data: buildModelSheet({ model: m, shift: sh, sales, settings }) };
  });

  const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (files.length === 1) return { __file: { buffer: files[0].data, name: files[0].name, type: XLSX } };
  return { __file: { buffer: zip(files), name: `${clean(sh.label)} - ${sh.date} (sales per model).zip`, type: 'application/zip' } };
});

// sales
function validateSale(body) {
  const buyer = String(body.buyer || '').trim();
  if (!buyer) throw bad('Who bought is required');
  if (!ITEM_TYPES.includes(body.itemType)) throw bad('Invalid item type');
  return { buyer, itemType: body.itemType, cents: toCents(body.price) };
}
route('POST', '/api/sales', ({ body }) => {
  const v = validateSale(body);
  const ok = q1('SELECT 1 x FROM shift_models WHERE shift_id=? AND model_id=?', body.shiftId, body.modelId);
  if (!ok) throw bad('That model is not added to this shift');
  const pct = Number(getSetting('commission'));
  const r = run('INSERT INTO sales(shift_id, model_id, buyer, item_type, price_cents, commission_pct) VALUES (?,?,?,?,?,?)',
    body.shiftId, body.modelId, v.buyer, v.itemType, v.cents, pct);
  return saleOut(q1('SELECT * FROM sales WHERE id=?', Number(r.lastInsertRowid)));
});
// bulk add (pasted sales). Each sale may carry its real time; sales already saved with the same buyer, price and minute are skipped.
route('POST', '/api/sales/bulk', ({ body }) => tx(() => {
  const ok = q1('SELECT 1 x FROM shift_models WHERE shift_id=? AND model_id=?', body.shiftId, body.modelId);
  if (!ok) throw bad('That model is not added to this shift');
  if (!Array.isArray(body.sales) || !body.sales.length) throw bad('Nothing to add');
  if (body.sales.length > 500) throw bad('Too many sales at once (max 500)');
  const pct = Number(getSetting('commission'));
  const sqlTime = (iso) => { const d = new Date(iso); return isNaN(d) ? null : d.toISOString().slice(0, 19).replace('T', ' '); };
  let added = 0, skipped = 0;
  for (const s of body.sales) {
    const v = validateSale(s);
    const at = s.time ? sqlTime(s.time) : null;
    if (at) {
      const have = q1(`SELECT COUNT(*) n FROM sales WHERE shift_id=? AND model_id=? AND buyer=? AND price_cents=? AND substr(created_at,1,16)=substr(?,1,16)`,
        body.shiftId, body.modelId, v.buyer, v.cents, at).n;
      const seen = body.sales.slice(0, body.sales.indexOf(s)).filter((o) => o.buyer === s.buyer && toCents(o.price) === v.cents && o.time === s.time).length;
      if (have > seen) { skipped++; continue; }
    }
    if (at) run('INSERT INTO sales(shift_id, model_id, buyer, item_type, price_cents, commission_pct, created_at) VALUES (?,?,?,?,?,?,?)',
      body.shiftId, body.modelId, v.buyer, v.itemType, v.cents, pct, at);
    else run('INSERT INTO sales(shift_id, model_id, buyer, item_type, price_cents, commission_pct) VALUES (?,?,?,?,?,?)',
      body.shiftId, body.modelId, v.buyer, v.itemType, v.cents, pct);
    added++;
  }
  return { added, skipped };
}));
route('PUT', '/api/sales/:id', ({ params, body }) => {
  if (!q1('SELECT id FROM sales WHERE id=?', params.id)) throw new HttpError(404, 'Sale not found');
  const v = validateSale(body);
  run('UPDATE sales SET buyer=?, item_type=?, price_cents=? WHERE id=?', v.buyer, v.itemType, v.cents, params.id);
  return saleOut(q1('SELECT * FROM sales WHERE id=?', params.id));
});
route('DELETE', '/api/sales/:id', ({ params }) => {
  run('DELETE FROM sales WHERE id=?', params.id);
  return { ok: true };
});

route('GET', '/api/buyers', () => q('SELECT DISTINCT buyer FROM sales ORDER BY buyer COLLATE NOCASE').map((r) => r.buyer));
route('GET', '/api/shift-labels', () => q('SELECT label, COUNT(*) c FROM shifts GROUP BY label COLLATE NOCASE ORDER BY c DESC').map((r) => r.label));

// stats
route('GET', '/api/stats', ({ url }) => {
  const { from, to } = range(url);
  const base = `FROM sales s JOIN shifts sh ON sh.id = s.shift_id WHERE sh.date BETWEEN ? AND ?`;
  const agg = (sel, groupBy, order = 'cents DESC') => q(
    `SELECT ${sel}, COUNT(*) AS n, SUM(s.price_cents) AS cents, SUM(s.price_cents*s.commission_pct*(CASE WHEN sh.split = 1 THEN 0.5 ELSE 1 END)) AS er
     ${base} GROUP BY ${groupBy} ORDER BY ${order}`, from, to);
  const fee = Number(getSetting('platform_fee'));
  const net = (er) => Math.round((er / 100) * (1 - fee / 100)) / 100;   // your earnings after the platform fee
  const fmt = (r, key) => ({
    key: r[key], count: r.n, gross: money(r.cents), earnings: Math.round(r.er / 100) / 100, netEarnings: net(r.er),
  });
  const tot = q1(`SELECT COUNT(*) n, COALESCE(SUM(s.price_cents),0) cents, COALESCE(SUM(s.price_cents*s.commission_pct*(CASE WHEN sh.split = 1 THEN 0.5 ELSE 1 END)),0) er ${base}`, from, to);
  return {
    from, to,
    platformFee: fee,
    total: { count: tot.n, gross: money(tot.cents), earnings: Math.round(tot.er / 100) / 100, netEarnings: net(tot.er) },
    byModel: q(
      `SELECT m.name AS k, COUNT(*) AS n, SUM(s.price_cents) AS cents, SUM(s.price_cents*s.commission_pct*(CASE WHEN sh.split = 1 THEN 0.5 ELSE 1 END)) AS er
       FROM sales s JOIN shifts sh ON sh.id = s.shift_id JOIN models m ON m.id = s.model_id
       WHERE sh.date BETWEEN ? AND ? GROUP BY m.id ORDER BY cents DESC`, from, to).map((r) => fmt(r, 'k')),
    byType: agg('s.item_type AS k', 's.item_type').map((r) => fmt(r, 'k')),
    byDay: agg('sh.date AS k', 'sh.date', 'sh.date DESC').map((r) => fmt(r, 'k')),
    byShift: agg('sh.label AS k', 'sh.label COLLATE NOCASE').map((r) => fmt(r, 'k')),
    topBuyers: agg('s.buyer AS k', 's.buyer COLLATE NOCASE', 'cents DESC LIMIT 10').map((r) => fmt(r, 'k')),
  };
});
// csv export
route('GET', '/api/export.csv', ({ url }) => {
  const { from, to } = range(url);
  const rows = q(`
    SELECT sh.date, sh.label, sh.split, m.name AS model, s.buyer, s.item_type, s.price_cents, s.commission_pct, s.created_at
    FROM sales s JOIN shifts sh ON sh.id = s.shift_id JOIN models m ON m.id = s.model_id
    WHERE sh.date BETWEEN ? AND ? ORDER BY sh.date, sh.id, s.id`, from, to);
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const lines = ['date,shift,model,buyer,type,price,commission_pct,earnings,recorded_at'];
  for (const r of rows) {
    lines.push([r.date, r.label, r.model, r.buyer, r.item_type, money(r.price_cents).toFixed(2),
      r.commission_pct, (earn(r.price_cents, r.commission_pct) * splitFactor(r.split)).toFixed(2),
      `${localParts(r.created_at).date} ${localParts(r.created_at).time}`].map(esc).join(','));
  }
  return { __csv: lines.join('\n') };
});

// ---------- server ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) { reject(bad('Body too large')); req.destroy(); } });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(bad('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(url, res) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      // SPA fallback
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, idx) => {
        if (e2) { res.writeHead(404); return res.end('Not found. Did you build the client? (see README)'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' }); res.end(idx);
      });
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// Only accept requests addressed to this machine (blocks DNS-rebinding) and, for anything that can
// change data, only from pages served by this app (blocks other websites from calling the API).
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
function hostOf(v) { try { return new URL(v).hostname; } catch { return null; } }
function guard(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  if (!LOCAL_HOSTS.has(host)) throw new HttpError(403, 'Forbidden host');
  const origin = req.headers.origin;
  if (origin && !LOCAL_HOSTS.has(hostOf(origin))) throw new HttpError(403, 'Forbidden origin');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !origin && req.headers['sec-fetch-site'] === 'cross-site') {
    throw new HttpError(403, 'Forbidden');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    guard(req);
    if (!url.pathname.startsWith('/api/')) return serveStatic(url, res);
    const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) throw new HttpError(404, 'No such endpoint');
    const m = url.pathname.match(r.re);
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
    const result = r.fn({ params, body, url });
    if (result && result.__file) {
      const f = result.__file;
      const ascii = f.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
      res.writeHead(200, {
        'Content-Type': f.type,
        'Content-Length': f.buffer.length,
        'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      });
      return res.end(f.buffer);
    }
    if (result && result.__csv !== undefined) {
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="sales.csv"' });
      return res.end('﻿' + result.__csv);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Chatter Sales Tracker running at http://localhost:${PORT}`);
  console.log(`Database: ${DB_PATH}`);
});
