#!/usr/bin/env node
/**
 * Build or refresh the stored knowledge graph for one organization.
 *   node scripts/kg-sync.mjs [--org <id>]     default: the demo org from research/datasets/out/demo_org_manifest.json
 * Only organizations allowed by KG_SYNC_ORGS are synced. Reads the ledger from
 * Supabase (read-only) and writes to the graph store (KG_STORE).
 */
import fs from 'node:fs';
import path from 'node:path';

const { default: dotenv } = await import(path.resolve('node_modules/dotenv/lib/main.js'));
dotenv.config({ quiet: true });
const { syncKnowledgeGraph, autoSyncAllowed } = await import('../src/modules/ai/graph/kgSync.service.js');

const i = process.argv.indexOf('--org');
let org = i > 0 ? process.argv[i + 1] : null;
if (!org) {
    const manifest = path.resolve('research/datasets/out/demo_org_manifest.json');
    if (!fs.existsSync(manifest)) { console.error('Pass --org <id> (no demo manifest found).'); process.exit(1); }
    org = JSON.parse(fs.readFileSync(manifest, 'utf8')).orgId;
}
if (!autoSyncAllowed(org)) { console.error(`Org ${org} is not in KG_SYNC_ORGS; not syncing.`); process.exit(1); }

const r = await syncKnowledgeGraph(org);
console.log(`store=${r.store} nodes=${r.nodeCount} edges=${r.edgeCount} ms=${r.ms}`);
console.log('change', JSON.stringify(r.change));
console.log('nodes by type', JSON.stringify(r.nodes));
console.log('edges by type', JSON.stringify(r.edges));
process.exit(0);
