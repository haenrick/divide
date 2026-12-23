import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

process.env.NODE_ENV = 'test'
process.env.MODE = 'selfhosted'
process.env.PASSWORD = 'hardening-test-pw'
process.env.ADMIN_PASSWORD = 'hardening-admin-pw'
process.env.JWT_SECRET = 'hardening-test-secret-at-least-32-chars'
delete process.env.TRUST_PROXY
delete process.env.UMAMI_SCRIPT_URL
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'divide-')), 'test.db')

const { default: app } = await import('../src/index.ts')
const { default: db } = await import('../src/db.ts')
const { validateConfig } = await import('../src/config.ts')
const { sign } = await import('hono/jwt')

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } })

async function login(path: string, password: string) {
  const r = await post(path, { password })
  assert.equal(r.status, 200)
  return r.headers.get('set-cookie')!.split(';')[0]
}

test('Obergrenzen je Gruppe und richtige Admin-Summe', async () => {
  const cookie = await login('/api/login', 'hardening-test-pw')
  const { id } = await (await post('/api/activities', { name: 'voll' }, { cookie })).json() as { id: number }
  const insert = db.prepare('INSERT INTO participants (activity_id, name) VALUES (?, ?)')
  const payer = Number(insert.run(id, 'Anna').lastInsertRowid)
  insert.run(id, 'Bob')
  const expense = db.prepare('INSERT INTO expenses (activity_id, paid_by, amount, description) VALUES (?, ?, 1, \'\')')
  for (let i = 0; i < 2000; i++) expense.run(id, payer)
  const full = await post(`/api/activities/${id}/expenses`, { paid_by: payer, amount: 1 }, { cookie })
  assert.equal(full.status, 409)
  for (let i = 0; i < 98; i++) insert.run(id, 'p' + i)
  assert.equal((await post(`/api/activities/${id}/participants`, { name: 'zu viel' }, { cookie })).status, 409)

  const admin = await login('/api/admin/login', 'hardening-admin-pw')
  const [row] = await (await app.request('/api/admin/activities', { headers: { cookie: admin } })).json() as Array<{ total: number; participant_count: number; expense_count: number }>
  assert.deepEqual([row.total, row.participant_count, row.expense_count], [2000, 100, 2000])
})

test('große und falsch deklarierte Bodies werden abgelehnt', async () => {
  assert.equal((await post('/api/login', { password: 'x'.repeat(20_000) })).status, 413)
  const plain = await app.request('/api/login', { method: 'POST', body: '{}', headers: { 'content-type': 'text/plain' } })
  assert.equal(plain.status, 415)
  assert.equal((await app.request('/api/logout', { method: 'POST' })).status, 200)
  assert.equal((await post('/api/login', null)).status, 401)
})

test('Sitzungen ohne aktuellen Passwortstand sind ungültig', async () => {
  const exp = Math.floor(Date.now() / 1000) + 600
  for (const [name, sub, path] of [['token', 'user', '/api/activities'], ['admin_token', 'admin', '/api/admin/activities']]) {
    const old = await sign({ sub, v: 'veraltet', exp }, process.env.JWT_SECRET!)
    assert.equal((await app.request(path, { headers: { cookie: `${name}=${old}` } })).status, 401)
  }
})

test('ohne TRUST_PROXY umgeht X-Forwarded-For das Login-Limit nicht', async () => {
  let last = 0
  for (let i = 0; i < 12; i++) last = (await post('/api/login', { password: 'falsch' }, { 'x-forwarded-for': `203.0.113.${i}` })).status
  assert.equal(last, 429)
})

test('Platzhalter als ADMIN_PASSWORD wird abgelehnt, Umami ist standardmäßig aus', async () => {
  const bad = validateConfig({ MODE: 'saas', JWT_SECRET: 'x'.repeat(32), ADMIN_PASSWORD: 'anderes-passwort-als-oben' })
  assert.equal(bad.config, null)
  const r = await app.request('/api/config')
  assert.deepEqual(await r.json(), { mode: 'selfhosted', umami: null })
  assert.doesNotMatch(r.headers.get('content-security-policy') ?? '', /umami/)
})
