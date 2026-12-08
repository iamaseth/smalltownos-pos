const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert').strict;

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: false, getPath: () => os.tmpdir() } };
  }
  return originalLoad.apply(this, arguments as any);
};

const { resolveStaticPage, demoAppIconPath } = require('../main/server');
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-static-routes-'));
fs.writeFileSync(path.join(fixture, 'index.html'), 'root');
fs.mkdirSync(path.join(fixture, 'whatsapp'));
fs.writeFileSync(path.join(fixture, 'whatsapp', 'index.html'), 'whatsapp');

assert.equal(resolveStaticPage(fixture, '/whatsapp'), path.join(fixture, 'whatsapp', 'index.html'));
assert.equal(resolveStaticPage(fixture, '/whatsapp/'), path.join(fixture, 'whatsapp', 'index.html'));
assert.equal(resolveStaticPage(fixture, '/unknown'), path.join(fixture, 'index.html'));
assert.equal(resolveStaticPage(fixture, '/../outside'), path.join(fixture, 'index.html'));

// BackStreet: the demo swaps each app icon for its yellow twin; nothing else is touched.
assert.equal(demoAppIconPath('/apps/deposit-192.png'), '/apps/demo/deposit-192.png');
assert.equal(demoAppIconPath('/apps/pos-512.png'), '/apps/demo/pos-512.png');
assert.equal(demoAppIconPath('/apps/demo/pos-512.png'), null);
assert.equal(demoAppIconPath('/apps/../db.png'), null);
assert.equal(demoAppIconPath('/icon-192.png'), null);
assert.equal(demoAppIconPath('/apps/pos-512.png/x'), null);
const publicApps = path.join(__dirname, '..', 'frontend', 'public', 'apps');
for (const file of fs.readdirSync(publicApps).filter((f: string) => f.endsWith('.png'))) {
  assert.ok(fs.existsSync(path.join(publicApps, 'demo', file)), `yellow demo icon missing for ${file}`);
}
for (const manifest of ['manifest.json', 'office.webmanifest', 'purchasing.webmanifest', 'deposit.webmanifest', 'kitchen.webmanifest', 'phone.webmanifest']) {
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'frontend', 'public', manifest), 'utf8'));
  for (const icon of m.icons) {
    assert.ok(demoAppIconPath(icon.src), `${manifest}: ${icon.src} is not an app icon the demo can swap`);
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'frontend', 'public', icon.src)), `${manifest}: ${icon.src} missing`);
  }
}

fs.rmSync(fixture, { recursive: true, force: true });
console.log('✅ Static route resolution tests passed');
