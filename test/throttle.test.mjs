import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Throttle, inQuietHours } from '../lib/throttle.js'

/** 可控时钟。 */
function clockAt(start = 1_700_000_000_000) {
  let now = start
  return {
    now: () => now,
    advance: (ms) => {
      now += ms
    },
  }
}

test('第一次放行，窗口内的重复被 dedupe 拦下', () => {
  const clock = clockAt()
  const throttle = new Throttle({ dedupeWindowMs: 10_000, minIntervalMs: 0, maxPerMinute: 100 }, clock.now)
  assert.deepEqual(throttle.check({ dedupeKey: 'a', throttleKey: 't' }), { allow: true, reason: 'ok' })
  clock.advance(1000)
  assert.deepEqual(throttle.check({ dedupeKey: 'a', throttleKey: 't' }), { allow: false, reason: 'duplicate' })
  clock.advance(10_000)
  assert.equal(throttle.check({ dedupeKey: 'a', throttleKey: 't' }).allow, true)
  assert.equal(throttle.stats().suppressed.duplicate, 1)
})

test('不同 dedupeKey 受 minIntervalMs 限制', () => {
  const clock = clockAt()
  const throttle = new Throttle({ dedupeWindowMs: 0, minIntervalMs: 5000, maxPerMinute: 100 }, clock.now)
  assert.equal(throttle.check({ dedupeKey: 'one', throttleKey: 'same' }).allow, true)
  clock.advance(1000)
  assert.deepEqual(throttle.check({ dedupeKey: 'two', throttleKey: 'same' }), { allow: false, reason: 'interval' })
  clock.advance(4000)
  assert.equal(throttle.check({ dedupeKey: 'three', throttleKey: 'same' }).allow, true)
})

test('规则级冷却：intervalMs 覆盖全局最小间隔', () => {
  const clock = clockAt()
  const throttle = new Throttle({ dedupeWindowMs: 0, minIntervalMs: 1000, maxPerMinute: 100 }, clock.now)
  assert.equal(throttle.check({ dedupeKey: 'a', throttleKey: 'same', intervalMs: 300_000 }).allow, true)
  clock.advance(60_000)
  assert.deepEqual(throttle.check({ dedupeKey: 'b', throttleKey: 'same', intervalMs: 300_000 }), { allow: false, reason: 'interval' })
  clock.advance(240_000)
  assert.equal(throttle.check({ dedupeKey: 'c', throttleKey: 'same', intervalMs: 300_000 }).allow, true)
})

test('每分钟上限是滑动窗口', () => {
  const clock = clockAt()
  const throttle = new Throttle({ dedupeWindowMs: 0, minIntervalMs: 0, maxPerMinute: 3 }, clock.now)
  for (let index = 0; index < 3; index += 1) {
    clock.advance(10)
    assert.equal(throttle.check({ dedupeKey: 'k' + index, throttleKey: 'k' + index }).allow, true)
  }
  clock.advance(10)
  assert.deepEqual(throttle.check({ dedupeKey: 'k3', throttleKey: 'k3' }), { allow: false, reason: 'rate' })
  clock.advance(60_000)
  assert.equal(throttle.check({ dedupeKey: 'k4', throttleKey: 'k4' }).allow, true)
})

test('被拒绝的信号不占名额', () => {
  const clock = clockAt()
  const throttle = new Throttle({ dedupeWindowMs: 10_000, minIntervalMs: 0, maxPerMinute: 3 }, clock.now)
  throttle.check({ dedupeKey: 'a', throttleKey: 'a' })
  throttle.check({ dedupeKey: 'a', throttleKey: 'a' }) // duplicate
  throttle.check({ dedupeKey: 'a', throttleKey: 'a' }) // duplicate
  assert.equal(throttle.stats().allowed, 1)
  assert.equal(throttle.check({ dedupeKey: 'b', throttleKey: 'b' }).allow, true)
  assert.equal(throttle.check({ dedupeKey: 'c', throttleKey: 'c' }).allow, true)
  // 三次放行之后才到上限：那两次 duplicate 没有吃掉名额。
  assert.deepEqual(throttle.check({ dedupeKey: 'd', throttleKey: 'd' }), { allow: false, reason: 'rate' })
})

test('静音时段：普通通知被拦，高优先级按开关放行', () => {
  const midnight = new Date(2024, 0, 1, 23, 30, 0).getTime()
  const clock = () => midnight
  const strict = new Throttle({ quietHours: { start: '22:00', end: '07:00', allowHighSeverity: false } }, clock)
  assert.deepEqual(strict.check({ dedupeKey: 'a', throttleKey: 'a', urgency: 'high' }), { allow: false, reason: 'quiet' })

  const loose = new Throttle({ quietHours: { start: '22:00', end: '07:00', allowHighSeverity: true } }, clock)
  assert.equal(loose.check({ dedupeKey: 'a', throttleKey: 'a', urgency: 'high' }).allow, true)
  assert.equal(loose.check({ dedupeKey: 'b', throttleKey: 'b', urgency: 'normal' }).reason, 'quiet')
})

test('inQuietHours 支持跨零点与端点边界', () => {
  const at = (hour, minute) => new Date(2024, 5, 1, hour, minute, 0).getTime()
  assert.equal(inQuietHours(at(23, 0), '22:00', '07:00'), true)
  assert.equal(inQuietHours(at(3, 0), '22:00', '07:00'), true)
  assert.equal(inQuietHours(at(12, 0), '22:00', '07:00'), false)
  assert.equal(inQuietHours(at(22, 0), '22:00', '07:00'), true)
  assert.equal(inQuietHours(at(7, 0), '22:00', '07:00'), false)
  assert.equal(inQuietHours(at(9, 0), '09:00', '18:00'), true)
  assert.equal(inQuietHours(at(18, 0), '09:00', '18:00'), false)
  assert.equal(inQuietHours(at(9, 0), '', ''), false)
  assert.equal(inQuietHours(at(9, 0), '09:00', '09:00'), false)
})

test('reset 清空全部状态', () => {
  const clock = clockAt()
  const throttle = new Throttle({ dedupeWindowMs: 10_000, minIntervalMs: 1000, maxPerMinute: 5 }, clock.now)
  throttle.check({ dedupeKey: 'a', throttleKey: 'a' })
  throttle.reset()
  const stats = throttle.stats()
  assert.equal(stats.allowed, 0)
  assert.equal(stats.dedupeKeys, 0)
  assert.equal(throttle.check({ dedupeKey: 'a', throttleKey: 'a' }).allow, true)
})
