import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import * as main from './worker'
import { account, installFetch, lastStatusBar, quotaBody, statusBarUpdates, waitFor } from './testHelpers'
import { computeCredits, PACKAGE_CODE } from './credits'
import type { Handler } from './testHelpers'

test('review01 mixed summary and detail must agree', () => {
  const q = computeCredits(quotaBody(1234.5))
  assert.deepEqual([q.left, q.total], [1234.5, 2000])
})

test('review02 repeated ResourceId counts once, anonymous entries remain distinct', () => {
  const row = { PackageCode: PACKAGE_CODE.activity, Status: 0, CapacitySize: 40, CapacityRemain: 40 }
  const r = { ...row, ResourceId: 'A' }
  const q = computeCredits({ data: { resources: [r, r, row, row] } })
  assert.equal(q.left, 120)
})

test('review03 unlimited enterprise must not be a zero balance', () => {
  const q = computeCredits({ data: { limit_num: -1, used_num: 35 } })
  assert.equal(q.unlimited, true)
  assert.equal(q.left, null)
})
const initial = { account: account as unknown as JsonValue }
const secrets = { access_token: 'mock-A' }
const notChecked = { code: 0, data: { active: true, today_checked_in: false } }
const checked = { code: 0, data: { active: true, today_checked_in: true } }
const day = () => new Date().toLocaleDateString('sv-SE')
async function useWorker(handler: Handler, action: (w: any, h: any, f: any) => Promise<void>, storage: any = initial, settings: any = {}, creds: any = secrets) {
  const f = installFetch(handler)
  const h = mockHost({ storage, settings, secrets: creds })
  const w = await mountWorker(main, { host: h })
  try {
    if (creds.access_token)
      await waitFor(() => statusBarUpdates(h).length >= 2)
    await action(w, h, f)
  } finally {
    await w.deactivate()
    f.restore()
  }
}

test('review04 yesterday must not show as signed today after refresh', async () => {
  await useWorker(url => ({ body: url.includes('checkin') ? notChecked : quotaBody(100) }), async (w) => {
    const s = await w.request('quota.refresh')
    assert.notEqual(s.checkin.todayCheckedIn, true)
  }, { ...initial, checkin: { todayCheckedIn: true, checkedDate: '2020-01-01' } })
})

test('review05 switching accounts via browser cannot inherit balance or checkin on error', async () => {
  let switched = false
  await useWorker(url => {
    if (url.includes('auth/state'))
      return { body: { code: 0, data: { state: 's' } } }
    if (url.includes('auth/token'))
      return { body: { code: 0, data: { accessToken: 'mock-B' } } }
    if (url.includes('login/account')) {
      switched = true
      return { body: { code: 0, data: { uid: 'B' } } }
    }
    if (url.includes('checkin'))
      return { body: notChecked }
    return switched ? { status: 503, body: {} } : { body: quotaBody(321) }
  }, async (w, h) => {
    await w.command('workbuddy.login')
    await waitFor(() => h.data().storage.account?.uid === 'B' && !!h.data().storage.quota?.error)
    const s = await w.request('account.status')
    assert.deepEqual([s.account.uid, s.quota.left, s.checkin.todayCheckedIn], ['B', null, false])
  }, { ...initial, checkin: { todayCheckedIn: true, checkedDate: day() } })
})

test('review06 changed checkin hour must replace an earlier cached schedule', async () => {
  let storage: any
  const RealDate = Date
  const random = Math.random
  Math.random = () => 0.5
  const now = new RealDate(2026, 11, 19, 6, 0).getTime()
  globalThis.Date = class extends RealDate {
    constructor(...a: any[]) { super(...((a.length ? a : [now]) as [number])); }
    static now() { return now; }
  } as any
  try {
    await useWorker(url => ({ body: url.includes('checkin') ? notChecked : quotaBody(100) }), async (w, h) => {
      await waitFor(() => h.data().storage.checkin?.scheduleMinute != null)
      await w.request('settings.update', { key: 'checkinHour', value: 18 })
      storage = structuredClone(h.data().storage)
    }, initial, { autoCheckin: true, checkinHour: 8 })
    await useWorker(url => ({ body: url.includes('checkin') ? notChecked : quotaBody(100) }), async (w, h) => {
      await w.request('quota.refresh')
      const s = await w.request('account.status')
      assert.ok(s.checkin.scheduledMinute >= 1080 && s.checkin.scheduledMinute < 1110, JSON.stringify(s.checkin))
    }, storage, { autoCheckin: true, checkinHour: 18 })
  } finally {
    globalThis.Date = RealDate
    Math.random = random
  }
})

test('review07 explicit negative recheck must override business error hint', async () => {
  await useWorker(url => ({ body: url.includes('daily-checkin') ? { code: 10001, message: '已签到' } : url.includes('checkin') ? notChecked : quotaBody(50) }), async (w) => {
    const result = await w.request('checkin.run')
    assert.notEqual(result.status.checkin.todayCheckedIn, true)
  })
})

test('review08 code zero without data must not confirm checkin', async () => {
  await useWorker(url => ({ body: url.includes('daily-checkin') ? { code: 0 } : url.includes('checkin') ? notChecked : quotaBody(50) }), async (w) => {
    const result = await w.request('checkin.run')
    assert.notEqual(result.status.checkin.todayCheckedIn, true)
  })
})

test('review09 expired token must be visible even with cached balance', async () => {
  let n = 0
  await useWorker(() => ++n === 1 ? { body: quotaBody(321) } : { status: 401, body: {} }, async (w, h) => {
    const msg = await w.command('workbuddy.refresh')
    const bar = lastStatusBar(h)
    assert.ok(String(msg).includes('登录') && bar.tone !== 'neutral', JSON.stringify([msg, bar]))
  })
})

test('review10 unrecognized body must not overwrite good snapshot', async () => {
  let n = 0
  await useWorker(() => ++n === 1 ? { body: quotaBody(321) } : { body: { code: 0, data: {} } }, async (w) => {
    const s = await w.request('quota.refresh')
    assert.ok(s.quota.left === 321 && !!s.quota.error, JSON.stringify(s.quota))
  })
})

test('review11 late token after cancel must be discarded', async () => {
  await useWorker(() => ({ body: quotaBody(200) }), async (w, h) => {
    let resolveToken: any
    globalThis.fetch = async (input) => {
      const url = String(input)
      if (url.includes('auth/state'))
        return Response.json({ code: 0, data: { state: 'test' } })
      if (url.includes('auth/token'))
        return await new Promise(r => { resolveToken = r; })
      if (url.includes('login/account'))
        return Response.json({ code: 0, data: { uid: 'B' } })
      return Response.json(quotaBody(100))
    }
    await w.request('account.loginStart')
    await waitFor(() => !!resolveToken)
    await w.request('account.loginCancel')
    resolveToken(Response.json({ code: 0, data: { accessToken: 'mock-late' } }))
    await new Promise(r => setTimeout(r, 60))
    const s = await w.request('account.status')
    assert.equal(s.account.loggedIn, false)
  }, {}, {}, {})
})

test('review12 incomplete page must not be presented as complete', async () => {
  const row = { PackageCode: PACKAGE_CODE.activity, Status: 0, CapacitySize: 10, CapacityRemain: 10 }
  await useWorker((_url, init) => {
    const page = JSON.parse(String(init?.body)).PageNumber
    const Accounts = page === 1 ? Array.from({ length: 100 }, (_, i) => ({ ...row, ResourceId: i })) : [{ ...row, ResourceId: 100 }]
    return { body: { code: 0, data: { Response: { Data: { TotalCount: 101, Accounts } } } } }
  }, async (w) => {
    const s = await w.request('account.status')
    assert.equal(s.quota.error, null)
    assert.equal(s.quota.left, 1010)
  })
})
// Positive controls. Simulate the worker's interval without waiting in real time.
async function withClock(action: (advance: (minutes: number) => Promise<void>) => Promise<void>) {
  const RealDate = Date, interval = globalThis.setInterval
  let now = new RealDate(2026, 11, 19, 12, 0).getTime()
  let tick: (() => void) | undefined
  globalThis.Date = class extends RealDate {
    constructor(...args: any[]) { super(...((args.length ? args : [now]) as [number])); }
    static now() { return now; }
  } as any
  globalThis.setInterval = ((fn: any, delay: number, ...args: any[]) => {
    if (delay !== 30000)
      return interval(fn, delay, ...args)
    tick = fn
    return { unref() { } }
  }) as any
  try {
    await action(async (minutes) => {
      now += minutes * 60000
      assert.ok(tick)
      tick!()
      await new Promise(r => setTimeout(r, 20))
    })
  } finally {
    globalThis.Date = RealDate
    globalThis.setInterval = interval
  }
}

test('control A default timing, disabled checkin, change refresh interval in running worker', async () => {
  await withClock(async (advance) => {
    await useWorker(url => ({ body: url.includes('checkin') ? checked : quotaBody(150) }), async (w, h, f) => {
      const quotaCalls = () => f.calls.filter((c: any) => c.url.endsWith('get-user-resource')).length
      await advance(9)
      assert.equal(quotaCalls(), 1)
      await advance(1)
      assert.equal(quotaCalls(), 2)
      await w.request('settings.update', { key: 'refreshMinutes', value: 3 })
      await advance(2)
      assert.equal(quotaCalls(), 2)
      await advance(1)
      assert.equal(quotaCalls(), 3)
    })
  })
})

test('control B startup catch-up, 5-minute retry and same-day suppression', async () => {
  let daily = 0
  let signedNow = false
  await withClock(async (advance) => {
    await useWorker(url => {
      if (url.includes('daily-checkin')) {
        const first = ++daily === 1
        if (!first) signedNow = true
        return first ? { status: 503, body: {} } : { body: { code: 0, data: { credit: 30 } } }
      }
      if (url.includes('checkin'))
        return { body: signedNow ? checked : notChecked }
      return { body: quotaBody(100) }
    }, async (w, h) => {
      assert.equal(daily, 1)
      await advance(4)
      assert.equal(daily, 1)
      await advance(1)
      assert.equal(daily, 2)
      assert.equal((await w.request('account.status')).checkin.todayCheckedIn, true)
      await advance(60)
      assert.equal(daily, 2)
    }, initial, { autoCheckin: true, checkinHour: 8 })
  })
})

test('control C quota 401 renew and retry once with rotated tokens', async () => {
  await useWorker((url, init) => {
    if (url.includes('token/refresh'))
      return { body: { code: 0, data: { accessToken: 'mock-fresh', refreshToken: 'mock-rotated' } } }
    if ((init?.headers as any).Authorization === 'Bearer mock-fresh')
      return { body: url.includes('checkin') ? notChecked : quotaBody(150) }
    return { status: 401, body: {} }
  }, async (w, h, f) => {
    assert.equal((await w.request('account.status')).quota.left, 150)
    assert.equal(f.calls.filter((call: any) => call.url.endsWith('get-user-resource')).length, 2)
    assert.equal(f.calls.length, 4)
    assert.equal(h.data().secrets.refresh_token, 'mock-rotated')
  }, initial, {}, { ...secrets, refresh_token: 'mock-refresh' })
})

test('a midnight tick clears yesterday even with automatic check-in off', async () => {
  let checkinCalls = 0
  await withClock(async advance => {
    await useWorker(url => ({ body: url.includes('checkin') ? (++checkinCalls <= 2 ? checked : notChecked) : quotaBody(60) }), async (w,h,f) => {
      const signed = await w.request('checkin.sync')
      assert.equal(signed.checkin.todayCheckedIn, true)
      assert.ok(String(lastStatusBar(h).tooltip).includes('今日已签到'))
      await advance(12 * 60)
      const today = await w.request('account.status')
      assert.equal(today.checkin.todayCheckedIn, false)
      assert.equal(today.checkin.lastMessage, null)
      assert.ok(!String(lastStatusBar(h).tooltip).includes('今日已签到'))
      assert.ok(String(lastStatusBar(h).tooltip).includes('今日未签到'))
      assert.equal(f.calls.filter((call: any) => call.url.endsWith('daily-checkin')).length, 0)
    })
  })
})

test('renew on status 401, rotate credentials once, never submit during read-only sync', async () => {
  await useWorker((url, init) => {
    if (url.endsWith('/token/refresh')) return { body: {code: 0, data: {accessToken: 'renewed'}} }
    if (url.endsWith('checkin-activity-status')) {
      return (init?.headers as any).Authorization === 'Bearer renewed'
        ? {body: notChecked} : {status: 401, body: {}}
    }
    return {body: quotaBody(150)}
  }, async (w,h,f) => {
    const snapshot = await w.request('checkin.sync')
    assert.equal(snapshot.checkin.todayCheckedIn, false)
    assert.equal(lastStatusBar(h).tooltip, 'WorkBuddy · 剩余 150 积分（8%） · 今日未签到')
    assert.equal(h.data().secrets.access_token, 'renewed')
    assert.equal(f.calls.filter((call: any) => call.url.endsWith('/token/refresh')).length, 1)
    assert.equal(f.calls.length, 5)
    assert.ok(!f.calls.some((call: any) => call.url.endsWith('daily-checkin')))
  }, initial, {}, {...secrets, refresh_token:'valid'})
})

test('status bar stays compact without losing tiny or unknown balances', async () => {
  const values = [
    { CycleRemainCapacity: 2002.69, CycleTotalCapacity: 3537 },
    { CycleRemainCapacity: 0.01, CycleTotalCapacity: 3537 },
    { CycleRemainCapacity: 0, CycleTotalCapacity: 3537 },
    { CycleRemainCapacity: 88.5 }
  ]
  await useWorker(url => url.includes('checkin')
    ? {body: checked}
    : {body: {code: 0, data: {resourceSummary: {Packages: [values.shift()]}}}}, async (w,h) => {
    const first = lastStatusBar(h)
    assert.equal(first.text, '🐱 2,002.69')
    assert.equal(first.tooltip, 'WorkBuddy · 剩余 2,002.69 积分（57%） · 今日已签到')
    await w.request('quota.refresh')
    assert.equal(lastStatusBar(h).text, '🐱 0.01')
    assert.equal(lastStatusBar(h).tone, 'danger')
    await w.request('quota.refresh')
    assert.equal(lastStatusBar(h).text, '🐱 0')
    await w.request('quota.refresh')
    assert.equal(lastStatusBar(h).text, '🐱 88.5')
    assert.equal(lastStatusBar(h).tone, 'warning')
  })
})

test('gateway 403 leaves a clearly labeled cache without a renewal loop', async () => {
  let n = 0
  await useWorker(url => url.includes('checkin') ? {body:checked} : (++n === 1 ? {body:quotaBody(150)} : {status:403,body:{}}), async (w,h) => {
    const snapshot = await w.request('quota.refresh')
    assert.equal(n,2)
    assert.equal(snapshot.quota.left,150)
    assert.equal(snapshot.quota.needsLogin,false)
    assert.equal(lastStatusBar(h).text, '🐱 150 · 缓存')
    assert.equal(lastStatusBar(h).tooltip, 'WorkBuddy · 剩余 150 积分（8%，缓存） · 今日已签到')
    assert.equal(lastStatusBar(h).tone,'warning')
  }, initial, {}, {...secrets,refresh_token:'valid'})
})

test('an ambiguous check-in is confirmed by status without submitting twice', async () => {
  let submissions = 0
  await useWorker(url => {
    if (url.endsWith('daily-checkin')) {
      submissions++
      throw new Error('timeout after POST')
    }
    if (url.includes('checkin')) return {body:submissions ? checked : notChecked}
    return {body:quotaBody(50)}
  }, async w => {
    const result = await w.request('checkin.run')
    assert.equal(result.status.checkin.todayCheckedIn,true)
    assert.equal(result.outcome.kind,'already')
    assert.equal(submissions,1)
  })
})

test('missing today flag never triggers a write or promises an automatic retry while off', async () => {
  await useWorker(url => ({body:url.includes('checkin') ? {code:0,data:{}} : quotaBody(80)}), async(w,h,f) => {
    const result = await w.request('checkin.run')
    assert.equal(result.outcome.ok,false)
    assert.equal(result.status.checkin.nextRetryAt,null)
    assert.ok(!f.calls.some((call:any) => call.url.endsWith('daily-checkin')))
  })
})

test('enterprise without a limit preserves usage and never triggers a low balance warning', async () => {
  await useWorker(() => ({body:{code:0,data:{data:{limitNum:-1,usedNum:35}}}}), async (w,h) => {
    const snapshot = await w.request('account.status')
    assert.equal(snapshot.quota.unlimited,true)
    assert.equal(snapshot.quota.used,35)
    assert.equal(lastStatusBar(h).text,'🐱 ∞')
    assert.equal(lastStatusBar(h).tooltip,'WorkBuddy · 积分不限额')
    assert.equal(lastStatusBar(h).tone,'neutral')
  }, {account:{...account,enterpriseId:'E'}})
})

test('owner includes enterprise; a different enterprise cannot reuse the same uid snapshot', async () => {
  const owner = JSON.stringify([account.uid, 'X'])
  await useWorker(() => ({status:503,body:{}}), async w => {
    const snapshot = await w.request('account.status')
    assert.equal(snapshot.quota.left,null)
    assert.equal(snapshot.checkin.todayCheckedIn,null)
  }, {account:{...account,enterpriseId:'Y'},quota:{owner,left:600},
      checkin:{owner,stateDate:day(),checkedDate:day(),todayCheckedIn:true}})
})

test('concurrent manual refreshes share a single request',async () => {
  await useWorker(url => ({ body: url.includes('checkin') ? checked : quotaBody(100) }),async(w,h,f) => {
    await Promise.all([w.request('quota.refresh'), w.request('quota.refresh'), w.command('workbuddy.refresh')])
    assert.equal(f.calls.filter((call: any) => call.url.endsWith('get-user-resource')).length,2)
  })
})

test('incomplete continuation does not replace last good snapshot', async () => {
  let first = true
  await useWorker((_url,init) => {
    if (first) {
      first = false
      return {body:quotaBody(123)}
    }
    const page = JSON.parse(String(init?.body)).PageNumber
    const rows = page === 1 ? [{PackageCode:PACKAGE_CODE.activity,Status:0,CapacityRemain:12}] : []
    return {body:{data:{Response:{Data:{Accounts:rows,TotalCount:3}}}}}
  }, async w => {
    const snapshot = await w.request('quota.refresh')
    assert.ok(snapshot.quota.error)
    assert.equal(snapshot.quota.left,123)
  })
})
