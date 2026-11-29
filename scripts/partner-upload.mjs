// Render the private partner plan (Markdown, kept outside this repo) and upload the
// HTML to the PARTNER KV namespace. Nothing is written into the repo or ./public.
//
//   node scripts/partner-upload.mjs [--preview] [path/to/plan.md]
//
// Default source: ~/private/partner-plan-cory.md. --preview targets the preview namespace.

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { marked } from 'marked';

const NAMESPACES = {
  production: '292d07c2303e4b56b11bf20cdd998f5a',
  preview: 'df46be4a9b9e471693ac5e7cc4ce55df',
};
const PLAN_KEY = 'plan:html';

const args = process.argv.slice(2);
const target = args.includes('--preview') ? 'preview' : 'production';
const source = args.find(a => !a.startsWith('--')) ?? join(homedir(), 'private', 'partner-plan-cory.md');

function render(markdown) {
  const html = marked.parse(markdown, { gfm: true });
  return html.replace(/<table>/g, '<div class="table-scroll"><table>').replace(/<\/table>/g, '</table></div>');
}

const html = render(readFileSync(source, 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'partner-'));
const file = join(dir, 'plan.html');
try {
  writeFileSync(file, html, { mode: 0o600 });
  execFileSync('npx', ['wrangler', 'kv', 'key', 'put', PLAN_KEY, '--path', file,
    '--namespace-id', NAMESPACES[target], '--remote'], { stdio: ['ignore', 'ignore', 'inherit'] });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`Uploaded ${html.length} bytes of HTML to ${target} KV (${PLAN_KEY}).`);
