/**
 * Run the eval once per ablation config, then build the Python report.
 *
 *   npm run eval:ablations                         all configs, 3 repeats, judge off
 *   npm run eval:ablations -- --configs full,no_critic --repeat 5 --judge
 *
 * Concurrency defaults to 1: the agent's in-process limit is 60 model calls per
 * minute, and a drained bucket would show up as errors, not agent behaviour.
 *
 * Each config costs roughly 250k Gemini tokens per repeat (≈ 37 cases).
 * The judge is off by default here: ablation metrics are the deterministic
 * checks, and the judge would add its own model noise to every config.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONFIGS } from './configs.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const argv = process.argv.slice(2);
const option = (name, fallback) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};
const configs = option('configs', Object.keys(CONFIGS).join(',')).split(',').map((s) => s.trim());
const repeat = option('repeat', '3');
const judge = argv.includes('--judge');
const extra = ['--repeat', repeat, ...(judge ? [] : ['--no-judge'])];
const concurrency = option('concurrency', '1');
extra.push('--concurrency', concurrency);
const category = option('category', null);
if (category) extra.push('--category', category);

const unknown = configs.filter((c) => !CONFIGS[c]);
if (unknown.length) {
    console.error(`Unknown config(s): ${unknown.join(', ')}. Known: ${Object.keys(CONFIGS).join(', ')}`);
    process.exit(2);
}

const produced = [];
for (const config of configs) {
    console.log(`\n═══ ${config} ═══`);
    const before = new Set(fs.existsSync(path.join(HERE, 'results')) ? fs.readdirSync(path.join(HERE, 'results')) : []);
    const res = spawnSync(process.execPath, ['--import', './tests/eval/lib/register.mjs', 'tests/eval/run.mjs', '--config', config, ...extra],
        { cwd: ROOT, stdio: 'inherit' });
    if (res.status === 2) process.exit(2); // setup error (missing key etc.) — stop early
    const after = fs.readdirSync(path.join(HERE, 'results')).filter((f) => f.startsWith('run-') && !before.has(f));
    produced.push(...after.map((f) => path.join(HERE, 'results', f)));
}

const python = path.join(ROOT, 'research/analysis/.venv/bin/python');
if (!fs.existsSync(python)) {
    console.log(`\nRuns written:\n${produced.join('\n')}\nSet up research/analysis (see its README) to build the report.`);
    process.exit(0);
}
spawnSync(python, ['-m', 'capita_eval', ...produced], { cwd: path.join(ROOT, 'research/analysis'), stdio: 'inherit' });
