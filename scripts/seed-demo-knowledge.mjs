#!/usr/bin/env node
/**
 * Load the demo policy documents (research/datasets/demo_knowledge/*.md) into
 * the demo organization's business knowledge and index them with the
 * structure-aware chunker + contextual retrieval (model-written context line
 * per chunk). Only touches the org recorded in the demo manifest.
 *
 *   node scripts/seed-demo-knowledge.mjs            insert missing docs, reindex
 *   node scripts/seed-demo-knowledge.mjs --no-llm   index with code headers only
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });
const { supabase } = await import(path.join(ROOT, 'src/core/database/supabase.js'));
const { default: search } = await import(path.join(ROOT, 'src/modules/ai/search/semantic.service.js'));
const { default: orchestrator } = await import(path.join(ROOT, 'src/modules/ai/core/orchestrator.service.js'));

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'research/datasets/out/demo_org_manifest.json'), 'utf8'));
if (!manifest.orgId || manifest.deletedAt) throw new Error('No live demo org in the manifest.');
const { data: org } = await supabase.from('organizations').select('id, name').eq('id', manifest.orgId).maybeSingle();
if (!org || org.name !== manifest.orgName) throw new Error('Demo org missing or renamed; refusing.');

const dir = path.join(ROOT, 'research/datasets/demo_knowledge');
const docs = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).sort().map((f) => {
    const content = fs.readFileSync(path.join(dir, f), 'utf8');
    return { title: content.split('\n')[0].replace(/^#\s+/, ''), content, file: f };
});
const { data: existing } = await supabase.from('business_knowledge').select('id, title').eq('organization_id', org.id).eq('category', 'policy');
const have = new Set((existing || []).map((e) => e.title));
const now = new Date().toISOString();
const rows = docs.filter((d) => !have.has(d.title)).map((d) => ({
    organization_id: org.id, category: 'policy', title: d.title, content: d.content,
    tags: ['policy', 'demo', d.file.replace(/\.md$/, '')], created_at: now, updated_at: now
}));
if (rows.length) {
    const { error } = await supabase.from('business_knowledge').insert(rows);
    if (error) throw new Error(error.message);
}
const llm = process.argv.includes('--no-llm') ? null : (prompt, opts) => orchestrator._llmCall(prompt, opts);
const result = await search.reindexOrganization(org.id, { llm });
const { data: chunks } = await supabase.from('business_knowledge_chunks').select('title, chunk_index, content').eq('organization_id', org.id).order('title').order('chunk_index');
console.log(JSON.stringify({ inserted: rows.length, ...result, results: undefined, chunks: chunks.length }, null, 1));
for (const c of chunks.slice(0, 3)) console.log('---', c.title, c.chunk_index, '\n', c.content.slice(0, 300));
process.exit(0);
