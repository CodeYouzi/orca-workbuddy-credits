// WorkBuddy HTTP client, ported from cockpit-tools:
// - crates/cockpit-core/src/modules/workbuddy_oauth.rs (OAuth, token refresh, quota, enterprise usage)
// - crates/cockpit-core/src/modules/codebuddy_cn_oauth.rs (check-in status / daily check-in)

import { dateKey } from './format'
import { parseDateTimeToEpoch } from './credits'
import type { UsageRecord } from './types'

export const COPILOT_ORIGIN = 'https://copilot.tencent.com'
export const CHECKIN_ORIGIN = 'https://www.codebuddy.cn'
const PLUGIN_PREFIX = '/v2/plugin'
const CHECKIN_STATUS_PATH = '/v2/billing/meter/checkin-activity-status'
const CHECKIN_LEGACY_STATUS_PATH = '/v2/billing/meter/checkin-status'
const CHECKIN_DAILY_PATH = '/v2/billing/meter/daily-checkin'
const REQUEST_TIMEOUT_MS = 15_000

// WorkBuddy and CodeBuddy share the same gateway: a browser-style User-Agent is required or the
// gateway answers 403 / code 10085.
const HTTP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export class WorkbuddyError extends Error {
  status: number | null
  code: number | null

  constructor(message: string, options: { status?: number | null; code?: number | null } = {}) {
    super(message)
    this.name = 'WorkbuddyError'
    this.status = options.status ?? null
    this.code = options.code ?? null
  }
}

export class AuthError extends WorkbuddyError {
  constructor(message: string, options: { status?: number | null; code?: number | null } = {}) {
    super(message, options)
    this.name = 'AuthError'
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  return String(error)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function stringField(data: Record<string, unknown> | null, keys: string[]): string | null {
  if (!data) return null
  for (const key of keys) {
    const value = nonEmptyString(data[key])
    if (value) return value
  }
  return null
}

function parseNumericValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function jsonBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (value === 0 || value === 1) return value === 1
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (lower === 'true' || lower === '1') return true
    if (lower === 'false' || lower === '0') return false
  }
  return null
}

function jsonInt(value: unknown): number | null {
  const parsed = parseNumericValue(value)
  return parsed == null ? null : Math.trunc(parsed)
}

function codeOf(body: unknown): number | undefined {
  const code = asRecord(body)?.code
  if (typeof code === 'number' && Number.isFinite(code)) return code
  const parsed = parseNumericValue(code)
  return parsed == null ? undefined : parsed
}

function apiMessage(body: unknown): string | null {
  const record = asRecord(body)
  if (!record) return null
  return nonEmptyString(record.message) ?? nonEmptyString(record.msg) ?? nonEmptyString(record.error)
}

function meaningfulMessage(value: string | null): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed || /^(ok|success|successful|succeeded|操作成功|成功)$/i.test(trimmed)) return null
  return trimmed
}

type JsonResponse = { status: number; body: unknown }

class CancelledRequest extends WorkbuddyError {}

const requests = new Set<AbortController>()
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

export function abortRequests(): void {
  for (const request of requests) request.abort(new CancelledRequest('请求已取消'))
}

async function httpJson(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
  timeout = REQUEST_TIMEOUT_MS
): Promise<JsonResponse> {
  const controller = new AbortController()
  requests.add(controller)
  const timer = setTimeout(() => controller.abort(), timeout)
  try {
    const response = await fetch(url, {
      method: init.method,
      headers: { 'User-Agent': HTTP_USER_AGENT, ...(init.headers ?? {}) },
      body: init.body,
      redirect: 'error',
      signal: controller.signal
    })
    const status = response.status
    if (status === 401) throw new AuthError('登录已过期，请重新登录', { status })
    if (!response.ok) throw new WorkbuddyError(`HTTP ${status}`, { status })
    const reader = response.body?.getReader()
    if (!reader) throw new WorkbuddyError('服务返回空响应')
    const decoder = new TextDecoder()
    let size = 0
    let text = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        controller.abort()
        throw new WorkbuddyError('响应超过 2 MB 限制')
      }
      text += decoder.decode(value, { stream: true })
    }
    controller.signal.throwIfAborted()
    const body: unknown = JSON.parse(text + decoder.decode())
    if (!asRecord(body)) throw new WorkbuddyError('服务响应格式异常')
    return { status, body }
  } catch (error) {
    if (error instanceof WorkbuddyError) throw error
    if (controller.signal.reason instanceof CancelledRequest) throw controller.signal.reason
    if (controller.signal.aborted) throw new WorkbuddyError('网络请求超时')
    if (error instanceof SyntaxError) throw new WorkbuddyError('服务返回无效 JSON')
    throw new WorkbuddyError(`网络请求失败：${errorMessage(error)}`)
  } finally {
    clearTimeout(timer)
    requests.delete(controller)
  }
}

function checkApiCode(body: unknown): void {
  const code = codeOf(body)
  if (code === 0 || code === 200 || !('code' in (asRecord(body) ?? {}))) return
  const message = apiMessage(body) ?? `请求失败 (code=${code})`
  if (code === 401) throw new AuthError(message, { code })
  throw new WorkbuddyError(message, { code })
}

// ---------------------------------------------------------------------------
// OAuth login (browser flow)
// ---------------------------------------------------------------------------

export type TokenSet = {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
  domain: string | null
  tokenType: string | null
}

export type LoginProfile = {
  uid: string | null
  nickname: string | null
  email: string | null
  enterpriseId: string | null
  enterpriseName: string | null
}

function noAuthHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'X-No-Authorization': 'true',
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'X-No-Department-Info': 'true'
  }
}

export function tokenExpiryAt(data: Record<string, unknown> | null, now: number = Date.now()): number | null {
  if (!data) return null
  const raw = parseNumericValue(data.expiresAt ?? data.expires_at)
  if (raw != null && raw > 0) return raw < 100_000_000_000 ? raw * 1000 : raw
  const seconds = parseNumericValue(data.expiresIn ?? data.expires_in)
  if (seconds != null && seconds > 0) return now + seconds * 1000
  return null
}

export async function startAuthState(): Promise<{ state: string; authUrl: string | null }> {
  const url = `${COPILOT_ORIGIN}${PLUGIN_PREFIX}/auth/state?platform=workbuddy`
  const { body } = await httpJson(url, { method: 'POST', headers: noAuthHeaders(), body: '{}' })
  checkApiCode(body)
  const data = asRecord(asRecord(body)?.data)
  const state = stringField(data, ['state'])
  if (!state) {
    const detail = apiMessage(body)
    throw new WorkbuddyError(`登录接口响应缺少 state${detail ? `：${detail}` : ''}`)
  }
  return { state, authUrl: stringField(data, ['authUrl', 'auth_url', 'url']) }
}

export function buildVerificationUri(state: string, authUrl: string | null): string {
  const url = new URL(authUrl?.trim() || 'https://www.workbuddy.cn/login')
  const allowed = ['www.workbuddy.cn', 'workbuddy.cn', 'copilot.tencent.com', 'www.codebuddy.cn']
  if (url.protocol !== 'https:' || !allowed.includes(url.hostname) || url.port || url.username || url.password) {
    throw new WorkbuddyError('登录地址不受信任')
  }
  if (url.hostname === 'copilot.tencent.com' && /^\/login\/?$/.test(url.pathname)) {
    url.hostname = 'www.workbuddy.cn'
  }
  if (!url.searchParams.has('state')) url.searchParams.set('state', state)
  if (!authUrl?.trim()) url.searchParams.set('platform', 'workbuddy')
  url.searchParams.set('loginSessionId', crypto.randomUUID())
  return url.toString()
}

/** Polls once. Returns null while the browser has not finished logging in yet. */
export async function pollAuthToken(state: string): Promise<TokenSet | null> {
  const url = `${COPILOT_ORIGIN}${PLUGIN_PREFIX}/auth/token?state=${encodeURIComponent(state)}`
  const { body } = await httpJson(url, { method: 'GET', headers: noAuthHeaders() })
  const code = codeOf(body)
  if (code !== 0 && code !== 200) return null
  const data = asRecord(asRecord(body)?.data)
  const accessToken = stringField(data, ['accessToken', 'access_token'])
  if (!accessToken) return null
  return {
    accessToken,
    refreshToken: stringField(data, ['refreshToken', 'refresh_token']),
    expiresAt: tokenExpiryAt(data),
    domain: stringField(data, ['domain']),
    tokenType: stringField(data, ['tokenType', 'token_type'])
  }
}

function profileFrom(data: Record<string, unknown>): LoginProfile {
  const uid = stringField(data, ['uid']) ?? (Number.isSafeInteger(data.uid) ? String(data.uid) : null)
  if (!uid) throw new AuthError('无法确认 WorkBuddy 账号身份，请重新登录')
  const nickname = stringField(data, ['nickname', 'name'])
  const email = stringField(data, ['email']) ?? nickname ?? uid
  return {
    uid,
    nickname,
    email,
    enterpriseId: stringField(data, ['enterpriseId', 'enterprise_id']) ??
      (Number.isSafeInteger(data.enterpriseId ?? data.enterprise_id) ? String(data.enterpriseId ?? data.enterprise_id) : null),
    enterpriseName: stringField(data, ['enterpriseName', 'enterprise_name'])
  }
}

export async function fetchLoginAccount(state: string, accessToken: string, domain: string | null): Promise<LoginProfile> {
  const url = `${COPILOT_ORIGIN}${PLUGIN_PREFIX}/login/account?state=${encodeURIComponent(state)}`
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    'X-No-User-Id': 'true',
    'X-No-Enterprise-Id': 'true',
    'X-No-Department-Info': 'true'
  }
  if (domain) headers['X-Domain'] = domain
  const { body } = await httpJson(url, { method: 'GET', headers })
  checkApiCode(body)
  return profileFrom(asRecord(asRecord(body)?.data) ?? {})
}

/** Fallback login: paste an access token and read the profile from /v2/plugin/accounts. */
export async function fetchAccountsProfile(accessToken: string): Promise<LoginProfile> {
  const url = `${COPILOT_ORIGIN}${PLUGIN_PREFIX}/accounts`
  const { body } = await httpJson(url, { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } })
  checkApiCode(body)
  const accounts = asRecord(asRecord(body)?.data)?.accounts
  const list = Array.isArray(accounts)
    ? accounts.map(asRecord).filter((item): item is Record<string, unknown> => item != null)
    : []
  const picked = list.find((item) => item.lastLogin === true) ?? list[0]
  if (!picked) throw new AuthError('未获取到 WorkBuddy 账号信息，请检查 Token 是否正确')
  return profileFrom(picked)
}

export async function refreshAuthToken(accessToken: string, refreshToken: string, domain: string | null): Promise<TokenSet> {
  const url = `${COPILOT_ORIGIN}${PLUGIN_PREFIX}/auth/token/refresh`
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'X-Refresh-Token': refreshToken,
    'X-Auth-Refresh-Source': 'plugin',
    'X-Domain': domain || new URL(COPILOT_ORIGIN).host
  }
  const { body } = await httpJson(url, { method: 'POST', headers, body: '{}' })
  const code = codeOf(body)
  if (code !== 0 && code !== 200) {
    throw new WorkbuddyError(`刷新登录状态失败：${apiMessage(body) ?? `code=${code}`}`, { code: code ?? null })
  }
  const data = asRecord(asRecord(body)?.data)
  const nextToken = stringField(data, ['accessToken', 'access_token'])
  if (!nextToken) throw new WorkbuddyError('刷新登录状态响应缺少凭据')
  return {
    accessToken: nextToken,
    refreshToken: stringField(data, ['refreshToken', 'refresh_token']) ?? refreshToken,
    expiresAt: tokenExpiryAt(data),
    domain: stringField(data, ['domain']) ?? domain,
    tokenType: stringField(data, ['tokenType', 'token_type'])
  }
}

// ---------------------------------------------------------------------------
// Credits / quota
// ---------------------------------------------------------------------------

export type AuthContext = {
  accessToken: string
  uid: string | null
  enterpriseId: string | null
  domain: string | null
}

function apiAuthHeaders(ctx: AuthContext, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${ctx.accessToken}`,
    ...extra
  }
  if (ctx.uid) headers['X-User-Id'] = ctx.uid
  if (ctx.enterpriseId) {
    headers['X-Enterprise-Id'] = ctx.enterpriseId
    headers['X-Tenant-Id'] = ctx.enterpriseId
  }
  if (ctx.domain) headers['X-Domain'] = ctx.domain
  return headers
}

const PAGE_SIZE = 100
const MAX_PAGES = 10

function resourcePage(body: unknown) {
  const root = asRecord(body)
  const outer = asRecord(root?.data)
  for (const data of [asRecord(outer?.data), outer, root]) {
    if (!data) continue
    const response = asRecord(data.Response ?? data.response)
    if (response?.Error) throw new WorkbuddyError('积分接口返回业务错误')
    const payload = asRecord(response?.Data ?? response?.data)
    const list = payload?.Accounts ?? payload?.accounts ?? data.resources
    const summary = asRecord(data.resourceSummary)
    if (list == null && (!Array.isArray(summary?.Packages) || !summary.Packages.length)) continue
    if (list != null && !Array.isArray(list)) throw new WorkbuddyError('积分明细格式异常')
    const count = payload?.TotalCount ?? payload?.totalCount ?? data.TotalCount ?? data.totalCount
    const total = parseNumericValue(count)
    if (count != null && (total == null || !Number.isSafeInteger(total) || total < 0)) {
      throw new WorkbuddyError('积分分页总数无效')
    }
    return { rows: (list ?? []) as unknown[], total, summary }
  }
  throw new WorkbuddyError('缺少积分明细或汇总')
}

export async function fetchUserResource(ctx: AuthContext): Promise<unknown> {
  const url = `${COPILOT_ORIGIN}/v2/billing/meter/get-user-resource`
  const deadline = Date.now() + 30_000
  const resources: unknown[] = []
  let resourceSummary: Record<string, unknown> | null = null
  let expected: number | null = null
  const ids = new Set<string>()
  for (let page = 1; page <= MAX_PAGES; page++) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new WorkbuddyError('积分分页查询超时')
    const body = JSON.stringify({
      PageNumber: page, PageSize: PAGE_SIZE, ProductCode: 'p_tcaca', Status: [0, 3], OnlyValidPeriod: true
    })
    const result = await httpJson(url, { method: 'POST', headers: apiAuthHeaders(ctx), body },
      Math.min(remaining, REQUEST_TIMEOUT_MS))
    checkApiCode(result.body)
    const { rows, total, summary } = resourcePage(result.body)
    if (page === 1) resourceSummary = summary
    if (total != null && expected != null && total !== expected) throw new WorkbuddyError('积分数量已变化，请重试')
    expected ??= total
    if (rows.length > PAGE_SIZE || (expected != null && expected > PAGE_SIZE * MAX_PAGES)) break
    const before = ids.size
    let anonymous = false
    for (const row of rows) {
      const entry = asRecord(row)
      if (!entry) throw new WorkbuddyError('积分记录格式异常')
      const id = entry.ResourceId ?? entry.resourceId
      if (id == null || id === '') anonymous = true
      else ids.add(String(id))
    }
    if (page > 1 && rows.length && !anonymous && before === ids.size) break
    resources.push(...rows)
    if (expected == null ? rows.length < PAGE_SIZE : resources.length === expected) {
      return { code: 0, data: { resources, resourceSummary } }
    }
    if (!rows.length || (expected != null && resources.length > expected)) break
  }
  throw new WorkbuddyError('积分明细不完整，请稍后刷新')
}

/** Keep the raw usage so enterprise normalization has a single owner in credits.ts. */
export async function fetchEnterpriseUsage(ctx: AuthContext): Promise<unknown> {
  if (!ctx.enterpriseId) throw new WorkbuddyError('企业账号缺少 enterpriseId')
  const url = `${COPILOT_ORIGIN}/v2/billing/meter/get-enterprise-user-usage`
  const result = await httpJson(url, { method: 'POST', headers: apiAuthHeaders(ctx), body: '{}' })
  checkApiCode(result.body)
  const root = asRecord(result.body)
  const outer = asRecord(root?.data)
  const data = asRecord(outer?.data) ?? outer ?? root
  if (!data || parseNumericValue(data.limit_num ?? data.limitNum) == null) {
    throw new WorkbuddyError('企业用量响应缺少限额')
  }
  return { data }
}

// On-demand reads use Cockpit's desktop billing routes, independent from the balance snapshot.
async function readBilling(ctx: AuthContext, route: string, request: Record<string, unknown>) {
  const { body } = await httpJson(`${COPILOT_ORIGIN}/billing/meter/${route}`, {
    method: 'POST',
    headers: apiAuthHeaders(ctx, { 'X-Client-Platform': 'workbuddy', 'Accept-Language': 'zh' }),
    body: JSON.stringify(request)
  })
  // Never propagate server messages, request text or full usage rows to the panel or logs.
  const code = codeOf(body)
  if (code === 401) throw new AuthError('需要重新登录')
  if (code != null && code !== 0 && code !== 200) throw new WorkbuddyError(`明细查询失败（${code}）`)
  const data = asRecord(asRecord(body)?.data)
  if (!data) throw new WorkbuddyError('未收到明细数据')
  return data
}

export async function fetchRecentUsage(ctx: AuthContext, now = new Date()): Promise<UsageRecord[]> {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29)
  const data = await readBilling(ctx, 'get-user-request-usage', {
    startTime: dateKey(start) + ' 00:00:00',
    endTime: dateKey(now) + ' 23:59:59',
    pageNum: 1, pageSize: 5
  })
  if (!Array.isArray(data.data)) throw new WorkbuddyError('消耗明细格式异常')
  return data.data.slice(0, 5).map(value => {
    const row = asRecord(value)
    if (!row) throw new WorkbuddyError('消耗明细格式异常')
    const time = parseDateTimeToEpoch(row.requestTime ?? row.request_time)
    return {
      time: time != null && time > 0 && time <= 8.64e15 ? time : null,
      credit: parseNumericValue(row.credit),
      model: nonEmptyString(row.model)?.slice(0, 100) ?? null
    }
  }).sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
}

// ---------------------------------------------------------------------------
// Daily check-in
// ---------------------------------------------------------------------------

export type CheckinStatus = {
  todayCredit?: number
  todayCheckedIn: boolean
  active: boolean
  streakDays: number | null
  dailyCredit: number | null
  isStreakDay: boolean | null
  endTime: string | null
}

export type CheckinResult = {
  success: boolean
  message: string | null
  credit: number | null
  streakDays: number | null
  isStreakDay: boolean | null
  alreadyChecked: boolean
}

function checkinHeaders(ctx: AuthContext): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${ctx.accessToken}`
  }
  if (ctx.uid) headers['X-User-Id'] = ctx.uid
  if (ctx.enterpriseId) {
    headers['X-Enterprise-Id'] = ctx.enterpriseId
    headers['X-Tenant-Id'] = ctx.enterpriseId
  }
  if (ctx.domain) headers['X-Domain'] = ctx.domain
  return headers
}

export function parseCheckinStatus(data: Record<string, unknown>): CheckinStatus {
  const todayCheckedIn = jsonBool(data.today_checked_in ?? data.todayCheckedIn)
  const active = jsonBool(data.active ?? data.Active ?? true)
  if (todayCheckedIn == null || active == null) throw new WorkbuddyError('无法确认今日签到状态')
  const todayCredit = jsonInt(data.today_credit ?? data.todayCredit)
  return {
    ...(todayCredit == null ? {} : { todayCredit }),
    todayCheckedIn,
    active,
    streakDays: jsonInt(data.streak_days ?? data.streakDays),
    dailyCredit: jsonInt(data.daily_credit ?? data.dailyCredit),
    isStreakDay: jsonBool(data.is_streak_day ?? data.isStreakDay),
    endTime: stringField(data, ['end_time', 'endTime'])
  }
}

async function fetchCheckinStatusFrom(path: string, ctx: AuthContext): Promise<CheckinStatus> {
  const { body } = await httpJson(`${CHECKIN_ORIGIN}${path}`, {
    method: 'POST',
    headers: checkinHeaders(ctx),
    body: '{}'
  })
  // Only code === 0 counts as success for the WorkBuddy check-in endpoints.
  const code = codeOf(body)
  if (code !== 0) {
    const message = apiMessage(body) ?? 'unknown error'
    if (code === 401) throw new AuthError(message, { code })
    throw new WorkbuddyError(`请求 ${path} 失败 (code=${code}): ${message}`, { code: code ?? null })
  }
  const data = asRecord(asRecord(body)?.data)
  if (!data) throw new WorkbuddyError(`${path} 响应缺少 data`)
  return parseCheckinStatus(data)
}

export async function getCheckinStatus(ctx: AuthContext): Promise<CheckinStatus> {
  // The official WorkBuddy client uses checkin-activity-status (Buddy 加油站); fall back to the
  // legacy checkin-status endpoint when the first one fails.
  try {
    return await fetchCheckinStatusFrom(CHECKIN_STATUS_PATH, ctx)
  } catch (activityError) {
    if (activityError instanceof CancelledRequest || activityError instanceof AuthError || (activityError instanceof WorkbuddyError &&
      [403, 429].includes(activityError.status ?? activityError.code ?? 0))) throw activityError
    try {
      return await fetchCheckinStatusFrom(CHECKIN_LEGACY_STATUS_PATH, ctx)
    } catch (legacyError) {
      if (legacyError instanceof AuthError) throw legacyError
      throw new WorkbuddyError(
        `查询签到状态失败：activity=(${errorMessage(activityError)}) legacy=(${errorMessage(legacyError)})`
      )
    }
  }
}

export async function performCheckin(ctx: AuthContext): Promise<CheckinResult> {
  const { body } = await httpJson(`${CHECKIN_ORIGIN}${CHECKIN_DAILY_PATH}`, {
    method: 'POST',
    headers: checkinHeaders(ctx),
    body: '{}'
  })
  const code = codeOf(body)
  const message = apiMessage(body)
  if (code !== 0) {
    if (code === 401) throw new AuthError(message ?? '登录已过期', { code })
    // Business errors (e.g. code 10001 already checked in today) are not exceptions.
    return {
      success: false,
      message: message ?? `code=${code}`,
      credit: null,
      streakDays: null,
      isStreakDay: null,
      alreadyChecked: code === 10001 || /已签到|already/i.test(message ?? '')
    }
  }
  const data = asRecord(asRecord(body)?.data)
  if (!data) throw new WorkbuddyError('签到响应缺少结果')
  const success = 'success' in data ? jsonBool(data.success) === true
    : jsonInt(data.credit ?? data.today_credit ?? data.todayCredit) != null ||
      jsonInt(data.streak_days ?? data.streakDays) != null
  const detailMessage = meaningfulMessage(stringField(data, ['message']))
  return {
    success,
    message: detailMessage ?? meaningfulMessage(message),
    credit: jsonInt(data.credit ?? data.today_credit ?? data.todayCredit),
    streakDays: jsonInt(data.streak_days ?? data.streakDays),
    isStreakDay: jsonBool(data.is_streak_day ?? data.isStreakDay),
    alreadyChecked: !success && /已签到|already/i.test(detailMessage ?? '')
  }
}
