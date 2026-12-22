import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ipKey, WindowCounter } from '../src/ratelimit.ts'

test('ipKey: IPv6 zählt pro /64, IPv4-mapped als IPv4', () => {
  assert.equal(ipKey('1.2.3.4'), '1.2.3.4')
  assert.equal(ipKey('::ffff:1.2.3.4'), '1.2.3.4')
  assert.equal(ipKey('::FFFF:102:304'), '1.2.3.4')
  assert.equal(ipKey('0:0:0:0:0:ffff:1.2.3.4'), '1.2.3.4')
  const net = ipKey('2001:db8:1:2::1')
  assert.equal(net, '2001:db8:1:2::/64')
  assert.equal(ipKey('2001:0DB8:0001:0002:ffff:eeee:dddd:cccc'), net)
  assert.notEqual(ipKey('2001:db8:1:3::1'), net)
  assert.equal(ipKey('::1'), '0:0:0:0::/64')
  assert.equal(ipKey('fe80::1%eth0'), 'fe80:0:0:0::/64')
  assert.equal(ipKey('unknown'), 'unknown')
})

test('WindowCounter: Limit gilt pro Schlüssel und Fenster, abgelaufene Einträge verschwinden', () => {
  const c = new WindowCounter(2, 1000)
  c.hit('a', 0); assert.equal(c.isFull('a', 0), false)
  c.hit('a', 10); assert.equal(c.isFull('a', 999), true)
  assert.equal(c.isFull('b', 999), false)
  assert.equal(c.isFull('a', 1000), false)
  c.hit('b', 1000)
  assert.equal(c.size, 1)
})
