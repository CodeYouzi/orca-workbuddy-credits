// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. Scenarios with requests stand in for the worker so the logged-in layout is covered too.
import { defineCheck } from 'orca/testing'
import type { StatusView } from './types'

const loggedIn: StatusView = {
  account: {
    loggedIn: true,
    uid: 'uid-demo',
    nickname: 'Demo',
    email: 'demo@example.com',
    enterpriseId: null,
    enterpriseName: null,
    expiresAt: Date.now() + 50 * 86_400_000
  },
  quota: {
    left: 1234.5,
    total: 2000,
    groups: [
      { kind: 'planBase', label: '套餐基础积分', left: 500, total: 500, used: 0, time: Date.now() + 20 * 86_400_000, usesExpiry: false, expiring: false },
      { kind: 'benefit', label: '平台奖励积分', left: 400, total: 1000, used: 600, time: Date.now() + 2 * 86_400_000, usesExpiry: true, expiring: true },
      { kind: 'addon', label: '购买积分', left: 334.5, total: 500, used: 165.5, time: Date.now() + 30 * 86_400_000, usesExpiry: true, expiring: false }
    ],
    expiring: [
      { packageCode: 'TCACA_code_007_nzdH5h4Nl0', name: 'Buddy 加油站签到', group: 'benefit', left: 400, expireAt: Date.now() + 2 * 86_400_000 }
    ],
    fetchedAt: Date.now(),
    error: null
  },
  checkin: {
    todayCheckedIn: true,
    active: true,
    streakDays: 4,
    dailyCredit: 100,
    lastAt: Date.now(),
    lastMessage: '签到成功 +100 积分',
    lastSuccess: true,
    nextRetryAt: null,
    scheduledMinute: 5
  },
  login: { state: 'success', message: '已登录：Demo', verificationUri: null },
  settings: { refreshMinutes: 10, autoCheckin: false, checkinHour: 0, lowBalance: 100 },
  statusBarText: '62%'
}

export default defineCheck({
  fresh: {},
  loggedIn: {
    requests: {
      'account.status': loggedIn
    }
  }
})
