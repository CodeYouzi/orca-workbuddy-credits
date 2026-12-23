// WorkBuddy credits worker: keeps the bottom status bar item and the right-sidebar panel in sync.
// Orca starts this worker when the plugin is enabled and keeps it running while the plugin has
// status bar items, so a plain setInterval can poll quota and run the daily check-in.
import { execFile, spawn } from 'node:child_process'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { dateKey as localDateKey, percentOf } from './format'
import { computeCredits, formatCredits } from './credits'
import {
  abortRequests,
  AuthError,
  buildVerificationUri,
  errorMessage,
  fetchAccountsProfile,
  fetchEnterpriseUsage,
  fetchLoginAccount,
  fetchRecentUsage,
  fetchUserResource,
  getCheckinStatus,
  performCheckin,
  pollAuthToken,
  refreshAuthToken,
  startAuthState
} from './workbuddy'
import type { AuthContext, TokenSet } from './workbuddy'
import { GROUP_LABELS, DEFAULT_SETTINGS, EMPTY_ACCOUNT_VIEW, EMPTY_LOGIN, EMPTY_QUOTA, EMPTY_STATUS_BAR_TEXT } from './types'
import type {
  AccountRecord,
  AccountView,
  CheckinOutcome,
  CheckinView,
  CreditGroup,
  ExpiringPackage,
  LoginView,
  PluginSettings,
  QuotaView,
  StatusView
} from './types'

const STATUS_ITEM_ID = 'credits'
const PANEL_ID = 'workbuddy-credits'
const WB_ICON = '🐱'
const TICK_MS = 30_000
const CHECKIN_STATUS_TTL_MS = 60_000
const LOGIN_POLL_MS = 1_500
const LOGIN_TIMEOUT_MS = 600_000
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000
const BACKOFF_BASE_MS = 5 * 60_000
const BACKOFF_MAX_MS = 60 * 60_000
const MAX_DAILY_OFFSET_MINUTES = 30
const BROWSER_DISABLED_ENV = 'WORKBUDDY_PLUGIN_DISABLE_BROWSER'
const OPEN_PANEL_DISABLED_ENV = 'WORKBUDDY_PLUGIN_DISABLE_OPEN_PANEL'
const CLI_TIMEOUT_MS = 6_000

type StoredCheckin = {
  todayCredit: number | null
  stateDate: string
  /** Local date key (YYYY-MM-DD) on which the server confirmed today's check-in. */
  checkedDate: string | null
  todayCheckedIn: boolean | null
  active: boolean | null
  streakDays: number | null
  dailyCredit: number | null
  lastAt: number | null
  lastMessage: string | null
  lastSuccess: boolean | null
  failCount: number
  retryAt: number | null
  scheduleDate: string | null
  scheduleMinute: number | null
}

type PendingLogin = {
  loginId: string
  state: string
  expiresAt: number
  cancelled: boolean
  verificationUri: string
}

type NodeGlobals = {
  process?: { platform?: string; env?: Record<string, string | undefined> }
}

// ---------------------------------------------------------------------------
// Module state (reset in activate() so a reload starts clean)
// ---------------------------------------------------------------------------

let api: OrcaWorkerApi | null = null
let stopped = false
let tickTimer: ReturnType<typeof setInterval> | null = null
let queue: Promise<unknown> = Promise.resolve()

let settings: PluginSettings = { ...DEFAULT_SETTINGS }
let account: AccountRecord | null = null
let accessToken: string | null = null
let refreshToken: string | null = null
let quota: QuotaView = emptyQuota()
let checkin: StoredCheckin = emptyCheckin()
let login: LoginView = { ...EMPTY_LOGIN }
let pendingLogin: PendingLogin | null = null
let lastRefreshAttempt = 0
let loginGeneration = 0
let loggingOut = false
let pendingRefresh: Promise<StatusView> | null = null
let lastStatusSync = 0
let lastStatusAttempt = 0
let cachedCli: string | null = null
let cachedPluginKey: string | null = null

function emptyQuota(): QuotaView {
  return { ...EMPTY_QUOTA, groups: [], expiring: [] }
}

function emptyCheckin(): StoredCheckin {
  return {
    todayCredit: null,
    stateDate: localDateKey(new Date()),
    checkedDate: null,
    todayCheckedIn: null,
    active: null,
    streakDays: null,
    dailyCredit: null,
    lastAt: null,
    lastMessage: null,
    lastSuccess: null,
    failCount: 0,
    retryAt: null,
    scheduleDate: null,
    scheduleMinute: null
  }
}

function isLoggedIn(): boolean {
  return Boolean(accessToken)
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task)
  queue = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    unrefTimer(setTimeout(resolve, ms))
  })
}

function log(message: string): void {
  try {
    api?.log(message)
  } catch {
    // Logging must never take the worker down.
  }
}

// ---------------------------------------------------------------------------
// Opening the default browser from the worker (status bar click / commands)
// ---------------------------------------------------------------------------

function nodeGlobals(): NodeGlobals {
  return globalThis as unknown as NodeGlobals
}

function openInBrowser(url: string): Promise<boolean> {
  const env = nodeGlobals().process?.env
  // Tests set this so the worker never launches a real browser window.
  if (env?.[BROWSER_DISABLED_ENV] === '1') return Promise.resolve(true)
  return new Promise((resolve) => {
    try {
      const platform = nodeGlobals().process?.platform ?? ''
      let command: string
      let args: string[]
      const options: {
        detached: boolean
        stdio: 'ignore'
        windowsHide?: boolean
        windowsVerbatimArguments?: boolean
      } = { detached: true, stdio: 'ignore' }
      if (platform === 'win32') {
        command = 'rundll32.exe'
        args = ['url.dll,FileProtocolHandler', url]
        options.windowsHide = true
      } else if (platform === 'darwin') {
        command = 'open'
        args = [url]
      } else {
        command = 'xdg-open'
        args = [url]
      }
      const child = spawn(command, args, options)
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        if (ok) child.unref()
        resolve(ok)
      }
      child.on('spawn', () => finish(true))
      child.on('error', () => finish(false))
      unrefTimer(setTimeout(() => finish(false), 1500))
    } catch {
      resolve(false)
    }
  })
}

// ---------------------------------------------------------------------------
// Opening the plugin's right-sidebar panel through the Orca CLI
// (the host API has no direct "show my panel" method for workers)
// ---------------------------------------------------------------------------

type CliResult = { ok: boolean; stdout: string; spawnFailed: boolean; error: string }

function runCli(file: string, args: string[], timeoutMs: number = CLI_TIMEOUT_MS): Promise<CliResult> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          const code = (error as { code?: unknown }).code
          const spawnFailed = code === 'ENOENT' || code === 'EACCES'
          resolve({
            ok: false,
            stdout: stdout ?? '',
            spawnFailed,
            error: (stderr && stderr.trim()) || error.message
          })
          return
        }
        resolve({ ok: true, stdout: stdout ?? '', spawnFailed: false, error: '' })
      })
    } catch (error) {
      resolve({ ok: false, stdout: '', spawnFailed: true, error: errorMessage(error) })
    }
  })
}

function joinPath(...parts: string[]): string {
  const separator = nodeGlobals().process?.platform === 'win32' ? '\\' : '/'
  return parts.reduce((acc, part, index) => {
    if (index === 0) return part.replace(/[\\/]+$/, '')
    return `${acc}${separator}${part.replace(/^[\\/]+|[\\/]+$/g, '')}`
  }, '')
}

function cliCandidates(): string[] {
  const env = nodeGlobals().process?.env ?? {}
  const platform = nodeGlobals().process?.platform ?? ''
  const candidates: string[] = []
  const add = (value: string | undefined | null) => {
    if (value && !candidates.includes(value)) candidates.push(value)
  }
  if (platform === 'win32') {
    // The CLI launcher lives under resources\bin; the app-root orca.exe is the Electron app and
    // must not be picked up from PATH first.
    if (env.LOCALAPPDATA) add(joinPath(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
    if (env.ProgramFiles) add(joinPath(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe'))
    for (const dir of (env.PATH ?? env.Path ?? '').split(';')) {
      const trimmed = dir.trim()
      if (trimmed && /resources[\\/]bin$/i.test(trimmed)) add(joinPath(trimmed, 'orca.exe'))
    }
    add('orca.exe')
    add('orca')
  } else if (platform === 'darwin') {
    add('orca')
    if (env.HOME) add(joinPath(env.HOME, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'))
    add('/Applications/Orca.app/Contents/Resources/bin/orca')
  } else {
    add('orca')
    add('orca-ide')
    for (const dir of (env.PATH ?? '').split(':')) {
      if (dir.trim()) {
        add(joinPath(dir.trim(), 'orca'))
        add(joinPath(dir.trim(), 'orca-ide'))
      }
    }
  }
  return candidates
}

function extractPluginKey(stdout: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stdout)
    const result = isRecord(parsed) ? parsed.result : null
    const plugins = isRecord(result) && Array.isArray(result.plugins) ? result.plugins : []
    const matching = plugins.filter((plugin): plugin is Record<string, unknown> => {
      if (!isRecord(plugin) || !Array.isArray(plugin.panels)) return false
      return plugin.panels.some((panel) => isRecord(panel) && panel.id === PANEL_ID)
    })
    const chosen = matching.find((plugin) => plugin.status === 'running' || plugin.status === 'idle') ?? matching[0]
    return chosen && typeof chosen.pluginKey === 'string' ? chosen.pluginKey : null
  } catch {
    return null
  }
}

/** Shows our panel in the right sidebar via `orca plugin open <key> --panel <id>`. */
async function openPluginPanel(): Promise<boolean> {
  const env = nodeGlobals().process?.env
  if (env?.[OPEN_PANEL_DISABLED_ENV] === '1') return true

  // Fast path: the CLI path and plugin key that worked before.
  if (cachedCli && cachedPluginKey) {
    const opened = await runCli(cachedCli, ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID])
    if (opened.ok) return true
    log(`orca plugin open failed: ${opened.error}`)
    cachedPluginKey = null
  }

  for (const cli of cliCandidates()) {
    const listed = await runCli(cli, ['plugin', 'list', '--json'])
    if (listed.spawnFailed) continue
    if (!listed.ok) {
      log(`orca CLI candidate failed (${cli}): ${listed.error.slice(0, 200)}`)
      continue
    }
    const key = extractPluginKey(listed.stdout)
    if (!key) {
      log(`no running plugin with panel ${PANEL_ID} in orca plugin list (${cli})`)
      continue
    }
    const opened = await runCli(cli, ['plugin', 'open', key, '--panel', PANEL_ID])
    if (opened.ok) {
      cachedCli = cli
      cachedPluginKey = key
      return true
    }
    log(`orca plugin open failed (${cli}, ${key}): ${opened.error.slice(0, 200)}`)
  }
  return false
}

async function openPanelCommand(): Promise<string> {
  if (await openPluginPanel()) return '已打开右侧 WorkBuddy 积分面板'
  if (!accessToken) {
    const message = '未能打开右侧 WorkBuddy 积分面板：请点击右侧边栏的 WorkBuddy 图标进入面板'
    await notify('WorkBuddy', message)
    return message
  }
  const message = `未能打开右侧面板，请点击侧栏图标。${summarizeStatus(statusView())}`
  await notify('WorkBuddy', message)
  return message
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

function accountView(): AccountView {
  if (!isLoggedIn()) return { ...EMPTY_ACCOUNT_VIEW }
  return {
    loggedIn: true,
    uid: account?.uid ?? null,
    nickname: account?.nickname ?? null,
    email: account?.email ?? null,
    enterpriseId: account?.enterpriseId ?? null,
    enterpriseName: account?.enterpriseName ?? null,
    expiresAt: account?.expiresAt ?? null
  }
}

function checkinView(): CheckinView {
  return {
    todayCredit: checkin.todayCredit,
    todayCheckedIn: checkin.todayCheckedIn,
    active: checkin.active,
    streakDays: checkin.streakDays,
    dailyCredit: checkin.dailyCredit,
    lastAt: checkin.lastAt,
    lastMessage: checkin.lastMessage,
    lastSuccess: checkin.lastSuccess,
    nextRetryAt: settings.autoCheckin ? checkin.retryAt : null,
    scheduledMinute: settings.autoCheckin ? checkin.scheduleMinute : null
  }
}

function statusBarText(): string {
  const withIcon = (text: string): string => `${WB_ICON} ${text}`
  if (!isLoggedIn()) {
    if (login.state === 'pending') return withIcon('登录中…')
    if (login.state === 'error') return withIcon('登录失败')
    return withIcon(EMPTY_STATUS_BAR_TEXT)
  }
  if (quota.needsLogin) return withIcon('需登录')
  let text: string
  if (quota.unlimited) text = '∞'
  else if (quota.left == null) text = quota.error ? '--' : '…'
  else text = formatCredits(quota.left)
  const cached = quota.error ? ' · 缓存' : ''
  const pendingCheckin = checkin.todayCheckedIn === false ? ' · 未签到' : ''
  return withIcon(`${text}${cached}${pendingCheckin}`)
}

function statusBarTone(): 'neutral' | 'accent' | 'warning' | 'danger' {
  if (!isLoggedIn()) {
    if (login.state === 'pending') return 'accent'
    if (login.state === 'error') return 'warning'
    return 'neutral'
  }
  if (quota.needsLogin) return 'danger'
  if (quota.error) return 'warning'
  if (quota.unlimited || quota.left == null) return 'neutral'
  if (quota.left <= settings.lowBalance / 2) return 'danger'
  if (quota.left <= settings.lowBalance) return 'warning'
  // Orca only exposes neutral/accent/success/warning/danger for status bar items;
  // neutral is the closest match to the official usage row (accent follows the
  // theme's --primary, e.g. gold in Ayu Dark).
  return 'neutral'
}

function checkinTooltip(): string {
  if (checkin.todayCheckedIn === true) return ' · 今日已签到'
  if (checkin.todayCheckedIn === false) return ' · 今日未签到'
  return ''
}

function buildTooltip(): string {
  if (!isLoggedIn()) {
    if (login.state === 'pending') return 'WorkBuddy · 等待浏览器授权 · 点击打开右侧边栏查看'
    if (login.state === 'error') return 'WorkBuddy · 登录失败 · 点击打开右侧边栏重试'
    return 'WorkBuddy · 未登录 · 点击打开右侧边栏登录'
  }
  if (quota.needsLogin) return 'WorkBuddy · 登录已过期，请重新登录'
  const cached = quota.error ? '（缓存）' : ''
  const checkinSuffix = checkinTooltip()
  if (quota.unlimited) return `WorkBuddy · 积分不限额${cached}${checkinSuffix}`
  if (quota.left == null) return `${quota.error ? 'WorkBuddy · 积分刷新失败' : 'WorkBuddy · 正在更新积分'}${checkinSuffix}`
  const total = quota.total
  const pct = total != null && total > 0 && quota.left <= total ? `${percentOf(quota.left, total)}%` : ''
  const suffix = [pct, quota.error ? '缓存' : ''].filter(Boolean).join('，')
  return `WorkBuddy · 剩余 ${formatCredits(quota.left)} 积分${suffix ? `（${suffix}）` : ''}${checkinSuffix}`
}

function statusView(): StatusView {
  rollDay()
  return {
    account: accountView(),
    quota: { ...quota, groups: [...quota.groups], expiring: [...quota.expiring] },
    checkin: checkinView(),
    login: { ...login },
    settings: { ...settings },
    statusBarText: statusBarText()
  }
}

async function pushStatusBar(): Promise<void> {
  if (!api || stopped) return
  try {
    if (!api.host.has('statusBar.update')) return
    await api.host.call('statusBar.update', {
      id: STATUS_ITEM_ID,
      text: statusBarText(),
      tone: statusBarTone(),
      tooltip: buildTooltip(),
      visible: true
    })
  } catch (error) {
    log(`statusBar.update failed: ${errorMessage(error)}`)
  }
}

function postStatus(): void {
  if (!api) return
  try {
    api.panels.post('status.changed', statusView())
  } catch (error) {
    log(`post status.changed failed: ${errorMessage(error)}`)
  }
}

function postLogin(): void {
  if (!api) return
  try {
    api.panels.post('login.changed', { ...login })
  } catch (error) {
    log(`post login.changed failed: ${errorMessage(error)}`)
  }
}

async function publish(): Promise<void> {
  rollDay()
  await pushStatusBar()
  postStatus()
}

// ---------------------------------------------------------------------------
// Settings and persisted state
// ---------------------------------------------------------------------------

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function normalizeSettings(raw: Record<string, unknown>): PluginSettings {
  return {
    refreshMinutes: Math.round(clampNumber(raw.refreshMinutes, 1, 1440, DEFAULT_SETTINGS.refreshMinutes)),
    autoCheckin: typeof raw.autoCheckin === 'boolean' ? raw.autoCheckin : DEFAULT_SETTINGS.autoCheckin,
    checkinHour: Math.round(clampNumber(raw.checkinHour, 0, 23, DEFAULT_SETTINGS.checkinHour)),
    lowBalance: clampNumber(raw.lowBalance, 0, 1_000_000_000, DEFAULT_SETTINGS.lowBalance)
  }
}

async function loadSettings(): Promise<void> {
  if (!api) return
  let raw: Record<string, unknown> = {}
  try {
    const value = await api.settings.get()
    if (value && typeof value === 'object' && !Array.isArray(value)) raw = value
  } catch (error) {
    log(`settings.get failed: ${errorMessage(error)}`)
    return
  }
  const previous = settings
  settings = normalizeSettings(raw)
  rollDay()
  if (accessToken && (previous.checkinHour !== settings.checkinHour || previous.autoCheckin !== settings.autoCheckin)) {
    checkin.scheduleMinute = null
    checkin.scheduleDate = null
    checkin.retryAt = null
    checkin.failCount = 0
    if (settings.autoCheckin && !checkin.todayCheckedIn) await ensureTodaySchedule(new Date())
    else await persistCheckin()
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function restoreAccount(value: unknown): AccountRecord | null {
  if (!isRecord(value)) return null
  return {
    uid: stringOrNull(value.uid),
    nickname: stringOrNull(value.nickname),
    email: stringOrNull(value.email),
    enterpriseId: stringOrNull(value.enterpriseId),
    enterpriseName: stringOrNull(value.enterpriseName),
    domain: stringOrNull(value.domain),
    tokenType: stringOrNull(value.tokenType),
    expiresAt: numberOrNull(value.expiresAt),
    updatedAt: numberOrNull(value.updatedAt) ?? 0
  }
}

function restoreQuota(value: unknown): QuotaView {
  if (!isRecord(value)) return emptyQuota()
  return {
    unlimited: value.unlimited === true,
    used: numberOrNull(value.used),
    needsLogin: value.needsLogin === true,
    left: numberOrNull(value.left),
    total: numberOrNull(value.total),
    groups: Array.isArray(value.groups) ? (value.groups as unknown as CreditGroup[])
      .map(group => ({ ...group, label: GROUP_LABELS[group.kind] ?? group.label })) : [],
    expiring: Array.isArray(value.expiring) ? (value.expiring as unknown as ExpiringPackage[]) : [],
    fetchedAt: numberOrNull(value.fetchedAt),
    error: stringOrNull(value.error)
  }
}

function restoreCheckin(value: unknown): StoredCheckin {
  const base = emptyCheckin()
  if (!isRecord(value)) return base
  return {
    todayCredit: numberOrNull(value.todayCredit),
    stateDate: stringOrNull(value.stateDate) ?? '',
    checkedDate: stringOrNull(value.checkedDate),
    todayCheckedIn: boolOrNull(value.todayCheckedIn),
    active: boolOrNull(value.active),
    streakDays: numberOrNull(value.streakDays),
    dailyCredit: numberOrNull(value.dailyCredit),
    lastAt: numberOrNull(value.lastAt),
    lastMessage: stringOrNull(value.lastMessage),
    lastSuccess: boolOrNull(value.lastSuccess),
    failCount: Math.max(0, Math.round(numberOrNull(value.failCount) ?? 0)),
    retryAt: numberOrNull(value.retryAt),
    scheduleDate: stringOrNull(value.scheduleDate),
    scheduleMinute: numberOrNull(value.scheduleMinute)
  }
}

function ownerKey(): string | null {
  return account?.uid ? JSON.stringify([account.uid, account.enterpriseId]) : null
}

async function loadPersistedState(): Promise<void> {
  if (!api) return
  const [storedAccount, storedQuota, storedCheckin, storedAccess, storedRefresh] = await Promise.all([
    api.storage.get('account').catch(() => null),
    api.storage.get('quota').catch(() => null),
    api.storage.get('checkin').catch(() => null),
    api.secrets.get('access_token').catch(() => null),
    api.secrets.get('refresh_token').catch(() => null)
  ])
  account = restoreAccount(storedAccount)
  const owner = ownerKey()
  accessToken = owner ? stringOrNull(storedAccess) : null
  refreshToken = accessToken ? stringOrNull(storedRefresh) : null
  if (accessToken && isRecord(storedQuota) && storedQuota.owner === owner) {
    quota = restoreQuota(storedQuota)
    quota.error ??= '正在更新上次保存的积分'
  }
  if (accessToken && isRecord(storedCheckin) && storedCheckin.owner === owner) {
    checkin = restoreCheckin(storedCheckin)
    rollDay()
  }
  login = storedAccess && !owner
    ? { state: 'error', message: '无法确认原账号，请重新登录', verificationUri: null }
    : { ...EMPTY_LOGIN }
}

async function persistTokens(): Promise<void> {
  if (!api) return
  if (accessToken) await api.secrets.set('access_token', accessToken)
  else await api.secrets.delete('access_token')
  if (refreshToken) await api.secrets.set('refresh_token', refreshToken)
  else await api.secrets.delete('refresh_token')
}

async function persistAccount(): Promise<void> {
  if (!api) return
  if (account) await api.storage.set('account', account as unknown as JsonValue)
  else await api.storage.delete('account')
}

async function persistQuota(): Promise<void> {
  if (!api) return
  try {
    await api.storage.set('quota', { ...quota, owner: ownerKey() } as unknown as JsonValue)
  } catch (error) {
    log(`persist quota failed: ${errorMessage(error)}`)
  }
}

async function persistCheckin(): Promise<void> {
  if (!api) return
  try {
    await api.storage.set('checkin', { ...checkin, owner: ownerKey() } as unknown as JsonValue)
  } catch (error) {
    log(`persist checkin failed: ${errorMessage(error)}`)
  }
}

// ---------------------------------------------------------------------------
// Token and quota refresh
// ---------------------------------------------------------------------------

function currentAuth(): AuthContext {
  return {
    accessToken: accessToken ?? '',
    uid: account?.uid ?? null,
    enterpriseId: account?.enterpriseId ?? null,
    domain: account?.domain ?? null
  }
}

function applyAccountPatch(token: TokenSet): void {
  const base: AccountRecord = account ?? {
    uid: null,
    nickname: null,
    email: null,
    enterpriseId: null,
    enterpriseName: null,
    domain: null,
    tokenType: null,
    expiresAt: null,
    updatedAt: Date.now()
  }
  account = {
    ...base,
    domain: token.domain ?? base.domain,
    tokenType: token.tokenType ?? base.tokenType,
    expiresAt: token.expiresAt,
    updatedAt: Date.now()
  }
}

async function refreshAccessToken(): Promise<boolean> {
  if (!accessToken || !refreshToken) return false
  const result = await refreshAuthToken(accessToken, refreshToken, account?.domain ?? null)
  accessToken = result.accessToken
  refreshToken = result.refreshToken ?? refreshToken
  applyAccountPatch(result)
  await persistTokens()
  await persistAccount()
  return true
}

// Only reads can be replayed after renewal. A check-in submission is never retried here.
async function authenticatedRead<T>(read: (auth: AuthContext) => Promise<T>): Promise<T> {
  if (stopped || loggingOut || !accessToken || !ownerKey()) throw new AuthError('请重新登录 WorkBuddy')
  const expiring = account?.expiresAt != null && account.expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS
  let attempted = false
  if (expiring && refreshToken) {
    attempted = true
    await refreshAccessToken().catch(error => log(`refresh token failed: ${errorMessage(error)}`))
  }
  if (stopped || loggingOut) throw new Error('请求已取消')
  try {
    return await read(currentAuth())
  } catch (error) {
    if (!(error instanceof AuthError) || attempted || !refreshToken || stopped || loggingOut) throw error
    if (!await refreshAccessToken().catch(() => false)) throw error
    if (stopped || loggingOut) throw new Error('请求已取消')
    return read(currentAuth())
  }
}

async function fetchQuotaBody(auth: AuthContext): Promise<unknown> {
  return auth.enterpriseId ? fetchEnterpriseUsage(auth) : fetchUserResource(auth)
}

function freshQuota(body: unknown): QuotaView {
  return { ...computeCredits(body), fetchedAt: Date.now(), error: null }
}

async function loadQuotaSafe(): Promise<void> {
  if (!api || !accessToken || stopped || loggingOut) return
  try {
    const body = await authenticatedRead(fetchQuotaBody)
    if (loggingOut || stopped) return
    quota = freshQuota(body)
  } catch (error) {
    const message = errorMessage(error)
    if (loggingOut || stopped) return
    const needsLogin = error instanceof AuthError
    quota = { ...quota, needsLogin, error: needsLogin ? '登录已过期，请重新登录 WorkBuddy' : message }
    log(`quota refresh failed: ${message}`)
  }
  await persistQuota()
}

// ---------------------------------------------------------------------------
// Daily check-in
// ---------------------------------------------------------------------------

function rollDay(): boolean {
  const day = localDateKey(new Date())
  if (checkin.stateDate === day) return false
  checkin = emptyCheckin()
  lastStatusSync = 0
  lastStatusAttempt = 0
  return true
}

function backoffDelay(failCount: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, failCount - 1), BACKOFF_MAX_MS)
}

async function notify(title: string, body: string): Promise<void> {
  if (!api) return
  if (!api.grantedCapabilities.includes('notifications:show')) return
  try {
    await api.host.call('notifications.show', { title, body })
  } catch (error) {
    log(`notifications.show failed: ${errorMessage(error)}`)
  }
}

async function ensureTodaySchedule(now: Date): Promise<number> {
  const today = localDateKey(now)
  const start = settings.checkinHour * 60
  if (checkin.scheduleDate !== today || checkin.scheduleMinute == null ||
      checkin.scheduleMinute < start || checkin.scheduleMinute >= start + MAX_DAILY_OFFSET_MINUTES) {
    const offset = Math.floor(Math.random() * MAX_DAILY_OFFSET_MINUTES)
    checkin.scheduleDate = today
    checkin.scheduleMinute = Math.min(23 * 60 + 59, settings.checkinHour * 60 + offset)
    await persistCheckin()
  }
  return checkin.scheduleMinute
}

function noteFailure(message: string, kind: 'inactive' | 'failed' | 'error'): CheckinOutcome {
  const now = Date.now()
  checkin.failCount = Math.min(checkin.failCount + 1, 10)
  checkin.retryAt = now + backoffDelay(checkin.failCount)
  checkin.lastAt = now
  checkin.lastSuccess = false
  checkin.lastMessage = message
  if (kind === 'inactive') checkin.active = false
  return {
    ok: false,
    kind,
    message,
    credit: null,
    streakDays: checkin.streakDays,
    isStreakDay: null
  }
}

function noteAlreadyChecked(
  message: string,
  streakDays: number | null,
  dailyCredit: number | null,
  isStreakDay: boolean | null
): CheckinOutcome {
  checkin.checkedDate = localDateKey(new Date())
  checkin.todayCheckedIn = true
  checkin.active = true
  checkin.streakDays = streakDays ?? checkin.streakDays
  checkin.dailyCredit = dailyCredit ?? checkin.dailyCredit
  checkin.lastAt = Date.now()
  checkin.lastSuccess = true
  checkin.lastMessage = message
  checkin.failCount = 0
  checkin.retryAt = null
  return {
    ok: true,
    kind: 'already',
    message,
    credit: dailyCredit,
    streakDays: checkin.streakDays,
    isStreakDay
  }
}

async function readToday() {
  rollDay()
  const day = checkin.stateDate
  const status = await authenticatedRead(getCheckinStatus)
  if (stopped || loggingOut || rollDay() || checkin.stateDate !== day) throw new Error('签到日期或会话已变化')
  lastStatusSync = Date.now()
  checkin.active = status.active
  checkin.streakDays = status.streakDays
  checkin.dailyCredit = status.dailyCredit
  checkin.todayCredit = status.todayCredit ?? null
  if (status.todayCheckedIn) {
    if (checkin.checkedDate !== day) noteAlreadyChecked('今日已签到', status.streakDays, status.dailyCredit, status.isStreakDay)
  } else {
    checkin.todayCheckedIn = false
    if (checkin.checkedDate === day) {
      checkin.checkedDate = null
      checkin.lastMessage = null
      checkin.lastSuccess = null
      checkin.lastAt = null
    }
  }
  return status
}

async function syncCheckin(): Promise<StatusView> {
  if (!accessToken || loggingOut || stopped) return statusView()
  await readToday()
  await persistCheckin()
  await publish()
  return statusView()
}

// Keeps the status bar's check-in marker accurate across launches and day changes
// without surfacing read failures as quota or login errors.
async function refreshCheckinStatusIfStale(): Promise<boolean> {
  if (!accessToken || loggingOut || stopped || pendingLogin || quota.needsLogin || !ownerKey()) return false
  const now = Date.now()
  if (now - lastStatusSync < CHECKIN_STATUS_TTL_MS) return false
  if (now - lastStatusAttempt < CHECKIN_STATUS_TTL_MS) return false
  lastStatusAttempt = now
  try {
    await readToday()
    await persistCheckin()
    return true
  } catch (error) {
    if (!(error instanceof AuthError)) log(`checkin status refresh failed: ${errorMessage(error)}`)
    return false
  }
}

async function checkinTask(force: boolean): Promise<CheckinOutcome> {
  rollDay()
  const day = checkin.stateDate
  const interrupted = (): CheckinOutcome => ({
    ok: false, kind: 'error', message: '签到日期或会话已变化，请重新查询', credit: null, streakDays: null, isStreakDay: null
  })
  const invalid = () => stopped || loggingOut || rollDay() || checkin.stateDate !== day
  const fail = async (message: string, kind: 'inactive' | 'error' | 'failed'): Promise<CheckinOutcome> => {
    if (invalid()) return interrupted()
    const outcome = noteFailure(message, kind)
    if (!settings.autoCheckin) checkin.retryAt = null
    await persistCheckin()
    if (!force && checkin.failCount === 1) await notify('WorkBuddy 自动签到失败', message)
    return outcome
  }
  const already = async (status: Awaited<ReturnType<typeof readToday>>) => {
    const outcome = noteAlreadyChecked('今日已签到', status.streakDays, status.dailyCredit, status.isStreakDay)
    await persistCheckin()
    return outcome
  }
  if (!accessToken) return { ...interrupted(), message: '未登录 WorkBuddy' }
  let status
  try {
    status = await readToday()
  } catch (error) {
    return fail(errorMessage(error), error instanceof AuthError ? 'error' : 'failed')
  }
  if (status.todayCheckedIn) return already(status)
  if (!status.active) return fail('签到活动未开启或不适用', 'inactive')
  if (invalid() || (!force && (!settings.autoCheckin || pendingLogin))) return interrupted()

  let failure = '签到未确认'
  try {
    const result = await performCheckin(currentAuth())
    if (invalid()) return interrupted()
    if (result.success) {
      const credit = result.credit ?? status.todayCredit ?? status.dailyCredit
      checkin.todayCredit = credit
      const streakDays = result.streakDays ?? (status.streakDays != null ? status.streakDays + 1 : null)
      const message = result.message ?? (credit != null ? `签到成功 +${credit} 积分` : '签到成功')
      const outcome = noteAlreadyChecked(message, streakDays, status.dailyCredit, result.isStreakDay)
      await persistCheckin()
      await notify('WorkBuddy 签到成功', `${message}${streakDays != null ? ` · 连续 ${streakDays} 天` : ''}`)
      return { ...outcome, credit, kind: 'success' as const }
    }
    if (!result.alreadyChecked && result.message) failure = result.message
  } catch (error) {
    failure = errorMessage(error)
  }
  // A timed out POST may have succeeded. Only a positive status can settle an ambiguous result.
  if (invalid()) return interrupted()
  try {
    const latest = await readToday()
    if (latest.todayCheckedIn) return already(latest)
    return fail(`服务端尚未确认签到（${failure}）`, 'failed')
  } catch (error) {
    if (invalid()) return interrupted()
    checkin.todayCheckedIn = null
    return fail(`签到结果待确认：${errorMessage(error)}`, 'error')
  }
}

async function maybeAutoCheckin(): Promise<void> {
  rollDay()
  if (!settings.autoCheckin || stopped || loggingOut || !accessToken || !ownerKey() || pendingLogin || quota.needsLogin) return
  const now = new Date()
  if (checkin.checkedDate === localDateKey(now)) return
  if (checkin.retryAt != null && Date.now() < checkin.retryAt) return
  const previous = checkin.scheduleMinute
  const minute = await ensureTodaySchedule(now)
  if (previous !== minute) await publish()
  if (now.getHours() * 60 + now.getMinutes() < minute) return
  const outcome = await checkinTask(false)
  if (outcome.kind === 'success') {
    lastRefreshAttempt = Date.now()
    await loadQuotaSafe()
  }
  await publish()
}

// ---------------------------------------------------------------------------
// Login flows (browser OAuth)
// ---------------------------------------------------------------------------

async function pollLoginLoop(pending: PendingLogin): Promise<void> {
  while (!stopped && !pending.cancelled && pendingLogin === pending && Date.now() < pending.expiresAt) {
    try {
      const token = await pollAuthToken(pending.state)
      if (token) {
        await finishLogin(pending, token)
        if (pendingLogin === pending) break
        return
      }
    } catch (error) {
      log(`login poll failed: ${errorMessage(error)}`)
    }
    await sleep(LOGIN_POLL_MS)
  }
  if (pendingLogin === pending) {
    pendingLogin = null
    const cancelled = pending.cancelled
    login = {
      state: cancelled ? 'idle' : 'error',
      message: cancelled ? null : '登录超时，请重试',
      verificationUri: null
    }
    await publish()
    postLogin()
    if (!cancelled) await notify('WorkBuddy 登录超时', '请点击状态栏或打开右侧 WorkBuddy 面板重新发起登录')
  }
}

function invalidateLogin(): number {
  if (pendingLogin) pendingLogin.cancelled = true
  pendingLogin = null
  return ++loginGeneration
}

function requireActiveLogin(generation: number): void {
  if (generation !== loginGeneration || stopped || loggingOut) throw new Error('登录已取消')
}

// This is the only commit point for a new identity. All account-dependent operations
// run on the same queue. Remove the old identity before writing different credentials.
async function commitLogin(next: AccountRecord, token: TokenSet, nextQuota: QuotaView, message: string): Promise<void> {
  if (!api || !next.uid || loggingOut || stopped) throw new Error('无法确认登录账号')
  const sameAccount = next.uid === account?.uid && next.enterpriseId === account.enterpriseId
  const generation = loginGeneration
  await api.storage.delete('account')
  if (loginGeneration !== generation || stopped || loggingOut) {
    await persistAccount()
    throw new Error('登录已取消')
  }
  invalidateLogin()
  accessToken = token.accessToken
  refreshToken = token.refreshToken
  account = next
  quota = nextQuota
  lastStatusSync = 0
  lastStatusAttempt = 0
  if (!sameAccount) checkin = emptyCheckin()
  rollDay()
  lastRefreshAttempt = Date.now()
  try {
    await persistTokens()
    await persistAccount()
    await persistQuota()
    await persistCheckin()
  } catch (error) {
    await logout()
    login = { state: 'error', message: '登录信息保存失败，请重试', verificationUri: null }
    await publish()
    postLogin()
    throw error
  }
  if (loggingOut || stopped) return
  login = { state: 'success', message, verificationUri: null }
  await publish()
  postLogin()
}

async function finishLogin(pending: PendingLogin, token: TokenSet): Promise<void> {
  const active = () => !stopped && !loggingOut && !pending.cancelled &&
    pendingLogin === pending && Date.now() < pending.expiresAt
  if (!active()) return
  try {
    const profile = await fetchLoginAccount(pending.state, token.accessToken, token.domain)
    if (!active()) return
    await enqueue(async () => {
      if (!active()) return
      const next = {
        ...profile, domain: token.domain, tokenType: token.tokenType ?? 'Bearer',
        expiresAt: token.expiresAt, updatedAt: Date.now()
      }
      await commitLogin(next, token, emptyQuota(), `已登录${profile.nickname ? `：${profile.nickname}` : ''}`)
      await refreshQuiet()
      await maybeAutoCheckin()
      if (!loggingOut && !stopped) await notify('WorkBuddy 已登录', `${profile.nickname ? profile.nickname + ' · ' : ''}${summarizeStatus(statusView())}`)
    })
  } catch (error) {
    if (pendingLogin !== pending || stopped) return
    invalidateLogin()
    login = { state: 'error', message: errorMessage(error), verificationUri: null }
    await publish()
    postLogin()
    await notify('WorkBuddy 登录失败', errorMessage(error))
  }
}

/** Starts the browser OAuth flow. The caller opens `verificationUri` (panel button or worker). */
async function startLogin(): Promise<{ loginId: string; verificationUri: string; expiresIn: number }> {
  const generation = invalidateLogin()
  const { state, authUrl } = await startAuthState().catch(error => {
    requireActiveLogin(generation)
    throw error
  })
  requireActiveLogin(generation)
  const verificationUri = buildVerificationUri(state, authUrl)
  const loginId = `wb_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`
  const pending: PendingLogin = {
    loginId,
    state,
    expiresAt: Date.now() + LOGIN_TIMEOUT_MS,
    cancelled: false,
    verificationUri
  }
  pendingLogin = pending
  login = { state: 'pending', message: '请在浏览器中完成 WorkBuddy 登录', verificationUri }
  await publish()
  postLogin()
  requireActiveLogin(generation)
  void pollLoginLoop(pending)
  return { loginId, verificationUri, expiresIn: Math.floor(LOGIN_TIMEOUT_MS / 1000) }
}

/** Starts OAuth and opens the default browser; shared by the panel button and the login command. */
async function startLoginWithBrowser(): Promise<{
  loginId: string
  verificationUri: string
  expiresIn: number
  browserOpened: boolean
}> {
  const info = await startLogin()
  const browserOpened = await openInBrowser(info.verificationUri)
  return { ...info, browserOpened }
}

function cancelLogin(): void {
  invalidateLogin()
  login = { ...EMPTY_LOGIN }
  postLogin()
  void publish()
}

async function loginWithToken(rawToken: string, generation: number): Promise<StatusView> {
  requireActiveLogin(generation)
  const token = rawToken.trim()
  if (!token) throw new Error('Token 不能为空')
  const profile = await fetchAccountsProfile(token)
  requireActiveLogin(generation)
  const body = await fetchQuotaBody({
    accessToken: token, uid: profile.uid, enterpriseId: profile.enterpriseId, domain: null
  })
  requireActiveLogin(generation)
  await commitLogin(
    { ...profile, domain: null, tokenType: 'Bearer', expiresAt: null, updatedAt: Date.now() },
    { accessToken: token, refreshToken: null, domain: null, tokenType: 'Bearer', expiresAt: null },
    freshQuota(body), '已使用 Token 登录'
  )
  await maybeAutoCheckin()
  await refreshCheckinStatusIfStale()
  await publish()
  return statusView()
}

function requestLogout(): Promise<StatusView> {
  invalidateLogin()
  loggingOut = true
  abortRequests()
  return enqueue(logout).finally(() => { loggingOut = false })
}

async function logout(): Promise<StatusView> {
  invalidateLogin()
  accessToken = null
  refreshToken = null
  account = null
  quota = emptyQuota()
  checkin = emptyCheckin()
  lastRefreshAttempt = 0
  lastStatusSync = 0
  lastStatusAttempt = 0
  const results = api ? await Promise.allSettled([
    api.secrets.delete('access_token'), api.secrets.delete('refresh_token'),
    api.storage.delete('account'), api.storage.delete('quota'), api.storage.delete('checkin')
  ]) : []
  const failed = results.some(result => result.status === 'rejected')
  login = failed
    ? { state: 'error', message: '本地登录数据未完全清除，请重试退出登录', verificationUri: null }
    : { ...EMPTY_LOGIN }
  await publish()
  postLogin()
  if (failed) throw new Error(login.message!)
  return statusView()
}

// ---------------------------------------------------------------------------
// Tick / commands / activation
// ---------------------------------------------------------------------------

async function refreshQuiet(): Promise<void> {
  lastRefreshAttempt = Date.now()
  await loadQuotaSafe()
  await refreshCheckinStatusIfStale()
  await publish()
}

function requestRefresh(): Promise<StatusView> {
  if (!pendingRefresh) {
    pendingRefresh = enqueue(async () => {
      await refreshQuiet()
      return statusView()
    }).finally(() => { pendingRefresh = null })
  }
  return pendingRefresh
}

async function tick(): Promise<void> {
  if (stopped) return
  await enqueue(async () => {
    if (stopped) return
    if (!accessToken || loggingOut) return
    const rolled = rollDay()
    if (rolled) await persistCheckin()
    if (Date.now() - lastRefreshAttempt >= settings.refreshMinutes * 60_000) {
      await refreshQuiet()
    }
    await maybeAutoCheckin()
    const synced = await refreshCheckinStatusIfStale()
    if (rolled || synced) await publish()
  })
}

function summarizeStatus(view: StatusView): string {
  if (!view.account.loggedIn) return 'WorkBuddy 未登录：点击底部状态栏打开右侧面板，或运行「WorkBuddy: 浏览器登录」'
  const checked =
    view.checkin.todayCheckedIn === true ? ' · 今日已签到' : view.checkin.todayCheckedIn === false ? ' · 今日未签到' : ''
  if (view.quota.error) {
    const cache = view.quota.unlimited ? '不限额' : view.quota.left == null ? null : formatCredits(view.quota.left)
    return `WorkBuddy 刷新失败：${view.quota.error}${cache == null ? '' : ` · 缓存 ${cache}`}${checked}`
  }
  if (view.quota.unlimited) return `WorkBuddy 积分不限额${checked}`
  if (view.quota.left == null) {
    return `WorkBuddy 积分暂不可用${view.quota.error ? `：${view.quota.error}` : ''}${checked}`
  }
  return `WorkBuddy 剩余 ${formatCredits(view.quota.left)} 积分${checked}`
}

async function loginCommand(): Promise<string> {
  try {
    const info = await startLoginWithBrowser()
    if (!info.browserOpened) {
      const message = '未能自动打开浏览器，请在右侧 WorkBuddy 面板点击「打开登录页」'
      await notify('WorkBuddy 登录', message)
      return message
    }
    await notify('WorkBuddy 登录', '请在浏览器中完成 WorkBuddy 授权')
    return '已在浏览器打开 WorkBuddy 登录页，请完成授权'
  } catch (error) {
    if (errorMessage(error) === '登录已取消') return '登录已取消'
    login = { state: 'error', message: errorMessage(error), verificationUri: null }
    await publish()
    postLogin()
    await notify('WorkBuddy 登录失败', errorMessage(error))
    return `登录失败：${errorMessage(error)}`
  }
}

// Capture the identity before joining the queue. A request from an old panel must
// never run against a different account, even if sign-in is already queued.
function readDetails<T>(load: (auth: AuthContext) => Promise<T>): Promise<T> {
  const owner = ownerKey()
  return enqueue(async () => {
    if (!owner || owner !== ownerKey()) throw new Error('账号已切换，请重新加载')
    const result = await authenticatedRead(load)
    if (loggingOut || stopped || owner !== ownerKey()) throw new Error('查询已取消')
    return result
  })
}

function registerHandlers(orca: OrcaWorkerApi): void {
  orca.panels.handle('usage.recent', () => readDetails(fetchRecentUsage))
  orca.panels.handle('account.status', async (input) => {
    const snapshot = statusView()
    if (input?.syncToday && accessToken && !quota.needsLogin && Date.now() - lastStatusSync > 60_000) {
      void enqueue(async () => {
        if (Date.now() - lastStatusSync > 60_000 && !quota.needsLogin) await syncCheckin()
      }).catch(error => log(`checkin sync failed: ${errorMessage(error)}`))
    }
    return snapshot
  })

  orca.panels.handle('quota.refresh', requestRefresh)
  orca.panels.handle('checkin.sync', async () => enqueue(syncCheckin))

  orca.panels.handle('checkin.run', async () => enqueue(async () => {
    const outcome = await checkinTask(true)
    if (outcome.kind === 'success') {
      lastRefreshAttempt = Date.now()
      await loadQuotaSafe()
    }
    await publish()
    return { outcome, status: statusView() }
  }))

  orca.panels.handle('account.loginStart', async () => startLoginWithBrowser())

  orca.panels.handle('account.loginCancel', async () => {
    cancelLogin()
    return { ok: true as const }
  })

  orca.panels.handle('account.logout', requestLogout)

  orca.panels.handle('account.setToken', async ({ accessToken: token }) => {
    const generation = invalidateLogin()
    login = { ...EMPTY_LOGIN }
    postLogin()
    return enqueue(() => loginWithToken(token, generation))
  })

  orca.panels.handle('settings.update', async ({ key, value }) =>
    enqueue(async () => {
      if (!api) throw new Error('插件尚未就绪')
      if (key === 'refreshMinutes') {
        const minutes = Math.round(clampNumber(value, 1, 1440, settings.refreshMinutes))
        await api.settings.set('refreshMinutes', minutes)
      } else if (key === 'autoCheckin') {
        if (typeof value !== 'boolean') throw new Error('autoCheckin 需要布尔值')
        await api.settings.set('autoCheckin', value)
      } else if (key === 'checkinHour') {
        const hour = Math.round(clampNumber(value, 0, 23, settings.checkinHour))
        await api.settings.set('checkinHour', hour)
      } else {
        throw new Error(`未知设置项：${String(key)}`)
      }
      await loadSettings()
      await publish()
      return statusView()
    })
  )
}

function registerCommands(orca: OrcaWorkerApi): void {
  orca.commands.register('workbuddy.openPanel', async () => openPanelCommand())

  orca.commands.register('workbuddy.refresh', async () => {
    const summary = summarizeStatus(await requestRefresh())
    await notify('WorkBuddy 积分', summary)
    return summary
  })

  orca.commands.register('workbuddy.checkin', async () =>
    enqueue(async () => {
      const outcome = await checkinTask(true)
      if (outcome.kind === 'success') {
        lastRefreshAttempt = Date.now()
        await loadQuotaSafe()
      }
      await publish()
      const text = outcome.streakDays != null ? `${outcome.message}（连续 ${outcome.streakDays} 天）` : outcome.message
      if (outcome.kind !== 'success') await notify('WorkBuddy 签到', text)
      return text
    })
  )

  orca.commands.register('workbuddy.login', async () => loginCommand())

  orca.commands.register('workbuddy.logout', async () => {
    await requestLogout()
    await notify('WorkBuddy', '已退出登录')
    return '已退出登录'
  })

  orca.commands.register('workbuddy.status', async () => {
    const summary = summarizeStatus(statusView())
    await notify('WorkBuddy 积分', summary)
    return summary
  })
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // Reset module state so a reload (or a second mount in tests) starts clean.
  invalidateLogin()
  api = orca
  stopped = false
  loggingOut = false
  pendingRefresh = null
  lastStatusSync = 0
  lastStatusAttempt = 0
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  queue = Promise.resolve()
  settings = { ...DEFAULT_SETTINGS }
  account = null
  accessToken = null
  refreshToken = null
  quota = emptyQuota()
  checkin = emptyCheckin()
  login = { ...EMPTY_LOGIN }
  pendingLogin = null
  lastRefreshAttempt = 0
  cachedCli = null
  cachedPluginKey = null

  registerHandlers(orca)
  registerCommands(orca)

  try {
    orca.settings.onDidChange(() => {
      void enqueue(async () => {
        await loadSettings()
        await publish()
      }).catch((error) => log(`settings change failed: ${errorMessage(error)}`))
    })
  } catch (error) {
    log(`settings.onDidChange unavailable: ${errorMessage(error)}`)
  }

  try {
    await loadSettings()
    await loadPersistedState()
    await publish()
    if (accessToken) {
      // Kick off the first refresh in the background so activation stays responsive offline.
      void enqueue(async () => {
        lastRefreshAttempt = Date.now()
        await loadQuotaSafe()
        await maybeAutoCheckin()
        await refreshCheckinStatusIfStale()
        await publish()
      }).catch((error) => log(`initial refresh failed: ${errorMessage(error)}`))
    }
  } catch (error) {
    log(`worker init failed: ${errorMessage(error)}`)
  }

  if (stopped) return
  tickTimer = setInterval(() => {
    void tick().catch((error) => log(`tick failed: ${errorMessage(error)}`))
  }, TICK_MS)
  unrefTimer(tickTimer)
}

export async function deactivate(): Promise<void> {
  stopped = true
  invalidateLogin()
  abortRequests()
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  await queue
}
