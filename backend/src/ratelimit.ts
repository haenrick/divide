import { isIPv4, isIPv6 } from 'net'

// Schlüssel für Rate-Limits: IPv4 unverändert, IPv4-mapped (::ffff:1.2.3.4) als
// IPv4, IPv6 als /64-Netz, weil ein einzelner Anschluss ein ganzes /64 bekommt.
export function ipKey(raw: string): string {
  const ip = raw.trim().replace(/^\[(.*)\]$/, '$1').replace(/%.*$/, '')
  if (!isIPv6(ip)) return ip

  // Eingebettete IPv4-Schreibweise am Ende in zwei Hex-Gruppen umrechnen
  const groups = (s: string) => s.split(':').filter(Boolean).flatMap(g => {
    if (!isIPv4(g)) return [parseInt(g, 16)]
    const [a, b, c, d] = g.split('.').map(Number)
    return [a * 256 + b, c * 256 + d]
  })
  const [head, tail] = ip.split('::')
  const left = groups(head)
  const right = tail === undefined ? [] : groups(tail)
  const all = [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right]

  if (all.slice(0, 5).every(g => g === 0) && all[5] === 0xffff) {
    return [all[6] >> 8, all[6] & 255, all[7] >> 8, all[7] & 255].join('.')
  }
  return `${all.slice(0, 4).map(g => g.toString(16)).join(':')}::/64`
}

// Zähler mit festem Zeitfenster pro Schlüssel, im Speicher (ein Prozess)
export class WindowCounter {
  private hits = new Map<string, { n: number; reset: number }>()

  constructor(private limit: number, private windowMs: number) {}

  get size() { return this.hits.size }

  isFull(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key)
    return h !== undefined && h.reset > now && h.n >= this.limit
  }

  hit(key: string, now = Date.now()) {
    for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k)
    const h = this.hits.get(key)
    if (h) h.n++
    else this.hits.set(key, { n: 1, reset: now + this.windowMs })
  }
}

const HOUR_MS = 60 * 60_000
export const MAILS_PER_IP_PER_HOUR = 5
export const MAILS_PER_RECIPIENT_PER_DAY = 3
export const MAILS_TOTAL_PER_DAY = 100

const mailsByIp = new WindowCounter(MAILS_PER_IP_PER_HOUR, HOUR_MS)
const mailsByRecipient = new WindowCounter(MAILS_PER_RECIPIENT_PER_DAY, 24 * HOUR_MS)
const mailsTotal = new WindowCounter(MAILS_TOTAL_PER_DAY, 24 * HOUR_MS)

// Zählt einen Versandversuch und gibt null zurück. Ist ein Limit erreicht, wird
// nichts gezählt und der Name des Limits zurückgegeben (fürs Log).
export function takeMailSlot(ip: string, recipient: string): string | null {
  const to = recipient.toLowerCase()
  if (mailsByIp.isFull(ip)) return 'pro IP'
  if (mailsByRecipient.isFull(to)) return 'pro Empfänger'
  if (mailsTotal.isFull('total')) return 'gesamt'
  mailsByIp.hit(ip)
  mailsByRecipient.hit(to)
  mailsTotal.hit('total')
  return null
}
