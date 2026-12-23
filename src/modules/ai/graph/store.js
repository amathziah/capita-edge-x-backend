/**
 * Which store holds the knowledge graph. KG_STORE=neo4j (AuraDB, needs NEO4J_*)
 * or postgres (needs the 20261224_knowledge_graph migration). Default: neo4j
 * when NEO4J_URI is set, otherwise postgres.
 */
let cached = null;

export async function getGraphStore(env = process.env) {
    if (cached) return cached;
    const kind = String(env.KG_STORE || (env.NEO4J_URI ? 'neo4j' : 'postgres')).toLowerCase();
    if (kind === 'neo4j') {
        const { createNeo4jStore } = await import('./stores/neo4jStore.js');
        cached = createNeo4jStore();
    } else {
        const [{ createPostgresStore }, { supabase }] = await Promise.all([import('./stores/postgresStore.js'), import('../../../core/database/supabase.js')]);
        cached = createPostgresStore(supabase);
    }
    return cached;
}
