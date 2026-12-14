// Event-Spielwünsche (/api/event-picks): offen ohne Discord (Name + Browser-Schlüssel X-Ev-Token), erklären/spielen getrennt,
// eigene Einträge ändern/löschen, Admin löscht alles. Worker per test/reset.sh (ADMIN_TOKEN=test-admin-pw).
import assert from 'node:assert/strict';
const W = 'http://localhost:8799/api/event-picks/tmn-2027';
const TA = 'a'.repeat(32), TB = 'b'.repeat(32), TC = 'c'.repeat(32);
const call = async (method, b, tok, q = '', extra = {}) => { const r = await fetch(W + q, { method, headers: { 'content-type': 'application/json', ...(tok ? { 'x-ev-token': tok } : {}), ...extra }, body: b ? JSON.stringify(b) : undefined }); return { s: r.status, d: await r.json() }; };
const post = (b, tok) => call('POST', b, tok);
assert.equal((await post({ game: 'Azul', gameId: 230802, kind: 'teach' }, TA)).d.error, 'name_required');
assert.equal((await post({ game: 'Azul', gameId: 230802, kind: 'teach', name: 'Anna' })).d.error, 'name_required'); // ohne Schlüssel
await post({ game: 'Azul', gameId: 230802, year: 2017, kind: 'teach', name: 'Anna' }, TA);
await post({ game: 'Azul', gameId: 230802, kind: 'play', name: 'Anna' }, TA);
await post({ game: 'Azul', gameId: 230802, kind: 'play', name: 'Bob' }, TB);
let r = await post({ game: 'Heat', kind: 'play', name: 'Bob' }, TB);
assert.equal(r.d.list.length, 2);
r = await post({ game: 'Heat', kind: 'play', on: false, name: 'Bob' }, TB);
assert.deepEqual(r.d.list.map((x) => x.key), ['230802']);
let az = (await call('GET', null, TA)).d.list[0];
assert.equal(az.teach.length, 1); assert.equal(az.play.length, 2);
assert.ok(az.teach[0].me && az.play.find((p) => p.name === 'Anna').me && !az.play.find((p) => p.name === 'Bob').me);
// Gleicher Name, anderer Browser: eigener Eintrag, kein Zugriff auf Annas.
await post({ game: 'Azul', gameId: 230802, kind: 'play', name: 'Anna' }, TC);
az = (await call('GET', null, TC)).d.list[0]; assert.equal(az.play.length, 3); assert.equal(az.play.filter((p) => p.me).length, 1);
// Eigenen Eintrag löschen (nur den eigenen), ohne Schlüssel verboten.
assert.equal((await call('DELETE', null, null, '?key=230802')).s, 403);
r = await call('DELETE', null, TC, '?key=230802'); az = r.d.list[0]; assert.equal(az.play.length, 2); assert.equal(az.teach.length, 1);
// Namen ändern: alle eigenen Einträge zeigen den neuen Namen.
r = await post({ kind: 'name', name: 'Anna K.' }, TA); az = r.d.list[0];
assert.equal(az.teach[0].name, 'Anna K.'); assert.ok(az.play.find((p) => p.name === 'Anna K.' && p.me));
// Spielerzahl: nur Ersteller (Anna, TA) oder Admin; BGG-Min <= Min <= Max <= BGG-Max.
const put = (b, tok, extra) => call('PUT', b, tok, '', extra).then((x) => x);
const PW = W + '/min', callMin = async (b, tok, extra = {}) => { const r = await fetch(PW, { method: 'PUT', headers: { 'content-type': 'application/json', ...(tok ? { 'x-ev-token': tok } : {}), ...extra }, body: JSON.stringify(b) }); return { s: r.status, d: await r.json() }; };
assert.equal((await callMin({ key: '230802', min: 3, name: 'Bob' }, TB)).d.error, 'not_creator');
assert.equal((await callMin({ key: '230802', min: 1, maxp: 4, bmin: 2, bmax: 4, name: 'Anna K.' }, TA)).d.error, 'bad_range');
assert.equal((await callMin({ key: '230802', min: 3, maxp: 5, bmin: 2, bmax: 4, name: 'Anna K.' }, TA)).d.error, 'bad_range');
let mr = await callMin({ key: '230802', min: 3, maxp: 4, bmin: 2, bmax: 4, name: 'Anna K.' }, TA); assert.equal(mr.d.list[0].min, 3); assert.equal(mr.d.list[0].max, 4);
mr = await callMin({ key: '230802', min: 2, maxp: 3, bmin: 2, bmax: 4 }, null, { 'x-admin-token': 'test-admin-pw' }); assert.equal(mr.d.list[0].max, 3);
assert.equal((await fetch('http://localhost:8799/api/event-picks/nope')).status, 404);
console.log('event picks ok');

// Admin löscht Einträge (einzelne Person oder ganzes Spiel)
{
  const A = { 'x-admin-token': 'test-admin-pw' };
  let d = (await post({ game: 'Löschtest', kind: 'play', name: 'Ulla' }, TA)).d; await post({ game: 'Löschtest', kind: 'teach', name: 'Vera' }, TB);
  const key = d.list.find((x) => x.game === 'Löschtest').key;
  d = (await call('DELETE', null, null, `?key=${encodeURIComponent(key)}&name=Ulla`, A)).d;
  let g = d.list.find((x) => x.key === key); assert.equal(g.play.length, 0); assert.equal(g.teach.length, 1);
  d = (await call('DELETE', null, null, `?key=${encodeURIComponent(key)}`, A)).d;
  assert.ok(!d.list.find((x) => x.key === key));
  console.log('admin delete ok');
}

// Nur auf die Liste (ohne Erklären/Spielen), Beschreibung vom Ersteller, Ersteller nimmt Spiel wieder runter.
{
  let r = await post({ game: 'Nur Liste', kind: 'add', name: 'Ulla' }, TA);
  assert.equal(r.s, 200);
  let g = r.d.list.find((x) => x.game === 'Nur Liste'); assert.ok(g); assert.equal(g.teach.length + g.play.length, 0); assert.equal(g.own, 1);
  // Jemand anderes klickt spielen und wieder ab: Spiel bleibt auf der Liste.
  await post({ game: 'Nur Liste', kind: 'play', name: 'Vera' }, TB);
  r = await post({ game: 'Nur Liste', kind: 'play', on: false, name: 'Vera' }, TB);
  assert.ok(r.d.list.find((x) => x.key === g.key), 'kept');
  const PN = async (b, tok) => { const x = await fetch(W + '/note', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-ev-token': tok }, body: JSON.stringify(b) }); return { s: x.status, d: await x.json() }; };
  assert.equal((await PN({ key: g.key, note: 'fremd', name: 'Vera' }, TB)).s, 403);
  assert.equal((await PN({ key: g.key, note: 'x'.repeat(201), name: 'Ulla' }, TA)).s, 400);
  r = await PN({ key: g.key, note: '  Mit   Erweiterung ', name: 'Ulla' }, TA);
  assert.equal(r.d.list.find((x) => x.key === g.key).note, 'Mit Erweiterung');
  r = await call('DELETE', null, TA, `?key=${encodeURIComponent(g.key)}&game=1`);
  assert.ok(!r.d.list.find((x) => x.key === g.key), 'creator removed');
  console.log('add only + note ok');
}
