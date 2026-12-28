import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';

const ITEM_TYPES = ['bundle', 'video', 'picture', 'message', 'tip', 'custom', 'uncategorized'];
// prices that count as a bundle when pasting sales; any other price is imported as "uncategorized"
const BUNDLE_PRICES = [19.99, 39.99, 69.99, 99.99, 149.99, 199.99];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// reads text copied from the platform's notifications: "@handle ... has purchased your message for $39.99! ... Dec. 4, 2026 at 8:50 AM"
function parsePasted(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/has purchased your .+? for \$([\d,]+(?:\.\d{1,2})?)/i);
    if (!m) continue;
    const price = Number(m[1].replace(/,/g, ''));
    let buyer = '';
    for (let j = i - 1; j >= 0 && j >= i - 6; j--) { if (/^@\S+/.test(lines[j])) { buyer = lines[j].split(/\s/)[0]; break; } }
    let time = null;
    for (let j = i + 1; j <= i + 4 && j < lines.length; j++) {
      const d = lines[j].match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})\s+at\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
      if (d) {
        let h = Number(d[4]) % 12; if (/pm/i.test(d[6])) h += 12;
        const mo = MONTHS.indexOf(d[1].toLowerCase());
        if (mo >= 0) time = new Date(Number(d[3]), mo, Number(d[2]), h, Number(d[5])).toISOString();
        break;
      }
    }
    if (!buyer || !price) continue;
    out.push({ buyer, price, time, itemType: BUNDLE_PRICES.some((b) => Math.abs(b - price) < 0.005) ? 'bundle' : 'uncategorized' });
  }
  return out.reverse();   // the platform lists newest first; add oldest first
}
// a payout cut day; payouts repeat every 14 days from here (change this date if the schedule ever shifts)
const PAYOUT_ANCHOR = '2026-11-30';
const DEFAULT_SHIFTS = ['Morning', 'Evening', 'Night'];

// ---------- api ----------
async function api(method, url, body) {
  const res = await fetch('/api' + url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- helpers ----------
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const monthRange = () => {
  const n = new Date();
  return { from: ymd(new Date(n.getFullYear(), n.getMonth(), 1)), to: ymd(new Date(n.getFullYear(), n.getMonth() + 1, 0)) };
};
const prettyDate = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const hhmm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
const parseYmd = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const mondayOf = (dateStr) => { const d = parseYmd(dateStr); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return ymd(d); };
const addDays = (dateStr, n) => { const d = parseYmd(dateStr); d.setDate(d.getDate() + n); return ymd(d); };
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function useMoney(currency) {
  return useMemo(() => {
    let f;
    try { f = new Intl.NumberFormat(undefined, { style: 'currency', currency }); }
    catch { f = { format: (v) => `${v.toFixed(2)} ${currency}` }; }
    return (v) => f.format(v);
  }, [currency]);
}

// ---------- small ui ----------
function Bars({ rows, fmt, field = 'gross', fee }) {
  const max = Math.max(1, ...rows.map((r) => r[field]));
  if (!rows.length) return <p className="muted">No sales in this period.</p>;
  return (
    <table className="tbl">
      <thead><tr><th></th><th className="num">Sales</th><th className="num">Gross</th><th className="num">Your earnings</th><th className="num">Your earnings (−{fee}%)</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.key}>
            <td>
              <div className="barlabel">{r.key}</div>
              <div className="bar"><span style={{ width: `${(r[field] / max) * 100}%` }} /></div>
            </td>
            <td className="num">{r.count}</td>
            <td className="num">{fmt(r.gross)}</td>
            <td className="num">{fmt(r.earnings)}</td>
            <td className="num strong">{fmt(r.netEarnings)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Tile({ label, value, sub }) {
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      {sub && <div className="tile-sub">{sub}</div>}
    </div>
  );
}

// ---------- shift view ----------
function SaleForm({ shift, model, buyers, onAdded, fail }) {
  const [buyer, setBuyer] = useState('');
  const [type, setType] = useState('video');
  const [price, setPrice] = useState('');
  const buyerRef = useRef(null);
  const listId = `buyers-${model.id}`;

  async function submit(e) {
    e.preventDefault();
    try {
      await api('POST', '/sales', { shiftId: shift.id, modelId: model.id, buyer, itemType: type, price: Number(price) });
      setBuyer(''); setPrice('');
      await onAdded();
      buyerRef.current?.focus();
    } catch (err) { fail(err.message); }
  }

  return (
    <form className="saleform" onSubmit={submit}>
      <input ref={buyerRef} list={listId} placeholder="Who bought" value={buyer} onChange={(e) => setBuyer(e.target.value)} required />
      <datalist id={listId}>{buyers.map((b) => <option key={b} value={b} />)}</datalist>
      <div className="types">
        {ITEM_TYPES.map((t) => (
          <button type="button" key={t} className={'chip' + (type === t ? ' on' : '')} onClick={() => setType(t)}>{cap(t)}</button>
        ))}
      </div>
      <input type="number" step="0.01" min="0.01" inputMode="decimal" placeholder="Price" value={price} onChange={(e) => setPrice(e.target.value)} required />
      <button className="btn primary" type="submit">Add sale</button>
    </form>
  );
}

function PasteSales({ shift, model, onAdded, fail }) {
  const [text, setText] = useState('');
  const [openBox, setOpenBox] = useState(false);
  const found = useMemo(() => parsePasted(text), [text]);
  const total = found.reduce((a, s) => a + s.price, 0);
  async function add() {
    try {
      const r = await api('POST', '/sales/bulk', { shiftId: shift.id, modelId: model.id, sales: found });
      setText(''); setOpenBox(false);
      await onAdded();
      if (r.skipped) fail(`Added ${r.added} sales. ${r.skipped} were already there and were skipped.`);
    } catch (err) { fail(err.message); }
  }
  if (!openBox) return <button type="button" className="link pastebtn" onClick={() => setOpenBox(true)}>Paste sales</button>;
  return (
    <div className="pastebox">
      <textarea rows={5} autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={`Paste the sales for ${model.name} here`} />
      <div className="pasterow">
        <span className="muted">{text.trim() ? (found.length ? `Found ${found.length} ${found.length === 1 ? 'sale' : 'sales'} · $${total.toFixed(2)} · ${found.filter((s) => s.itemType === 'uncategorized').length} uncategorized` : 'No sales found in this text') : ''}</span>
        <span className="card-spacer" />
        <button type="button" className="btn small" onClick={() => { setOpenBox(false); setText(''); }}>Cancel</button>
        <button type="button" className="btn small primary" disabled={!found.length} onClick={add}>Add {found.length || ''} {found.length === 1 ? 'sale' : 'sales'}</button>
      </div>
    </div>
  );
}

function SaleRow({ sale, fmt, buyers, onChanged, fail }) {
  const [editing, setEditing] = useState(false);
  const [buyer, setBuyer] = useState(sale.buyer);
  const [type, setType] = useState(sale.itemType);
  const [price, setPrice] = useState(String(sale.price));

  async function save() {
    try {
      await api('PUT', `/sales/${sale.id}`, { buyer, itemType: type, price: Number(price) });
      setEditing(false); onChanged();
    } catch (e) { fail(e.message); }
  }
  async function del() {
    if (!confirm(`Delete this ${fmt(sale.price)} sale to ${sale.buyer}?`)) return;
    try { await api('DELETE', `/sales/${sale.id}`); onChanged(); } catch (e) { fail(e.message); }
  }

  if (editing) {
    return (
      <tr className="editrow">
        <td>{hhmm(sale.createdAt)}</td>
        <td><input value={buyer} list="all-buyers" onChange={(e) => setBuyer(e.target.value)} /></td>
        <td>
          <select value={type} onChange={(e) => setType(e.target.value)}>
            {ITEM_TYPES.map((t) => <option key={t} value={t}>{cap(t)}</option>)}
          </select>
        </td>
        <td className="num"><input type="number" step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} /></td>
        <td className="num"></td>
        <td className="actions">
          <button className="link" onClick={save}>Save</button>
          <button className="link" onClick={() => setEditing(false)}>Cancel</button>
        </td>
      </tr>
    );
  }
  return (
    <tr>
      <td className="muted">{hhmm(sale.createdAt)}</td>
      <td>{sale.buyer}</td>
      <td><span className={`tag t-${sale.itemType}`}>{cap(sale.itemType)}</span></td>
      <td className="num">{fmt(sale.price)}</td>
      <td className="num strong">{fmt(sale.earnings)}</td>
      <td className="actions">
        <button className="link" onClick={() => setEditing(true)}>Edit</button>
        <button className="link danger" onClick={del}>Delete</button>
      </td>
    </tr>
  );
}

function ModelCard({ shift, model, open, toggle, fmt, buyers, reload, fail }) {
  async function removeFromShift() {
    if (!confirm(`Remove ${model.name} from this shift?`)) return;
    try { await api('DELETE', `/shifts/${shift.id}/models/${model.id}`); reload(); } catch (e) { fail(e.message); }
  }
  return (
    <div className={'card' + (open ? ' open' : '')}>
      <div className="card-head" role="button" tabIndex={0} aria-expanded={open} onClick={toggle}
        onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } }}>
        <span className="chev">{open ? '▾' : '▸'}</span>
        <span className="card-name">{model.name}</span>
        <a className="btn small" onClick={(e) => e.stopPropagation()}
          href={`/api/shifts/${shift.id}/export?modelId=${model.id}`}>
          Export .xlsx
        </a>
        <span className="card-spacer" />
        <span className="card-meta">{model.sales.length} {model.sales.length === 1 ? 'sale' : 'sales'}</span>
        <span className="card-gross">{fmt(model.gross)}</span>
        <span className="card-earn">you: {fmt(model.earnings)}</span>
      </div>
      {open && (
        <div className="card-body">
          <SaleForm shift={shift} model={model} buyers={buyers} onAdded={reload} fail={fail} />
          <PasteSales shift={shift} model={model} onAdded={reload} fail={fail} />
          {model.sales.length === 0 ? (
            <p className="muted pad">No sales yet for {model.name} in this shift.</p>
          ) : (
            <table className="tbl sales">
              <thead><tr><th>Time</th><th>Who bought</th><th>What</th><th className="num">Price</th><th className="num">You earn</th><th></th></tr></thead>
              <tbody>
                {model.sales.map((s) => <SaleRow key={s.id} sale={s} fmt={fmt} buyers={buyers} onChanged={reload} fail={fail} />)}
              </tbody>
            </table>
          )}
          <div className="card-foot">
            <button className="link danger" onClick={removeFromShift}>Remove {model.name} from this shift</button>
          </div>
        </div>
      )}
    </div>
  );
}

function ShiftView({ shiftId, fmt, allModels, buyers, refreshShared, fail, onClose, goModels }) {
  const [data, setData] = useState(null);
  const [openIds, setOpenIds] = useState(new Set());
  const [details, setDetails] = useState({ split: false, splitWith: '', notes: '' });
  const [day, setDay] = useState('');

  const load = useCallback(async () => {
    try {
      const d = await api('GET', `/shifts/${shiftId}`);
      setData(d);
      setDetails({ split: !!d.shift.split, splitWith: d.shift.splitWith || '', notes: d.shift.notes || '' });
      setDay(d.shift.date);
      refreshShared();
    } catch (e) { fail(e.message); }
  }, [shiftId, refreshShared, fail]);
  useEffect(() => { setData(null); setOpenIds(new Set()); load(); }, [shiftId]); // eslint-disable-line

  if (!data) return <p className="muted">Loading shift…</p>;

  const inShift = new Set(data.models.map((m) => m.id));
  const available = allModels.filter((m) => m.active && !inShift.has(m.id));

  async function saveDetails(next = details) {
    try { await api('PUT', `/shifts/${shiftId}`, next); } catch (e) { fail(e.message); }
  }
  async function saveDay() {
    try { await api('PUT', `/shifts/${shiftId}`, { date: day }); await load(); }
    catch (e) { fail(e.message); setDay(data.shift.date); }
  }
  function setSplit(split) {
    const next = { ...details, split };
    setDetails(next); saveDetails(next);
  }
  async function addModel(model) {
    try {
      await api('POST', `/shifts/${shiftId}/models`, { modelId: model.id });
      setOpenIds((o) => new Set(o).add(model.id));
      await load();
    } catch (err) { fail(err.message); }
  }
  const toggle = (id) => setOpenIds((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });

  return (
    <section className="shiftview">
      <div className="shift-head">
        <div>
          <h2>{data.shift.label} <span className="muted">· {prettyDate(data.shift.date)}</span></h2>
          <div className="shift-totals">
            <b>{fmt(data.total.gross)}</b> gross · <b>{fmt(data.total.earnings)}</b> your earnings · {data.total.count} {data.total.count === 1 ? 'sale' : 'sales'}
          </div>
        </div>
        <button className="btn" onClick={onClose}>Close shift view</button>
      </div>

      <div className="details">
        <div className="field">
          <span className="field-label">Day</span>
          <div className="dayedit">
            <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
            {day && day !== data.shift.date && <button type="button" className="btn small primary" onClick={saveDay}>Change day</button>}
          </div>
        </div>
        <div className="field">
          <span className="field-label">Shift type</span>
          <div className="seg">
            <button type="button" className={details.split ? '' : 'on'} onClick={() => setSplit(false)}>Solo</button>
            <button type="button" className={details.split ? 'on' : ''} onClick={() => setSplit(true)}>Split</button>
          </div>
        </div>
        {details.split && (
          <label>Splitting with (chatter)
            <input value={details.splitWith} placeholder="Name" onChange={(e) => setDetails({ ...details, splitWith: e.target.value })} onBlur={() => saveDetails()} />
          </label>
        )}
        <label className="grow">Shift notes (shown in the Excel export)
          <input value={details.notes} placeholder="Optional" onChange={(e) => setDetails({ ...details, notes: e.target.value })} onBlur={() => saveDetails()} />
        </label>
      </div>

      <div className="exportbar">
        {data.total.count > 0 ? (
          <a className="btn" href={`/api/shifts/${shiftId}/export`}>Export shift (.xlsx per model)</a>
        ) : (
          <button className="btn" disabled title="Record at least one sale first">Export shift (.xlsx per model)</button>
        )}
      </div>

      <div className="addmodel">
        <div className="addmodel-title">Add a model to this shift</div>
        {allModels.filter((m) => m.active).length === 0 ? (
          <p className="muted">
            You haven't created any models yet.{' '}
            <button className="link" onClick={goModels}>Add your models in the Models tab</button>
          </p>
        ) : available.length === 0 ? (
          <p className="muted">All your models are already in this shift.</p>
        ) : (
          <div className="letterboxes">
            {Object.entries(available.reduce((g, m) => {
              const l = (m.name.trim().charAt(0) || '#').toUpperCase();
              (g[/[A-Z]/.test(l) ? l : '#'] ||= []).push(m);
              return g;
            }, {})).sort(([a], [b]) => (a === '#') - (b === '#') || a.localeCompare(b)).map(([letter, ms]) => (
              <div className="letterbox" key={letter}>
                <span className="letter">{letter}</span>
                <div className="quick nomargin">
                  {ms.sort((a, b) => a.name.localeCompare(b.name)).map((m) => (
                    <button type="button" key={m.id} className="chip big" onClick={() => addModel(m)}>+ {m.name}</button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {data.models.length === 0 ? (
        <p className="muted pad">No models in this shift yet. Pick the models you are chatting for above.</p>
      ) : (
        <>
          <div className="toolbar">
            <button className="link" onClick={() => setOpenIds(new Set(data.models.map((m) => m.id)))}>Expand all</button>
            <button className="link" onClick={() => setOpenIds(new Set())}>Collapse all</button>
          </div>
          <div className="cards">
            {data.models.map((m) => (
              <ModelCard key={m.id} shift={data.shift} model={m} open={openIds.has(m.id)} toggle={() => toggle(m.id)}
                fmt={fmt} buyers={buyers} reload={load} fail={fail} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

// ---------- shifts tab ----------
function ShiftsTab({ fmt, allModels, buyers, refreshShared, fail, labels, openShift, setOpenShift, goModels, platformFee, commission }) {
  const [date, setDate] = useState(today());
  const [label, setLabel] = useState('');
  const [list, setList] = useState([]);
  const [bonuses, setBonuses] = useState({});   // payout bonuses by period start date
  const [editBonus, setEditBonus] = useState(null);   // { start, value } while typing a bonus

  const loadList = useCallback(async () => {
    try { const [l, b] = await Promise.all([api('GET', '/shifts'), api('GET', '/payout-bonuses')]); setList(l); setBonuses(b); } catch (e) { fail(e.message); }
  }, [fail]);
  async function saveBonus() {
    try {
      await api('PUT', `/payout-bonuses/${editBonus.start}`, { amount: editBonus.value });
      setEditBonus(null); await loadList();
    } catch (e) { fail(e.message); }
  }
  useEffect(() => { loadList(); }, [loadList, openShift]);

  const chips = [...new Set([...labels, ...DEFAULT_SHIFTS])].slice(0, 6);
  // sums use the exact per-sale values and are rounded once, so they match the Reports page to the cent
  const sumUp = (a, s) => ({ shifts: a.shifts + 1, sales: a.sales + s.salesCount, gross: a.gross + s.gross, raw: a.raw + s.earnRaw });
  const fin = (a) => ({ ...a, gross: Math.round(a.gross * 100) / 100, earnings: Math.round(a.raw / 100) / 100, net: Math.round((a.raw / 100) * (1 - platformFee / 100)) / 100 });
  const totals = fin(list.reduce(sumUp, { shifts: 0, sales: 0, gross: 0, raw: 0 }));
  // Payout periods: every 14 days, counted from PAYOUT_ANCHOR (a cut day).
  // On a cut day only the Morning shift still counts for the payout that ends; Evening/Night count for the next one.
  const periodOf = (sh) => {
    const days = Math.round((parseYmd(sh.date) - parseYmd(PAYOUT_ANCHOR)) / 86400000);
    const k = Math.floor(days / 14);
    return String(days - 14 * k === 0 && /^morning$/i.test(sh.label.trim()) ? k - 1 : k);
  };
  const sorted = [...list].sort((a, b) => periodOf(b) - periodOf(a) || b.date.localeCompare(a.date) || b.id - a.id);
  const periodStart = (k) => addDays(PAYOUT_ANCHOR, 14 * Number(k));
  const bonusOf = (k) => bonuses[periodStart(k)] || 0;
  const allBonus = Object.values(bonuses).reduce((a, b) => a + b, 0);
  const periods = {};
  for (const s of list) periods[periodOf(s)] = sumUp(periods[periodOf(s)] || { shifts: 0, sales: 0, gross: 0, raw: 0 }, s);
  for (const k of Object.keys(periods)) periods[k] = fin(periods[k]);
  // commission % used in a shift (a range if it was changed in the middle of the shift)
  const pctText = (s) => {
    const f = (v) => `${Number(Number(v).toFixed(2))}%`;
    if (s.pctMin == null) return f(commission);   // no sales yet: the current global %
    return s.pctMin === s.pctMax ? f(s.pctMin) : `${Number(Number(s.pctMin).toFixed(2))}–${f(s.pctMax)}`;
  };
  const periodLabel = (k) => {
    const start = parseYmd(addDays(PAYOUT_ANCHOR, 14 * Number(k)));
    const end = parseYmd(addDays(PAYOUT_ANCHOR, 14 * Number(k) + 14));
    const f = (d, y) => d.toLocaleString(undefined, { month: 'short', day: 'numeric', ...(y ? { year: 'numeric' } : {}) });
    return `${f(start, start.getFullYear() !== end.getFullYear())} – ${f(end, true)}`;
  };
  // each weekday button = the most recent such day up to today (never a date in the future)
  const todayIdx = (parseYmd(today()).getDay() + 6) % 7; // 0 = Mon
  const week = WEEKDAYS.map((name, i) => ({ name, date: addDays(today(), -((todayIdx - i + 7) % 7)) }));

  async function open(e) {
    e.preventDefault();
    try {
      const s = await api('POST', '/shifts', { date, label });
      setOpenShift(s.id);
      refreshShared();
    } catch (err) { fail(err.message); }
  }
  async function del(s) {
    if (!confirm(`Delete the ${s.label} shift on ${s.date} and all ${s.salesCount} sales in it?`)) return;
    try {
      await api('DELETE', `/shifts/${s.id}`);
      if (openShift === s.id) setOpenShift(null);
      loadList(); refreshShared();
    } catch (err) { fail(err.message); }
  }

  return (
    <>
      <form className="panel openshift" onSubmit={open}>
        <h3>Start or open a shift</h3>
        <span className="field-label">Day</span>
        <div className="days">
          {week.map((d) => (
            <button type="button" key={d.date}
              className={'day' + (date === d.date ? ' on' : '')}
              title={prettyDate(d.date)}
              onClick={() => setDate(d.date)}>
              {d.name}
            </button>
          ))}
        </div>
        <span className="field-label">Shift</span>
        <div className="days">
          {chips.map((c) => (
            <button type="button" key={c} className={'day' + (label === c ? ' on' : '')} onClick={() => setLabel(c)}>{c}</button>
          ))}
        </div>
        <button className="btn primary" type="submit" disabled={!label}>
          {label ? `Open shift: ${label}, ${prettyDate(date)}` : 'Pick a shift to open'}
        </button>
      </form>

      {openShift && (
        <ShiftView shiftId={openShift} fmt={fmt} allModels={allModels} buyers={buyers}
          refreshShared={() => { refreshShared(); loadList(); }} fail={fail} onClose={() => setOpenShift(null)} goModels={goModels} />
      )}

      <section className="panel">
        <h3>Recent shifts</h3>
        {list.length === 0 ? <p className="muted">No shifts yet.</p> : (
          <table className="tbl">
            <thead><tr><th>Day</th><th>Shift</th><th className="num">Models</th><th className="num">Sales</th><th className="num">Gross</th><th className="num">Comm.</th><th className="num">You earn</th><th className="num">You earn (−{platformFee}%)</th><th></th></tr></thead>
            <tbody>
              <tr className="totalrow">
                <td colSpan={2}>Total <span className="muted">({totals.shifts} {totals.shifts === 1 ? 'shift' : 'shifts'})</span></td>
                <td></td>
                <td className="num">{totals.sales}</td>
                <td className="num">{fmt(totals.gross)}</td>
                <td></td>
                <td className="num">{fmt(totals.earnings)}</td>
                <td className="num">{fmt(totals.net + allBonus)}</td>
                <td></td>
              </tr>
              {sorted.slice(0, 40).map((s, i, arr) => {
                const pk = periodOf(s);
                const first = i === 0 || periodOf(arr[i - 1]) !== pk;
                const p = periods[pk];
                return (
                <Fragment key={s.id}>
                {first && (
                  <tr className="periodrow">
                    <td colSpan={2}>Payout {periodLabel(pk)} <span className="muted">({p.shifts} {p.shifts === 1 ? 'shift' : 'shifts'})</span></td>
                    <td></td>
                    <td className="num">{p.sales}</td>
                    <td className="num">{fmt(p.gross)}</td>
                    <td></td>
                    <td className="num">{fmt(p.earnings)}</td>
                    <td className="num">{fmt(p.net + bonusOf(pk))}{bonusOf(pk) !== 0 && <div className="muted bonusnote">incl. {bonusOf(pk) > 0 ? '+' : ''}{fmt(bonusOf(pk))} bonus</div>}</td>
                    <td className="num">
                      {editBonus && editBonus.start === periodStart(pk) ? (
                        <span className="bonusedit">
                          <input type="number" step="0.01" autoFocus value={editBonus.value} placeholder="50"
                            onChange={(e) => setEditBonus({ ...editBonus, value: e.target.value })}
                            onKeyDown={(e) => { if (e.key === 'Enter') saveBonus(); if (e.key === 'Escape') setEditBonus(null); }} />
                          <button type="button" className="btn small primary" onClick={saveBonus}>Save</button>
                          <button type="button" className="link" onClick={() => setEditBonus(null)}>Cancel</button>
                        </span>
                      ) : (
                        <button type="button" className={'chip bonusbtn' + (bonusOf(pk) ? ' on' : '')}
                          title="Add a bonus to this payout (enter 0 to remove it)"
                          onClick={() => setEditBonus({ start: periodStart(pk), value: bonusOf(pk) ? String(bonusOf(pk)) : '' })}>
                          {bonusOf(pk) ? `${bonusOf(pk) > 0 ? '+' : ''}${fmt(bonusOf(pk))}` : '+ Bonus'}
                        </button>
                      )}
                    </td>
                  </tr>
                )}
                <tr className={s.id === openShift ? 'sel' : ''}>
                  <td>{prettyDate(s.date)}</td>
                  <td>{s.label}{s.split && <span className="muted"> · split</span>}</td>
                  <td className="num">{s.modelsCount}</td>
                  <td className="num">{s.salesCount}</td>
                  <td className="num">{fmt(s.gross)}</td>
                  <td className="num">{pctText(s)}</td>
                  <td className="num strong">{fmt(s.earnings)}</td>
                  <td className="num">{fmt(s.netEarnings)}</td>
                  <td className="actions">
                    <button className="link" onClick={() => { setOpenShift(s.id); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>Open</button>
                    <button className="link danger" onClick={() => del(s)}>Delete</button>
                  </td>
                </tr>
                </Fragment>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

// ---------- reports tab ----------
function ReportsTab({ fmt, fail, version }) {
  const [preset, setPreset] = useState('today');
  const [custom, setCustom] = useState(monthRange());
  const [stats, setStats] = useState(null);

  const r = preset === 'today' ? { from: today(), to: today() } : preset === 'month' ? monthRange() : custom;

  useEffect(() => {
    if (!r.from || !r.to || r.from > r.to) return;
    api('GET', `/stats?from=${r.from}&to=${r.to}`).then(setStats).catch((e) => fail(e.message));
  }, [r.from, r.to, version]); // eslint-disable-line

  const avg = stats && stats.total.count ? stats.total.gross / stats.total.count : 0;
  const fee = stats ? stats.platformFee : 20;

  return (
    <>
      <section className="panel">
        <div className="row">
          <div className="seg">
            {[['today', 'Today'], ['month', 'This month'], ['custom', 'Custom']].map(([k, l]) => (
              <button key={k} className={preset === k ? 'on' : ''} onClick={() => setPreset(k)}>{l}</button>
            ))}
          </div>
          {preset === 'custom' && (
            <>
              <label>From<input type="date" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} /></label>
              <label>To<input type="date" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} /></label>
            </>
          )}
          <a className="btn" href={`/api/export.csv?from=${r.from}&to=${r.to}`}>Export CSV</a>
        </div>
        {r.from > r.to && <p className="error">“From” must be before “To”.</p>}
        <p className="muted small">{r.from === r.to ? prettyDate(r.from) : `${prettyDate(r.from)} → ${prettyDate(r.to)}`}</p>
      </section>

      {stats && (
        <>
          <div className="tiles">
            <Tile label={`Your earnings (−${fee}%)`} value={fmt(stats.total.netEarnings)} sub="what you actually get" />
            <Tile label="Your earnings" value={fmt(stats.total.earnings)} sub="commission, before the fee" />
            <Tile label="Gross sales" value={fmt(stats.total.gross)} />
            <Tile label="Sales" value={stats.total.count} />
            <Tile label="Average sale" value={fmt(avg)} />
          </div>
          <div className="grid2">
            <section className="panel"><h3>By model</h3><Bars rows={stats.byModel} fmt={fmt} fee={fee} /></section>
            <section className="panel"><h3>By type</h3><Bars rows={stats.byType.map((t) => ({ ...t, key: cap(t.key) }))} fmt={fmt} fee={fee} /></section>
            <section className="panel"><h3>By shift</h3><Bars rows={stats.byShift} fmt={fmt} fee={fee} /></section>
            <section className="panel"><h3>Top buyers</h3><Bars rows={stats.topBuyers} fmt={fmt} fee={fee} /></section>
          </div>
          {stats.byDay.length > 1 && (
            <section className="panel"><h3>By day</h3><Bars rows={stats.byDay.map((d) => ({ ...d, key: prettyDate(d.key) }))} fmt={fmt} fee={fee} /></section>
          )}
        </>
      )}
    </>
  );
}

// ---------- models tab ----------
function ModelsTab({ fmt, models, refreshShared, fail }) {
  const [name, setName] = useState('');
  const [editId, setEditId] = useState(null);
  const [editName, setEditName] = useState('');

  async function add(e) {
    e.preventDefault();
    try { await api('POST', '/models', { name }); setName(''); refreshShared(); } catch (err) { fail(err.message); }
  }
  async function rename(m) {
    try { await api('PUT', `/models/${m.id}`, { name: editName }); setEditId(null); refreshShared(); } catch (err) { fail(err.message); }
  }
  async function archive(m, active) {
    try { await api('PUT', `/models/${m.id}`, { active }); refreshShared(); } catch (err) { fail(err.message); }
  }
  async function del(m) {
    if (!confirm(`Delete ${m.name}?`)) return;
    try { await api('DELETE', `/models/${m.id}`); refreshShared(); } catch (err) { fail(err.message); }
  }

  return (
    <section className="panel">
      <h3>Models you work with</h3>
      <form className="row" onSubmit={add}>
        <input className="grow" placeholder="New model name" value={name} onChange={(e) => setName(e.target.value)} required />
        <button className="btn primary" type="submit">Add model</button>
      </form>
      {models.length === 0 ? <p className="muted">No models yet.</p> : (
        <table className="tbl">
          <thead><tr><th>Name</th><th className="num">All-time sales</th><th className="num">All-time gross</th><th></th></tr></thead>
          <tbody>
            {models.map((m) => (
              <tr key={m.id} className={m.active ? '' : 'archived'}>
                <td>
                  {editId === m.id
                    ? <input value={editName} onChange={(e) => setEditName(e.target.value)} autoFocus onKeyDown={(e) => e.key === 'Enter' && rename(m)} />
                    : <>{m.name} {!m.active && <span className="tag">Archived</span>}</>}
                </td>
                <td className="num">{m.salesCount}</td>
                <td className="num">{fmt(m.totalGross)}</td>
                <td className="actions">
                  {editId === m.id ? (
                    <><button className="link" onClick={() => rename(m)}>Save</button><button className="link" onClick={() => setEditId(null)}>Cancel</button></>
                  ) : (
                    <>
                      <button className="link" onClick={() => { setEditId(m.id); setEditName(m.name); }}>Rename</button>
                      <button className="link" onClick={() => archive(m, !m.active)}>{m.active ? 'Archive' : 'Restore'}</button>
                      <button className="link danger" onClick={() => del(m)}>Delete</button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted small">Archived models stay in your reports but no longer show up as suggestions. A model with sales can only be archived, not deleted.</p>
    </section>
  );
}

// ---------- settings tab ----------
function SettingsTab({ settings, saveSettings, fail }) {
  const [commission, setCommission] = useState(String(settings.commission));
  const [currency, setCurrency] = useState(settings.currency);
  const [platformFee, setPlatformFee] = useState(String(settings.platformFee));
  const [writer, setWriter] = useState(settings.writer || '');
  const [saved, setSaved] = useState(false);

  async function submit(e) {
    e.preventDefault();
    try {
      await saveSettings({ commission: Number(commission), currency, platformFee: Number(platformFee), writer });
      setSaved(true); setTimeout(() => setSaved(false), 2000);
    } catch (err) { fail(err.message); }
  }

  return (
    <form className="panel settings" onSubmit={submit}>
      <h3>Settings</h3>
      <label>Your commission (%)
        <input type="number" min="0" max="100" step="0.01" value={commission} onChange={(e) => setCommission(e.target.value)} required />
      </label>
      <p className="muted small">Changing this only affects sales you record from now on. Past sales keep the percentage they were recorded with.</p>
      <label>Writer name (for the Excel export)
        <input value={writer} maxLength={60} onChange={(e) => setWriter(e.target.value)} placeholder="e.g. your name" />
      </label>
      <p className="muted small">Shown in the "Writer:" box and in the file name, like Writer_ModelName_2026-11-08.xlsx. Leave empty to use the word "Writer".</p>
      <label>Platform fee (%)
        <input type="number" min="0" max="100" step="0.01" value={platformFee} onChange={(e) => setPlatformFee(e.target.value)} required />
      </label>
      <p className="muted small">Only used in the Excel export, to work out "Total Net" and "Net Payout" (20% for most platforms). Your earnings in the app are your commission % of the gross.</p>
      <label>Currency code
        <input value={currency} maxLength={8} onChange={(e) => setCurrency(e.target.value.toUpperCase())} required />
      </label>
      <p className="muted small">Use a standard code like USD, EUR or GBP.</p>
      <div className="row"><button className="btn primary" type="submit">Save settings</button>{saved && <span className="ok">Saved ✓</span>}</div>
    </form>
  );
}

// ---------- app ----------
export default function App() {
  const [tab, setTab] = useState('shifts');
  const [settings, setSettings] = useState({ commission: 20, currency: 'USD', platformFee: 20, writer: '' });
  const [loaded, setLoaded] = useState(false);
  const [models, setModels] = useState([]);
  const [buyers, setBuyers] = useState([]);
  const [labels, setLabels] = useState([]);
  const [openShift, setOpenShift] = useState(() => {
    const v = Number(localStorage.getItem('openShift'));
    return v || null;
  });
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const errTimer = useRef(null);

  const fail = useCallback((msg) => {
    setError(msg); clearTimeout(errTimer.current);
    errTimer.current = setTimeout(() => setError(''), 6000);
  }, []);

  const refreshShared = useCallback(async () => {
    try {
      const [m, b, l] = await Promise.all([api('GET', '/models'), api('GET', '/buyers'), api('GET', '/shift-labels')]);
      setModels(m); setBuyers(b); setLabels(l); setVersion((v) => v + 1);
    } catch (e) { fail(e.message); }
  }, [fail]);

  useEffect(() => {
    api('GET', '/settings').then((s) => { setSettings(s); setLoaded(true); }).catch((e) => fail(e.message));
    refreshShared();
  }, []); // eslint-disable-line

  useEffect(() => {
    if (openShift) localStorage.setItem('openShift', String(openShift)); else localStorage.removeItem('openShift');
  }, [openShift]);

  const saveSettings = async (patch) => { setSettings(await api('PUT', '/settings', patch)); refreshShared(); };
  const fmt = useMoney(settings.currency);

  return (
    <div className="app">
      <header className="top">
        <div className="brand">Chatter Sales Tracker</div>
        <nav>
          {[['shifts', 'Shifts'], ['reports', 'Reports'], ['models', 'Models'], ['settings', 'Settings']].map(([k, l]) => (
            <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
          ))}
        </nav>
        <div className="comm">Commission: <b>{settings.commission}%</b></div>
      </header>
      {error && <div className="toast" onClick={() => setError('')}>{error}</div>}
      <datalist id="all-buyers">{buyers.map((b) => <option key={b} value={b} />)}</datalist>
      <main>
        {tab === 'shifts' && (
          <ShiftsTab fmt={fmt} allModels={models} buyers={buyers} refreshShared={refreshShared} fail={fail}
            labels={labels} openShift={openShift} setOpenShift={setOpenShift} goModels={() => setTab('models')} platformFee={settings.platformFee} commission={settings.commission} />
        )}
        {tab === 'reports' && <ReportsTab fmt={fmt} fail={fail} version={version} />}
        {tab === 'models' && <ModelsTab fmt={fmt} models={models} refreshShared={refreshShared} fail={fail} />}
        {tab === 'settings' && loaded && <SettingsTab settings={settings} saveSettings={saveSettings} fail={fail} />}
      </main>
    </div>
  );
}
