// Namens-Frage bei der ersten Anmeldung (Mock-Discord auf :8801, Setup wie test/anon.mjs, aber zweiphasig):
//   Phase 1: Worker mit ANON_DEFAULT=0 (alter Stand: Namen werden wie früher gespeichert), `node test/name-choice.mjs 1`
//   Phase 2: Worker ohne ANON_DEFAULT neu starten, Datenbank behalten (.wrangler/state), `node test/name-choice.mjs 2`
// Prüft: Wer nicht geantwortet hat, erscheint anonym (Bestandsdaten per Zeitplan umgeschrieben), Web-Antwort, Bot-Frage + Knöpfe.
import http from 'node:http';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const W = 'http://localhost:8799/api', PHASE = process.argv[2], STATE = '/tmp/name-choice-state.json';
const USERS = { 555: { username: 'eva_x', global_name: 'Eva', nick: 'Eva vom Server', roles: ['777'] }, 556: { username: 'fritz', global_name: 'Fritz', nick: null, roles: ['777'] }, 557: { username: 'gast', global_name: 'Gustav Gast', nick: null, roles: [] }, 558: { username: 'hans', global_name: 'Hans Huber', nick: null, roles: ['777'] }, 559: { username: 'ida', global_name: 'Ida Ilse', nick: null, roles: ['777'] } };
const calls = [], hooks = []; let cur = '555', n = 0;
http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    const u = new URL(req.url, 'http://x'), out = (d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (u.pathname === '/set') { cur = u.searchParams.get('as'); return out({}); }
    if (u.pathname === '/authorize') { res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=c${cur}&state=${u.searchParams.get('state')}` }); return res.end(); }
    if (u.pathname === '/oauth2/token') return out({ access_token: 'at' + new URLSearchParams(b).get('code').slice(1) });
    if (u.pathname === '/users/@me') { const id = req.headers.authorization.replace('Bearer at', ''); return out({ id, username: USERS[id].username, global_name: USERS[id].global_name }); }
    if (u.pathname.startsWith('/webhooks/')) { hooks.push({ p: u.pathname, b: JSON.parse(b) }); return out({ id: 'f' + (++n) }); }
    let m;
    if ((m = u.pathname.match(/^\/guilds\/g1\/members\/(\d+)$/))) { const x = USERS[m[1]]; return x ? out({ user: { id: m[1], username: x.username, global_name: x.global_name }, nick: x.nick, roles: x.roles }) : out({}, 404); }
    if (u.pathname === '/guilds/g1/roles') return out([{ id: 'g1', permissions: '1024' }, { id: '777', permissions: '0' }]);
    if (u.pathname === '/channels/CH1') return out({ id: 'CH1', permission_overwrites: [] });
    if (u.pathname === '/users/@me/channels') return out({ id: 'DM' + JSON.parse(b).recipient_id });
    if (u.pathname.startsWith('/channels/')) {
      if (req.method === 'GET') return out([]);
      const j = b ? JSON.parse(b) : null; calls.push({ m: req.method, p: u.pathname, b: j });
      if (req.method === 'POST' && (m = u.pathname.match(/^\/channels\/(\w+)\/messages\/(\w+)\/threads$/))) return out({ id: 'T' + m[2] });
      if (req.method === 'POST') return out({ id: 'msg' + (++n) });
      if (req.method === 'PUT' || req.method === 'DELETE') { res.writeHead(204); return res.end(); }
      if (req.method === 'PATCH') return out({ id: 'x' });
    }
    out({}, 404);
  });
}).listen(8801);

const hex = (k) => Array.from(crypto.getRandomValues(new Uint8Array(k)), (x) => x.toString(16).padStart(2, '0')).join('');
async function login(id) {
  await fetch('http://localhost:8801/set?as=' + id); const nn = hex(16);
  let r = await fetch(W + '/auth/discord?n=' + nn, { redirect: 'manual' }); const cookie = r.headers.get('set-cookie').split(';')[0];
  r = await fetch(r.headers.get('location'), { redirect: 'manual' }); await fetch(r.headers.get('location'), { headers: { cookie } });
  return (await (await fetch(W + '/auth/poll?n=' + nn)).json()).token;
}
const call = (m, p, tok, b, h = {}) => fetch(W + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { 'x-session': tok } : {}), ...h }, body: b ? JSON.stringify(b) : undefined });
const { priv } = JSON.parse(fs.readFileSync(process.env.DK_FILE, 'utf8'));
const key = await crypto.subtle.importKey('pkcs8', Buffer.from(priv, 'base64'), 'Ed25519', false, ['sign']);
async function interact(obj) {
  const body = JSON.stringify({ guild_id: 'g1', channel_id: 'CH1', token: 'itok' + hex(4), ...obj }), ts = String(Date.now());
  const sig = Buffer.from(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(ts + body))).toString('hex');
  return (await fetch(W + '/discord/interactions', { method: 'POST', headers: { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts }, body })).json();
}
const as = (id) => ({ member: { user: { id, username: USERS[id].username, global_name: USERS[id].global_name }, nick: USERS[id].nick, roles: USERS[id].roles } });
const wait = (ms = 600) => new Promise((r) => setTimeout(r, ms));
const berlinIso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(d);
const tue = (() => { const d = new Date(Date.now() + 864e5); while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1); return berlinIso(d); })();
const A = { 'x-admin-token': 'test-admin-pw' };
const parties = async () => (await call('GET', '/parties')).json();
const plays = async () => (await call('GET', '/plays')).json();
const my = async (tok) => (await call('GET', '/my', tok)).json();
const pub = async () => JSON.stringify(await parties()) + JSON.stringify(await plays());

if (PHASE === '1') {
  // Alter Stand: Eva (Web) legt eine Runde an, Hans (nur Discord) macht mit, Fritz trägt eine Partie ein.
  await call('PUT', '/admin/booking', null, { memberRole: '777', weekdays: [2], monthly: [{ nth: 1, wd: 6 }] }, A);
  const eva = await login('555'), fritz = await login('556');
  let r = await call('POST', '/parties', eva, { game: 'Azul', date: tue, time: '18:00', seats: 4, note: 'Eva vom Server erklärt.' }); const p = (await r.json()).id; await wait(800);
  await interact({ type: 3, ...as('558'), data: { custom_id: `join:${p}` } }); await wait(800);
  r = await call('POST', '/plays', fritz, { game: 'Azul', date: tue, players: 2, winner: 'Fritz', names: 'Fritz, Eva vom Server' }); assert.equal(r.status, 200);
  const s = await pub(); for (const x of ['Eva vom Server', 'Hans Huber', 'Fritz']) assert.ok(s.includes(x), 'phase 1 shows ' + x);
  assert.equal(hooks.length, 0, 'no name question with ANON_DEFAULT=0');
  fs.writeFileSync(STATE, JSON.stringify({ eva, fritz, p }));
  console.log('phase 1 ok'); process.exit(0);
}

const { eva, fritz, p } = JSON.parse(fs.readFileSync(STATE, 'utf8'));
// Zeitplan (20 Minuten): alle ohne Antwort erscheinen anonym, auch Hans, der nur über Discord dabei war.
await fetch('http://localhost:8799/__scheduled?cron=*/20+*+*+*+*'); await wait(2500);
let s = await pub();
for (const x of ['Eva vom Server', 'Hans Huber', 'Fritz', '555', '558']) assert.ok(!s.includes(x), 'still public after sweep: ' + x + ' in ' + s);
// Eva: echter Name nur für sie selbst, Frage noch offen.
let m = await my(eva); assert.equal(m.name, 'Eva vom Server'); assert.equal(m.anon, true); assert.equal(m.nameSet, false); assert.ok(m.alias);
const P = (await parties()).find((x) => x.id === p); assert.equal(P.host, m.alias); assert.match(P.note, new RegExp(m.alias));
// Eva antwortet „Discord-Namen zeigen“: alles wieder mit Namen.
let r = await call('POST', '/my/anon', eva, { on: false }); assert.equal(r.status, 200); assert.equal((await r.json()).nameSet, true);
m = await my(eva); assert.equal(m.nameSet, true); assert.equal(m.anon, false);
assert.equal((await parties()).find((x) => x.id === p).host, 'Eva vom Server');
assert.ok((await plays())[0].names.includes('Eva vom Server'));
// Fritz antwortet „Anonym“: bleibt anonym, Frage erledigt.
r = await call('POST', '/my/anon', fritz, { on: true }); assert.equal(r.status, 200);
m = await my(fritz); assert.equal(m.nameSet, true); assert.equal(m.anon, true); assert.ok(!(await pub()).includes('Fritz'));

// Neue Web-Anmeldung (Gustav): sofort anonym, Frage offen.
const gus = await login('557'); m = await my(gus); assert.equal(m.anon, true); assert.equal(m.nameSet, false); assert.equal(m.name, 'Gustav Gast');
r = await call('POST', '/parties/' + p + '/join', gus, { key: 'guskey123', name: 'Gustav Gast' }); assert.equal(r.status, 200);
assert.ok(!(await pub()).includes('Gustav'), 'new web user anonymous');

// Neue Discord-Person (Ida) per Knopf: erscheint anonym, bekommt die Frage (einmal am Tag), Knopf „Namen zeigen“.
r = await call('POST', '/parties', eva, { game: 'Root', date: tue, time: '20:00', seats: 5 }); const p2 = (await r.json()).id; await wait(800);
hooks.length = 0;
await interact({ type: 3, ...as('559'), data: { custom_id: `join:${p2}` } }); await wait(2500);
const R = (await parties()).find((x) => x.id === p2); assert.ok(!JSON.stringify(R).includes('Ida'), 'ida anonymous: ' + JSON.stringify(R));
assert.equal(hooks.length, 1, 'name question sent'); const q = hooks[0].b;
assert.equal(q.flags, 64); assert.match(q.content, /Wie sollen andere dich sehen/);
assert.deepEqual(q.components[0].components.map((c) => c.custom_id), ['nmc:show', 'nmc:anon']);
await interact({ type: 3, ...as('559'), data: { custom_id: `leave:${p2}` } }); await wait(1800);
assert.equal(hooks.length, 1, 'asked only once a day');
await interact({ type: 3, ...as('559'), data: { custom_id: `join:${p2}` } }); await wait(800);
const x = await interact({ type: 3, ...as('559'), data: { custom_id: 'nmc:show' } });
assert.equal(x.type, 7); assert.match(x.data.content, /Ida Ilse/);
assert.ok(JSON.stringify((await parties()).find((y) => y.id === p2)).includes('Ida Ilse'), 'ida shown after answer');
// Discord-Post der Runde wurde mit dem Namen erneuert.
await wait(1000);
const posts = calls.filter((c) => c.m === 'PATCH' && JSON.stringify(c.b || {}).includes('Root'));
assert.ok(posts.length && JSON.stringify(posts[posts.length - 1].b).includes('Ida Ilse'), 'discord post updated');
// Danach keine Frage mehr.
hooks.length = 0; await interact({ type: 3, ...as('559'), data: { custom_id: `leave:${p2}` } }); await wait(1800); assert.equal(hooks.length, 0);
console.log('name choice ok'); process.exit(0);
