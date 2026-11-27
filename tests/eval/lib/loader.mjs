// Node module-resolution hook: every import of the real Supabase client is
// redirected to the in-memory fake, so the eval can never touch a real database.
const FAKE_URL = new URL('./fakeSupabase.mjs', import.meta.url).href;

export async function resolve(specifier, context, nextResolve) {
    const result = await nextResolve(specifier, context);
    if (result.url.endsWith('/src/core/database/supabase.js')) {
        return { ...result, url: FAKE_URL, shortCircuit: true };
    }
    return result;
}
