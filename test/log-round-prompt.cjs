// Browser-Test: Partie ohne Runde eintragen, obwohl an dem Tag eine Runde geplant ist (braucht test/reset.sh + Runde r1 heute).
const { chromium, devices } = require('playwright');
const assert = require('node:assert/strict');
const B = 'http://localhost:8799', A = { 'x-admin-token': 'test-admin-pw' };
const shots = process.env.SHOTS;
(async () => {
  const key = (await (await fetch(B + '/api/admin/logkey', { method: 'POST', headers: A })).json()).key;
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices['Pixel 7'], timezoneId: 'UTC' }); const p = await ctx.newPage();
  const errs = []; p.on('pageerror', (e) => errs.push(e.message));
  await p.route('**/api/bgg/search*', (r) => r.fulfill({ json: [{ id: 199792, n: 'Everdell', y: 2018, e: false }] }));
  await p.goto(B + '/?log=' + key); await p.waitForTimeout(1200);
  assert.equal(await p.isVisible('#fRound'), true, 'question shown');
  await p.fill('#gQ', 'everdell'); await p.waitForTimeout(700); await p.locator('#gRes li', { hasText: 'Everdell' }).first().click();
  assert.match(await p.textContent('#fRound'), /gleiches Spiel/);
  await p.fill('#fBy', 'Lena'); await p.fill('#fPlayers', '4');
  if (shots) await p.screenshot({ path: shots + '/frage.png' });
  await p.click('#save'); await p.waitForTimeout(300);
  assert.match(await p.textContent('#fMsg'), /beantworten/, 'save blocked until answered');
  await p.click('[data-lryes]');
  assert.match(await p.textContent('#fRound'), /über die Runde/);
  assert.match(await p.textContent('#gSelName'), /Collector/);
  if (shots) await p.screenshot({ path: shots + '/ja.png' });
  await p.click('#save'); await p.waitForTimeout(1500);
  const parties = await (await fetch(B + '/api/parties')).json(); const plays = await (await fetch(B + '/api/plays')).json();
  assert.equal(parties[0].playId, plays[0].id, 'round linked');
  assert.equal(plays[0].gameId, 319422); assert.equal(plays[0].players, 4); assert.match(plays[0].names, /shnizz, Lena/);
  // Zweite Partie am selben Tag: keine offene Runde mehr, also keine Frage
  await p.click('.rec-head [data-guest-log]'); await p.waitForTimeout(300);
  assert.equal(await p.isVisible('#fRound'), false, 'no question once the round is logged');
  assert.deepEqual(errs, []); await b.close(); console.log('log round prompt ok');
})().catch((e) => { console.error(e); process.exit(1); });
