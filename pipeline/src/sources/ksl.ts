/**
 * Parser for KSL's Utah snowpack page (docs/data-sources.md).
 *
 * Two layouts are supported. The current one (since ~2026-11) renders one
 * `<details class="sp-basin">` per basin: the name in `<span class="sp-name">`,
 * then an 8-column table with plain `<tr>` rows. The legacy layout (through
 * 2026-11-05) used bold basin headers and `<tr class="highlight">` rows.
 * Both share the cell order:
 *   Site | Elev | SWE | Avg | % Avg | Precip | Avg | % Avg
 * Values are kept verbatim (strings, as displayed, flags included).
 */

export interface KslRow {
  site: string;
  elev: string;
  swe: string;
  sweAvg: string;
  swePct: string;
  precip: string;
  precipAvg: string;
  precipPct: string;
}

export interface KslSection {
  name: string;
  rows: KslRow[];
}

export interface KslSnapshot {
  sourceUrl: string;
  fetchedAt: string; // ISO timestamp
  lastUpdated: string | null; // page stamp, e.g. "10:10am Sat 24 October 2026"
  sections: KslSection[];
  rowCount: number;
}

const CELL_KEYS = [
  'site',
  'elev',
  'swe',
  'sweAvg',
  'swePct',
  'precip',
  'precipAvg',
  'precipPct',
] as const;

/**
 * Strip tags and trim cell text. Internal whitespace is preserved so
 * display quirks survive verbatim (e.g. "Chepeta  M" with a double space);
 * name matching uses normalizeName() instead.
 */
function cleanCell(cell: string): string {
  return cell.replace(/<[^>]+>/g, '').trim();
}

/**
 * Trailing data-quality flag on the site cell: "Chepeta  M" → "M".
 * KSL appends " M" when the station's SWE reading is missing (it has not
 * reported yet — common on pre-morning-report page renders). The flag is a
 * display marker, not part of the station name.
 */
export function trailingFlag(name: string): string | null {
  const m = name.match(/\s[-*]?\s?[M*]$/);
  return m ? m[0].trim() : null;
}

/** "Chepeta  M" → "Chepeta". */
export function stripFlag(name: string): string {
  return name.replace(/\s*[-*]?\s?[M*]\s*$/, '').trim();
}

function toRow(cells: string[]): KslRow | null {
  if (cells.length !== CELL_KEYS.length) return null;
  return Object.fromEntries(cells.map((v, i) => [CELL_KEYS[i], v])) as unknown as KslRow;
}

function parseRows(tableHtml: string): KslRow[] {
  const rows: KslRow[] = [];
  for (const m of tableHtml.matchAll(/<tr[^>]*class="[^"]*highlight[^"]*"[^>]*>(.*?)<\/tr>/g)) {
    const cells = [...m[1].matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((c) => cleanCell(c[1]));
    const row = toRow(cells);
    if (row) rows.push(row);
  }
  return rows;
}

/** Current layout: rows are plain `<tr>` (header rows use `<th>`, so skipped). */
function parsePlainRows(blockHtml: string): KslRow[] {
  const rows: KslRow[] = [];
  for (const m of blockHtml.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)) {
    const cells = [...m[1].matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((c) => cleanCell(c[1]));
    const row = toRow(cells);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * Current-layout section discovery (since ~2026-11): one
 * `<details class="sp-basin">` per basin, name in `<span class="sp-name">`.
 */
function parseDetailsSections(html: string): KslSection[] {
  const sections: KslSection[] = [];
  for (const m of html.matchAll(/<details class="sp-basin"[^>]*>([\s\S]*?)<\/details>/g)) {
    const block = m[1];
    const rows = parsePlainRows(block);
    if (rows.length === 0) continue;
    const nameMatch = block.match(/<span class="sp-name">([^<]+)<\/span>/);
    sections.push({
      name: nameMatch ? nameMatch[1].trim() : `Section ${sections.length + 1}`,
      rows,
    });
  }
  return sections;
}

/**
 * Fallback section discovery for when KSL changes the header markup:
 * any table whose rows all have 8 cells is treated as a basin table,
 * labelled from the nearest preceding text.
 */
function parseFallbackSections(html: string): KslSection[] {
  const sections: KslSection[] = [];
  for (const m of html.matchAll(/<table\b[^>]*>.*?<\/table>/gs)) {
    const tableHtml = m[0];
    const rows = [...tableHtml.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)]
      .map((r) => [...r[1].matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((c) => cleanCell(c[1])))
      .filter((cells) => cells.length === CELL_KEYS.length);
    if (rows.length === 0) continue;
    const before = html.slice(Math.max(0, m.index - 300), m.index ?? 0);
    const label =
      [...before.matchAll(/>([^<>]{2,40})</g)]
        .map((t) => t[1].trim())
        .filter((t) => t && t !== 'Close (X)')
        .pop() ?? `Section ${sections.length + 1}`;
    sections.push({
      name: label,
      rows: rows.map(
        (cells) => Object.fromEntries(cells.map((v, i) => [CELL_KEYS[i], v])) as unknown as KslRow,
      ),
    });
  }
  return sections;
}

export function parseKslHtml(html: string, sourceUrl: string, fetchedAt: string): KslSnapshot {
  // Current layout stamp: <p class="sp-updated">Last updated   04:30am Fri …</p>
  const stamp =
    html.match(/class="sp-updated"[^>]*>\s*Last updated\s+([^<]+?)\s*<\//i) ??
    html.match(/Last Updated:\s*<strong[^>]*>\s*([^<]+?)\s*<\/strong>/i);
  const lastUpdated = stamp ? cleanCell(stamp[1]) : null;

  const sections: KslSection[] = parseDetailsSections(html);
  const headerRe = /font-weight:bold;font-size:14px; width:100%;">\s*([^<]+?)\s*</g;
  const headers = [...html.matchAll(headerRe)];
  if (sections.length === 0 && headers.length > 0) {
    for (let i = 0; i < headers.length; i++) {
      const start = (headers[i].index ?? 0) + headers[i][0].length;
      const end = i + 1 < headers.length ? (headers[i + 1].index ?? html.length) : html.length;
      const sectionRows = parseRows(html.slice(start, end));
      if (sectionRows.length > 0) sections.push({ name: headers[i][1], rows: sectionRows });
    }
  }
  if (sections.length === 0) sections.push(...parseFallbackSections(html));

  return {
    sourceUrl,
    fetchedAt,
    lastUpdated,
    sections,
    rowCount: sections.reduce((n, s) => n + s.rows.length, 0),
  };
}
