#!/usr/bin/env node
/**
 * BackStreet Riverside: builds the Help tab's topics from docs/help/*.md.
 * The markdown files are the only place to edit help text. Run after changing them:
 *   node scripts/help/build-help-topics.cjs
 * It writes frontend/src/lib/help/topics.generated.json. `--check` only compares and
 * exits 1 when the JSON is out of date (used by tests/help-topics.test.ts).
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const DOCS = path.join(ROOT, 'docs', 'help');
const OUT = path.join(ROOT, 'frontend', 'src', 'lib', 'help', 'topics.generated.json');

// Office topics show only inside Office, except these pages that managers also use.
const OFFICE_FILE = '3-office.md';
const VISIBLE_OUTSIDE_OFFICE = new Set([47, 52, 53, 58]);
// Topics whose button or screen list is not the plain reading of "Take me there".
const OVERRIDES = {
  5: { href: '/cash?go=close', screens: ['/cash'] },
  52: { href: '/shift-report' },
  58: { screens: ['/office'] },
  70: { screens: ['/pos', '/settings'] },
};

// Who may do it: the topic shows its steps only to someone with one of these permissions.
// Everyone else sees the title with "ask a manager". Office topics need office.manage.
const NEEDS = {
  2: ['cash.shifts.open'], 4: ['cash.shifts.close'], 6: ['cash.shifts.close'],
  25: ['orders.discount.apply'], 27: ['orders.discount.apply'],
  29: ['orders.item.void'], 30: ['orders.item.void'], 31: ['refunds.initiate'],
  36: ['cash.movements.manage'], 37: ['cash.shifts.close', 'cash.movements.manage'], 38: ['cash.movements.manage'],
  39: ['staff.pay'], 47: ['payables.manage'], 52: ['reports.shift', 'office.manage'], 53: ['supplies.manage'],
  59: ['catalog.manage'], 60: ['catalog.manage'], 61: ['catalog.manage'], 62: ['catalog.manage'],
  63: ['settings.manage'], 64: ['settings.manage'], 65: ['tables.manage'], 66: ['tables.manage'],
  67: ['staff.operational.manage', 'staff.privileged.manage'], 68: ['authorization.manage'], 69: ['staff.operational.manage'],
  72: ['purchasing.order'], 75: ['purchasing.vendors.manage', 'supplies.manage'], 76: ['purchasing.vendors.manage', 'supplies.manage'],
  77: ['payables.manage', 'purchasing.receive'], 78: ['inventory.manage', 'supplies.manage'], 79: ['inventory.manage', 'supplies.manage'],
  80: ['reports.view'], 81: ['reports.view'], 86: ['reports.view'], 85: ['events.manage'], 89: ['events.pay'],
};

// Extra search words, so broken English and names find the right topic.
const EXTRA_WORDS = {
  1: 'pin login log in password code',
  4: 'close shift end of day count money cash up z report',
  5: 'short over missing money wrong cash not match difference',
  6: 'hand over handover next cashier change shift pass tickets',
  9: 'takeaway take away to go togo pickup',
  21: 'cash change pay money',
  22: 'qr aba acleda khqr bank scan transfer',
  23: 'split payment half cash half qr tip',
  24: 'split bill separate pay each',
  27: 'free comp staff meal owner gift complaint',
  28: 'change item swap mixer wrong drink',
  29: 'void delete remove item mistake twice',
  30: 'void cancel ticket bill whole',
  32: 'wrong payment qr cash card fix change payment customer paid cash',
  36: 'put money in pay in loan thida ashik davidas partner owner change float',
  37: 'pay out payout supplier market ice gas receipt expense',
  38: 'safe drop safe',
  39: 'salary wages advance pay staff ly thida',
  40: 'bank deposit envelope receipt',
  41: 'sales check yesterday proven qr missing',
  44: 'acleda telegram bank messages bank check upload',
  48: 'partner loan payout split profit thida ashik davidas reserve',
  52: 'labour labor staff cost morning evening overstaffed shift report',
  53: 'market price sheet wet market vendor riel photo',
  59: 'add menu item new dish drink product food price photo',
  60: 'change price edit item rename photo hide menu',
  61: 'addon add-on choice option mixer size extra required',
  63: 'happy hour special price event promotion discount time',
  65: 'add table new table seats capacity rename',
  66: 'move table floor plan layout map drag arrange',
  67: 'add staff new staff employee pin worker cashier waiter',
  68: 'permission allow deny access rights manager',
  69: 'schedule roster shift plan week',
  70: 'printer not printing paper receipt kot kitchen ticket',
  71: 'shopping list order ingredients need buy',
  73: 'delivery receive arrived supplier',
  74: 'market cash receipt bought',
  78: 'stock inventory low stock ingredient',
  79: 'recipe ingredients dish cost',
  80: 'daily report close day telegram z report',
  82: 'phone app install setup code join',
  86: 'best seller top seller most sold popular slow seller count items profit',
  85: 'event coordinator events app ipad phone schedule talent mong',
  54: 'event act band dj singer drag show bassac lane riverside calendar month book price invoice',
  87: 'poster photo advertising social facebook instagram tiktok telegram postiz post marketing',
  88: 'yoga tai chi class quiz week schedule event type',
  89: 'pay band dj act talent performer invoice fee paid drawer bank',
};

function hrefFor(takeMe) {
  if (!takeMe) return null;
  const t = takeMe.replace(/\s*\(.*?\)\s*/g, ' ').trim();
  const officeViews = [
    ['Sales check', 'day'], ['Cashiers', 'cashiers'], ['Add bank messages', 'bank'], ['Deposits', 'deposits'],
    ['Card payouts', 'card'], ['This month', 'bankrec'], ['Partners', 'partners'], ['Profit and loss', 'pl'],
    ['Promotions', 'promos'], ['By shift', 'shifts'], ['Talent pay', 'pay'], ['Posts to make', 'posts'], ['Posters', 'posters'], ['Week schedule', 'events'], ['Events', 'acts'], ['Staff access', 'access'], ['Computers', 'computers'],
  ];
  if (t.startsWith('Office')) {
    if (t.includes('Help questions')) return null;
    const hit = officeViews.find(([word]) => t.includes(word));
    return hit ? `/office?view=${hit[1]}` : '/office';
  }
  if (t.startsWith('Cash → Close shift')) return '/cash?go=close';
  const first = t.split(/\s*(?:→| or )\s*/)[0].trim();
  const pages = {
    Till: '/pos', Cash: '/cash', Orders: '/orders', Payables: '/payables', Vendors: '/vendors', Staff: '/staff',
    'Kitchen screen': '/kds', 'Staff pay app': '/payables-app?tab=staff', 'Deposit app on the phone': '/deposit',
    Menu: '/products', 'Add-on groups': '/addon-groups', Tables: '/tables', 'Staff schedule': '/schedule', Settings: '/settings',
    'Purchasing app': '/purchasing', 'Vendor Catalogues': '/vendor-catalogues', 'Purchase Orders': '/purchase-orders',
    Inventory: '/inventory', Reports: '/reports', Apps: '/home', 'Events app': '/events-app', 'Talent pay app': '/payables-app?tab=talent', 'Top sellers': '/top-sellers',
  };
  return pages[first] ?? null;
}

// Which screens list a topic under "This screen".
function screensFor(takeMe, office) {
  const href = hrefFor(takeMe);
  const out = new Set();
  if (href) out.add(href.split('?')[0]);
  if (office) out.add('/office');
  if (href === '/office?view=shifts') out.add('/shift-report');
  return [...out];
}

function parseFile(file) {
  const office = file === OFFICE_FILE;
  const lines = fs.readFileSync(path.join(DOCS, file), 'utf8').split(/\r?\n/);
  const topics = [];
  let section = '';
  let cur = null;
  for (const raw of lines) {
    const line = raw.trimEnd();
    const sec = line.match(/^## (.+)$/);
    if (sec) { section = sec[1].trim(); cur = null; continue; }
    const head = line.match(/^### (\d+)\. (.+)$/);
    if (head) {
      cur = { n: Number(head[1]), title: head[2].trim(), section, who: '', takeMe: null, check: false, body: [] };
      topics.push(cur);
      continue;
    }
    if (!cur || line === '---') continue;
    const who = line.match(/^Who: (.+)$/);
    if (who && cur.body.length === 0 && !cur.who) {
      const parts = who[1].split(' · ');
      cur.who = parts[0].trim();
      for (const p of parts.slice(1)) {
        if (p.startsWith('Take me there:')) cur.takeMe = p.replace('Take me there:', '').replace(/\*\[check on demo\]\*/, '').trim();
        if (p.includes('[check on demo]')) cur.check = true;
      }
      continue;
    }
    if (/^\*\[check on demo\]\*$/.test(line.trim())) { cur.check = true; continue; }
    cur.body.push(line);
  }
  return topics.map((t) => {
    while (t.body.length && !t.body[t.body.length - 1].trim()) t.body.pop();
    while (t.body.length && !t.body[0].trim()) t.body.shift();
    const area = office && !VISIBLE_OUTSIDE_OFFICE.has(t.n) ? 'office' : 'staff';
    const o = OVERRIDES[t.n] || {};
    return {
      ...{
      id: `t${t.n}`, n: t.n, title: t.title, section: t.section, who: t.who, takeMe: t.takeMe,
      href: hrefFor(t.takeMe), screens: screensFor(t.takeMe, office), area, check: t.check,
      needs: NEEDS[t.n] || (area === 'office' ? ['office.manage'] : []),
      words: EXTRA_WORDS[t.n] || '', body: t.body.join('\n'),
      },
      ...o,
    };
  });
}

function build() {
  const files = fs.readdirSync(DOCS).filter((f) => f.endsWith('.md')).sort();
  const topics = files.flatMap(parseFile).sort((a, b) => a.n - b.n);
  return JSON.stringify({ version: 1, topics }, null, 1) + '\n';
}

if (require.main === module) {
  const json = build();
  if (process.argv.includes('--check')) {
    const now = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (now !== json) { console.error('Help topics are out of date. Run: node scripts/help/build-help-topics.cjs'); process.exit(1); }
    console.log('Help topics up to date.');
  } else {
    fs.writeFileSync(OUT, json);
    console.log(`Wrote ${JSON.parse(json).topics.length} topics to ${path.relative(ROOT, OUT)}`);
  }
}

module.exports = { build, hrefFor, OUT, NEEDS };
