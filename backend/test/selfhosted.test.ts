import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Eigene Datei, weil MODE beim Import feststeht; node --test startet jede Datei in einem eigenen Prozess
process.env.NODE_ENV = 'test'
process.env.MODE = 'selfhosted'
process.env.PASSWORD = 'selfhosted-test-pw'
process.env.JWT_SECRET = 'selfhosted-test-secret-at-least-32-chars'
delete process.env.ADMIN_PASSWORD
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'divide-')), 'test.db')

const { default: app } = await import('../src/index.ts')

async function login() {
  const r = await app.request('/api/login', {
    method: 'POST', body: JSON.stringify({ password: 'selfhosted-test-pw' }),
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(r.status, 200)
  const cookie = r.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)
  return cookie
}

test('selfhosted: ungültige Bodies auf POST /api/activities → 400 (#8)', async () => {
  const cookie = await login()
  const post = (body: string) => app.request('/api/activities', {
    method: 'POST', body, headers: { 'content-type': 'application/json', cookie },
  })
  for (const body of ['{bad', '', 'null', '[]', '5', '"x"']) {
    const r = await post(body)
    assert.equal(r.status, 400, `Body ${JSON.stringify(body)}`)
    assert.deepEqual(await r.json(), { error: 'Ungültiger JSON-Body' })
  }
  const r = await post('{"name":123}')
  assert.equal(r.status, 400)
  assert.deepEqual(await r.json(), { error: 'Name fehlt' })
  assert.equal((await post('{"name":"Urlaub"}')).status, 201)
})

test('selfhosted: Login-Cookie nur bei HTTPS Secure, Gruppenname höchstens 100 Zeichen', async () => {
  const r = await app.request('/api/login', {
    method: 'POST', body: JSON.stringify({ password: 'selfhosted-test-pw' }),
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
  })
  assert.match(r.headers.get('set-cookie') ?? '', /; Secure/)
  const cookie = await login()
  const long = await app.request('/api/activities', {
    method: 'POST', body: JSON.stringify({ name: 'x'.repeat(101) }), headers: { 'content-type': 'application/json', cookie },
  })
  assert.equal(long.status, 400)
})

function assertSecurityHeaders(r: Response, where: string) {
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff', where)
  assert.equal(r.headers.get('x-frame-options'), 'DENY', where)
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer', where)
  const csp = r.headers.get('content-security-policy') ?? ''
  for (const d of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'",
    "form-action 'self'", "img-src 'self' data:", "style-src 'self' 'unsafe-inline'"]) {
    assert.ok(csp.split('; ').includes(d), `${where}: ${d}`)
  }
  assert.doesNotMatch(csp, /unsafe-eval|upgrade-insecure-requests|script-src[^;]*unsafe-inline/, where)
  return csp.split('; ')
}

test('selfhosted: Security-Header ohne Umami, HSTS nur bei HTTPS', async () => {
  for (const path of ['/api/config', '/api/activities', '/gibt-es-nicht']) {
    const r = await app.request(path)
    const csp = assertSecurityHeaders(r, path)
    assert.ok(csp.includes("script-src 'self'") && csp.includes("connect-src 'self'"))
    assert.ok(!csp.join().includes('umami'))
    assert.equal(r.headers.get('strict-transport-security'), null)
  }
  const https = await app.request('/api/config', { headers: { 'x-forwarded-proto': 'https' } })
  assert.equal(https.headers.get('strict-transport-security'), 'max-age=15552000')
})
