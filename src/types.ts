// Shared data shapes between the worker and the panel. Keep this file free of Node-only APIs.

export type CreditGroupKind = 'planBase' | 'planBonus' | 'benefit' | 'addon'

export const GROUP_LABELS: Record<CreditGroupKind, string> = {
  planBase: '套餐基础积分',
  planBonus: '套餐赠送积分',
  benefit: '平台奖励积分',
  addon: '购买积分'
}

export type CreditPackage = {
  name: string
  total: number | null
  left: number
  expireAt: number | null
  resetAt: number | null
}

export type UsageRecord = {
  model: string | null
  time: number | null
  credit: number | null
}

export type CreditGroup = {
  packages?: CreditPackage[]
  kind: CreditGroupKind
  label: string
  left: number
  total: number
  used: number
  time: number | null
  usesExpiry: boolean
  expiring: boolean
}

export type ExpiringPackage = {
  packageCode: string
  name: string
  group: CreditGroupKind
  left: number
  expireAt: number
}

export type AccountRecord = {
  uid: string | null
  nickname: string | null
  email: string | null
  enterpriseId: string | null
  enterpriseName: string | null
  domain: string | null
  tokenType: string | null
  expiresAt: number | null
  updatedAt: number
}

export type AccountView = {
  loggedIn: boolean
  uid: string | null
  nickname: string | null
  email: string | null
  enterpriseId: string | null
  enterpriseName: string | null
  expiresAt: number | null
}

export type QuotaView = {
  unlimited?: boolean
  used?: number | null
  needsLogin?: boolean
  left: number | null
  total: number | null
  groups: CreditGroup[]
  expiring: ExpiringPackage[]
  fetchedAt: number | null
  error: string | null
}

export type LoginState = 'idle' | 'pending' | 'success' | 'error'

export type LoginView = {
  state: LoginState
  message: string | null
  verificationUri: string | null
}

export type CheckinView = {
  todayCredit?: number | null
  todayCheckedIn: boolean | null
  active: boolean | null
  streakDays: number | null
  dailyCredit: number | null
  lastAt: number | null
  lastMessage: string | null
  lastSuccess: boolean | null
  nextRetryAt: number | null
  scheduledMinute: number | null
}

export type PluginSettings = {
  refreshMinutes: number
  autoCheckin: boolean
  checkinHour: number
  lowBalance: number
}

export const DEFAULT_SETTINGS: PluginSettings = {
  refreshMinutes: 10,
  autoCheckin: false,
  checkinHour: 0,
  lowBalance: 100
}

export type StatusView = {
  account: AccountView
  quota: QuotaView
  checkin: CheckinView
  login: LoginView
  settings: PluginSettings
  statusBarText: string
}

export type CheckinKind = 'success' | 'already' | 'inactive' | 'failed' | 'error'

export type CheckinOutcome = {
  ok: boolean
  kind: CheckinKind
  message: string
  credit: number | null
  streakDays: number | null
  isStreakDay: boolean | null
}

export const EMPTY_ACCOUNT_VIEW: AccountView = {
  loggedIn: false,
  uid: null,
  nickname: null,
  email: null,
  enterpriseId: null,
  enterpriseName: null,
  expiresAt: null
}

export const EXPIRY_WINDOW_MS = 7 * 86_400_000

export const EMPTY_QUOTA: QuotaView = {
  left: null,
  total: null,
  groups: [],
  expiring: [],
  fetchedAt: null,
  error: null
}

export const EMPTY_LOGIN: LoginView = {
  state: 'idle',
  message: null,
  verificationUri: null
}

export const EMPTY_CHECKIN_VIEW: CheckinView = {
  todayCheckedIn: null,
  active: null,
  streakDays: null,
  dailyCredit: null,
  lastAt: null,
  lastMessage: null,
  lastSuccess: null,
  nextRetryAt: null,
  scheduledMinute: null
}

export const EMPTY_STATUS_BAR_TEXT = '未登录'
