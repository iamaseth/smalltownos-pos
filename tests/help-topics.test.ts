/**
 * BackStreet Riverside: the Help tab's topics stay true to the till.
 * - topics.generated.json matches docs/help/*.md (someone edited the markdown and forgot to rebuild → fail)
 * - every **bold** word in a topic is a real button or label somewhere in the till's screens
 *   (a button renamed or removed → this fails and names the topic to fix)
 * - every "Take me there" opens a page that exists; Office links open a real Office page
 * - Office topics are only for Office; no secrets, PINs or staff money in the help
 * Run: node tests/run-electron-node-test.cjs tests/help-topics.test.ts
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as assert from 'node:assert';

const ROOT = path.join(__dirname, '..');
const { build, OUT } = require(path.join(ROOT, 'scripts', 'help', 'build-help-topics.cjs'));

type Topic = { n: number; title: string; who: string; takeMe: string | null; href: string | null; screens: string[]; area: string; body: string };

let failed = 0;
function test(name: string, fn: () => void) {
  try { fn(); console.log(`  ✓ ${name}`); } catch (e) { failed++; console.error(`  ✗ ${name}\n    ${(e as Error).message}`); }
}

const json = fs.readFileSync(OUT, 'utf8');
const topics: Topic[] = JSON.parse(json).topics;

function walk(dir: string, out: string[] = []): string[] {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (fs.statSync(p).isDirectory()) { if (f !== 'node_modules' && f !== 'help') walk(p, out); }
    else if (/\.(tsx?|json)$/.test(f)) out.push(p);
  }
  return out;
}
const FRONT = path.join(ROOT, 'frontend', 'src');
// Only what can show on a screen: comments are removed, so a button mentioned in a code comment doesn't count.
const stripComments = (src: string) => src
  .replace(/\{\/\*[\s\S]*?\*\/\}/g, ' ')          // {/* JSX comments */}
  .replace(/^\s*\/\*[\s\S]*?\*\//gm, ' ')           // /* or /** block comments that start a line
  .replace(/^\s*\/\/.*$/gm, ' ')                       // whole-line // comments
  .replace(/\s\/\/ [^'"`\n]*$/gm, ' ');               // trailing // comments
const screenText = walk(FRONT).map((f) => stripComments(fs.readFileSync(f, 'utf8'))).join('\n').replace(/&apos;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');

console.log('help topics');

test('topics.generated.json is up to date with docs/help', () => {
  assert.strictEqual(json, build(), 'Run: node scripts/help/build-help-topics.cjs');
});

test('topics are numbered once each, with a title, who and steps', () => {
  const seen = new Set<number>();
  for (const t of topics) {
    assert.ok(!seen.has(t.n), `topic ${t.n} appears twice`); seen.add(t.n);
    assert.ok(t.title && t.who && t.body.trim(), `topic ${t.n} is missing its title, who or steps`);
  }
  assert.ok(topics.length >= 80, `only ${topics.length} topics`);
});

test('every bold button or label exists on a till screen', () => {
  const missing: string[] = [];
  for (const t of topics) {
    for (const m of t.body.matchAll(/\*\*([^*]+)\*\*/g)) {
      const label = m[1].trim();
      if (!screenText.includes(label)) missing.push(`topic ${t.n} "${t.title}": **${label}**`);
    }
  }
  assert.deepStrictEqual(missing, [], `Help names buttons the till no longer has. Fix docs/help, then rebuild:\n    ${missing.join('\n    ')}`);
});

test('every "Take me there" opens a page that exists', () => {
  const pageExists = (route: string) => {
    const app = path.join(FRONT, 'app');
    return [path.join(app, route, 'page.tsx'), path.join(app, '(dashboard)', route, 'page.tsx')].some((p) => fs.existsSync(p));
  };
  for (const t of topics) {
    if (!t.href) { assert.ok(!t.takeMe || t.n === 5, `topic ${t.n} has "Take me there: ${t.takeMe}" but no page`); continue; }
    const route = t.href.split('?')[0];
    assert.ok(pageExists(route), `topic ${t.n}: page ${route} does not exist`);
  }
});

test('Office links open a real Office page', () => {
  const office = fs.readFileSync(path.join(FRONT, 'app', 'office', 'page.tsx'), 'utf8');
  const pageOf = office.match(/const PAGE_OF: Record<View, OfficePageKey> = \{([^}]+)\}/);
  assert.ok(pageOf, 'Office PAGE_OF not found');
  const views = new Set([...pageOf![1].matchAll(/(\w+):/g)].map((m) => m[1]));
  assert.ok(office.includes("get('view')"), 'Office does not read ?view= any more');
  for (const t of topics) {
    const v = t.href?.match(/^\/office\?view=(\w+)$/)?.[1];
    if (v) assert.ok(views.has(v), `topic ${t.n}: Office has no page "${v}"`);
  }
});

test('Office topics show only in Office; staff topics show on their screen', () => {
  for (const t of topics) {
    if (t.area === 'office') assert.ok(t.screens.every((s) => s === '/office' || s === '/staff'), `topic ${t.n} is Office-only but listed on ${t.screens}`);
    assert.ok(t.screens.length > 0, `topic ${t.n} is on no screen`);
  }
  const till = topics.filter((t) => t.screens.includes('/pos')).map((t) => t.n);
  assert.ok(till.includes(7) && till.includes(21), 'till topics missing from the till');
});

test('every page in the till menu and every phone app has help', () => {
  const sidebar = fs.readFileSync(path.join(FRONT, 'components', 'layout', 'Sidebar.tsx'), 'utf8');
  const pages = new Set([...sidebar.matchAll(/href: '(\/[a-z0-9-]+)'/g)].map((m) => m[1]));
  for (const p of ['/cash', '/kds', '/office', '/purchasing', '/payables-app', '/deposit', '/home', '/addon-groups', '/events-app']) pages.add(p);
  // Not covered on purpose, with the reason.
  const NOT_YET: Record<string, string> = {
    '/customers': 'customer list: ask the owner how it is used before writing help',
    '/whatsapp': 'WhatsApp is not used at BackStreet Riverside',
  };
  const helped = new Set(topics.flatMap((t) => t.screens));
  const missing = [...pages].filter((p) => !helped.has(p) && !NOT_YET[p]);
  assert.deepStrictEqual(missing, [], `These pages have no help topic yet: ${missing.join(', ')}. Add one in docs/help, or say why in NOT_YET.`);
});

test('"who may do it" uses real permissions', () => {
  const perms = new Set([...fs.readFileSync(path.join(ROOT, 'shared', 'permissions.ts'), 'utf8').matchAll(/'([a-z_]+(?:\.[a-z_]+)+)'/g)].map((m) => m[1]));
  for (const t of topics as (Topic & { needs: string[] })[]) {
    for (const p of t.needs) assert.ok(perms.has(p), `topic ${t.n} needs "${p}", which is not a till permission`);
    if (t.area === 'office') assert.deepStrictEqual(t.needs, ['office.manage'], `Office topic ${t.n} must need office.manage`);
  }
});

test('no secrets, PINs, staff money or ID numbers in the help', () => {
  for (const t of topics) {
    const text = `${t.title}\n${t.body}`;
    assert.ok(!/\b(api[_ ]?key|token|password is|pin is)\b/i.test(text), `topic ${t.n} mentions a secret`);
    assert.ok(!/\bPIN\b[^\n]{0,12}\b\d{4}\b|\b\d{4}\b[^\n]{0,12}\bPIN\b/i.test(text), `topic ${t.n} may show a PIN`);
    assert.ok(!/\b(passport|national id) (no|number)\b/i.test(text), `topic ${t.n} mentions ID numbers`);
    assert.ok(!/\b(Alex|Mose|Neang)\b/.test(text), `topic ${t.n} names a staff member`);
  }
});

if (failed) { console.error(`\n${failed} help topic check(s) failed`); process.exit(1); }
console.log('\nall help topic checks passed');
