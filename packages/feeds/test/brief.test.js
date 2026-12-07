import assert from 'node:assert/strict'
import { test } from 'node:test'
import { briefNote, mailBrief, senderName } from '../lib/brief.js'

const NOW = Date.parse('2026-12-08T08:30:00+08:00')
const TZ = 'Asia/Singapore'

test('sender names drop the address', () => {
  assert.equal(senderName('Prof. Tan <tan@ntu.edu.sg>'), 'Prof. Tan')
  assert.equal(senderName('"SP Group" <bills@spgroup.com.sg>'), 'SP Group')
  assert.equal(senderName('<noreply@x.sg>'), 'noreply@x.sg')
})

test('mail part: what needs the user since the last brief, and dates in the coming week', () => {
  const alerts = [
    { messageId: 'a', subject: 'Interview slot', from: 'HR <hr@x.sg>', triage: 'action', alertedAt: NOW - 3600_000, items: [{ kind: 'appointment', title: '面试', date: '2026-12-10', time: '14:00' }] },
    { messageId: 'b', subject: 'Old', from: 'X', triage: 'action', alertedAt: NOW - 3 * 86_400_000 },
    { messageId: 'c', subject: 'Bill', from: 'SP', alertedAt: NOW - 3600_000, items: [{ kind: 'bill', title: '电费', date: '2026-12-08' }, { kind: 'bill', title: '电费', date: '2026-12-08' }] },
    { messageId: 'd', subject: 'Too far', from: 'Y', alertedAt: NOW, items: [{ kind: 'renewal', title: '护照', date: '2027-03-01' }, { kind: 'deadline', title: 'past', date: '2026-12-01' }, { kind: 'deadline', title: 'bad', date: 'soon' }] },
    { messageId: 'e', subject: 'Report due', from: 'Prof', alertedAt: NOW, deadline: '2026-12-12' },
  ]
  const mail = mailBrief(alerts, { now: NOW, since: NOW - 86_400_000, timeZone: TZ })
  assert.deepEqual(mail.todo.map(t => t.subject), ['Interview slot'], 'older than the last brief: not repeated')
  assert.deepEqual(mail.dates.map(d => [d.title, d.date]), [['电费', '2026-12-08'], ['面试', '2026-12-10'], ['Report due', '2026-12-12']])
})

test('the note: one overview line first, then mail, then news; nothing when there is nothing', () => {
  const news = { title: '今日 Top 2 · 12月8日', summary: '1.【新】A\n2.【新】B\n\n这是第一份每日 Top 5，明天起会和前一天比较。' }
  const empty = { todo: [], dates: [] }
  assert.equal(briefNote({ mail: empty, news: undefined, now: NOW, timeZone: TZ }), undefined)
  assert.equal(briefNote({ mail: undefined, news: undefined, now: NOW, timeZone: TZ }), undefined)

  const quiet = briefNote({ mail: empty, news, now: NOW, timeZone: TZ })
  assert.equal(quiet.title, '早报 · 12月8日')
  assert.match(quiet.summary, /^邮件没有要处理的；新闻 今日 Top 2\n\n【今日 Top 2】\n1\.【新】A/)

  const many = { todo: Array.from({ length: 6 }, (_, i) => ({ triage: 'action', subject: `S${i}`, from: 'F' })), dates: [] }
  const busy = briefNote({ mail: many, news, now: NOW, timeZone: TZ })
  assert.match(busy.summary, /^邮件 6 封要处理、0 个日期临近；新闻 今日 Top 2\n\n【邮件】\n· 处理：S0（F）/)
  assert.match(busy.summary, /· 处理：S3（F）\n  还有 2 封\n\n【今日 Top 2】/)
})
