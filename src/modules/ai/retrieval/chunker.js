/**
 * Structure-aware chunking with contextual headers.
 *
 * Fixed-size character windows cut sentences, tables and list items in half
 * and lose which section a passage belongs to. This chunker:
 *
 *   1. parses the document into blocks: headings (markdown "#", numbered
 *      "1.2 Title", ALL-CAPS lines, "Title:" lines), paragraphs, list runs and
 *      table runs, keeping the heading path ("Refunds > Damaged goods");
 *   2. packs whole blocks into chunks up to a token budget, splitting an
 *      oversize block at sentence boundaries (never mid-sentence unless one
 *      sentence alone exceeds the budget);
 *   3. overlaps consecutive chunks by their last sentence, inside a section;
 *   4. gives every chunk a contextual header (document title, category, section
 *      path, position) that is embedded and keyword-indexed with the text, the
 *      "contextual retrieval" idea: a chunk saying "within 7 days" is findable
 *      by "refund window" because its header says "Refund policy > Window".
 *
 * Pure and deterministic. Token counts are estimated (≈4 chars per token).
 */

export const CHUNKER_VERSION = 'structured-v2';
export const DEFAULT_CHUNK_TOKENS = 320;
export const MAX_CHUNK_TOKENS = 480;

export const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

const HEADING_MD = /^(#{1,6})\s+(.+?)\s*#*$/;
const HEADING_NUMBERED = /^(\d+(?:\.\d+){0,3})[.)]?\s+([A-Z][^.!?]{1,80})$/;
const HEADING_COLON = /^([A-Z][A-Za-z0-9 &/'()-]{2,60}):$/;
const LIST_ITEM = /^\s*(?:[-*•]|\d+[.)]|[a-z][.)])\s+/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;

function headingOf(line) {
    const t = line.trim();
    let m = t.match(HEADING_MD);
    if (m) return { level: m[1].length, text: m[2].trim() };
    m = t.match(HEADING_NUMBERED);
    if (m) return { level: Math.min(6, m[1].split('.').length + 1), text: `${m[1]} ${m[2]}`.trim() };
    m = t.match(HEADING_COLON);
    if (m) return { level: 3, text: m[1].trim() };
    if (t.length >= 4 && t.length <= 60 && /^[A-Z0-9 &/'()-]+$/.test(t) && /[A-Z]{3}/.test(t)) return { level: 2, text: t };
    return null;
}

/** Split text into sentences; keeps abbreviations like "e.g." and "Rs." intact. */
const ABBREV = /\b(?:e\.g|i\.e|etc|vs|Rs|No|approx|incl|Mr|Ms|Dr|Ltd|Pvt|Co|Inc|St)\.$/i;

export function splitSentences(text) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    if (!s) return [];
    const out = [];
    let start = 0;
    for (let i = 0; i < s.length; i++) {
        if (!'.!?'.includes(s[i])) continue;
        let j = i;
        while (j + 1 < s.length && '.!?'.includes(s[j + 1])) j++;
        const next = s[j + 1];
        const after = s[j + 2];
        const atEnd = j + 1 >= s.length;
        const boundary = atEnd || (next === ' ' && after && /[A-Z0-9"“(₹]/.test(after));
        if (!boundary) { i = j; continue; }
        const piece = s.slice(start, j + 1).trim();
        if (!atEnd && (ABBREV.test(piece) || /\b[A-Z]\.$/.test(piece))) { i = j; continue; } // "Rs. 500", "J. Smith"
        out.push(piece);
        start = j + 1;
        i = j;
    }
    const rest = s.slice(start).trim();
    if (rest) out.push(rest);
    return out;
}

/** Parse into blocks: { kind: 'heading'|'paragraph'|'list'|'table', text, path } */
export function parseBlocks(text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
    const blocks = [];
    const path = []; // [{ level, text }]
    let para = [];
    let run = null; // { kind, lines }

    const flushPara = () => {
        const t = para.join(' ').replace(/\s+/g, ' ').trim();
        if (t) blocks.push({ kind: 'paragraph', text: t, path: path.map((p) => p.text) });
        para = [];
    };
    const flushRun = () => {
        if (run?.lines.length) blocks.push({ kind: run.kind, text: run.lines.join('\n'), path: path.map((p) => p.text) });
        run = null;
    };

    for (const raw of lines) {
        const line = raw.replace(/\s+$/, '');
        if (!line.trim()) { flushPara(); flushRun(); continue; }
        const heading = headingOf(line);
        if (heading && !LIST_ITEM.test(line)) {
            flushPara(); flushRun();
            while (path.length && path[path.length - 1].level >= heading.level) path.pop();
            path.push(heading);
            blocks.push({ kind: 'heading', text: heading.text, path: path.map((p) => p.text) });
            continue;
        }
        const kind = TABLE_ROW.test(line) ? 'table' : LIST_ITEM.test(line) ? 'list' : null;
        if (kind) {
            flushPara();
            if (run && run.kind !== kind) flushRun();
            if (!run) run = { kind, lines: [] };
            run.lines.push(line.trim());
            continue;
        }
        if (run) {
            // A wrapped list item continues the previous item.
            if (run.kind === 'list' && /^\s{2,}\S/.test(raw)) { run.lines[run.lines.length - 1] += ` ${line.trim()}`; continue; }
            flushRun();
        }
        para.push(line.trim());
    }
    flushPara(); flushRun();
    return blocks;
}

/** Break one oversize block into sentence-aligned pieces (tables/lists by row). */
function splitBlock(block, budget) {
    const units = block.kind === 'table' || block.kind === 'list' ? block.text.split('\n') : splitSentences(block.text);
    const joiner = block.kind === 'table' || block.kind === 'list' ? '\n' : ' ';
    const header = block.kind === 'table' ? units.slice(0, 2).filter((r) => TABLE_ROW.test(r)) : [];
    const pieces = [];
    let cur = [];
    for (const unit of units) {
        const next = [...cur, unit].join(joiner);
        if (cur.length && estimateTokens(next) > budget) {
            pieces.push(cur.join(joiner));
            cur = block.kind === 'table' && header.length ? [...header] : [];
        }
        if (estimateTokens(unit) > budget) {
            // One unit longer than the budget: hard wrap on words.
            const words = unit.split(' ');
            let w = [];
            for (const word of words) {
                if (w.length && estimateTokens([...w, word].join(' ')) > budget) { pieces.push(w.join(' ')); w = []; }
                w.push(word);
            }
            if (w.length) cur.push(w.join(' '));
            continue;
        }
        cur.push(unit);
    }
    if (cur.length) pieces.push(cur.join(joiner));
    return pieces.map((t) => ({ ...block, text: t }));
}

export function contextHeader({ title, category, sections = [], index, total }) {
    const parts = [];
    if (title) parts.push(`Document: ${title}`);
    if (category) parts.push(`Category: ${category}`);
    if (sections.length) parts.push(`${sections.length > 1 ? 'Sections' : 'Section'}: ${sections.join('; ')}`);
    if (total > 1) parts.push(`Part ${index + 1} of ${total}`);
    return parts.join(' | ');
}

/**
 * Chunk a document.
 * @returns [{ index, text, section, path, tokens, header, embedText }]
 *   text       the passage (shown to the model)
 *   header     contextual header (document, category, section, position)
 *   embedText  header + text: what gets embedded and keyword-indexed
 */
export function chunkDocument({ title = '', category = '', content = '', tags = [] } = {}, { targetTokens = DEFAULT_CHUNK_TOKENS, maxTokens = MAX_CHUNK_TOKENS } = {}) {
    const blocks = parseBlocks(content).filter((b) => b.kind !== 'heading');
    if (!blocks.length) return [];
    const sized = blocks.flatMap((b) => (estimateTokens(b.text) > maxTokens ? splitBlock(b, targetTokens) : [b]));

    // Drop a top heading that just repeats the document title.
    const titleKey = String(title || '').trim().toLowerCase();
    const trimPath = (path) => (path.length && path[0].trim().toLowerCase() === titleKey ? path.slice(1) : path);
    const key = (path) => path.join(' > ');

    // Greedy packing. A new section starts a new chunk once the current one is
    // substantial (half the budget); small sections are merged and all listed.
    const raw = [];
    let cur = null;
    for (const b0 of sized) {
        const b = { ...b0, path: trimPath(b0.path) };
        const fits = cur && estimateTokens(`${cur.text}\n${b.text}`) <= targetTokens;
        const newSection = cur && key(cur.paths[cur.paths.length - 1]) !== key(b.path);
        if (cur && fits && (!newSection || estimateTokens(cur.text) < targetTokens / 2)) {
            cur.text += newSection && b.path.length ? `\n${b.path[b.path.length - 1]}: ${b.text}` : `\n${b.text}`;
            if (newSection) cur.paths.push(b.path);
            continue;
        }
        if (cur) raw.push(cur);
        cur = { text: b.text, paths: [b.path] };
    }
    if (cur) raw.push(cur);
    for (const c of raw) c.path = c.paths[0];

    // Overlap: carry the previous chunk's last sentence into the next one (same section only).
    const withOverlap = raw.map((c, i) => {
        const prev = raw[i - 1];
        if (!prev || key(prev.paths[prev.paths.length - 1]) !== key(c.paths[0])) return c;
        const last = splitSentences(prev.text).slice(-1)[0];
        if (!last || estimateTokens(last) > 60 || c.text.startsWith(last)) return c;
        return { ...c, text: `${last}\n${c.text}`, overlap: true };
    });

    const tagLine = (tags || []).filter((t) => typeof t === 'string' && !t.includes('=')).slice(0, 8).join(', ');
    return withOverlap.map((c, i) => {
        const sections = [...new Set(c.paths.map(key).filter(Boolean))];
        const header = contextHeader({ title, category, sections, index: i, total: withOverlap.length });
        return {
            index: i,
            text: c.text,
            section: sections.join('; '),
            sections,
            path: c.path,
            tokens: estimateTokens(c.text),
            header,
            embedText: `${header}${tagLine ? ` | Tags: ${tagLine}` : ''}\n\n${c.text}`
        };
    });
}
