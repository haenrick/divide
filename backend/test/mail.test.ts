import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Fake Taubenschlag: records the request it receives.
type Received = { url?: string; auth?: string; idempotencyKey?: string; body: Record<string, string> }
let resolveReceived: (r: Received) => void
const received = new Promise<Received>((resolve) => { resolveReceived = resolve })
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    resolveReceived({
      url: req.url, auth: req.headers.authorization,
      idempotencyKey: req.headers['idempotency-key'] as string | undefined, body: JSON.parse(raw),
    })
    res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ id: '1' }))
  })
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

process.env.NODE_ENV = 'test'
process.env.MODE = 'saas'
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'divide-mail-')), 'test.db')
process.env.TAUBENSCHLAG_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`
process.env.TAUBENSCHLAG_API_KEY = 'tb_test'
process.env.APP_URL = 'https://divide.example'

const { default: app } = await import('../src/index.ts')

test('eine neue Gruppe mit E-Mail löst genau eine Mail über den Taubenschlag aus', async () => {
  const res = await app.request('/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Wandern <b>x</b>\nBcc: a@b.c', email: 'me@example.net' }),
  })
  assert.equal(res.status, 201)
  const room = await res.json() as { room_token: string; mail_queued: boolean }

  const mail = await received
  assert.equal(mail.url, '/api/emails')
  assert.equal(mail.auth, 'Bearer tb_test')
  assert.equal(mail.idempotencyKey, `room-${room.room_token}`)
  assert.equal(mail.body.to, 'me@example.net')
  assert.equal(mail.body.from, 'DIVIDE <noreply@divide-it.app>')
  assert.equal(room.mail_queued, true)
  assert.equal(mail.body.subject, 'DIVIDE // dein link zur gruppe')
  for (const part of [mail.body.subject, mail.body.text, mail.body.html]) {
    assert.doesNotMatch(part, /Wandern|Bcc|a@b\.c/, 'Gruppenname steht nirgends in der Mail')
  }
  for (const part of [mail.body.text, mail.body.html]) {
    assert.ok(part.includes('Du hast das nicht angefordert? Dann ignoriere diese Mail.'))
  }
  assert.ok(mail.body.html.includes(`https://divide.example/#/r/${room.room_token}`))
  assert.ok(mail.body.text.includes(`https://divide.example/#/r/${room.room_token}`))
})

test.after(() => server.close())
