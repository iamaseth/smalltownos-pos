/**
 * BackStreet: a new computer asking for the owner login sends Approve / Refuse to the owner's private
 * Telegram chat only (never a group, never a manager); the buttons decide only a waiting computer.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-owner-telegram-'));
Module._load = function (request: string) {
  if (request === 'electron') {
    return {
      app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' },
      safeStorage: { isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s, 'utf8'), decryptString: (b: Buffer) => b.toString('utf8') },
    };
  }
  return originalLoad.apply(this, arguments as any);
};
process.env.JWT_SECRET = require('crypto').randomBytes(24).toString('hex');

const http = require('http');
const { initDatabase, getDatabase } = require('../main/db');

let passed = 0; let failed = 0;
function assert(ok: boolean, msg: string) { if (ok) { passed++; console.log(`  ✓ ${msg}`); } else { failed++; console.error(`  ✗ ${msg}`); } }

const calls: { method: string; body: any }[] = [];
function fakeTelegram(): Promise<any> {
  return new Promise((resolve) => {
    const server = http.createServer((req: any, res: any) => {
      let raw = '';
      req.on('data', (c: any) => { raw += c; });
      req.on('end', () => {
        const method = String(req.url || '').split('/').pop();
        let body: any = {};
        try { body = JSON.parse(raw); } catch { body = {}; }
        calls.push({ method, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: method === 'getMe' ? { username: 'TestBot' } : { message_id: calls.length } }));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function main() {
  initDatabase();
  const db = getDatabase();
  const server = await fakeTelegram();
  process.env.TELEGRAM_API_BASE = `http://127.0.0.1:${server.address().port}`;
  process.env.TELEGRAM_BOT_TOKEN = 'test-token';
  const telegram = require('../main/services/telegram');
  telegram.setTelegramTestMode(true);
  const devices = require('../main/services/owner-devices');
  const set = db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  set.run('telegram_enabled', 'true'); set.run('timezone', 'Asia/Phnom_Penh'); set.run('country', 'KH'); set.run('currency', 'USD');
  for (const [id, role] of [['u-owner', 'owner'], ['u-manager', 'manager']]) {
    db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, 1, datetime('now'), datetime('now'))`).run(id, role, `${role}@tg.test`, role);
  }
  const addChat = (chat: string, approver: string | null) => db.prepare(`INSERT INTO telegram_recipients (chat_id, display_name, reports, is_active, approver_user_id, created_at, updated_at) VALUES (?, ?, '[]', 1, ?, datetime('now'), datetime('now'))`).run(chat, chat, approver);
  addChat('111', 'u-owner');          // owner's private chat
  addChat('-100222', 'u-owner');      // a group, wrongly marked as the owner's
  addChat('333', 'u-manager');        // a manager
  addChat('444', null);               // the accountant (reports only)

  console.log('\nThe message');
  const laptop = devices.hello(undefined, 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120').token;
  devices.turnOn(laptop, 'Laptop');
  calls.length = 0;
  const pc = devices.hello(undefined, 'Mozilla/5.0 (Windows NT 10.0) Chrome/120');
  await new Promise((r) => setTimeout(r, 300));
  const sends = calls.filter((c) => c.method === 'sendMessage');
  assert(sends.length === 1 && sends[0].body.chat_id === '111', `only the owner's private chat gets it (got ${sends.map((s) => s.body.chat_id).join(',')})`);
  assert(/Chrome on Windows/.test(sends[0].body.text) && !sends[0].body.text.includes(pc.token), 'it says which computer, and never the token');
  const buttons = sends[0].body.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data);
  const id = Number(/^od:(\d+):y$/.exec(buttons[0])![1]);

  console.log('\nThe buttons');
  const tap = (chat: string, data: string) => telegram.handleUpdate({ update_id: 1, callback_query: { id: 'q', data, message: { message_id: 5, chat: { id: chat } } } });
  assert(await tap('-100222', `od:${id}:y`) === 'rejected', 'a tap in a group does nothing');
  assert(await tap('333', `od:${id}:y`) === 'rejected', 'a manager cannot approve');
  assert(devices.deviceState(pc.token) === 'pending', 'the computer is still waiting');
  assert(await tap('111', `od:${id}:y`) === 'linked', 'the owner taps Approve');
  assert(devices.deviceState(pc.token) === 'approved', 'the computer is approved');
  assert(await tap('111', `od:${id}:n`) === 'rejected', 'an old message cannot change it afterwards');
  assert(await tap('111', `od:${laptop ? 999 : 0}:y`) === 'rejected', 'an unknown computer is ignored');

  const other = devices.hello(undefined, 'Mozilla/5.0 (Android 14) Chrome/120');
  await new Promise((r) => setTimeout(r, 300));
  const otherId = Number(/od:(\d+):n/.exec(JSON.stringify(calls.filter((c) => c.method === 'sendMessage').pop()!.body))![1]);
  assert(await tap('111', `od:${otherId}:n`) === 'linked' && devices.deviceState(other.token) === 'refused', 'Refuse refuses it');

  console.log('\nOff means silent');
  devices.turnOff();
  calls.length = 0;
  devices.hello(undefined, 'Mozilla/5.0 (Mac OS X) Safari/605');
  await new Promise((r) => setTimeout(r, 300));
  assert(calls.filter((c) => c.method === 'sendMessage').length === 0, 'with approval off, nothing is sent');

  server.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
