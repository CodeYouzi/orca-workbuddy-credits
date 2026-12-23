import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue } from 'orca'
import * as main from './worker'
import { account, installFetch, lastStatusBar, quotaBody, statusBarUpdates, waitFor } from './testHelpers'
import type { AccountRecord } from './types'

test('status bar shows the WorkBuddy cat icon and remaining credits; clicking opens the panel; refresh and check-in work', async () => {
  let quotaCalls = 0
  let dailyCheckinCalls = 0
  let checkedIn = false
  let streakDays = 2
  const fetcher = installFetch((url) => {
    if (url.endsWith('/v2/billing/meter/get-user-resource')) {
      quotaCalls += 1
      return { body: quotaBody(quotaCalls === 1 ? 1234.5 : 1334.5) }
    }
    if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
      return { body: { code: 0, data: { today_checked_in: checkedIn, active: true, streak_days: streakDays, daily_credit: 100 } } }
    }
    if (url.endsWith('/v2/billing/meter/daily-checkin')) {
      dailyCheckinCalls += 1
      checkedIn = true
      streakDays = 3
      return { body: { code: 0, msg: 'OK', data: { success: true, credit: 100, streak_days: 3 } } }
    }
    throw new Error(`unexpected url: ${url}`)
  })

  try {
    const host = mockHost({
      settings: { autoCheckin: false },
      storage: { account: account as unknown as JsonValue },
      secrets: { access_token: 'tok-1', refresh_token: 'ref-1' }
    })
    const worker = await mountWorker(main, { host })

    // The first quota refresh runs in the background right after activation.
    await waitFor(() => statusBarUpdates(host).some((call) => call.text === '🐱 1,234.5 · 未签到'))
    const last = lastStatusBar(host)
    assert.equal(last.id, 'credits')
    assert.equal(last.tone, 'neutral')
    assert.equal(last.text, '🐱 1,234.5 · 未签到')
    assert.equal(last.icon, undefined)
    assert.equal(last.tooltip, 'WorkBuddy · 剩余 1,234.5 积分（62%） · 今日未签到')

    // The gateway request carried the expected auth headers and body.
    const quotaCall = fetcher.calls.find((call) => call.url.endsWith('/get-user-resource'))
    assert.ok(quotaCall, 'quota endpoint was requested')
    const quotaHeaders = quotaCall.init?.headers as Record<string, string>
    assert.equal(quotaHeaders.Authorization, 'Bearer tok-1')
    assert.equal(quotaHeaders['X-User-Id'], 'uid-1')
    assert.equal(quotaHeaders['X-Domain'], 'www.workbuddy.cn')
    assert.ok(String(quotaHeaders['User-Agent']).includes('Chrome/'))
    assert.deepEqual(JSON.parse(String(quotaCall.init?.body)), {
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      OnlyValidPeriod: true
    })

    // Status bar click opens the panel and never starts a login or refresh.
    const opened = await worker.command('workbuddy.openPanel')
    assert.equal(opened, '已打开右侧 WorkBuddy 积分面板')
    assert.equal(fetcher.calls.some((call) => call.url.includes('/auth/state')), false)
    assert.equal(lastStatusBar(host).text, '🐱 1,234.5 · 未签到')

    // Command palette refresh.
    const refreshed = await worker.command('workbuddy.refresh')
    assert.equal(refreshed, 'WorkBuddy 剩余 1,334.5 积分 · 今日未签到')
    assert.equal(lastStatusBar(host).text, '🐱 1,334.5 · 未签到')

    // Command palette check-in signs in once and refreshes the balance.
    const checkin = await worker.command('workbuddy.checkin')
    assert.equal(checkin, '签到成功 +100 积分（连续 3 天）')
    assert.equal(dailyCheckinCalls, 1)
    assert.equal((host.data().storage.checkin as Record<string, unknown>).lastMessage, '签到成功 +100 积分')
    assert.equal(lastStatusBar(host).text, '🐱 1,334.5')
    assert.equal(lastStatusBar(host).tooltip, 'WorkBuddy · 剩余 1,334.5 积分（67%） · 今日已签到')
    assert.ok(host.data().storage.checkin, 'check-in state was persisted')

    const notifications = host.callsOf('notifications.show') as Array<Record<string, unknown>>
    assert.ok(notifications.some((call) => call.title === 'WorkBuddy 签到成功'))
    assert.ok(notifications.some((call) => call.title === 'WorkBuddy 积分' && String(call.body).includes('1,334.5')))

    // A second check-in the same day finds today already signed; daily-checkin is not called again.
    const again = await worker.command('workbuddy.checkin')
    assert.equal(again, '今日已签到（连续 3 天）')
    assert.equal(dailyCheckinCalls, 1)

    const status = await worker.command('workbuddy.status')
    assert.equal(status, 'WorkBuddy 剩余 1,334.5 积分 · 今日已签到')

    const logout = await worker.command('workbuddy.logout')
    assert.equal(logout, '已退出登录')
    assert.equal(host.data().secrets.access_token, undefined)
    assert.equal(host.data().storage.account, undefined)
    assert.equal(lastStatusBar(host).text, '🐱 未登录')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fetcher.restore()
  }
})

test('logged-out plugin reports status from commands without touching the network', async () => {
  const fetcher = installFetch((url) => {
    throw new Error(`no request expected while logged out, got ${url}`)
  })
  try {
    const host = mockHost({ settings: { autoCheckin: false } })
    const worker = await mountWorker(main, { host })

    assert.equal(lastStatusBar(host).text, '🐱 未登录')
    assert.equal(lastStatusBar(host).tooltip, 'WorkBuddy · 未登录 · 点击打开右侧边栏登录')
    const expected = 'WorkBuddy 未登录：点击底部状态栏打开右侧面板，或运行「WorkBuddy: 浏览器登录」'
    assert.equal(await worker.command('workbuddy.status'), expected)
    assert.equal(await worker.command('workbuddy.refresh'), expected)
    assert.equal(await worker.command('workbuddy.openPanel'), '已打开右侧 WorkBuddy 积分面板')
    assert.equal(fetcher.calls.length, 0)
    assert.ok((host.callsOf('notifications.show') as Array<Record<string, unknown>>).length >= 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fetcher.restore()
  }
})

test('explicit login command starts browser OAuth, stores tokens and shows the balance', async () => {
  const fetcher = installFetch((url) => {
    if (url.includes('/v2/plugin/auth/state')) {
      return { body: { code: 0, data: { state: 'st-1', authUrl: 'https://copilot.tencent.com/login?state=st-1' } } }
    }
    if (url.includes('/v2/plugin/auth/token')) {
      return {
        body: {
          code: 0,
          data: {
            accessToken: 'tok-new',
            refreshToken: 'ref-new',
            expiresIn: 3600,
            domain: 'www.workbuddy.cn',
            tokenType: 'Bearer'
          }
        }
      }
    }
    if (url.includes('/v2/plugin/login/account')) {
      return { body: { code: 0, data: { uid: 'u-9', nickname: 'Neo', email: 'neo@example.com' } } }
    }
    if (url.endsWith('/v2/billing/meter/get-user-resource')) {
      return { body: quotaBody(321) }
    }
    if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
      return { body: { code: 0, data: { today_checked_in: true, active: true, streak_days: 1, daily_credit: 100 } } }
    }
    throw new Error(`unexpected url: ${url}`)
  })

  try {
    const host = mockHost({ settings: { autoCheckin: false } })
    const worker = await mountWorker(main, { host })

    const startMessage = await worker.command('workbuddy.login')
    assert.equal(startMessage, '已在浏览器打开 WorkBuddy 登录页，请完成授权')

    await waitFor(() => statusBarUpdates(host).some((call) => call.text === '🐱 321'))

    assert.equal(host.data().secrets.access_token, 'tok-new')
    assert.equal(host.data().secrets.refresh_token, 'ref-new')
    const storedAccount = host.data().storage.account as unknown as AccountRecord
    assert.equal(storedAccount.nickname, 'Neo')
    assert.equal(storedAccount.uid, 'u-9')
    assert.equal(storedAccount.domain, 'www.workbuddy.cn')

    const notifications = host.callsOf('notifications.show') as Array<Record<string, unknown>>
    const loggedIn = notifications.find((call) => call.title === 'WorkBuddy 已登录')
    assert.ok(loggedIn, 'login success notification was shown')
    assert.ok(String(loggedIn.body).includes('Neo'))
    assert.ok(String(loggedIn.body).includes('321'))

    // auth/state was called with the no-auth headers.
    const stateCall = fetcher.calls.find((call) => call.url.includes('/auth/state'))
    assert.ok(stateCall)
    const stateHeaders = stateCall.init?.headers as Record<string, string>
    assert.equal(stateHeaders['X-No-Authorization'], 'true')

    assert.equal(await worker.command('workbuddy.status'), 'WorkBuddy 剩余 321 积分 · 今日已签到')
    assert.ok(worker.posts.some((post) => post.event === 'status.changed'))
    assert.ok(worker.posts.some((post) => post.event === 'login.changed' && (post.payload as { state?: string }).state === 'success'))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fetcher.restore()
  }
})

test('failed login start surfaces an error in the status bar and a notification', async () => {
  const fetcher = installFetch((url) => {
    if (url.includes('/v2/plugin/auth/state')) {
      return { status: 500, body: { code: 500, msg: 'gateway down' } }
    }
    throw new Error(`unexpected url: ${url}`)
  })
  try {
    const host = mockHost({ settings: { autoCheckin: false } })
    const worker = await mountWorker(main, { host })

    const result = await worker.command('workbuddy.login')
    assert.ok(String(result).startsWith('登录失败：'))
    assert.equal(lastStatusBar(host).text, '🐱 登录失败')
    assert.equal(lastStatusBar(host).tone, 'warning')
    assert.equal(lastStatusBar(host).tooltip, 'WorkBuddy · 登录失败 · 点击打开右侧边栏重试')
    const notifications = host.callsOf('notifications.show') as Array<Record<string, unknown>>
    assert.ok(notifications.some((call) => call.title === 'WorkBuddy 登录失败'))
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fetcher.restore()
  }
})

test('panel requests: status, refresh, check-in, token login and logout', async () => {
  let quotaCalls = 0
  let dailyCheckinCalls = 0
  const fetcher = installFetch((url) => {
    if (url.includes('/v2/plugin/accounts')) {
      return { body: { code: 0, data: { accounts: [{ uid: 'u-2', nickname: 'Trinity', lastLogin: true }] } } }
    }
    if (url.endsWith('/v2/billing/meter/get-user-resource')) {
      quotaCalls += 1
      return { body: quotaBody(quotaCalls === 1 ? 88 : 188) }
    }
    if (url.endsWith('/v2/billing/meter/checkin-activity-status')) {
      return { body: { code: 0, data: { today_checked_in: false, active: true, streak_days: 1, daily_credit: 100 } } }
    }
    if (url.endsWith('/v2/billing/meter/daily-checkin')) {
      dailyCheckinCalls += 1
      return { body: { code: 0, data: { credit: 100, streak_days: 2 } } }
    }
    throw new Error(`unexpected url: ${url}`)
  })

  try {
    const host = mockHost({ settings: { autoCheckin: false } })
    const worker = await mountWorker(main, { host })

    const initial = await worker.request('account.status')
    assert.equal(initial.account.loggedIn, false)

    // Fallback login with a pasted token (panel only).
    const loggedIn = await worker.request('account.setToken', { accessToken: 'tok-pasted' })
    assert.equal(loggedIn.account.loggedIn, true)
    assert.equal(loggedIn.account.nickname, 'Trinity')
    assert.equal(loggedIn.quota.left, 88)
    assert.equal(host.data().secrets.access_token, 'tok-pasted')
    assert.equal(lastStatusBar(host).text, '🐱 88 · 未签到')

    const refreshed = await worker.request('quota.refresh')
    assert.equal(refreshed.quota.left, 188)
    assert.equal(lastStatusBar(host).text, '🐱 188 · 未签到')

    const { outcome, status } = await worker.request('checkin.run')
    assert.equal(outcome.kind, 'success')
    assert.equal(outcome.credit, 100)
    assert.equal(status.checkin.todayCheckedIn, true)
    assert.equal(status.checkin.streakDays, 2)
    assert.equal(dailyCheckinCalls, 1)
    assert.ok(worker.posts.some((post) => post.event === 'status.changed'))

    const loggedOut = await worker.request('account.logout')
    assert.equal(loggedOut.account.loggedIn, false)
    assert.equal(host.data().secrets.access_token, undefined)
    assert.equal(host.data().storage.account, undefined)
    assert.equal(lastStatusBar(host).text, '🐱 未登录')
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fetcher.restore()
  }
})

test('settings default to 10-minute refresh and auto check-in off, and can be updated from the panel', async () => {
  const fetcher = installFetch((url) => {
    throw new Error(`unexpected url: ${url}`)
  })
  try {
    const host = mockHost()
    const worker = await mountWorker(main, { host })

    const initial = await worker.request('account.status')
    assert.equal(initial.settings.refreshMinutes, 10)
    assert.equal(initial.settings.autoCheckin, false)
    assert.equal(initial.settings.checkinHour, 0)

    const updated = await worker.request('settings.update', { key: 'refreshMinutes', value: 30 })
    assert.equal(updated.settings.refreshMinutes, 30)
    assert.equal(host.data().settings.refreshMinutes, 30)

    const enabled = await worker.request('settings.update', { key: 'autoCheckin', value: true })
    assert.equal(enabled.settings.autoCheckin, true)
    assert.equal(host.data().settings.autoCheckin, true)

    const hour = await worker.request('settings.update', { key: 'checkinHour', value: 8 })
    assert.equal(hour.settings.checkinHour, 8)
    assert.equal(host.data().settings.checkinHour, 8)

    // Out-of-range values are clamped before reaching Orca's setting validation.
    const clamped = await worker.request('settings.update', { key: 'refreshMinutes', value: 0 })
    assert.equal(clamped.settings.refreshMinutes, 1)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    fetcher.restore()
  }
})
