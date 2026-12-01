// Anonym erscheinen (Mock-Discord auf :8801, Setup wie test/wanted.mjs: .dev.vars, DK_FILE, test/reset.sh).
import http from 'node:http';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const W = 'http://localhost:8799/api';
const USERS = { 555: { username: 'eva_x', global_name: 'Eva', nick: 'Eva vom Server', roles: ['777'] }, 556: { username: 'fritz', global_name: 'Fritz', nick: null, roles: ['777'] }, 557: { username: 'gast', global_name: 'Gast', nick: null, roles: [] }, 558: { username: 'hans', global_name: 'Hans', nick: null, roles: ['777'] }, 559: { username: 'ida', global_name: 'Ida', nick: null, roles: ['777'] } };
const msgs = [], calls = [], history = []; let cur = '555', n = 0;
http.createServer((req, res) => {
  let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
    const u = new URL(req.url, 'http://x'), out = (d, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(d)); };
    if (u.pathname === '/set') { cur = u.searchParams.get('as'); return out({}); }
    if (u.pathname === '/authorize') { res.writeHead(302, { location: `${u.searchParams.get('redirect_uri')}?code=c${cur}&state=${u.searchParams.get('state')}` }); return res.end(); }
    if (u.pathname === '/oauth2/token') return out({ access_token: 'at' + new URLSearchParams(b).get('code').slice(1) });
    if (u.pathname === '/users/@me') { const id = req.headers.authorization.replace('Bearer at', ''); return out({ id, username: USERS[id].username, global_name: USERS[id].global_name }); }
    let m;
    if ((m = u.pathname.match(/^\/guilds\/g1\/members\/(\d+)$/))) { const x = USERS[m[1]]; return x ? out({ user: { id: m[1], username: x.username, global_name: x.global_name }, nick: x.nick, roles: x.roles }) : out({}, 404); }
    if (u.pathname === '/guilds/g1/roles') return out([{ id: 'g1', permissions: '1024' }, { id: '777', permissions: '0' }]);
    if (u.pathname === '/channels/CH1') return out({ id: 'CH1', permission_overwrites: [] });
    if (u.pathname === '/users/@me/channels') { calls.push({ m: req.method, p: u.pathname, b: JSON.parse(b) }); return out({ id: 'DM' + JSON.parse(b).recipient_id }); }
    if (u.pathname.startsWith('/channels/')) {
      if (req.method === 'GET' && u.pathname === '/channels/CH1/messages') return out(history);
      const j = b ? JSON.parse(b) : null; calls.push({ m: req.method, p: u.pathname, b: j });
      if (req.method === 'POST' && (m = u.pathname.match(/^\/channels\/(\w+)\/messages\/(\w+)\/threads$/))) return out({ id: 'T' + m[2] });
      if (req.method === 'POST' && (m = u.pathname.match(/^\/channels\/(\w+)\/messages$/))) { const id = 'msg' + (++n); msgs.push({ id, ch: m[1], ...j }); return out({ id }); }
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
  const body = JSON.stringify({ guild_id: 'g1', channel_id: 'CH1', ...obj }), ts = String(Date.now());
  const sig = Buffer.from(await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(ts + body))).toString('hex');
  return (await fetch(W + '/discord/interactions', { method: 'POST', headers: { 'x-signature-ed25519': sig, 'x-signature-timestamp': ts }, body })).json();
}
const as = (id) => ({ member: { user: { id, username: USERS[id].username, global_name: USERS[id].global_name }, nick: USERS[id].nick, roles: USERS[id].roles } });
const wait = (ms = 600) => new Promise((r) => setTimeout(r, ms));
const berlinIso = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(d);
const tue = (() => { const d = new Date(Date.now() + 864e5); while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1); return berlinIso(d); })();
const thu = (() => { const d = new Date(Date.now() + 864e5); while (d.getUTCDay() !== 4) d.setUTCDate(d.getUTCDate() + 1); return berlinIso(d); })();
const A = { 'x-admin-token': 'test-admin-pw' };
await call('PUT', '/admin/booking', null, { memberRole: '777', weekdays: [2], monthly: [{ nth: 1, wd: 6 }] }, A);
const eva = await login('555'), fritz = await login('556');
const REAL = 'Eva vom Server';
const parties = async (tok) => (await call('GET', '/parties', tok)).json();
const plays = async () => (await call('GET', '/plays')).json();
const my = async (tok) => (await call('GET', '/my', tok)).json();

// Eva legt eine Runde an, Fritz macht mit, Eva trägt eine Partie ein (mit ihrem Namen als Mitspielerin und Siegerin).
let r = await call('POST', '/parties', eva, { game: 'Azul', date: tue, time: '18:00', seats: 4, note: 'Eva vom Server erklärt.' }); assert.equal(r.status, 200); const p = (await r.json()).id;
r = await call('POST', '/parties', fritz, { game: 'Catan', date: tue, time: '19:00', seats: 4 }); const pf = (await r.json()).id;
r = await call('POST', '/parties/' + pf + '/join', eva, { key: 'evakey123', name: REAL }); assert.equal(r.status, 200);
r = await call('POST', '/parties/' + p + '/join', fritz, { key: 'fritzkey1', name: 'Fritz' }); assert.equal(r.status, 200);
// Hans per Discord in Evas Runde; Eva per Discord-Knopf in Fritz' Runde ist schon per Web drin.
await interact({ type: 3, ...as('558'), data: { custom_id: `join:${p}` } }); await wait(800);
r = await call('POST', '/plays', eva, { game: 'Azul', date: tue, players: 3, winner: REAL, names: REAL + ', Fritz, Hans', note: 'Super, Evan war nicht da' }); const pl = (await r.json()).id;
let m = await my(eva); assert.equal(m.name, REAL); assert.equal(m.anon, false); assert.equal(m.key, 'd555');

// Anonym einschalten.
r = await call('POST', '/my/anon', eva, { on: true }); assert.equal(r.status, 200); const res = await r.json();
const alias = res.alias; assert.ok(alias && alias !== REAL, 'alias'); assert.match(res.key, /^a[0-9a-f]{20}$/);
m = await my(eva); assert.equal(m.name, REAL); assert.equal(m.alias, alias); assert.equal(m.anon, true); assert.equal(m.key, res.key);
// Öffentlich: kein echter Name, keine Discord-ID von Eva.
let pub = JSON.stringify(await parties()) + JSON.stringify(await plays());
assert.ok(!pub.includes(REAL), 'real name leaked: ' + pub); assert.ok(!pub.includes('555'), 'discord id leaked');
const P = (await parties()).find((x) => x.id === p); assert.equal(P.host, alias); assert.match(P.note, new RegExp(alias));
const F = (await parties()).find((x) => x.id === pf); assert.equal(F.attendees.evakey123.name, alias); assert.equal(F.attendees.evakey123.did, undefined);
const L = (await plays()).find((x) => x.id === pl); assert.equal(L.loggedBy, alias); assert.equal(L.winner, alias); assert.equal(L.names, alias + ', Fritz, Hans'); assert.equal(L.note, 'Super, Evan war nicht da');
// Fritz' Namen bleiben; Fritz bekommt einen anderen Alias.
r = await call('POST', '/my/anon', fritz, { on: true }); const fa = (await r.json()).alias; assert.notEqual(fa, alias);
await call('POST', '/my/anon', fritz, { on: false });
assert.equal((await parties()).find((x) => x.id === pf).host, 'Fritz');

// Neue Einträge: Web-Mitmachen (Name aus dem Body wird ignoriert), Partie-Bearbeiten mit echtem Namen, Discord-Knopf.
r = await call('POST', '/parties', fritz, { game: 'Brass', date: tue, time: '20:00', seats: 4 }); const pb = (await r.json()).id;
r = await call('POST', '/parties/' + pb + '/join', eva, { key: 'evakey456', name: REAL }); assert.equal(r.status, 200);
assert.equal((await parties()).find((x) => x.id === pb).attendees.evakey456.name, alias);
r = await call('PUT', '/plays/' + pl, eva, { date: tue, players: 3, winner: REAL, names: REAL + ', Fritz', note: '' }); assert.equal(r.status, 200);
assert.equal((await plays()).find((x) => x.id === pl).names, alias + ', Fritz');
r = await call('POST', '/parties', fritz, { game: 'Root', date: tue, time: '21:00', seats: 4 }); const pr = (await r.json()).id; await wait(800);
let x = await interact({ type: 3, ...as('555'), data: { custom_id: `join:${pr}` } }); await wait(800);
const R = (await parties()).find((q) => q.id === pr); const ek = Object.keys(R.attendees).find((k) => R.attendees[k].name === alias);
assert.equal(ek, res.key, 'discord join key masked'); assert.ok(!JSON.stringify(R).includes('555'));
// Discord-Post der Runde zeigt den Alias.
const posts = calls.filter((c) => c.m === 'PATCH' && JSON.stringify(c.b || {}).includes('Root'));
assert.ok(posts.length && JSON.stringify(posts[posts.length - 1].b).includes(alias) && !JSON.stringify(posts[posts.length - 1].b).includes(REAL), 'discord post uses alias');
// Austragen mit dem öffentlichen Schlüssel: nur Eva selbst.
r = await call('POST', '/parties/' + pr + '/leave', fritz, { key: res.key }); assert.equal(r.status, 403);
r = await call('POST', '/parties/' + pr + '/leave', null, { key: res.key }); assert.equal(r.status, 403);
r = await call('POST', '/parties/' + pr + '/leave', eva, { key: res.key }); assert.equal(r.status, 200);
assert.ok((await parties()).find((q) => q.id === pr).attendees['d555'] === undefined);
// Mitgliederspiel: Besitzer = Alias.
r = await call('POST', '/member-games', eva, { game: 'Wingspan', gameId: 266192, year: 2019, consent: true }); assert.equal(r.status, 200);
const mg = await (await call('GET', '/member-games')).json(); assert.equal((Array.isArray(mg) ? mg : mg.games || []).find((g) => g.game === 'Wingspan').owner, alias);

// Ausschalten: echter Name zurück, Alias bleibt derselbe.
r = await call('POST', '/my/anon', eva, { on: false }); assert.equal((await r.json()).alias, alias);
assert.equal((await parties()).find((q) => q.id === p).host, REAL);
assert.equal((await plays()).find((q) => q.id === pl).names, REAL + ', Fritz');
r = await call('POST', '/my/anon', eva, { on: true }); assert.equal((await r.json()).alias, alias);
console.log('anon ok', alias, fa);
process.exit(0);
