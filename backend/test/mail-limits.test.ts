import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Eigene Datei, weil die Zähler pro Prozess gelten. Fake-Taubenschlag auf
// localhost, es gehen keine echten Mails raus.
const sent: string[] = []
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    sent.push((JSON.parse(raw) as { to: string }).to)
    res.writeHead(202, { 'content-type': 'application/json' }).end('{"id":"1"}')
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
test.after(() => server.close())

process.env.NODE_ENV = 'test'
process.env.MODE = 'saas'
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'divide-limits-')), 'test.db')
process.env.TAUBENSCHLAG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`
process.env.TAUBENSCHLAG_API_KEY = 'tb_test'

const { default: app } = await import('../src/index.ts')
const { default: db } = await import('../src/db.ts')

type Room = { room_token: string; mail_queued: boolean }
const post = (email: unknown, ip: string) => app.request('/api/rooms', {
  method: 'POST', body: JSON.stringify({ name: 'G', email }), headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
})
async function create(email: unknown, ip: string) {
  const r = await post(email, ip)
  assert.equal(r.status, 201)
  return await r.json() as Room
}
const roomCount = () => (db.prepare('SELECT COUNT(*) AS n FROM activities').get() as { n: number }).n
let queued = 0

test('ungültige Adressen → 400, ohne eine Gruppe anzulegen', async () => {
  const before = roomCount()
  const bad = [
    'foo', 'a@b', 'a@@example.net', 'a@example.net,b@example.net', 'a@example.net;b@example.net', 'A <a@example.net>',
    'a b@example.net', 'a@example.net\nBcc: b@example.net', 'a\u0000@example.net', 'a\u200b@example.net',
    `${'x'.repeat(243)}@example.net`, 42, true, ['a@example.net'], { to: 'a@example.net' },
  ]
  for (const [i, email] of bad.entries()) {
    const r = await post(email, `192.0.2.${i}`)
    assert.equal(r.status, 400, JSON.stringify(email))
    assert.deepEqual(await r.json(), { error: 'Ungültige E-Mail-Adresse' })
  }
  assert.equal(roomCount(), before)
})

test('leere oder fehlende Adresse bleibt erlaubt, ohne Mail', async () => {
  for (const email of [undefined, null, '', '  ']) assert.equal((await create(email, '192.0.2.100')).mail_queued, false)
})

test('Limit pro IP: 5 pro Stunde, ein IPv6-/64 zählt als eine IP, Gruppe entsteht trotzdem', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  for (let i = 0; i < 5; i++, queued++) {
    assert.equal((await create(` ip${i}@example.net `, `2001:db8:0:1::${i + 1}`)).mail_queued, true)
  }
  const room = await create('ip5@example.net', '2001:db8:0:1:ffff::9')
  assert.equal(room.mail_queued, false)
  assert.equal((await app.request(`/api/rooms/${room.room_token}`)).status, 200)

  const log = warn.mock.calls.map(c => c.arguments.join(' ')).join('\n')
  assert.match(log, /Mail-Limit erreicht \(pro IP\)/)
  assert.ok(!log.includes('example.net') && !log.includes(room.room_token), 'Log ohne Adresse und Token')

  assert.equal((await create('ip5@example.net', '2001:db8:0:2::1')).mail_queued, true)
  queued++
})

test('Limit pro Empfänger: 3 pro Tag, unabhängig von IP und Großschreibung', async (t) => {
  t.mock.method(console, 'warn', () => {})
  for (const [i, email] of ['opfer@example.net', 'Opfer@example.net', 'OPFER@EXAMPLE.NET'].entries()) {
    assert.equal((await create(email, `198.51.100.${i}`)).mail_queued, true)
    queued++
  }
  assert.equal((await create('opfer@Example.net', '198.51.100.9')).mail_queued, false)
})

test('Limit insgesamt: 100 pro Tag, danach Gruppen ohne Mail', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {})
  for (; queued < 100; queued++) {
    assert.equal((await create(`t${queued}@example.net`, `203.0.113.${queued}`)).mail_queued, true, `Mail ${queued + 1}`)
  }
  assert.equal((await create('zuviel@example.net', '203.0.113.200')).mail_queued, false)
  assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /gesamt/)

  for (let i = 0; i < 100 && sent.length < 100; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(sent.length, 100)
})
