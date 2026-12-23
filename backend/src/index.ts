import { Hono } from 'hono'
import type { Context, Next } from 'hono'
import { serve } from '@hono/node-server'
import { cors } from 'hono/cors'
import { bodyLimit } from 'hono/body-limit'
import { getConnInfo } from '@hono/node-server/conninfo'
import { secureHeaders } from 'hono/secure-headers'
import { serveStatic } from '@hono/node-server/serve-static'
import { setCookie, getCookie, deleteCookie } from 'hono/cookie'
import { sign, verify } from 'hono/jwt'
import { mkdirSync } from 'fs'
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'crypto'
import { join, dirname, resolve } from 'path'
import { fileURLToPath } from 'url'
import { config } from 'dotenv'
import db, { cleanupExpiredRooms } from './db.js'
import { validateConfig } from './config.js'
import { sendMail, mailEnabled } from './mail.js'
import { ipKey, takeMailSlot } from './ratelimit.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
config({ path: resolve(__dirname, '../../.env') })
mkdirSync(join(__dirname, '../../data'), { recursive: true })

const { errors: configErrors, config: CONFIG } = validateConfig(process.env)
if (!CONFIG) {
  for (const e of configErrors) console.error(`[DIVIDE] FEHLER: ${e}`)
  console.error('[DIVIDE] Start abgebrochen – Konfiguration in .env prüfen (siehe .env.example)')
  process.exit(1)
}

const MODE           = CONFIG.mode
const JWT_SECRET     = CONFIG.jwtSecret
const PORT          = Number(process.env.PORT ?? 3000)
const APP_URL        = process.env.APP_URL        ?? 'https://divide-it.app'
const MAIL_FROM      = process.env.MAIL_FROM      ?? 'DIVIDE <noreply@divide-it.app>'
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD

// Frontend und Backend laufen immer same-origin (Docker: gemeinsam ausgeliefert;
// Dev: Vite-Proxy) — Cross-Origin-Zugriff ist nur nötig, wenn explizit eine
// andere Origin per ALLOWED_ORIGINS konfiguriert wird. "*" + Credentials ist
// spec-widrig und wird von Browsern ohnehin ignoriert, daher feste Allowlist.
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',').map(s => s.trim()).filter(Boolean)

// Zeitkonstanter Passwortvergleich (SHA-256 gleicht die Längen an)
function safeEqual(a: string, b: string) {
  const ha = createHash('sha256').update(String(a)).digest()
  const hb = createHash('sha256').update(String(b)).digest()
  return timingSafeEqual(ha, hb)
}

// X-Forwarded-For kann jeder Client selbst setzen. Er zählt nur, wenn ein Proxy
// davor steht: standardmäßig im saas-Modus, sonst mit TRUST_PROXY=1.
const TRUST_PROXY = process.env.TRUST_PROXY
  ? ['1', 'true'].includes(process.env.TRUST_PROXY)
  : MODE === 'saas'

// Adresse der Verbindung; ohne echten Socket (Tests) 'local'
function socketIp(c: Context) {
  try {
    const address = getConnInfo(c).remote.address
    return address ? ipKey(address) : 'local'
  } catch {
    return 'local'
  }
}

// Einfaches In-Memory-Rate-Limit (ein Prozess). Hinter einem Reverse-Proxy zählt
// der letzte X-Forwarded-For-Eintrag, den der Proxy selbst angehängt hat.
function clientIp(c: Context) {
  const xff = TRUST_PROXY ? c.req.header('x-forwarded-for') : undefined
  return xff ? ipKey(xff.split(',').pop()!) : socketIp(c)
}

function rateLimit(name: string, limit: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>()
  return async (c: Context, next: Next) => {
    const now = Date.now()
    const key = clientIp(c)
    let h = hits.get(key)
    if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h) }
    if (++h.n > limit) {
      c.header('Retry-After', String(Math.ceil((h.reset - now) / 1000)))
      return c.json({ error: 'Zu viele Anfragen, bitte kurz warten' }, 429)
    }
    if (hits.size > 10000) for (const [k, v] of hits) if (v.reset <= now) hits.delete(k)
    await next()
  }
}

// Geldbetrag: positiv, unter 1 Mrd. und höchstens 2 Nachkommastellen (ganze Cent)
function isValidAmount(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x) && x > 0 && x < 1e9 && Math.round(x * 100) / 100 === x
}

// Name von Gruppe oder Teilnehmer: getrimmt, nicht leer, höchstens MAX_NAME_LENGTH Zeichen
const MAX_NAME_LENGTH = 100

function parseName(x: unknown): { name: string } | { error: string } {
  const name = typeof x === 'string' ? x.trim() : ''
  if (!name) return { error: 'Name fehlt' }
  if (name.length > MAX_NAME_LENGTH) return { error: `Name ist zu lang (höchstens ${MAX_NAME_LENGTH} Zeichen)` }
  return { name }
}

// Optionale Mailadresse: genau eine, ohne Trenn- und Steuerzeichen, damit der
// Mail-Hub nie mehrere Empfänger oder Anzeigenamen herausliest. Leer → null.
const MAX_EMAIL_LENGTH = 254
const EMAIL_RE = /^[^\s@,;:<>()[\]\\"\p{C}\p{Z}]+@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+$/u

function parseEmail(x: unknown): { email: string | null } | { error: string } {
  if (x === undefined || x === null) return { email: null }
  const email = typeof x === 'string' ? x.trim() : null
  if (email === '') return { email: null }
  if (email === null || email.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(email)) return { error: 'Ungültige E-Mail-Adresse' }
  return { email }
}

// Secure nur bei HTTPS (direkt oder laut Proxy): selfhosted läuft teils ohne TLS
// im Heimnetz, dort würde der Browser ein Secure-Cookie verwerfen.
function isHttps(c: Context) {
  const proto = c.req.header('x-forwarded-proto')?.split(',').pop()?.trim()
  return (proto ?? new URL(c.req.url).protocol.replace(':', '')) === 'https'
}

// Body als JSON-Objekt lesen; ungültiges JSON, leerer Body oder Nicht-Objekte → null
async function readJsonObject(c: Context): Promise<Record<string, unknown> | null> {
  const body: unknown = await c.req.json().catch(() => null)
  return body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null
}

// Obergrenzen je Gruppe, damit niemand Platte oder Prozess füllen kann
const MAX_PARTICIPANTS = 100
const MAX_EXPENSES = 2000
const MAX_BODY_BYTES = 16 * 1024

// Umami ist aus, solange nicht beide Werte gesetzt sind (nur saas)
function umamiConfig() {
  const src = process.env.UMAMI_SCRIPT_URL
  const websiteId = process.env.UMAMI_WEBSITE_ID
  if (MODE !== 'saas' || !src || !websiteId) return null
  try {
    const url = new URL(src)
    if (url.protocol === 'https:') return { src: url.href, websiteId, origin: url.origin }
  } catch {}
  console.warn('[DIVIDE] WARNUNG: UMAMI_SCRIPT_URL ist keine https-Adresse, Statistik bleibt aus')
  return null
}
const umami = umamiConfig()

// Sitzungen an das aktuelle Passwort binden: nach einem Wechsel sind alte ungültig
function passwordVersion(password: string, secret: string) {
  return createHmac('sha256', secret).update(password).digest('hex').slice(0, 16)
}

// Security-Header für API, statische Dateien und Fehlerantworten. Fremde Quellen
// nur für eine eingerichtete Statistik. Bewusst ohne
// upgrade-insecure-requests und HSTS nur bei HTTPS: selfhosted läuft teils ohne TLS.
const UMAMI = umami ? [umami.origin] : []
const securityHeaders = (strictTransportSecurity: string | false) => secureHeaders({
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    frameAncestors: ["'none'"],
    formAction: ["'self'"],
    imgSrc: ["'self'", 'data:'],
    styleSrc: ["'self'", "'unsafe-inline'"],
    scriptSrc: ["'self'", ...UMAMI],
    connectSrc: ["'self'", ...UMAMI],
  },
  referrerPolicy: 'no-referrer',
  xFrameOptions: 'DENY',
  strictTransportSecurity,
})
const headersHttp = securityHeaders(false)
const headersHttps = securityHeaders('max-age=15552000')

const app = new Hono()
app.use('*', (c, next) => (isHttps(c) ? headersHttps : headersHttp)(c, next))
app.use('/api/login', rateLimit('login', 10, 3 * 60_000))
app.use('/api/admin/login', rateLimit('admin-login', 10, 3 * 60_000))
app.post('/api/rooms', rateLimit('rooms', 20, 60 * 60_000))
app.use('*', cors({
  origin: (origin) => ALLOWED_ORIGINS.includes(origin) ? origin : '',
  credentials: true,
}))

app.use('/api/*', bodyLimit({
  maxSize: MAX_BODY_BYTES,
  onError: (c) => c.json({ error: 'Anfrage ist zu groß' }, 413),
}))

// POST-Bodys nur als application/json: Fremde Seiten derselben Site könnten sonst
// ohne Preflight mit dem Cookie des Nutzers schreiben. Logout hat keinen Inhalt.
app.use('/api/*', async (c, next) => {
  if (c.req.method !== 'POST' || c.req.path.endsWith('/logout')) return next()
  const type = c.req.header('content-type')?.split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') return c.json({ error: 'Content-Type muss application/json sein' }, 415)
  await next()
})

const writeLimit = rateLimit('write', 300, 10 * 60_000)
app.post('/api/activities/:id/participants', writeLimit)
app.post('/api/activities/:id/expenses', writeLimit)

// Beim Start abgelaufene Rooms löschen, danach täglich
cleanupExpiredRooms()
setInterval(cleanupExpiredRooms, 24 * 60 * 60 * 1000).unref()

// ─── Config ─────────────────────────────────────────────────────────────────

app.get('/api/config', (c) => c.json({
  mode: MODE,
  umami: umami ? { src: umami.src, websiteId: umami.websiteId } : null,
}))

// ─── Auth (nur selfhosted) ───────────────────────────────────────────────────

if (CONFIG.mode === 'selfhosted') {
  const { password: PASSWORD, jwtSecret: USER_SECRET } = CONFIG

  const version = passwordVersion(PASSWORD, USER_SECRET)

  app.post('/api/login', async (c) => {
    const password = String((await readJsonObject(c))?.password ?? '')
    if (!safeEqual(password, PASSWORD)) return c.json({ error: 'Falsches Passwort' }, 401)
    const token = await sign({ sub: 'user', v: version, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30 }, USER_SECRET)
    setCookie(c, 'token', token, { httpOnly: true, secure: isHttps(c), sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * 30 })
    return c.json({ ok: true })
  })

  app.post('/api/logout', (c) => {
    deleteCookie(c, 'token', { path: '/' })
    return c.json({ ok: true })
  })

  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/config' || c.req.path.startsWith('/api/admin/')) return next()
    const token = getCookie(c, 'token')
    if (!token) return c.json({ error: 'Nicht eingeloggt' }, 401)
    try {
      const payload = await verify(token, USER_SECRET, 'HS256')
      if (payload.sub !== 'user' || payload.v !== version) throw new Error('outdated')
    } catch {
      return c.json({ error: 'Session abgelaufen' }, 401)
    }
    await next()
  })
}

// ─── Admin (Übersicht über alle Gruppen, unabhängig vom MODE) ────────────────
// Eigenes Passwort/JWT, getrennt von der normalen Auth bzw. den Room-Tokens.

const adminVersion = ADMIN_PASSWORD && JWT_SECRET ? passwordVersion(ADMIN_PASSWORD, JWT_SECRET) : ''

app.post('/api/admin/login', async (c) => {
  // validateConfig erzwingt JWT_SECRET, sobald ADMIN_PASSWORD gesetzt ist
  if (!ADMIN_PASSWORD || !JWT_SECRET) return c.json({ error: 'Admin-Zugang nicht konfiguriert' }, 503)
  const password = String((await readJsonObject(c))?.password ?? '')
  if (!safeEqual(password, ADMIN_PASSWORD)) return c.json({ error: 'Falsches Passwort' }, 401)
  const token = await sign({ sub: 'admin', v: adminVersion, exp: Math.floor(Date.now() / 1000) + 60 * 60 * 12 }, JWT_SECRET)
  setCookie(c, 'admin_token', token, { httpOnly: true, secure: isHttps(c), sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 12 })
  return c.json({ ok: true })
})

app.post('/api/admin/logout', (c) => {
  deleteCookie(c, 'admin_token', { path: '/' })
  return c.json({ ok: true })
})

app.use('/api/admin/*', async (c, next) => {
  if (c.req.path === '/api/admin/login') return next()
  const token = getCookie(c, 'admin_token')
  if (!token || !JWT_SECRET) return c.json({ error: 'Nicht eingeloggt' }, 401)
  try {
    const payload = await verify(token, JWT_SECRET, 'HS256')
    if (payload.sub !== 'admin' || payload.v !== adminVersion) throw new Error('not admin')
  } catch {
    return c.json({ error: 'Session abgelaufen' }, 401)
  }
  await next()
})

app.get('/api/admin/activities', (c) => {
  const activities = db.prepare(`
    SELECT a.*,
      (SELECT COUNT(*) FROM participants p WHERE p.activity_id = a.id) as participant_count,
      (SELECT COUNT(*) FROM expenses e WHERE e.activity_id = a.id) as expense_count,
      (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e WHERE e.activity_id = a.id) as total
    FROM activities a
    ORDER BY a.created_at DESC
  `).all()
  return c.json(activities)
})

app.delete('/api/admin/activities/:id', (c) => {
  db.prepare('DELETE FROM activities WHERE id = ?').run(Number(c.req.param('id')))
  return c.json({ ok: true })
})

// ─── Rooms (saas) ────────────────────────────────────────────────────────────

app.post('/api/rooms', async (c) => {
  const body = await readJsonObject(c)
  if (!body) return c.json({ error: 'Ungültiger JSON-Body' }, 400)
  const parsed = parseName(body.name)
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const { name } = parsed
  const parsedEmail = parseEmail(body.email)
  if ('error' in parsedEmail) return c.json({ error: parsedEmail.error }, 400)
  const { email } = parsedEmail
  const token = randomBytes(8).toString('hex')
  const expires_at = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19)
  const result = db.prepare(
    'INSERT INTO activities (name, room_token, expires_at) VALUES (?, ?, ?)'
  ).run(name, token, expires_at)
  const activity = db.prepare('SELECT * FROM activities WHERE id = ?').get(result.lastInsertRowid)

  let mailQueued = false
  const limitReached = email && mailEnabled ? takeMailSlot(clientIp(c), email) : null
  if (limitReached) console.warn(`[DIVIDE] Mail-Limit erreicht (${limitReached}), Gruppe ohne Mail angelegt`)
  if (email && mailEnabled && !limitReached) {
    mailQueued = true
    const url = `${APP_URL}/#/r/${token}`
    sendMail({
      from: MAIL_FROM,
      to: email,
      // Der Gruppenname gehört nicht in die Mail: Sonst könnte jeder ohne Login
      // eigenen Text an fremde Adressen schicken.
      subject: 'DIVIDE // dein link zur gruppe',
      text: `DIVIDE // dein link zur gruppe\n\n${url}\n\n// gruppe wird nach 30 tagen automatisch gelöscht\n\nDu hast das nicht angefordert? Dann ignoriere diese Mail.`,
      html: `<div style="background:#000;color:#00ff88;font-family:monospace;padding:32px;max-width:480px">
        <div style="font-size:24px;font-weight:700;letter-spacing:0.2em;margin-bottom:24px">DIVIDE_</div>
        <div style="color:#aaa;margin-bottom:24px">// dein link zur gruppe</div>
        <a href="${url}" style="display:block;background:#00ff88;color:#000;text-decoration:none;padding:12px 20px;font-weight:700;letter-spacing:2px;margin-bottom:24px">&gt; gruppe öffnen</a>
        <div style="color:#333;font-size:11px;letter-spacing:1px">${url}</div>
        <div style="color:#222;font-size:10px;margin-top:24px;letter-spacing:1px">// gruppe wird nach 30 tagen automatisch gelöscht</div>
        <div style="color:#888;font-size:11px;margin-top:24px">Du hast das nicht angefordert? Dann ignoriere diese Mail.</div>
      </div>`,
      idempotencyKey: `room-${token}`,
    }).catch((error) => console.error('Mailversand fehlgeschlagen:', error instanceof Error ? error.message : error)) // nicht kritisch
  }

  return c.json({ ...(activity as object), mail_queued: mailQueued }, 201)
})

app.get('/api/rooms/:token', (c) => {
  const token = c.req.param('token')
  const activity = db.prepare(
    `SELECT * FROM activities WHERE room_token = ? AND (expires_at IS NULL OR expires_at > datetime('now'))`
  ).get(token)
  if (!activity) return c.json({ error: 'Room nicht gefunden oder abgelaufen' }, 404)
  return c.json(activity)
})

// ─── Room-Isolation (nur saas) ───────────────────────────────────────────────
// Jede Aktivität ist per Room-Token vor fremdem Zugriff geschützt.
// Der Client schickt den Token im Header X-Room-Token mit.

function activityIdOfParticipant(id: number) {
  const row = db.prepare('SELECT activity_id FROM participants WHERE id = ?').get(id) as { activity_id: number } | undefined
  return row?.activity_id
}

function activityIdOfExpense(id: number) {
  const row = db.prepare('SELECT activity_id FROM expenses WHERE id = ?').get(id) as { activity_id: number } | undefined
  return row?.activity_id
}

function requireRoomToken(getActivityId: (c: Context) => number | undefined) {
  return async (c: Context, next: Next) => {
    const activityId = getActivityId(c)
    if (!activityId) return c.json({ error: 'Nicht gefunden' }, 404)
    const token = c.req.header('X-Room-Token')
    if (!token) return c.json({ error: 'Room-Token fehlt' }, 401)
    const room = db.prepare(
      `SELECT id FROM activities WHERE id = ? AND room_token = ? AND (expires_at IS NULL OR expires_at > datetime('now'))`
    ).get(activityId, token)
    if (!room) return c.json({ error: 'Ungültiger Room-Token' }, 403)
    await next()
  }
}

if (MODE === 'saas') {
  app.use('/api/activities/:id', requireRoomToken((c) => Number(c.req.param('id'))))
  app.use('/api/activities/:id/*', requireRoomToken((c) => Number(c.req.param('id'))))
  app.use('/api/participants/:id', requireRoomToken((c) => activityIdOfParticipant(Number(c.req.param('id')))))
  app.use('/api/expenses/:id', requireRoomToken((c) => activityIdOfExpense(Number(c.req.param('id')))))
}

// ─── Activities ──────────────────────────────────────────────────────────────

app.get('/api/activities', (c) => {
  // Globales Listing gibt es nur im selfhosted-Modus — im saas-Modus würde es
  // fremde Gruppen aller Nutzer offenlegen.
  if (MODE === 'saas') return c.json({ error: 'Nicht verfügbar' }, 403)
  const activities = db.prepare('SELECT * FROM activities ORDER BY created_at DESC').all()
  return c.json(activities)
})

app.post('/api/activities', async (c) => {
  if (MODE === 'saas') return c.json({ error: 'Nicht verfügbar, nutze /api/rooms' }, 403)
  const body = await readJsonObject(c)
  if (!body) return c.json({ error: 'Ungültiger JSON-Body' }, 400)
  const parsed = parseName(body.name)
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const { name } = parsed
  const result = db.prepare('INSERT INTO activities (name) VALUES (?)').run(name)
  const activity = db.prepare('SELECT * FROM activities WHERE id = ?').get(result.lastInsertRowid)
  return c.json(activity, 201)
})

app.delete('/api/activities/:id', (c) => {
  const id = Number(c.req.param('id'))
  db.prepare('DELETE FROM activities WHERE id = ?').run(id)
  return c.json({ ok: true })
})

// ─── Participants ────────────────────────────────────────────────────────────

app.get('/api/activities/:id/participants', (c) => {
  const id = Number(c.req.param('id'))
  return c.json(db.prepare('SELECT * FROM participants WHERE activity_id = ?').all(id))
})

app.post('/api/activities/:id/participants', async (c) => {
  const activity_id = Number(c.req.param('id'))
  const body = await readJsonObject(c)
  if (!body) return c.json({ error: 'Ungültiger JSON-Body' }, 400)
  const parsed = parseName(body.name)
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const { name } = parsed
  const { n } = db.prepare('SELECT COUNT(*) as n FROM participants WHERE activity_id = ?').get(activity_id) as { n: number }
  if (n >= MAX_PARTICIPANTS) return c.json({ error: `Höchstens ${MAX_PARTICIPANTS} Teilnehmer pro Gruppe` }, 409)
  const result = db.prepare('INSERT INTO participants (activity_id, name) VALUES (?, ?)').run(activity_id, name)
  return c.json(db.prepare('SELECT * FROM participants WHERE id = ?').get(result.lastInsertRowid), 201)
})

app.delete('/api/participants/:id', (c) => {
  db.prepare('DELETE FROM participants WHERE id = ?').run(Number(c.req.param('id')))
  return c.json({ ok: true })
})

// ─── Expenses ────────────────────────────────────────────────────────────────

app.get('/api/activities/:id/expenses', (c) => {
  const id = Number(c.req.param('id'))
  return c.json(db.prepare(`
    SELECT e.*, p.name as paid_by_name FROM expenses e
    JOIN participants p ON e.paid_by = p.id
    WHERE e.activity_id = ? ORDER BY e.created_at DESC
  `).all(id))
})

app.post('/api/activities/:id/expenses', async (c) => {
  const activity_id = Number(c.req.param('id'))
  const body = await readJsonObject(c)
  if (!body) return c.json({ error: 'Ungültiger JSON-Body' }, 400)
  const { paid_by, amount } = body
  const description = body.description ?? ''
  if (!Number.isInteger(paid_by) || !isValidAmount(amount)) return c.json({ error: 'Ungültige Ausgabe' }, 400)
  if (typeof description !== 'string' || description.length > 200) return c.json({ error: 'Ungültige Ausgabe' }, 400)
  const payer = db.prepare('SELECT id FROM participants WHERE id = ? AND activity_id = ?').get(paid_by, activity_id)
  if (!payer) return c.json({ error: 'Zahler gehört nicht zu dieser Gruppe' }, 400)
  const { n } = db.prepare('SELECT COUNT(*) as n FROM expenses WHERE activity_id = ?').get(activity_id) as { n: number }
  if (n >= MAX_EXPENSES) return c.json({ error: `Höchstens ${MAX_EXPENSES} Ausgaben pro Gruppe` }, 409)
  const result = db.prepare(
    'INSERT INTO expenses (activity_id, paid_by, amount, description) VALUES (?, ?, ?, ?)'
  ).run(activity_id, paid_by, amount, description)
  return c.json(db.prepare(`
    SELECT e.*, p.name as paid_by_name FROM expenses e
    JOIN participants p ON e.paid_by = p.id WHERE e.id = ?
  `).get(result.lastInsertRowid), 201)
})

app.delete('/api/expenses/:id', (c) => {
  db.prepare('DELETE FROM expenses WHERE id = ?').run(Number(c.req.param('id')))
  return c.json({ ok: true })
})

// ─── Balances ────────────────────────────────────────────────────────────────

app.get('/api/activities/:id/balances', (c) => {
  const id = Number(c.req.param('id'))
  const participants = db.prepare('SELECT * FROM participants WHERE activity_id = ? ORDER BY id').all(id) as Array<{ id: number; name: string }>
  const expenses = db.prepare('SELECT * FROM expenses WHERE activity_id = ?').all(id) as Array<{ paid_by: number; amount: number }>

  if (participants.length === 0) return c.json({ balances: [], settlements: [], total: 0 })

  // Alles in ganzen Cent rechnen, damit Anteile, Salden und Settlements exakt aufgehen
  const paid = new Map<number, number>(participants.map(p => [p.id, 0]))
  let total = 0
  for (const e of expenses) {
    const amount = Math.round(e.amount * 100)
    total += amount
    paid.set(e.paid_by, (paid.get(e.paid_by) ?? 0) + amount)
  }

  // Restcent geht an die ersten Teilnehmer (nach id), damit die Anteile genau total ergeben
  const base = Math.floor(total / participants.length)
  const rest = total - base * participants.length
  const rows = participants.map((p, i) => {
    const share = base + (i < rest ? 1 : 0)
    const paidCents = paid.get(p.id) ?? 0
    return { id: p.id, name: p.name, paid: paidCents, share, net: paidCents - share }
  })

  const creditors = rows.filter(r => r.net > 0).map(r => ({ name: r.name, amount: r.net }))
  const debtors   = rows.filter(r => r.net < 0).map(r => ({ name: r.name, amount: -r.net }))

  const settlements: Array<{ from: string; to: string; amount: number }> = []
  let i = 0, j = 0
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].amount, creditors[j].amount)
    settlements.push({ from: debtors[i].name, to: creditors[j].name, amount: pay / 100 })
    debtors[i].amount -= pay
    creditors[j].amount -= pay
    if (debtors[i].amount === 0) i++
    if (creditors[j].amount === 0) j++
  }

  return c.json({
    balances: rows.map(r => ({ id: r.id, name: r.name, paid: r.paid / 100, share: r.share / 100, net: r.net / 100 })),
    settlements,
    total: total / 100,
  })
})

// ─── Frontend ────────────────────────────────────────────────────────────────

app.use('/*', serveStatic({ root: join(__dirname, '../../frontend/dist') }))

export default app

if (process.env.NODE_ENV !== 'test') {
  const server = serve({ fetch: app.fetch, port: PORT }, () => {
    console.log(`[DIVIDE] Server running on http://localhost:${PORT} (mode: ${MODE})`)
  })

  // `docker stop`: laufende Anfragen beenden, dann die Datenbank sauber schließen
  const shutdown = () => {
    const close = () => { db.close(); process.exit(0) }
    server.close(close)
    setTimeout(close, 5000).unref()
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}
