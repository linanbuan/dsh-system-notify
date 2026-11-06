import { test } from 'node:test'
import assert from 'node:assert/strict'
import { oneLine, truncate, renderTemplate, composeNotification } from '../lib/format.js'

test('oneLine 把换行、制表符、零宽字符压成单空格', () => {
  assert.equal(oneLine('a\nb\tc'), 'a b c')
  assert.equal(oneLine('  a   b  '), 'a b')
  assert.equal(oneLine('a\u200bb'), 'a b')
  assert.equal(oneLine(undefined), '')
  assert.equal(oneLine(42), '42')
})

test('truncate 按字符截断并加省略号', () => {
  assert.equal(truncate('abcdef', 4), 'abc…')
  assert.equal(truncate('abc', 4), 'abc')
  assert.equal(truncate('abc', 0), '')
  assert.equal(truncate('abc', 1), '…')
  assert.equal(truncate('任意中文字符', 3), '任意…')
})

test('renderTemplate 填占位符，未知占位符原样保留', () => {
  assert.equal(renderTemplate('{a} / {b}', { a: '1', b: '2' }), '1 / 2')
  assert.equal(renderTemplate('{unknown}', {}), '{unknown}')
  assert.equal(renderTemplate('{a}', { a: 'x\ny' }), 'x y')
  assert.equal(renderTemplate('', {}), '')
})

test('composeNotification 按规则与上限产出通知', () => {
  const notification = composeNotification({
    rule: { title: '任务完成', body: '{session} 第 {turn} 轮已结束', tag: 'turn-completed', urgency: 'normal', scenario: 'default', id: 'turn-completed' },
    fields: { session: '修登录', turn: '3' },
    limits: { maxTitleChars: 20, maxBodyChars: 40 },
    idFactory: () => 'fixed',
  })
  assert.deepEqual(notification, {
    id: 'fixed',
    title: '任务完成',
    body: '修登录 第 3 轮已结束',
    tag: 'turn-completed',
    urgency: 'normal',
    scenario: 'default',
  })
})

test('正文超长会被截断，标题为空时给出兜底标题', () => {
  const notification = composeNotification({
    rule: { title: '   ', body: '{session}', tag: '', id: 'r', urgency: 'high', scenario: 'urgent' },
    fields: { session: 'x'.repeat(200) },
    limits: { maxTitleChars: 10, maxBodyChars: 20 },
  })
  assert.equal(notification.title, 'DSH 通知')
  assert.equal(notification.body.length, 20)
  assert.equal(notification.tag, 'r')
})
