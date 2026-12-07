import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findClashes, reminderPlan, renewalLead, zonedTime } from '../lib/admin.js'
import { findDates, findTimes, quoteSupport } from '../lib/dates.js'
import { extractMail, mailText, settle } from '../lib/extract.js'

const TZ = 'Asia/Singapore'
// Thursday 3 December 2026, 14:05 in Singapore.
const THU = zonedTime('2026-12-03', '14:05', TZ)
const dates = text => findDates(text, THU, TZ).map(d => d.date)

test('absolute dates in the usual shapes', () => {
  assert.deepEqual(dates('due 2026-12-15'), ['2026-12-15'])
  assert.deepEqual(dates('Submit by 10 December 2026, 23:59'), ['2026-12-10'])
  assert.deepEqual(dates('by Dec 10th'), ['2026-12-10'])
  assert.deepEqual(dates('截止日期：12月10日（周四）')[0], '2026-12-10')
  assert.deepEqual(dates('2027年1月5日前缴费'), ['2027-01-05'])
  assert.deepEqual(dates('payment due 12/01/2027'), ['2027-01-12']) // day first
  assert.deepEqual(dates('due 01/13/2027'), ['2027-01-13']) // month first only when it must be
  assert.deepEqual(dates('When 07-Dec-2026 10:00 AM'), ['2026-12-07']) // booking systems
})

test('a month and day with no year is the next one', () => {
  assert.deepEqual(dates('see you on 5 Jan'), ['2027-01-05'])
  assert.deepEqual(dates('expires 20 Nov'), ['2026-11-20']) // a month back stays this year (then dropped as past)
})

test('relative dates count from the day the mail arrived', () => {
  assert.deepEqual(dates('reply by tomorrow'), ['2026-12-04'])
  assert.deepEqual(dates('the competition ends in a week'), ['2026-12-10'])
  assert.deepEqual(dates('by Friday'), ['2026-12-04'])
  assert.deepEqual(dates('this Friday'), ['2026-12-04'])
  assert.deepEqual(dates('next Friday'), ['2026-12-11'])
  assert.deepEqual(dates('下周五之前'), ['2026-12-11'])
  assert.deepEqual(dates('本周五'), ['2026-12-04'])
  assert.deepEqual(dates('within 7 days'), ['2026-12-10'])
  assert.deepEqual(dates('3天内'), ['2026-12-06'])
  assert.deepEqual(dates('by the end of the month'), ['2026-12-31'])
})

test('times of day', () => {
  assert.deepEqual(findTimes('by 5pm').map(t => t.time), ['17:00'])
  assert.deepEqual(findTimes('at 2359hrs').map(t => t.time), ['23:59'])
  assert.deepEqual(findTimes('10:30 a.m.').map(t => t.time), ['10:30'])
  assert.deepEqual(findTimes('下午3点半').map(t => t.time), ['15:30'])
  assert.deepEqual(findTimes('S$12.50 due').map(t => t.time), []) // a price is not a time
  assert.deepEqual(findTimes('by midnight').map(t => t.time), ['23:59'])
})

test('quotes must come from the mail', () => {
  const source = 'Dear Alex,\nPlease submit the form by\n  10 December 2026, 5pm.\nThanks'
  assert.equal(quoteSupport('submit the form by 10 December 2026', source), 'exact')
  assert.equal(quoteSupport('Submit the form by 10 Dec 2026', source), false)
  assert.equal(quoteSupport('please submit form by 10 December 2026 5pm', source), 'loose')
  assert.equal(quoteSupport('due on 12 December 2026', source), false)
})

const mail = (body, extra = {}) => ({ id: 'm1', from: 'a@b.com', to: 'me@x.com', subject: 'Hi', receivedAt: THU, body, ...extra })

test('settle: a made-up date is dropped, a relative one is recomputed, a past one is dropped', () => {
  const m = mail('Please reply by next Friday. The talk was on 1 Dec. Fee: S$30 by 20 December.')
  const r = settle(
    {
      triage: 'reply',
      items: [
        { kind: 'deadline', title: '回复', quote: 'reply by next Friday', date: '2026-12-04' },
        { kind: 'appointment', title: '讲座', quote: 'The talk was on 1 Dec', date: '2026-12-01' },
        { kind: 'deadline', title: '交表', quote: 'submit the form by 8 Dec', date: '2026-12-08' },
        { kind: 'bill', title: '交费', quote: 'S$30 by 20 December', date: '2026-12-20', amount: 'S$30' },
      ],
    },
    m,
  )
  assert.equal(r.triage, 'action', 'an old-style "reply" counts as action')
  assert.deepEqual(
    r.items.map(i => [i.kind, i.date, i.dateFrom]),
    [
      ['deadline', '2026-12-11', 'rule_override'],
      ['bill', '2026-12-20', 'rule'],
    ],
  )
  assert.equal(r.items[1].amount, 'S$30')
  assert.deepEqual(r.dropped.map(d => d.reason).sort(), ['before_received', 'quote_not_in_mail'])
})

test('settle: a date the model worked out is not taken; one the mail states elsewhere is', () => {
  const m = mail('Your pass expires on 28 Feb 2027. Please renew it at least one month before expiry.')
  const r = settle(
    {
      triage: 'action',
      items: [
        { kind: 'deadline', title: '续签', quote: 'renew it at least one month before expiry', date: '2027-01-28' },
        { kind: 'renewal', title: '准证到期', quote: 'Please renew it', date: '2027-02-28' },
      ],
    },
    m,
  )
  assert.deepEqual(r.dropped.map(d => [d.reason, d.date]), [['date_not_in_mail', '2027-01-28']])
  assert.deepEqual(r.items.map(i => [i.kind, i.date, i.dateFrom]), [['renewal', '2027-02-28', 'model']])
})

test('settle: the time is kept only when the mail has it; triage stays the model\'s even with a dated item', () => {
  const r = settle({ triage: 'ignore', items: [{ kind: 'appointment', title: '面试', quote: 'interview on 9 Dec', date: '2026-12-09', time: '10:00' }] }, mail('Your interview on 9 Dec at 2pm.'))
  assert.equal(r.triage, 'ignore')
  assert.equal(r.items[0].time, undefined)
  const r2 = settle({ triage: 'action', items: [{ kind: 'appointment', title: '面试', quote: 'interview on 9 Dec', date: '2026-12-09', time: '14:00' }] }, mail('Your interview on 9 Dec at 2pm.'))
  assert.equal(r2.items[0].time, '14:00')
})

test('settle: PDF text counts as the mail', () => {
  const m = mail('Your bill is attached.', { attachments: [{ name: 'bill.pdf', text: 'Amount due S$84.20\nPayment due date 18 Dec 2026' }] })
  const r = settle({ triage: 'action', items: [{ kind: 'bill', title: '电费', quote: 'Payment due date 18 Dec 2026', date: '2026-12-18' }] }, m)
  assert.equal(r.items[0].date, '2026-12-18')
  assert.match(mailText(m, TZ), /--- PDF attachment: bill\.pdf ---/)
  assert.match(mailText(m, TZ), /Received: 2026-12-03 \(Thursday\) 14:05, Asia\/Singapore/)
})

test('extractMail runs one model call and settles it', async () => {
  const calls = []
  const llm = {
    stream(request) {
      calls.push(request)
      return (async function* () {
        yield { type: 'text-delta', text: '```json\n{"triage":"action","summary":"交作业","why":"截止","items":[{"kind":"deadline","title":"交作业","quote":"due this Sunday","date":"2026-12-07"}]}\n```' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const r = await extractMail({ llm, model: { provider: 'openai', model: 'm' }, mail: mail('Assignment 2 is due this Sunday.') })
  assert.equal(calls.length, 1)
  assert.deepEqual(r.items.map(i => i.date), ['2026-12-06'])
})

test('reminder plan by kind', () => {
  const plan = item => {
    const p = reminderPlan(item, THU, TZ)
    return [p.rule, p.remindAt && new Date(p.remindAt).toISOString()]
  }
  assert.deepEqual(plan({ kind: 'bill', date: '2026-12-18' }), ['bill-3d', '2026-12-15T01:00:00.000Z'])
  assert.deepEqual(plan({ kind: 'deadline', date: '2026-12-10', time: '23:59' }), ['deadline-1d', '2026-12-09T01:00:00.000Z'])
  assert.deepEqual(plan({ kind: 'appointment', date: '2026-12-09', time: '14:00' }), ['appointment-eve', '2026-12-08T12:00:00.000Z'])
  assert.deepEqual(plan({ kind: 'appointment', date: '2026-12-03', time: '18:00' }), ['appointment-2h', '2026-12-03T08:00:00.000Z'])
  assert.deepEqual(plan({ kind: 'renewal', title: '护照到期', date: '2027-09-01' }), ['renewal-passport-180d', '2027-03-05T01:00:00.000Z'])
  assert.equal(plan({ kind: 'renewal', title: 'Spotify subscription', date: '2026-12-04' })[0], 'renewal-subscription-3d-soon')
  assert.equal(reminderPlan({ kind: 'bill', date: '2026-12-01' }, THU, TZ).late, true)
  assert.equal(renewalLead('Student Pass expiry').rule, 'renewal-pass-60d')
})

test('same-day clashes with 目标 and with each other', () => {
  const items = [
    { title: 'A', date: '2026-12-10' },
    { title: 'B', date: '2026-12-10' },
    { title: 'C', date: '2026-12-11' },
  ]
  const reminders = [
    { title: '交报告', dueDate: '2026-12-11', completed: false },
    { title: '旧事', dueDate: '2026-12-10', completed: true },
    { title: '任务', dueAt: zonedTime('2026-12-10', '09:00', TZ), task: 'x', completed: false },
  ]
  assert.deepEqual(findClashes(items, reminders, TZ), [['B'], ['A'], ['交报告']])
})

test('voice: only the user\'s own words, and the guide carries the note', async () => {
  const { ownWords } = await import('../lib/voice.js')
  const { gmailGuide } = await import('../lib/index.js')
  assert.equal(ownWords('Hi Prof,\nThanks!\nBest,\nL\n\nOn Mon, 1 Dec 2026, Tan wrote:\n> old text'), 'Hi Prof,\nThanks!\nBest,\nL')
  assert.equal(ownWords('好的，收到\n\n在 2026年12月1日 写道：\n原文'), '好的，收到')
  assert.match(gmailGuide('me@x.com', { enabled: true, everyMinutes: 15 }, '- Signs off "Best, L"'), /How the user writes email[\s\S]*Signs off "Best, L"/)
  assert.doesNotMatch(gmailGuide('me@x.com', { enabled: true, everyMinutes: 15 }), /How the user writes/)
})
