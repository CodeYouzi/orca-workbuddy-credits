// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  Heading,
  Input,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  shell,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import { Details, resetDetails, UsageMeter } from './details'
import { formatDateTime, formatNumber } from './format'
import type { LoginView, PluginSettings, StatusView } from './types'

/** What the worker last reported; null until it answers. */
const status = atom<StatusView | null>(null)
/** Browser login progress posted by the worker. */
const loginState = atom<LoginView>({ state: 'idle', message: null, verificationUri: null })
/** Label of the action in flight, or null. */
const busy = atom<string | null>(null)
/** One-line feedback under the cards. */
const notice = atom<{ tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'; text: string } | null>(null)
/** Fallback login token input (never persisted). */
const token = atom('')

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

const REFRESH_OPTIONS = [1, 3, 5, 10, 15, 30, 60].map((minutes) => ({
  value: String(minutes),
  label: `每 ${minutes} 分钟`
}))

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  value: String(hour),
  label: `${pad2(hour)}:00 后`
}))

async function updateSetting(input: {
  key: 'refreshMinutes' | 'autoCheckin' | 'checkinHour'
  value: number | boolean
}): Promise<void> {
  if (read(busy)) return
  set(busy, 'settings')
  set(notice, null)
  try {
    const view = await plugin.request('settings.update', input)
    set(status, view)
    set(loginState, view.login)
  } catch (error) {
    set(notice, { tone: 'danger', text: messageOf(error) })
  } finally {
    set(busy, null)
  }
}

function SettingsCard({ settings, disabled }: { settings: PluginSettings; disabled: boolean }) {
  const known = REFRESH_OPTIONS.some((option) => option.value === String(settings.refreshMinutes))
  const refreshOptions = known
    ? REFRESH_OPTIONS
    : [...REFRESH_OPTIONS, { value: String(settings.refreshMinutes), label: `每 ${settings.refreshMinutes} 分钟` }].sort(
        (a, b) => Number(a.value) - Number(b.value)
      )
  return (
    <Box gap="sm" paddingY="sm">
      <Stack gap="sm">
        <Select
          label="积分自动刷新"
          value={String(settings.refreshMinutes)}
          options={refreshOptions}
          disabled={disabled}
          onChange={(value) => {
            void updateSetting({ key: 'refreshMinutes', value: Number(value) })
          }}
        />
        <Switch
          label="每日自动签到"
          checked={settings.autoCheckin}
          disabled={disabled}
          onChange={(checked) => {
            void updateSetting({ key: 'autoCheckin', value: checked })
          }}
        />
        {settings.autoCheckin ? (
          <Select
            label="自动签到时间"
            value={String(settings.checkinHour)}
            options={HOUR_OPTIONS}
            disabled={disabled}
            onChange={(value) => {
              void updateSetting({ key: 'checkinHour', value: Number(value) })
            }}
          />
        ) : (
          <Text muted size="xs">
            开启后每天在设定时间后随机等待 0–29 分钟签到一次，Orca 启动晚了会补签。
          </Text>
        )}
      </Stack>
    </Box>
  )
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

async function refresh(): Promise<void> {
  if (read(busy)) return
  set(busy, 'refresh')
  set(notice, null)
  try {
    const view = await plugin.request('quota.refresh')
    set(status, view)
    set(loginState, view.login)
  } catch (error) {
    set(notice, { tone: 'danger', text: messageOf(error) })
  } finally {
    set(busy, null)
  }
}

async function syncCheckin(): Promise<void> {
  if (read(busy)) return
  set(busy, 'sync')
  set(notice, null)
  try {
    set(status, await plugin.request('checkin.sync'))
  } catch (error) {
    set(notice, { tone: 'warning', text: messageOf(error) })
  } finally {
    set(busy, null)
  }
}

async function runCheckin(): Promise<void> {
  if (read(busy)) return
  set(busy, 'checkin')
  set(notice, null)
  try {
    const result = await plugin.request('checkin.run')
    set(status, result.status)
    set(loginState, result.status.login)
    const outcome = result.outcome
    if (outcome.ok) {
      const streak = outcome.streakDays != null ? ` · 连续 ${outcome.streakDays} 天` : ''
      set(notice, { tone: 'success', text: `${outcome.message}${streak}` })
    } else {
      set(notice, { tone: 'warning', text: outcome.message })
    }
  } catch (error) {
    set(notice, { tone: 'danger', text: messageOf(error) })
  } finally {
    set(busy, null)
  }
}

async function startLogin(): Promise<void> {
  if (read(busy)) return
  set(busy, 'login')
  set(notice, null)
  try {
    const info = await plugin.request('account.loginStart')
    set(loginState, {
      state: 'pending',
      message: '请在浏览器中完成 WorkBuddy 登录',
      verificationUri: info.verificationUri
    })
    if (!info.browserOpened) {
      set(notice, { tone: 'warning', text: '未能自动打开浏览器，请点击「打开登录页」手动打开' })
    }
  } catch (error) {
    set(notice, { tone: 'danger', text: messageOf(error) })
  } finally {
    set(busy, null)
  }
}

async function openLoginPage(): Promise<void> {
  const url = read(loginState).verificationUri ?? read(status)?.login.verificationUri
  if (!url) return
  try {
    await shell.openExternal(url)
  } catch (error) {
    set(notice, { tone: 'danger', text: messageOf(error) })
  }
}

async function cancelLogin(): Promise<void> {
  try {
    await plugin.request('account.loginCancel')
  } catch {
    // Nothing to cancel on the worker side.
  }
  set(loginState, { state: 'idle', message: null, verificationUri: null })
}

async function loginWithToken(): Promise<void> {
  const value = read(token).trim()
  if (!value) {
    set(notice, { tone: 'warning', text: '请先粘贴 WorkBuddy Access Token' })
    return
  }
  set(busy, 'token')
  set(notice, null)
  try {
    const view = await plugin.request('account.setToken', { accessToken: value })
    set(token, '')
    set(status, view)
    set(loginState, view.login)
  } catch (error) {
    set(notice, { tone: 'danger', text: messageOf(error) })
  } finally {
    set(busy, null)
  }
}

async function logout(): Promise<void> {
  if (read(busy)) return
  set(busy, 'logout')
  set(notice, null)
  try {
    const view = await plugin.request('account.logout')
    resetDetails()
    set(status, view)
    set(loginState, view.login)
  } catch (error) {
    set(notice, { tone: 'danger', text: messageOf(error) })
  } finally {
    set(busy, null)
  }
}

/** Runs once before the first render; what it pushes to `subscriptions` ends with the panel. */
export function setup(ctx: PanelContext): void {
  resetDetails()
  ctx.subscriptions.push(plugin.on('status.changed', (payload) => {
    const previous = read(status)?.account
    if (previous?.uid !== payload.account.uid || previous?.enterpriseId !== payload.account.enterpriseId) {
      resetDetails()
      set(notice, null)
      set(token, '')
    }
    set(status, payload)
  }))
  ctx.subscriptions.push(plugin.on('login.changed', (payload) => {
    set(loginState, payload)
    if (payload.state === 'success') {
      void plugin.request('account.status', { syncToday: true }).catch(() => undefined)
    }
  }))
  void plugin
    .request('account.status', { syncToday: true })
    .then((view) => {
      set(status, view)
      set(loginState, view.login)
    })
    .catch((error) => set(notice, { tone: 'danger', text: messageOf(error) }))
}

function Notice() {
  const value = read(notice)
  if (!value) return null
  return (
    <Callout tone={value.tone}>
      <Text size="xs">{value.text}</Text>
    </Callout>
  )
}

function LoggedOutView() {
  const currentLogin = read(loginState)
  const currentStatus = read(status)
  const currentBusy = read(busy)
  const pending = currentLogin.state === 'pending' || currentStatus?.login.state === 'pending'
  const loginMessage = currentLogin.message ?? currentStatus?.login.message
  const loginError = currentLogin.state === 'error' ? currentLogin.message : null

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Stack gap="none">
          <Heading level={2}>WorkBuddy 积分</Heading>
          <Text muted size="xs">底栏显示剩余比例，悬停查看积分</Text>
        </Stack>
        <Badge tone="neutral">未登录</Badge>
      </Row>

      <Box background="card" border radius="md" padding="md">
        <Stack gap="sm">
          {pending ? (
            <>
              <Row gap="xs" align="center">
                <Spinner label="等待登录" labelHidden />
                <Text size="sm">{loginMessage ?? '请在浏览器中完成 WorkBuddy 登录'}</Text>
              </Row>
              <Text muted size="xs">
                登录成功后会自动拉取积分。签到方式以面板中的设置为准。
              </Text>
              <Row gap="xs" wrap>
                <Button icon="open-external" variant="outline" size="sm" onPress={openLoginPage}>
                  打开登录页
                </Button>
                <Button variant="ghost" size="sm" onPress={cancelLogin}>
                  取消登录
                </Button>
              </Row>
            </>
          ) : (
            <>
              <Text size="sm">使用 WorkBuddy 账号在浏览器中授权，登录后可查看积分明细和签到状态。</Text>
              <Text muted size="xs">
                自动刷新间隔、签到时间与低余额阈值可在「设置 → 插件 → WorkBuddy 积分」中调整。
              </Text>
              <Row>
                <Button
                  icon="open-external"
                  onPress={startLogin}
                  disabled={Boolean(currentBusy)}
                >
                  浏览器登录 WorkBuddy
                </Button>
              </Row>
              {loginError ? (
                <Text tone="danger" size="xs">
                  {loginError}
                </Text>
              ) : null}
            </>
          )}
        </Stack>
      </Box>

      <Box background="card" border radius="md" padding="md">
        <Collapsible title="使用 Token 手动登录" description="浏览器登录不可用时的备用方式">
          <Stack gap="sm">
            <Input
              label="Access Token"
              labelHidden
              type="password"
              value={read(token)}
              placeholder="粘贴 WorkBuddy accessToken"
              onChange={(value) => set(token, value)}
              onSubmit={() => {
                void loginWithToken()
              }}
            />
            <Row>
              <Button variant="outline" size="sm" onPress={loginWithToken} disabled={Boolean(currentBusy)}>
                使用 Token 登录
              </Button>
            </Row>
          </Stack>
        </Collapsible>
      </Box>

      {currentStatus ? (
        <Collapsible title="自动刷新与签到">
          <SettingsCard settings={currentStatus.settings} disabled={Boolean(currentBusy)} />
        </Collapsible>
      ) : null}

      <Notice />
    </Stack>
  )
}

function LoggedInView({ view }: { view: StatusView }) {
  const { account, quota, checkin, settings } = view
  const currentBusy = read(busy)
  const displayName = account.nickname ?? account.email ?? account.uid ?? 'WorkBuddy'
  const planLabel = account.enterpriseId ? account.enterpriseName || '企业版' : '个人版'
  const balanceTone =
    quota.left == null || quota.error
      ? 'neutral'
      : quota.left <= settings.lowBalance / 2
        ? 'danger'
        : quota.left <= settings.lowBalance
          ? 'warning'
          : 'success'
  const checkinTone = checkin.todayCheckedIn === true ? 'success' : checkin.todayCheckedIn === false ? 'warning' : 'neutral'
  const checkinLabel = checkin.todayCheckedIn === true ? '今日已签' : checkin.todayCheckedIn === false ? '今日未签' : '签到未知'
  const usedTotal = quota.used ?? (quota.left != null && quota.total != null ? Math.max(0, quota.total - quota.left) : null)
  const reward = checkin.todayCredit ?? checkin.dailyCredit
  const rewardLabel = checkin.todayCredit != null ? '今日' : '每日'
  const planned = checkin.scheduledMinute
  const showPlan = settings.autoCheckin && planned != null && !checkin.todayCheckedIn && !checkin.nextRetryAt
  const autoCheckinText = settings.autoCheckin ? `每日 ${pad2(settings.checkinHour)}:00 后自动签到` : '自动签到已关闭'

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Box gap="xs" grow minWidth={0}>
          <Heading level={2}>WorkBuddy 积分</Heading>
          <Text muted size="xs" truncate>
            {displayName}{account.email && account.email !== displayName ? ` · ${account.email}` : ''}
          </Text>
        </Box>
        <Badge tone="neutral">{planLabel}</Badge>
      </Row>

      <Box background="card" border radius="md" padding="md">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Text muted size="xs">
              {quota.error && quota.fetchedAt ? '剩余积分 · 缓存' : '剩余积分'}
            </Text>
            {balanceTone === 'warning' || balanceTone === 'danger' ? <Badge tone={balanceTone}>余额偏低</Badge> : null}
          </Row>
          <Heading level={1}>{quota.unlimited ? '不限额' : formatNumber(quota.left)}</Heading>
          {quota.unlimited && usedTotal != null ? <Text muted size="xs">本期已用 {formatNumber(usedTotal)} 积分</Text> : null}
          {quota.error ? (
            <Callout tone="warning" title={quota.needsLogin ? '需要重新登录' : '最近一次刷新失败'}>
              <Text size="xs">{quota.error}</Text>
              {quota.needsLogin ? (
                <Button size="sm" variant="outline" onPress={startLogin} disabled={Boolean(currentBusy)}>重新登录</Button>
              ) : null}
            </Callout>
          ) : null}
          {view.login.state === 'pending' ? (
            <Row gap="xs" wrap>
              <Button size="sm" variant="outline" onPress={openLoginPage}>打开登录页</Button>
              <Button size="sm" variant="ghost" onPress={cancelLogin}>取消登录</Button>
            </Row>
          ) : null}
          {view.login.state === 'error' ? <Text tone="danger" size="xs">{view.login.message}</Text> : null}
          {usedTotal != null && quota.total != null && quota.total > 0 && quota.left != null ? (
            <UsageMeter left={quota.left} total={quota.total} used={usedTotal} />
          ) : null}
          <Row justify="between" gap="xs" align="center" wrap>
            <Text muted size="xs">
              {quota.fetchedAt == null ? '尚未取得余额' : `更新于 ${formatDateTime(quota.fetchedAt)}`}
            </Text>
            <Button icon="refresh" variant="ghost" size="xs" onPress={refresh} disabled={Boolean(currentBusy)}>
              刷新积分
            </Button>
          </Row>
          <Separator />
          <Row justify="between" align="center" gap="xs" wrap>
            <Row align="center" gap="sm">
              <Badge tone={checkinTone}>{checkinLabel}</Badge>
              <Text size="sm" weight="medium">{checkin.streakDays == null ? '每日签到' : `连续 ${checkin.streakDays} 天`}</Text>
            </Row>
            {checkin.todayCheckedIn ? (
              <Box shrink={false}>
                <Button icon="refresh" variant="ghost" size="xs" onPress={syncCheckin} disabled={Boolean(currentBusy)}>
                  同步状态
                </Button>
              </Box>
            ) : (
              <Button icon="check" size="sm" onPress={runCheckin} disabled={Boolean(currentBusy) || Boolean(quota.needsLogin)}>
                立即签到
              </Button>
            )}
          </Row>
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs" muted>{reward == null ? '奖励待查询' : `${rewardLabel} +${formatNumber(reward)} 积分`}</Text>
            {!checkin.todayCheckedIn ? (
              <Button variant="ghost" size="xs" onPress={syncCheckin} disabled={Boolean(currentBusy)}>同步状态</Button>
            ) : null}
          </Row>
          {checkin.lastMessage && checkin.lastMessage !== '今日已签到' && !checkin.todayCheckedIn && !read(notice) ? (
            <Text size="xs" tone={checkin.lastSuccess ? 'success' : 'warning'}>{checkin.lastMessage}</Text>
          ) : null}
          {showPlan ? (
            <Text muted size="xs">{`今日计划 ${pad2(Math.floor(planned / 60))}:${pad2(planned % 60)}`}</Text>
          ) : null}
          {settings.autoCheckin && checkin.nextRetryAt != null && checkin.lastSuccess === false ? (
            <Text tone="warning" size="xs">下次自动重试 {formatDateTime(checkin.nextRetryAt)}</Text>
          ) : null}
        </Stack>
      </Box>

      {currentBusy ? (
        <Row gap="xs" align="center">
          <Spinner label="处理中" labelHidden />
          <Text muted size="xs">
            {currentBusy === 'refresh'
              ? '正在刷新积分…'
              : currentBusy === 'checkin'
                ? '正在签到…'
                : currentBusy === 'settings'
                  ? '正在保存设置…'
                  : currentBusy === 'sync' ? '正在同步签到状态…' : currentBusy === 'logout'
                    ? '正在退出登录…'
                    : '处理中…'}
          </Text>
        </Row>
      ) : null}

      <Notice />

      <Details view={view} />
      <Collapsible title="自动刷新与签到" description={`每 ${settings.refreshMinutes} 分钟自动刷新 · ${autoCheckinText}`}>
        <SettingsCard settings={settings} disabled={Boolean(currentBusy)} />
      </Collapsible>

      <Row justify="between" align="center" gap="xs">
        <Text muted size="xs">
          {account.expiresAt != null ? `登录有效期至 ${formatDateTime(account.expiresAt)}` : '登录有效期未知'}
        </Text>
        <Button variant="ghost" size="xs" onPress={logout} disabled={Boolean(currentBusy)}>
          退出登录
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const view = read(status)
  if (!view) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>WorkBuddy 积分</Heading>
          <Spinner label="加载中" labelHidden />
        </Row>
        <Text muted size="xs">
          正在读取 WorkBuddy 状态…
        </Text>
        <Notice />
      </Stack>
    )
  }
  return view.account.loggedIn ? <LoggedInView view={view} /> : <LoggedOutView />
}
