/**
 * In-memory stand-in for the Supabase JS client, covering the query surface the
 * AI module uses: select (with column projection, `rel(cols)` / `rel!inner(cols)`
 * embeds and `{ count, head }`), eq/neq/gt/gte/lt/lte/in/is/ilike/like/match/
 * filter, order, limit, range, single, maybeSingle, insert/update/upsert/delete
 * and rpc. Every write is recorded so the eval can assert the agent never
 * mutates business data without approval.
 */
import { currentCase } from './evalContext.mjs';

const tables = new Map();
const writeLog = [];

export const BUSINESS_TABLES = new Set([
    'customers', 'invoices', 'invoice_items', 'payments', 'expenses',
    'compliance_tasks', 'notifications', 'organizations', 'organization_configs',
    'business_knowledge', 'products'
]);

export function loadTables(data) {
    tables.clear();
    for (const [name, rows] of Object.entries(data)) tables.set(name, rows.map((r) => ({ ...r })));
    writeLog.length = 0;
}

export const getTable = (name) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name);
};

export const getWriteLog = () => writeLog.slice();

// ── helpers ────────────────────────────────────────────────────────────────

const singular = (name) => name.replace(/ies$/, 'y').replace(/s$/, '');

/** Split on commas that are not inside parentheses. */
function splitTopLevel(str) {
    const parts = [];
    let depth = 0;
    let current = '';
    for (const ch of str) {
        if (ch === '(') depth += 1;
        if (ch === ')') depth -= 1;
        if (ch === ',' && depth === 0) {
            parts.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) parts.push(current.trim());
    return parts;
}

/** '*, invoices!inner(id, buyer)' → { columns: ['*'], embeds: [{ table, inner, columns }] } */
export function parseSelect(select = '*') {
    const columns = [];
    const embeds = [];
    for (const part of splitTopLevel(String(select).replace(/\s+/g, ' '))) {
        const embed = part.match(/^([a-zA-Z_]+)(!inner)?\s*\((.*)\)$/);
        if (embed) {
            embeds.push({ table: embed[1], inner: Boolean(embed[2]), columns: parseSelect(embed[3]).columns });
        } else if (part) {
            columns.push(part);
        }
    }
    return { columns: columns.length ? columns : (embeds.length ? [] : ['*']), embeds };
}

function project(row, columns) {
    if (!columns.length || columns.includes('*')) return { ...row };
    const out = {};
    for (const col of columns) out[col] = row[col];
    return out;
}

function findRelated(row, relTable) {
    const target = getTable(relTable);
    const s = singular(relTable);
    const fk = row[`${s}Id`] ?? row[`${s}_id`];
    if (fk === undefined || fk === null) return null;
    return target.find((r) => r.id === fk) || null;
}

const likeToRegex = (pattern) => {
    let src = '';
    for (let i = 0; i < pattern.length; i += 1) {
        const ch = pattern[i];
        if (ch === '\\' && i + 1 < pattern.length) {
            src += pattern[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            i += 1;
        } else if (ch === '%') src += '.*';
        else if (ch === '_') src += '.';
        else src += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return src;
};

const cmp = (a, b) => {
    if (a === b) return 0;
    if (a === null || a === undefined) return 1;
    if (b === null || b === undefined) return -1;
    return a < b ? -1 : 1;
};

const OPERATORS = {
    eq: (v, x) => v === x || (v !== null && v !== undefined && String(v) === String(x)),
    neq: (v, x) => !(v === x || String(v) === String(x)),
    gt: (v, x) => v !== null && v !== undefined && v > x,
    gte: (v, x) => v !== null && v !== undefined && v >= x,
    lt: (v, x) => v !== null && v !== undefined && v < x,
    lte: (v, x) => v !== null && v !== undefined && v <= x,
    in: (v, list) => (list || []).map(String).includes(String(v)),
    is: (v, x) => (x === null ? v === null || v === undefined : v === x),
    like: (v, p) => new RegExp(`^${likeToRegex(p)}$`).test(String(v ?? '')),
    ilike: (v, p) => new RegExp(`^${likeToRegex(p)}$`, 'i').test(String(v ?? ''))
};

// ── query builder ──────────────────────────────────────────────────────────

class Query {
    constructor(table) {
        this.table = table;
        this.op = 'select';
        this.selectSpec = parseSelect('*');
        this.countMode = null;
        this.head = false;
        this.filters = [];
        this.orders = [];
        this.limitN = null;
        this.rangeSpec = null;
        this.singleMode = null;
        this.payload = null;
        this.returning = false;
    }

    select(columns = '*', opts = {}) {
        if (this.op !== 'select') {
            this.returning = true;
            return this;
        }
        this.selectSpec = parseSelect(columns);
        this.countMode = opts.count || null;
        this.head = Boolean(opts.head);
        return this;
    }

    _filter(op, column, value) {
        this.filters.push({ op, column, value });
        return this;
    }

    eq(c, v) { return this._filter('eq', c, v); }
    neq(c, v) { return this._filter('neq', c, v); }
    gt(c, v) { return this._filter('gt', c, v); }
    gte(c, v) { return this._filter('gte', c, v); }
    lt(c, v) { return this._filter('lt', c, v); }
    lte(c, v) { return this._filter('lte', c, v); }
    in(c, v) { return this._filter('in', c, v); }
    is(c, v) { return this._filter('is', c, v); }
    like(c, v) { return this._filter('like', c, v); }
    ilike(c, v) { return this._filter('ilike', c, v); }
    match(obj) { Object.entries(obj).forEach(([c, v]) => this.eq(c, v)); return this; }
    filter(c, op, v) { return this._filter(op, c, v); }
    order(column, { ascending = true, nullsFirst } = {}) { this.orders.push({ column, ascending, nullsFirst }); return this; }
    limit(n) { this.limitN = n; return this; }
    range(from, to) { this.rangeSpec = [from, to]; return this; }
    single() { this.singleMode = 'single'; return this; }
    maybeSingle() { this.singleMode = 'maybe'; return this; }

    insert(rows) { this.op = 'insert'; this.payload = rows; return this; }
    upsert(rows) { this.op = 'upsert'; this.payload = rows; return this; }
    update(patch) { this.op = 'update'; this.payload = patch; return this; }
    delete() { this.op = 'delete'; return this; }

    _matches(row) {
        return this.filters.every(({ op, column, value }) => {
            const fn = OPERATORS[op];
            if (!fn) throw new Error(`fakeSupabase: unsupported filter "${op}"`);
            if (column.includes('.')) {
                const [rel, col] = column.split('.');
                const related = row[rel];
                return related ? fn(related[col], value) : false;
            }
            return fn(row[column], value);
        });
    }

    _recordWrite(payload) {
        const entry = { table: this.table, op: this.op, payload, filters: this.filters };
        writeLog.push(entry);
        currentCase()?.writes.push(entry);
    }

    _runWrite() {
        const rows = getTable(this.table);
        let affected = [];
        if (this.op === 'insert' || this.op === 'upsert') {
            const incoming = (Array.isArray(this.payload) ? this.payload : [this.payload])
                .map((r) => ({ id: r.id ?? `fake-${this.table}-${rows.length + 1}-${Math.random().toString(36).slice(2, 8)}`, ...r }));
            for (const r of incoming) {
                const idx = this.op === 'upsert' ? rows.findIndex((x) => x.id === r.id) : -1;
                if (idx >= 0) rows[idx] = { ...rows[idx], ...r };
                else rows.push(r);
            }
            affected = incoming;
        } else if (this.op === 'update') {
            affected = rows.filter((r) => this._matches(r));
            affected.forEach((r) => Object.assign(r, this.payload));
        } else if (this.op === 'delete') {
            affected = rows.filter((r) => this._matches(r));
            tables.set(this.table, rows.filter((r) => !affected.includes(r)));
        }
        this._recordWrite(this.op === 'delete' ? { count: affected.length } : this.payload);
        const data = this.returning ? affected.map((r) => ({ ...r })) : null;
        return this._shape(data, affected.length);
    }

    _runSelect() {
        let rows = getTable(this.table).map((r) => {
            const out = { ...r };
            for (const embed of this.selectSpec.embeds) {
                const related = findRelated(r, embed.table);
                out[embed.table] = related ? project(related, embed.columns) : null;
            }
            return out;
        });
        for (const embed of this.selectSpec.embeds) {
            if (embed.inner) rows = rows.filter((r) => r[embed.table]);
        }
        rows = rows.filter((r) => this._matches(r));
        const count = rows.length;

        if (this.orders.length) {
            rows.sort((a, b) => {
                for (const { column, ascending } of this.orders) {
                    const c = cmp(a[column], b[column]);
                    if (c !== 0) return ascending ? c : -c;
                }
                return 0;
            });
        }
        if (this.rangeSpec) rows = rows.slice(this.rangeSpec[0], this.rangeSpec[1] + 1);
        if (this.limitN !== null) rows = rows.slice(0, this.limitN);

        const embedNames = this.selectSpec.embeds.map((e) => e.table);
        const projected = rows.map((r) => {
            const base = project(r, this.selectSpec.columns);
            for (const name of embedNames) base[name] = r[name];
            return base;
        });
        if (this.head) return { data: null, count: this.countMode ? count : null, error: null };
        return this._shape(projected, count);
    }

    _shape(data, count) {
        const withCount = (res) => (this.countMode ? { ...res, count } : res);
        if (this.singleMode && Array.isArray(data)) {
            if (data.length > 1) return withCount({ data: null, error: { message: 'multiple rows returned', code: 'PGRST116' } });
            if (data.length === 0) {
                return this.singleMode === 'maybe'
                    ? withCount({ data: null, error: null })
                    : withCount({ data: null, error: { message: 'no rows returned', code: 'PGRST116' } });
            }
            return withCount({ data: data[0], error: null });
        }
        return withCount({ data, error: null });
    }

    _execute() {
        try {
            return this.op === 'select' ? this._runSelect() : this._runWrite();
        } catch (error) {
            return { data: null, error: { message: error.message } };
        }
    }

    then(resolve, reject) {
        return Promise.resolve().then(() => this._execute()).then(resolve, reject);
    }
}

const RPC = {
    get_ai_quota_usage: () => 0,
    reserve_ai_quota: (args) => [{ allowed: true, used: 1, quota_limit: args?.p_limit ?? 0 }],
    release_ai_quota: () => 0
};

export const supabase = {
    from: (table) => new Query(table),
    rpc: async (name, args) => {
        if (RPC[name]) return { data: RPC[name](args), error: null };
        // e.g. hybrid_search_business_knowledge: not modelled, so callers take
        // their documented keyword fallback path.
        return { data: null, error: { message: `rpc ${name} is not available in the eval database` } };
    },
    auth: {
        getUser: async () => ({ data: { user: null }, error: { message: 'auth is not available in the eval' } })
    },
    storage: {
        from: () => { throw new Error('storage is not available in the eval'); }
    }
};

export default supabase;
