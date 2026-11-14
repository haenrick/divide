import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mailConfigStatus } from '../src/mail.ts'

test('beide Werte gesetzt: Mailversand aktiv', () => {
  const s = mailConfigStatus({ TAUBENSCHLAG_URL: 'https://taubenschlag.example', TAUBENSCHLAG_API_KEY: 'tb_x' })
  assert.equal(s.level, 'info')
  assert.match(s.message, /aktiv \(taubenschlag\.example\)/)
})

test('nichts gesetzt: Mailversand bewusst deaktiviert, keine Warnung', () => {
  const s = mailConfigStatus({})
  assert.equal(s.level, 'info')
  assert.match(s.message, /deaktiviert/)
})

test('Key leer (TAUBENSCHLAG_API_KEY=): Warnung nennt den Key', () => {
  const s = mailConfigStatus({ TAUBENSCHLAG_URL: 'https://taubenschlag.example', TAUBENSCHLAG_API_KEY: '' })
  assert.equal(s.level, 'warn')
  assert.match(s.message, /TAUBENSCHLAG_API_KEY/)
  assert.doesNotMatch(s.message, /TAUBENSCHLAG_URL/)
})

test('nur URL fehlt: Warnung nennt die URL', () => {
  const s = mailConfigStatus({ TAUBENSCHLAG_API_KEY: 'tb_x' })
  assert.equal(s.level, 'warn')
  assert.match(s.message, /TAUBENSCHLAG_URL/)
})

test('beide leer: Warnung nennt beide', () => {
  const s = mailConfigStatus({ TAUBENSCHLAG_URL: '', TAUBENSCHLAG_API_KEY: '' })
  assert.equal(s.level, 'warn')
  assert.match(s.message, /TAUBENSCHLAG_URL und TAUBENSCHLAG_API_KEY/)
})
