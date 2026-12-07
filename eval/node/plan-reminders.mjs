// When Circle would remind the user of each item (packages/gmail/lib/admin.js reminderPlan), so the
// evaluation of module E uses the product's own rules for gold and predicted items alike.
//
//   echo '[{"key":"…","item":{"kind":"bill","title":"…","date":"2026-12-18"},"now":1796346000000}]' | node plan-reminders.mjs [--tz Asia/Singapore]
// prints [{"key":"…","remindAt":…,"rule":"bill-3d","late":false}]
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { reminderPlan } from '../../packages/gmail/lib/admin.js'

const { values: opts } = parseArgs({ options: { tz: { type: 'string', default: 'Asia/Singapore' } } })
const requests = JSON.parse(readFileSync(0, 'utf8') || '[]')
const out = requests.map(({ key, item, now }) => {
  try {
    const plan = reminderPlan(item, now, opts.tz)
    return { key, remindAt: plan.remindAt ?? null, rule: plan.rule ?? null, late: Boolean(plan.late) }
  } catch (error) {
    return { key, remindAt: null, rule: null, late: false, error: error.message }
  }
})
process.stdout.write(JSON.stringify(out))
