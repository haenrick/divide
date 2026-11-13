// Mailversand über den Taubenschlag (https://taubenschlag.divide-it.app),
// den zentralen Mail-Hub. Ohne TAUBENSCHLAG_URL und TAUBENSCHLAG_API_KEY
// werden keine Mails verschickt (z. B. lokal oder selfhosted).

const URL_BASE = process.env.TAUBENSCHLAG_URL
const API_KEY = process.env.TAUBENSCHLAG_API_KEY
const TIMEOUT_MS = 15_000
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

export const mailEnabled = Boolean(URL_BASE && API_KEY)

if (mailEnabled && !URL_BASE!.startsWith('https://') && !LOCAL_HOSTS.includes(new URL(URL_BASE!).hostname)) {
  console.warn(`Taubenschlag: ${URL_BASE} ist nicht https, der API-Key würde unverschlüsselt übertragen`)
}

export interface Mail {
  from: string
  to: string
  subject: string
  html: string
  text: string
  // Gleicher Key = nie doppelt versendet (Retries sind gefahrlos).
  idempotencyKey?: string
}

// Wirft bei Fehlern. Aufrufer entscheiden, ob ein Fehler kritisch ist.
export async function sendMail(mail: Mail): Promise<{ id: string }> {
  if (!mailEnabled) throw new Error('Taubenschlag ist nicht konfiguriert')

  const headers = new Headers({ Authorization: `Bearer ${API_KEY}`, 'Content-Type': 'application/json' })
  if (mail.idempotencyKey) headers.set('Idempotency-Key', mail.idempotencyKey)

  const response = await fetch(new URL('api/emails', URL_BASE!.endsWith('/') ? URL_BASE! : `${URL_BASE}/`), {
    method: 'POST',
    headers,
    body: JSON.stringify({ from: mail.from, to: mail.to, subject: mail.subject, html: mail.html, text: mail.text }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
    redirect: 'error', // der API-Key darf nie an einen anderen Host gehen
  })

  const body = (await response.json().catch(() => ({}))) as { id?: string; message?: string; name?: string }
  if (!response.ok) throw new Error(`Taubenschlag ${response.status} ${body.name ?? ''}: ${body.message ?? 'Fehler'}`.trim())
  return { id: String(body.id) }
}
