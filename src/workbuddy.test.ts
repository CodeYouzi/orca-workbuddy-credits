import { assert, test } from 'orca/testing'
import {
  AuthError,
  buildVerificationUri,
  CHECKIN_ORIGIN,
  COPILOT_ORIGIN,
  fetchUserResource,
  getCheckinStatus,
  parseCheckinStatus,
  performCheckin,
  startAuthState,
  tokenExpiryAt
} from './workbuddy'

import { installFetch } from './testHelpers'

const AUTH = { accessToken: 'tok-1', uid: 'uid-1', enterpriseId: null, domain: 'www.workbuddy.cn' }

test('parseCheckinStatus accepts snake_case, camelCase and missing active', () => {
  const snake = parseCheckinStatus({
    today_checked_in: true,
    active: true,
    streak_days: 4,
    daily_credit: 100,
    is_streak_day: false,
    end_time: '2026-12-31 23:59:59'
  })
  assert.equal(snake.todayCheckedIn, true)
  assert.equal(snake.streakDays, 4)
  assert.deepEqual(snake, {
    todayCheckedIn: true,
    active: true,
    streakDays: 4,
    dailyCredit: 100,
    isStreakDay: false,
    endTime: '2026-12-31 23:59:59'
  })

  const camel = parseCheckinStatus({ todayCheckedIn: 1, streakDays: '6', dailyCredit: 100 })
  assert.equal(camel.todayCheckedIn, true)
  assert.equal(camel.active, true, 'missing active defaults to true')
  assert.equal(camel.streakDays, 6)

  const inactive = parseCheckinStatus({ active: 0, today_checked_in: '0' })
  assert.equal(inactive.active, false)
  assert.equal(inactive.todayCheckedIn, false)
})

test('tokenExpiryAt handles epoch seconds, epoch milliseconds and expiresIn', () => {
  const now = 1_700_000_000_000
  assert.equal(tokenExpiryAt({ expiresAt: 1_760_000_000 }, now), 1_760_000_000_000)
  assert.equal(tokenExpiryAt({ expires_at: 1_760_000_000_000 }, now), 1_760_000_000_000)
  assert.equal(tokenExpiryAt({ expiresIn: 3600 }, now), now + 3_600_000)
  assert.equal(tokenExpiryAt({}, now), null)
})

test('buildVerificationUri appends a loginSessionId and falls back to the login page', () => {
  const withUrl = buildVerificationUri('st-1', 'https://copilot.tencent.com/login?state=st-1')
  const parsed = new URL(withUrl)
  assert.equal(parsed.searchParams.get('state'), 'st-1')
  assert.ok(parsed.searchParams.get('loginSessionId'))
  assert.equal(new URL(buildVerificationUri('st-2', null)).searchParams.get('state'), 'st-2')
})

test('startAuthState posts the no-auth headers with a browser User-Agent', async () => {
  const fetcher = installFetch(() => ({
    body: { code: 0, data: { state: 'st-1', authUrl: 'https://copilot.tencent.com/login?state=st-1' } }
  }))
  try {
    const result = await startAuthState()
    assert.deepEqual(result, { state: 'st-1', authUrl: 'https://copilot.tencent.com/login?state=st-1' })
    const call = fetcher.calls[0]
    assert.equal(call.url, `${COPILOT_ORIGIN}/v2/plugin/auth/state?platform=workbuddy`)
    assert.equal(call.init?.method, 'POST')
    const headers = call.init?.headers as Record<string, string>
    assert.equal(headers['X-No-Authorization'], 'true')
    assert.ok(headers['User-Agent'].includes('Chrome/'))
  } finally {
    fetcher.restore()
  }
})

test('login accepts only trusted HTTPS origins and preserves the state', () => {
  assert.equal(new URL(buildVerificationUri('s', null)).hostname, 'www.workbuddy.cn')
  for (const url of ['http://www.workbuddy.cn/login', 'https://untrusted.example/login','https://www.workbuddy.cn:8080/']) {
    assert.throws(() => buildVerificationUri('s', url))
  }
})

test('getCheckinStatus posts auth headers and falls back to the legacy endpoint', async () => {
  const fetcher = installFetch((url) => {
    if (url.endsWith('/checkin-activity-status')) {
      return { body: { code: 500, msg: 'activity unavailable' } }
    }
    if (url.endsWith('/checkin-status')) {
      return { body: { code: 0, data: { today_checked_in: true, streak_days: 7, daily_credit: 100 } } }
    }
    throw new Error(`unexpected url: ${url}`)
  })
  try {
    const status = await getCheckinStatus(AUTH)
    assert.equal(status.todayCheckedIn, true)
    assert.equal(status.streakDays, 7)
    assert.equal(fetcher.calls[0].url, `${CHECKIN_ORIGIN}/v2/billing/meter/checkin-activity-status`)
    assert.equal(fetcher.calls[1].url, `${CHECKIN_ORIGIN}/v2/billing/meter/checkin-status`)
    const headers = fetcher.calls[0].init?.headers as Record<string, string>
    assert.equal(headers.Authorization, 'Bearer tok-1')
    assert.equal(headers['X-User-Id'], 'uid-1')
    assert.equal(headers['X-Domain'], 'www.workbuddy.cn')
    assert.deepEqual(JSON.parse(String(fetcher.calls[0].init?.body)), {})
  } finally {
    fetcher.restore()
  }
})

test('performCheckin treats code 0 as success and code 10001 as already checked in', async () => {
  let reply: { body: unknown } = { body: { code: 0, data: { credit: 100, streak_days: 2 } } }
  const fetcher = installFetch(() => reply)
  try {
    const ok = await performCheckin(AUTH)
    assert.equal(ok.success, true)
    assert.equal(ok.credit, 100)
    assert.equal(ok.streakDays, 2)
    assert.equal(fetcher.calls[0].url, `${CHECKIN_ORIGIN}/v2/billing/meter/daily-checkin`)

    reply = { body: { code: 0, msg: 'OK', data: { success: true, credit: 100, streak_days: 2 } } }
    const genericAck = await performCheckin(AUTH)
    assert.equal(genericAck.success, true)
    assert.equal(genericAck.message, null)

    reply = { body: { code: 10001, msg: '今天已签到，请明天再来' } }
    const already = await performCheckin(AUTH)
    assert.equal(already.success, false)
    assert.equal(already.alreadyChecked, true)
    assert.equal(already.message, '今天已签到，请明天再来')
  } finally {
    fetcher.restore()
  }
})

test('HTTP 401 becomes an AuthError', async () => {
  const fetcher = installFetch(() => ({ status: 401, body: { code: 401, msg: 'unauthorized' } }))
  try {
    let caught: unknown = null
    try {
      await fetchUserResource(AUTH)
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof AuthError)
    assert.equal((caught as AuthError).status, 401)
  } finally {
    fetcher.restore()
  }
})
