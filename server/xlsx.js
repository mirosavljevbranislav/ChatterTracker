// Minimal dependency-free .xlsx and .zip writers (Node 22+: uses built-in zlib incl. crc32).
const zlib = require('node:zlib');

// ---------- ZIP ----------
function dosDateTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

/** entries: [{ name: string, data: Buffer }] -> Buffer */
function zip(entries) {
  const { time, date } = dosDateTime();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const comp = zlib.deflateRawSync(raw);
    const crc = zlib.crc32(raw) >>> 0;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);        // version needed
    lh.writeUInt16LE(0x0800, 6);    // flags: UTF-8 names
    lh.writeUInt16LE(8, 8);         // deflate
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, comp);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);        // version made by
    ch.writeUInt16LE(20, 6);        // version needed
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);

    offset += lh.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ---------- XLSX ----------
const esc = (s) =>
  String(s)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function colName(i) { // 0 -> A
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
function colIndex(letters) { // 'A' -> 0
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function parseRef(ref) {
  const m = /^([A-Z]+)(\d+)$/.exec(ref);
  if (!m) throw new Error(`Bad cell reference: ${ref}`);
  return { c: colIndex(m[1]), r: Number(m[2]) };
}

const BUILTIN_FMT = { general: 0, '0': 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10, date: 14 };

/**
 * Collects cell style specs and turns them into styles.xml.
 * spec: { b, i, color:'RRGGBB', sz, fill:'RRGGBB', border:true, h:'center'|'left'|'right',
 *         v:'center'|'top'|'bottom', wrap:true, fmt:'0.00%'|'date'|'"$"#,##0.00' }
 */
class StyleBook {
  constructor() {
    this.fonts = ['<font><sz val="11"/><name val="Calibri"/></font>'];
    this.fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
    this.borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
    this.numFmts = [];     // custom format codes
    this.xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
    this.cache = new Map();
  }
  _idx(list, xml) {
    let i = list.indexOf(xml);
    if (i < 0) { list.push(xml); i = list.length - 1; }
    return i;
  }
  id(spec) {
    if (!spec) return 0;
    const key = JSON.stringify(spec);
    if (this.cache.has(key)) return this.cache.get(key);

    const font = `<font>${spec.b ? '<b/>' : ''}${spec.i ? '<i/>' : ''}<sz val="${spec.sz || 11}"/>` +
      `${spec.color ? `<color rgb="FF${spec.color}"/>` : ''}<name val="Calibri"/></font>`;
    const fontId = this._idx(this.fonts, font);
    const fillId = spec.fill
      ? this._idx(this.fills, `<fill><patternFill patternType="solid"><fgColor rgb="FF${spec.fill}"/><bgColor indexed="64"/></patternFill></fill>`)
      : 0;
    const side = (n) => `<${n} style="thin"><color rgb="FF000000"/></${n}>`;
    const borderId = spec.border
      ? this._idx(this.borders, `<border>${side('left')}${side('right')}${side('top')}${side('bottom')}<diagonal/></border>`)
      : 0;

    let numFmtId = 0;
    if (spec.fmt) {
      if (spec.fmt in BUILTIN_FMT) numFmtId = BUILTIN_FMT[spec.fmt];
      else {
        let i = this.numFmts.indexOf(spec.fmt);
        if (i < 0) { this.numFmts.push(spec.fmt); i = this.numFmts.length - 1; }
        numFmtId = 164 + i;
      }
    }
    const align = (spec.h || spec.v || spec.wrap)
      ? `<alignment${spec.h ? ` horizontal="${spec.h}"` : ''}${spec.v ? ` vertical="${spec.v}"` : ''}${spec.wrap ? ' wrapText="1"' : ''}/>`
      : '';
    const xf = `<xf numFmtId="${numFmtId}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"` +
      `${numFmtId ? ' applyNumberFormat="1"' : ''} applyFont="1"${fillId ? ' applyFill="1"' : ''}${borderId ? ' applyBorder="1"' : ''}` +
      `${align ? ` applyAlignment="1">${align}</xf>` : '/>'}`;
    this.xfs.push(xf);
    const id = this.xfs.length - 1;
    this.cache.set(key, id);
    return id;
  }
  xml() {
    const nf = this.numFmts.length
      ? `<numFmts count="${this.numFmts.length}">${this.numFmts.map((c, i) => `<numFmt numFmtId="${164 + i}" formatCode="${esc(c)}"/>`).join('')}</numFmts>`
      : '';
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${nf}
<fonts count="${this.fonts.length}">${this.fonts.join('')}</fonts>
<fills count="${this.fills.length}">${this.fills.join('')}</fills>
<borders count="${this.borders.length}">${this.borders.join('')}</borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${this.xfs.length}">${this.xfs.join('')}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`;
  }
}

/**
 * cells:   { 'A1': { v, f?, s? } | string | number }   v: string|number, f: formula (no "="), s: style spec
 * merges:  ['A1:D1', ...]  (every covered cell gets the style of the top-left one, so borders/fills render)
 * widths:  { A: 15, B: 15, ... } in characters;  heights: { 25: 30 } row heights in points
 */
function buildXlsx({ sheetName, cells, merges = [], widths = {}, heights = {}, defaultHeight = 18 }) {
  const safeName = String(sheetName).replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet1';
  const book = new StyleBook();

  // normalise cells and extend merged areas
  const grid = new Map(); // ref -> {v,f,s}
  const put = (ref, c) => grid.set(ref, typeof c === 'object' && c !== null ? { ...c } : { v: c });
  for (const [ref, c] of Object.entries(cells)) put(ref, c);
  for (const m of merges) {
    const [a, b] = m.split(':');
    const A = parseRef(a), B = parseRef(b);
    const style = (grid.get(a) || {}).s;
    for (let r = A.r; r <= B.r; r++) {
      for (let c = A.c; c <= B.c; c++) {
        const ref = colName(c) + r;
        if (ref !== a && !grid.has(ref)) grid.set(ref, { s: style });
      }
    }
  }

  // rows
  const rows = new Map();
  for (const [ref, cell] of grid) {
    const { c, r } = parseRef(ref);
    if (!rows.has(r)) rows.set(r, []);
    rows.get(r).push({ c, ref, cell });
  }
  const rowXml = [...rows.keys()].sort((x, y) => x - y).map((r) => {
    const cs = rows.get(r).sort((x, y) => x.c - y.c).map(({ ref, cell }) => {
      const sid = book.id(cell.s);
      const st = sid ? ` s="${sid}"` : '';
      if (cell.f !== undefined) return `<c r="${ref}"${st}><f>${esc(cell.f)}</f><v>${Number(cell.v) || 0}</v></c>`;
      if (cell.v === undefined || cell.v === null || cell.v === '') return `<c r="${ref}"${st}/>`;
      if (typeof cell.v === 'number') return `<c r="${ref}"${st}><v>${cell.v}</v></c>`;
      return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${esc(cell.v)}</t></is></c>`;
    }).join('');
    const h = heights[r] ? ` ht="${heights[r]}" customHeight="1"` : '';
    return `<row r="${r}"${h}>${cs}</row>`;
  }).join('');

  const colKeys = Object.keys(widths).sort((a, b) => colIndex(a) - colIndex(b));
  const cols = colKeys.length
    ? `<cols>${colKeys.map((k) => `<col min="${colIndex(k) + 1}" max="${colIndex(k) + 1}" width="${widths[k]}" customWidth="1"/>`).join('')}</cols>`
    : '';
  const mergeXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
    : '';

  const files = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="${esc(safeName)}" sheetId="1" r:id="rId1"/></sheets>
<calcPr calcId="191029" fullCalcOnLoad="1"/>
</workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`],
    ['xl/styles.xml', book.xml()],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetFormatPr defaultRowHeight="${defaultHeight}" customHeight="1"/>${cols}<sheetData>${rowXml}</sheetData>${mergeXml}<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/><pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/></worksheet>`],
  ];
  return zip(files.map(([name, data]) => ({ name, data })));
}

module.exports = { zip, buildXlsx };
