import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from './panel'
import * as worker from './worker'
import { account, installFetch, quotaBody, waitFor } from './testHelpers'
import { computeCredits, PACKAGE_CODE } from './credits'
import { fetchRecentUsage, parseCheckinStatus } from './workbuddy'
import { DEFAULT_SETTINGS, EMPTY_CHECKIN_VIEW, EMPTY_LOGIN } from './types'
import type { StatusView } from './types'

const auth = { accessToken: 'mock', uid: 'U', enterpriseId: null, domain: null }
const now = new Date(2026, 11, 19, 11, 30)
const usage = { requestTime: '2026-12-18 08:10:00', credit: '1.25', model: 'test-model', input: 'private', inputTrunc: 'secret' }
const entry = (id: number) => ({
  ResourceId: id, PackageCode: PACKAGE_CODE.activity, Status: 0, PackageName: '活动积分包',
  AccountAttributes: [{ Key: 'grantReason', Value: '签到奖励 ' + id }],
  CapacitySize: 100, CapacityRemain: 40, ExpiredTime: new Date(Date.now() + (id + 8) * 86400000).toISOString()
})

function sample(): StatusView {
  const resources = Array.from({ length: 6 }, (_, i) => entry(6 - i))
  return {
    account: { ...account, loggedIn: true },
    quota: { ...computeCredits({ data: { resources } }), fetchedAt: Date.now(), error: null },
    checkin: { ...EMPTY_CHECKIN_VIEW, todayCheckedIn: true, streakDays: 14, dailyCredit: 10,
      todayCredit: 30 },
    settings: { ...DEFAULT_SETTINGS }, login: { ...EMPTY_LOGIN }, statusBarText: '240'
  }
}

test('active packages use the same deduplication and selected base as the balance', () => {
  const rows = [
    entry(1), entry(1),
    { ...entry(2), PackageCode: PACKAGE_CODE.proMon },
    { ...entry(3), PackageCode: PACKAGE_CODE.flagship }
  ]
  const result = computeCredits({ data: { resources: rows } })
  assert.equal(result.groups[0].packages?.length, 1)
  assert.equal(result.groups[0].packages?.[0].name, '签到奖励 3')
  assert.equal(result.groups[1].packages?.length, 1)
  assert.equal(result.left, 80)
})

test('recent usage requests five rows, limits fields and normalizes numbers and timestamps', async () => {
  const fetch = installFetch(() => ({ body: { code: 0, data: { data: Array(8).fill(usage) } } }))
  try {
    const data = await fetchRecentUsage(auth, now)
    assert.equal(data.length, 5)
    assert.deepEqual(data[0], { model: 'test-model', time: new Date(2026,11,18,8,10).getTime(), credit: 1.25 })
    const call = fetch.calls[0]
    assert.equal(call.url, 'https://copilot.tencent.com/billing/meter/get-user-request-usage')
    assert.equal((call.init?.headers as Record<string,string>)['X-Client-Platform'], 'workbuddy')
    assert.deepEqual(JSON.parse(String(call.init?.body)), {
      startTime: '2026-11-20 00:00:00', endTime: '2026-12-19 23:59:59', pageNum: 1, pageSize: 5
    })
  } finally { fetch.restore() }
})

test('overview matches WorkBuddy used amounts, remaining percentages, dates and fill direction', async () => {
  const snapshot = sample()
  const quota = computeCredits({ data: { resources: [
    { Status: 0, PackageCode: PACKAGE_CODE.proMon, CapacitySize: 500, CapacityRemain: 52.69,
      CycleEndTime: '2026-12-31 23:59:59', CycleResetTime: '2027-01-01 00:00:00' },
    { Status: 0, PackageCode: PACKAGE_CODE.activity, CapacitySize: 3037, CapacityRemain: 1950,
      DeductionEndTime: '2027-01-01 00:02:29' }
  ] } }, now.getTime())
  snapshot.quota = { ...quota, fetchedAt: now.getTime(), error: null }
  const view = await mount(panel, { host: mockHost({ requests: { 'account.status': snapshot } }) })
  try {
    const tree = JSON.stringify(view.tree())
    assert.ok(tree.includes('积分概览') && tree.includes('消耗明细'))
    assert.ok(!tree.includes('日历') && !tree.includes('查看已过期积分包'))
    for (const line of ['套餐基础积分', '下次刷新时间 2026/12/31 23:59:59', '已使用 447.31/500', '剩余11%',
      '平台奖励积分', '最近到期时间 2027/01/01 00:02:29', '已使用 1087/3037', '剩余64%']) {
      assert.ok(view.find({ text: line }), line)
    }
    const widths = [...tree.matchAll(/"width":"(\d+%)"/g)].map(match => match[1])
    assert.deepEqual(widths, ['43%', '89%', '36%'])
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})

test('today reward remains available independently of date history', () => {
  const parsed = parseCheckinStatus({ today_checked_in: true, today_credit: '88', checkin_dates: ['2026-12-01'] })
  assert.equal(parsed.todayCredit, 88)
  assert.ok(!('calendar' in parsed))
})

test('overview opens and pages through current reward details', async () => {
  const view = await mount(panel, { host: mockHost({ requests: { 'account.status': sample() } }) })
  try {
    await view.press({ text: '查看明细 ›' })
    assert.ok(view.find({ text: '签到奖励 1' }))
    assert.equal(view.find({ text: '签到奖励 6' }), null)
    await view.press({ text: '下一页' })
    assert.ok(view.find({ text: '签到奖励 6' }))
    await view.press({ text: '收起明细 ‹' })
    assert.equal(view.find({ text: '签到奖励 6' }), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})

test('tabs render overview and usage; account switches evict results', async () => {
  let calls = 0
  const first = sample()
  const view = await mount(panel, { theme: 'light', host: mockHost({ requests: {
    'account.status': first,
    'usage.recent': () => [{ model: '记录' + ++calls, time: Date.now(), credit: 1.25 }]
  } }) })
  try {
    assert.equal(calls, 0)
    await view.press({ text: '消耗明细' })
    assert.ok(view.find({ text: '记录1' }))
    await view.press({ text: '积分概览' })
    await view.press({ text: '消耗明细' })
    assert.equal(calls, 1)
    await view.post('status.changed', { ...first, account: { ...first.account, uid: 'new' } })
    assert.equal(view.find({ text: '记录1' }), null)
    await view.press({ text: '消耗明细' })
    assert.ok(view.find({ text: '记录2' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})

test('usage errors remain local to the tab and allow retry', async () => {
  let retry = false
  const view = await mount(panel, { host: mockHost({ requests: {
    'account.status': sample(),
    'usage.recent': () => {
      if (!retry) throw new Error('网络不可用')
      return []
    }
  } }) })
  try {
    await view.press({ text: '消耗明细' })
    assert.ok(view.find({ text: '重试' }))
    retry = true
    await view.press({ text: '重试' })
    assert.ok(view.find({ text: /近 30 天没有消耗记录/ }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('worker keeps usage ephemeral, and never signs on sync', async () => {
  const f = installFetch(url => {
    if (url.endsWith('get-user-request-usage')) return { body: { code:0, data: { data:[usage] } } }
    if (url.endsWith('checkin-activity-status')) return { body: { code:0, data: { today_checked_in:true, daily_credit:10 } } }
    return {body:quotaBody(120)}
  })
  const host = mockHost({ storage:{account},secrets:{access_token:'mock'} })
  const w = await mountWorker(worker, {host})
  try {
    await waitFor(() => Boolean(host.data().storage.quota))
    const snapshot = await w.request('checkin.sync')
    assert.equal(snapshot.checkin.todayCheckedIn, true)
    const result = await w.request('usage.recent')
    assert.equal(result[0].model, 'test-model')
    assert.ok(!JSON.stringify(result).includes('private'))
    assert.ok(!JSON.stringify(host.data().storage).includes('test-model'))
    assert.ok(!f.calls.some(c => c.url.endsWith('/daily-checkin')))
    const logout = await w.request('account.logout')
    assert.equal(logout.checkin.todayCheckedIn, null)
  } finally { await w.deactivate(); f.restore() }
})
