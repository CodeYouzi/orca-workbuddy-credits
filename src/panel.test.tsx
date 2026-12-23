// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { EMPTY_ACCOUNT_VIEW, EMPTY_CHECKIN_VIEW, EMPTY_LOGIN, EMPTY_QUOTA } from './types'
import type { StatusView } from './types'

const SETTINGS = { refreshMinutes: 10, autoCheckin: false, checkinHour: 0, lowBalance: 100 }

function loggedOutStatus(): StatusView {
  return {
    account: { ...EMPTY_ACCOUNT_VIEW },
    quota: { ...EMPTY_QUOTA, groups: [], expiring: [] },
    checkin: { ...EMPTY_CHECKIN_VIEW },
    login: { ...EMPTY_LOGIN },
    settings: { ...SETTINGS },
    statusBarText: '--'
  }
}

function loggedInStatus(left: number, checkedIn: boolean): StatusView {
  return {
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
      left,
      total: 2000,
      groups: [
        { kind: 'planBase', label: '套餐基础积分', left: 500, total: 500, used: 0, time: null, usesExpiry: false, expiring: false },
        { kind: 'benefit', label: '平台奖励积分', left: left - 500, total: 1500, used: 2000 - left, time: Date.now() + 2 * 86_400_000, usesExpiry: true, expiring: false }
      ],
      expiring: [],
      fetchedAt: Date.now(),
      error: null
    },
    checkin: {
      todayCheckedIn: checkedIn,
      active: true,
      streakDays: 4,
      todayCredit: 100,
      dailyCredit: 100,
      lastAt: Date.now(),
      lastMessage: checkedIn ? '今日已签到' : null,
      lastSuccess: checkedIn,
      nextRetryAt: null,
      scheduledMinute: 5
    },
    login: { state: 'success', message: '已登录：Demo', verificationUri: null },
    settings: { ...SETTINGS },
    statusBarText: `${Math.round(left / 20)}%`
  }
}

test('logged-out panel starts browser login and opens the login page on demand', async () => {
  const host = mockHost({
    requests: {
      'account.status': loggedOutStatus(),
      'account.loginStart': {
        loginId: 'wb_1',
        verificationUri: 'https://copilot.tencent.com/login?state=abc',
        expiresIn: 600,
        browserOpened: true
      }
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ text: '浏览器登录 WorkBuddy' }), 'login button is drawn')

  await view.press({ text: '浏览器登录 WorkBuddy' })
  assert.ok(view.find({ text: '打开登录页' }), 'pending login view is drawn')
  assert.ok(view.find({ text: /请在浏览器中完成/ }))

  // The worker opened the browser itself; the panel button opens it again on demand.
  await view.press({ text: '打开登录页' })
  const opens = host.callsOf('shell.openExternal') as Array<{ url: string }>
  assert.equal(opens.length, 1)
  assert.equal(opens[0].url, 'https://copilot.tencent.com/login?state=abc')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('expired login labels the old balance and offers sign-in; auto off never promises a retry', async () => {
  const snapshot = loggedInStatus(500,false)
  snapshot.settings.autoCheckin = false
  snapshot.quota.error = '登录已过期'
  snapshot.quota.needsLogin = true
  snapshot.checkin.nextRetryAt = Date.now() + 60000
  snapshot.checkin.dailyCredit = null
  const host = mockHost({requests:{'account.status':snapshot}})
  const view = await mount(panel,{host})
  assert.ok(view.find({text:'剩余积分 · 缓存'}))
  assert.ok(view.find({text:'重新登录'}))
  assert.equal(view.find({text:/下次自动重试|后自动签到/}),null)
  assert.deepEqual(view.errors,[])
  await view.unmount()
})

test('signed enterprise account shows usage, hides check-in action and supports read-only sync',async()=>{
  const snapshot = loggedInStatus(0,true)
  snapshot.account.enterpriseId = 'corp'
  snapshot.quota = {...snapshot.quota,left:null,total:null,used:35,unlimited:true,groups:[]}
  const host = mockHost({requests:{'account.status':snapshot,'checkin.sync':snapshot}})
  const view = await mount(panel,{host})
  assert.ok(view.find({text:'不限额'}))
  assert.ok(view.find({text:/本期已用 35/}))
  assert.equal(view.find({text:'立即签到'}),null)
  await view.press({text:'同步状态'})
  assert.deepEqual(view.errors,[])
  assert.deepEqual(view.refusals,[])
  await view.unmount()
})

test('panel edits refresh interval and auto check-in settings', async () => {
  let current = loggedInStatus(500, false)
  current.settings = { refreshMinutes: 10, autoCheckin: false, checkinHour: 0, lowBalance: 100 }
  const host = mockHost({
    requests: {
      'account.status': () => current,
      'settings.update': (input) => {
        if (input.key === 'refreshMinutes') current.settings = { ...current.settings, refreshMinutes: Number(input.value) }
        else if (input.key === 'autoCheckin') current.settings = { ...current.settings, autoCheckin: Boolean(input.value) }
        else current.settings = { ...current.settings, checkinHour: Number(input.value) }
        return current
      }
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: /每 10 分钟自动刷新/ }), 'default refresh interval is shown')
  await view.toggle({ text: /自动刷新与签到/ })
  assert.ok(view.find({ label: '每日自动签到' }), 'auto check-in switch is drawn')
  assert.equal(view.find({ label: '自动签到时间' }), null, 'hour picker is hidden while auto check-in is off')

  await view.select({ label: '积分自动刷新' }, '30')
  assert.ok(view.find({ text: /每 30 分钟自动刷新/ }), 'new refresh interval is shown')

  await view.toggle({ label: '每日自动签到' })
  assert.ok(view.find({ label: '自动签到时间' }), 'hour picker appears when auto check-in is on')

  await view.select({ label: '自动签到时间' }, '8')
  assert.ok(view.find({ text: /每日 08:00 后自动签到/ }), 'new check-in hour is shown')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('logged-in panel shows credits, refreshes, checks in and logs out', async () => {
  const afterCheckin = loggedInStatus(1400, true)
  afterCheckin.checkin = {
    ...afterCheckin.checkin,
    streakDays: 5,
    lastMessage: '签到成功 +100 积分'
  }
  const host = mockHost({
    requests: {
      'account.status': loggedInStatus(1234.5, false),
      'quota.refresh': loggedInStatus(1300, false),
      'checkin.run': {
        outcome: {
          ok: true,
          kind: 'success',
          message: '签到成功 +100 积分',
          credit: 100,
          streakDays: 5,
          isStreakDay: false
        },
        status: afterCheckin
      },
      'account.logout': loggedOutStatus()
    }
  })
  const view = await mount(panel, { host })

  assert.ok(view.find({ text: /1,234\.5/ }), 'balance is drawn')
  assert.ok(view.find({ text: '套餐基础积分' }))
  assert.ok(view.find({ text: '已使用 765.5/1500' }))
  assert.ok(view.find({ text: '剩余49%' }))
  assert.ok(view.find({ text: '今日未签' }))
  assert.ok(view.find({ text: '每日 +100 积分' }))
  assert.equal(view.find({ text: '今日 +100 积分' }), null)

  await view.press({ text: '刷新积分' })
  assert.ok(view.find({ text: /1,300/ }), 'refreshed balance is drawn')

  await view.press({ text: '立即签到' })
  assert.ok(view.find({ text: '今日已签' }), 'check-in badge flips to checked')
  assert.ok(view.find({ text: /连续 5 天/ }))
  assert.ok(view.find({ text: /1,400/ }), 'post check-in balance is drawn')
  assert.ok(view.find({ text: '今日 +100 积分' }))
  assert.equal(view.find({ text: /签到成功 \+100 积分/ }), null)

  await view.press({ text: '退出登录' })
  assert.ok(view.find({ text: '浏览器登录 WorkBuddy' }), 'logged-out view returns')

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
