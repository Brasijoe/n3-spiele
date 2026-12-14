// „Kann ich erklären“ in der Stammtisch-Abstimmung und in Runden. Mock-Discord und .dev.vars wie test/votes.mjs; Worker per test/reset.sh.
import http from 'node:http';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const W = 'http://localhost:8799/api';
const USERS = { 555: { username: 'eva_x', global_name: 'Eva', nick: 'Eva vom Server', roles: ['777'] }, 556: { username: 'fritz', global_name: 'Fritz', nick: null, roles: ['777'] }, 557: { username: 'gast', global_name: 'Gast', nick: null, roles: [] }, 558: { username: 'hans', global_name: 'Hans', nick: null, roles: ['777'] }, 559: { username: 'ida', global_name: 'Ida', nick: null, roles: ['777'] } };
const msgs = []; let cur = '555', n = 0;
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
    if (req.method === 'POST' && (m = u.pathname.match(/^\/channels\/(CH[12])\/messages$/))) { const id = 'msg' + (++n); msgs.push({ id, ch: m[1], ...JSON.parse(b) }); return out({ id }); }
    if (req.method === 'PATCH') { msgs.push({ patch: u.pathname, ...JSON.parse(b) }); return out({ id: 'x' }); }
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
const call = (m, p, tok, b) => fetch(W + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { 'x-session': tok } : {}) }, body: b ? JSON.stringify(b) : undefined });
const eva = await login('555'), fritz = await login('556');
// Stammtisch: erklären zählt nicht als Stimme, Spiel erscheint trotzdem in der Liste.
let r = await (await call('POST', '/votes/teach', eva, { game: 'Azul', gameId: 230802, year: 2017 })).json();
let az = r.list.find((x) => x.key === '230802');
assert.equal(az.n, 0); assert.equal(az.teach.length, 1); assert.ok(az.teach[0].me); assert.deepEqual(r.mine, []);
await call('POST', '/votes', fritz, { game: 'Azul', gameId: 230802 });
r = await (await call('GET', '/votes', fritz)).json(); az = r.list.find((x) => x.key === '230802');
assert.equal(az.n, 1); assert.equal(az.teach.length, 1); assert.ok(!az.teach[0].me);
r = await (await call('POST', '/votes/teach', eva, { game: 'Azul', gameId: 230802, on: false })).json();
assert.equal(r.list.find((x) => x.key === '230802').teach.length, 0);
assert.equal((await call('POST', '/votes/teach', null, { game: 'Azul', gameId: 230802 })).status, 403);
// Runden: Gastgeber per Host-Schlüssel, Mitspieler per eigenem Schlüssel, Fremde nicht.
const day = r.day;
const cr = await (await call('POST', '/parties', eva, { gameId: 230802, game: 'Azul', date: day, time: '18:00', seats: 4 })).json();
assert.ok(cr.id, JSON.stringify(cr));
const hk = { 'content-type': 'application/json', 'x-host-key': cr.hostKey || '', 'x-session': eva };
assert.equal((await fetch(W + '/parties/' + cr.id + '/teach', { method: 'POST', headers: hk, body: JSON.stringify({ on: true }) })).status, 200);
assert.equal((await call('POST', '/parties/' + cr.id + '/join', null, { key: 'abcdef123', name: 'Gast' })).status, 200);
assert.equal((await call('POST', '/parties/' + cr.id + '/teach', null, { key: 'abcdef123', on: true })).status, 200);
assert.equal((await call('POST', '/parties/' + cr.id + '/teach', null, { key: 'zzzzzz999', on: true })).status, 403);
const p = (await (await call('GET', '/parties')).json()).find((x) => x.id === cr.id);
assert.ok(p.hostTeach); assert.equal(p.attendees.abcdef123.teach, 1);
console.log('teach ok');
process.exit(0);
