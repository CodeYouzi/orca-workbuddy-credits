// WorkBuddy credit parsing, ported from cockpit-tools:
// - src/utils/workbuddyCredits.ts (getWorkbuddyCredits)
// - src/utils/codebuddy-suite/parser.ts (extractResourceAccounts, parseCycleRemain, parseCycleTotal)
// - src/types/codebuddyPackages.json (package codes)
import { EXPIRY_WINDOW_MS, GROUP_LABELS } from './types'
import type { CreditGroup, CreditGroupKind, ExpiringPackage } from './types'

export const PACKAGE_CODE = {
  proMon: 'TCACA_code_002_AkiJS3ZHF5',
  proYear: 'TCACA_code_003_FAnt7lcmRT',
  proMonPlus: 'TCACA_code_005_maRGyrHhw1',
  youth: 'TCACA_code_023_4xbGhMrE6q',
  advanced: 'TCACA_code_026_BaESVICNoi',
  flagship: 'TCACA_code_027_0FCGVA6vSa',
  free: 'TCACA_code_001_PqouKr6QWV',
  gift: 'TCACA_code_006_DbXS0lrypC',
  activity: 'TCACA_code_007_nzdH5h4Nl0',
  freeMon: 'TCACA_code_008_cfWoLwvjU4',
  extra: 'TCACA_code_009_0XmEQc2xOf',
  bonus28: 'TCACA_code_028_NtpWi0jzXs',
  bonus29: 'TCACA_code_029_6wCGEWquYy',
  bonus30: 'TCACA_code_030_BjSt89qTvr',
  freeMonIntl: 'TCACA_code_035_ArVxJcGDsm',
  extraIntl: 'TCACA_code_036_lupO5WgNdG',
  bonusIntl: 'TCACA_code_037_WxOD3MpI2o',
  extra38: 'TCACA_code_038_OhvqZtiPKr',
  proTrialMon: 'TCACA_code_039_KRcQj7wUat',
  proTrialYear: 'TCACA_code_040_mi9rCYg46x',
  enterprise: 'TCACA_code_enterprise',
  buddyOneVip: 'TCACA_code_043_6oIkxT7Z0S'
} as const

export const WORKBUDDY_CREDIT_GROUPS: Record<CreditGroupKind, readonly string[]> = {
  planBase: [
    PACKAGE_CODE.proMon,
    PACKAGE_CODE.proMonPlus,
    PACKAGE_CODE.proYear,
    PACKAGE_CODE.youth,
    PACKAGE_CODE.advanced,
    PACKAGE_CODE.flagship,
    PACKAGE_CODE.buddyOneVip,
    PACKAGE_CODE.freeMon,
    PACKAGE_CODE.freeMonIntl,
    PACKAGE_CODE.proTrialMon,
    PACKAGE_CODE.proTrialYear,
    PACKAGE_CODE.enterprise
  ],
  planBonus: [PACKAGE_CODE.bonus28, PACKAGE_CODE.bonusIntl],
  benefit: [PACKAGE_CODE.activity, PACKAGE_CODE.bonus29, PACKAGE_CODE.bonus30],
  addon: [PACKAGE_CODE.extra, PACKAGE_CODE.extra38, PACKAGE_CODE.extraIntl]
}

const GROUP_ORDER: readonly CreditGroupKind[] = ['planBase', 'planBonus', 'benefit', 'addon']
const BASE_PRIORITY: Record<string, number> = {
  [PACKAGE_CODE.enterprise]: 6,
  [PACKAGE_CODE.buddyOneVip]: 5,
  [PACKAGE_CODE.flagship]: 4,
  [PACKAGE_CODE.advanced]: 3,
  [PACKAGE_CODE.proMon]: 2,
  [PACKAGE_CODE.proMonPlus]: 2,
  [PACKAGE_CODE.proYear]: 2,
  [PACKAGE_CODE.youth]: 1
}
const RESOURCE_STATUS_VALID = 0
const RESOURCE_STATUS_USED_UP = 3

export type CreditsSummary = {
  unlimited?: boolean
  used?: number | null
  left: number | null
  total: number | null
  groups: CreditGroup[]
  expiring: ExpiringPackage[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

export function parseNumeric(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function parseDateTimeToEpoch(value: unknown): number | null {
  const numeric = parseNumeric(value)
  if (numeric != null) {
    const absolute = Math.abs(numeric)
    return Math.trunc(absolute > 0 && absolute < 1_000_000_000_000 ? numeric * 1000 : numeric)
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  const isoText = text.includes('T') ? text : text.replace(' ', 'T')
  const parsed = Date.parse(isoText)
  return Number.isFinite(parsed) ? parsed : null
}

// WorkBuddy 5.9 requests a single day; capacity type 4 uses that day's slice.
function currentResourceSlice(resource: Record<string, unknown>): Record<string, unknown> | null {
  if (parseNumeric(resource.CapacityType) !== 4 || !Array.isArray(resource.SlicePeriodUsageDetails)) return null
  if (resource.SlicePeriodUsageDetails.length > 1) throw new Error('每日额度包含多个日期，无法确定今日余额')
  return asRecord(resource.SlicePeriodUsageDetails[0])
}

export function parseCycleTotal(resource: Record<string, unknown>): number {
  const slice = currentResourceSlice(resource)
  if (slice) return Math.max(0, parseNumeric(slice.SlicePeriodCapacitySizePrecise) ?? 0)
  return (
    parseNumeric(resource.CycleCapacitySizePrecise) ??
    parseNumeric(resource.CycleCapacitySize) ??
    parseNumeric(resource.CapacitySizePrecise) ??
    parseNumeric(resource.CapacitySize) ??
    0
  )
}

function readRemaining(resource: Record<string, unknown>): number | null {
  const slice = currentResourceSlice(resource)
  if (slice) return parseNumeric(slice.SlicePeriodCapacityRemainPrecise)
  return (
    parseNumeric(resource.CycleCapacityRemainPrecise) ??
    parseNumeric(resource.CycleCapacityRemain) ??
    parseNumeric(resource.CapacityRemainPrecise) ??
    parseNumeric(resource.CapacityRemain)
  )
}

export function parseCycleRemain(resource: Record<string, unknown>): number {
  const remaining = readRemaining(resource)
  if (remaining == null) throw new Error('积分明细缺少余额')
  return Math.max(0, remaining)
}

export function isActiveResource(resource: Record<string, unknown>): boolean {
  if (resource.Unlimited === true || resource.unlimited === true) return true
  const status = parseNumeric(resource.Status ?? resource.status)
  return status === RESOURCE_STATUS_VALID || status === RESOURCE_STATUS_USED_UP
}

function normalizeCreditsResource(value: unknown): Record<string, unknown> | null {
  const resource = asRecord(value)
  if (!resource) return null
  // Paginated WorkBuddy resources already use the official Accounts schema.
  if (typeof resource.PackageCode === 'string') return resource
  const packageCode = resource.commodity_code ?? resource.commodityCode ?? resource.package_code ?? resource.packageCode
  const packageName = resource.name ?? resource.package_name ?? resource.packageName
  const total = parseNumeric(resource.total) ?? parseNumeric(resource.limit_num) ?? parseNumeric(resource.limitNum) ?? 0
  const remain = parseNumeric(resource.remaining) ?? parseNumeric(resource.remain)
  const expireAt = resource.expire_at ?? resource.expireAt
  return {
    ResourceId: resource.ResourceId ?? resource.resourceId,
    Status: resource.Status ?? resource.status ?? RESOURCE_STATUS_VALID,
    PackageCode: typeof packageCode === 'string' ? packageCode : '',
    PackageName: typeof packageName === 'string' ? packageName : '',
    CycleCapacitySizePrecise: String(total),
    CycleCapacityRemainPrecise: remain,
    ...(typeof expireAt === 'number' ? { DeductionEndTime: expireAt } : {}),
    ...(typeof expireAt === 'string' ? { ExpiredTime: expireAt } : {})
  }
}

function normalizeEnterpriseResource(value: unknown): Record<string, unknown> | null {
  const outer = asRecord(value)
  const data = asRecord(outer?.data) ?? outer
  if (!data) return null
  const limit = parseNumeric(data.limit_num ?? data.limitNum)
  if (limit == null) return null
  const used = parseNumeric(data.used_num ?? data.usedNum ?? data.credit)
  const unlimited = limit === -1
  if (!unlimited && (limit < 0 || used == null || used < 0)) throw new Error('企业用量缺失或无效')
  const remain = unlimited ? null : Math.max(0, limit - (used ?? 0))
  return {
    Status: RESOURCE_STATUS_VALID,
    PackageCode: PACKAGE_CODE.enterprise,
    PackageName: typeof data.name === 'string' && data.name.trim() ? data.name : '企业版',
    CycleCapacitySizePrecise: String(limit),
    CycleCapacityRemainPrecise: String(remain),
    CycleCapacityUsedPrecise: used,
    CycleStartTime: data.cycle_start_time ?? data.cycleStartTime ?? null,
    CycleEndTime: data.cycle_end_time ?? data.cycleEndTime ?? null,
    CycleResetTime: data.cycle_reset_time ?? data.cycleResetTime ?? null,
    Unlimited: unlimited
  }
}

/** Pull the resource accounts out of whatever shape the billing endpoint returned. */
export function extractResourceAccounts(userResource: unknown): Array<Record<string, unknown>> {
  const root = asRecord(userResource)
  const candidates: Record<string, unknown>[] = []
  const addCandidate = (value: unknown) => {
    const record = asRecord(value)
    if (record && !candidates.includes(record)) candidates.push(record)
  }
  addCandidate(root)
  addCandidate(root?.data)
  addCandidate(asRecord(root?.data)?.data)

  let legacyList: unknown[] = []
  let creditsList: Record<string, unknown>[] = []
  let enterpriseResource: Record<string, unknown> | null = null
  for (const candidate of candidates) {
    const response = asRecord(candidate.Response ?? candidate.response)
    const payload = asRecord(response?.Data ?? response?.data)
    const accounts = payload?.Accounts ?? payload?.accounts
    if (legacyList.length === 0 && Array.isArray(accounts)) legacyList = accounts
    if (creditsList.length === 0 && Array.isArray(candidate.resources)) {
      creditsList = candidate.resources
        .map(normalizeCreditsResource)
        .filter((item): item is Record<string, unknown> => item != null)
    }
    if (!enterpriseResource) enterpriseResource = normalizeEnterpriseResource(candidate)
  }
  const list = legacyList.length > 0 ? legacyList : creditsList.length > 0 ? creditsList : enterpriseResource ? [enterpriseResource] : []
  const ids = new Set<string>()
  return list.filter((item): item is Record<string, unknown> => {
    const row = asRecord(item)
    if (!row) throw new Error('积分记录无效')
    const id = row.ResourceId ?? row.resourceId
    if (id == null || id === '') return true
    if (ids.has(String(id))) return false
    ids.add(String(id))
    return true
  })
}

function billingTime(value: unknown): number | null {
  const time = parseDateTimeToEpoch(value)
  return time !== null && time > 0 && time <= 8.64e15 ? time : null
}

function resourceExpiry(raw: Record<string, unknown>): number | null {
  return billingTime(raw.DeductionEndTime) ?? billingTime(raw.ExpiredTime) ?? billingTime(raw.CycleEndTime)
}

/** Official grant reason (e.g. 拉新权益包) comes first, then the package name. */
function resourceGrantName(raw: Record<string, unknown>): string {
  const attributes = Array.isArray(raw.AccountAttributes) ? raw.AccountAttributes : []
  const reason = asRecord(attributes.find((attribute) => asRecord(attribute)?.Key === 'grantReason'))?.Value
  const trimmed = typeof reason === 'string' ? reason.trim() : ''
  if (trimmed) return trimmed
  return typeof raw.PackageName === 'string' ? raw.PackageName.trim() : ''
}

function summaryRemainingCredits(packages: unknown): number | null {
  if (!Array.isArray(packages) || packages.length === 0) return null
  let total = 0
  for (const item of packages) {
    const remaining = parseNumeric(asRecord(item)?.CycleRemainCapacity)
    if (remaining == null) return null
    total += Math.max(0, remaining)
  }
  return total
}

function summaryTotalCredits(packages: unknown): number | null {
  if (!Array.isArray(packages) || packages.length === 0) return null
  let total = 0
  for (const item of packages) {
    const capacity = parseNumeric(asRecord(item)?.CycleTotalCapacity)
    if (capacity == null) return null
    total += Math.max(0, capacity)
  }
  return total
}

/**
 * Compute remaining credits and the four display groups from a get-user-resource (or
 * get-enterprise-user-usage wrapped) response body.
 */
export function computeCredits(userResource: unknown, now: number = Date.now()): CreditsSummary {
  const root = asRecord(userResource)
  const summary = asRecord(asRecord(root?.data)?.resourceSummary)
  const accounts = extractResourceAccounts(userResource)
  const unlimited = accounts.find((item) => item.Unlimited === true || item.unlimited === true)
  if (unlimited) {
    return { unlimited: true, left: null, total: null, groups: [], expiring: [],
      used: parseNumeric(unlimited.CycleCapacityUsedPrecise ?? unlimited.CycleCapacityUsed) }
  }
  const summaryLeft = summaryRemainingCredits(summary?.Packages)
  if (summary?.Packages != null && !Array.isArray(summary.Packages)) throw new Error('积分汇总格式异常')
  const active = accounts.filter(isActiveResource)
  const resources = active
    .map((raw) => {
      const cycleEnd = billingTime(raw.CycleEndTime)
      return {
        packageCode: typeof raw.PackageCode === 'string' ? raw.PackageCode : '',
        total: Math.max(0, parseCycleTotal(raw)),
        left: Math.max(0, parseCycleRemain(raw)),
        expireAt: resourceExpiry(raw),
        explicitEnd: billingTime(raw.DeductionEndTime) ?? billingTime(raw.ExpiredTime),
        refreshAt: cycleEnd ?? billingTime(raw.CycleResetTime),
        name: resourceGrantName(raw)
      }
    })

  const knownCodes = new Set(Object.values(WORKBUDDY_CREDIT_GROUPS).flat())
  if (summaryLeft == null && (accounts.some(item => parseNumeric(item.Status ?? item.status) == null) ||
      resources.some(item => !knownCodes.has(item.packageCode) && (item.left > 0 || !item.packageCode)))) {
    throw new Error('积分包无法完整识别，暂不计算余额')
  }
  const expiring: ExpiringPackage[] = []
  const groups = GROUP_ORDER.flatMap((kind): CreditGroup[] => {
    const codes = WORKBUDDY_CREDIT_GROUPS[kind]
    const members = resources.filter(
      (item) => codes.includes(item.packageCode) && (kind === 'planBase' || item.expireAt == null || item.expireAt > now)
    )
    if (members.length === 0) return []
    if (kind === 'planBase') {
      members.sort(
        (a, b) =>
          (BASE_PRIORITY[b.packageCode] ?? 0) - (BASE_PRIORITY[a.packageCode] ?? 0) ||
          Number(b.total === 0 || b.left > 0) - Number(a.total === 0 || a.left > 0) ||
          b.total - a.total
      )
      members.length = 1
    }
    const usesExpiry = kind === 'benefit' || kind === 'addon'
    if (usesExpiry) {
      for (const item of members) {
        if (item.left > 0 && item.expireAt != null && item.expireAt > now) {
          expiring.push({
            packageCode: item.packageCode,
            name: item.name || GROUP_LABELS[kind],
            group: kind,
            left: item.left,
            expireAt: item.expireAt
          })
        }
      }
    }
    const total = members.reduce((sum, item) => sum + item.total, 0)
    const left = members.reduce((sum, item) => sum + item.left, 0)
    const dates = members
      .filter((item) => !usesExpiry || item.left > 0)
      .map((item) => (usesExpiry ? item.expireAt : item.refreshAt))
      .filter((date): date is number => date != null)
    return [
      {
        kind,
        packages: members.map(item => ({
          name: item.name.slice(0, 100) || GROUP_LABELS[kind],
          total: item.total >= item.left && item.total > 0 ? item.total : null,
          left: item.left,
          expireAt: usesExpiry ? item.expireAt : item.explicitEnd,
          resetAt: usesExpiry ? null : item.refreshAt
        })).sort((a, b) => Number(b.left > 0) - Number(a.left > 0) ||
          (a.expireAt ?? Infinity) - (b.expireAt ?? Infinity)),
        label: GROUP_LABELS[kind],
        total,
        left,
        used: members.reduce((sum, item) => sum + Math.max(0, item.total - item.left), 0),
        time: dates.length > 0 ? Math.min(...dates) : null,
        usesExpiry,
        expiring:
          usesExpiry &&
          members.some(
            (item) => item.left > 0 && item.expireAt != null && item.expireAt > now && item.expireAt - now <= EXPIRY_WINDOW_MS
          )
      }
    ]
  })
  expiring.sort((a, b) => a.expireAt - b.expireAt || b.left - a.left)

  // Never use detail totals as the denominator for a summary balance.
  if (summaryLeft != null) {
    const capacity = summaryTotalCredits(summary?.Packages)
    const total = capacity != null && capacity >= summaryLeft ? capacity : null
    return { left: summaryLeft, total, groups, expiring }
  }
  if (!groups.length && Array.isArray(summary?.Packages) && summary.Packages.length) {
    throw new Error('积分汇总不完整')
  }
  const left = groups.reduce((sum, group) => sum + group.left, 0)
  const total = resources.some(item => item.left > item.total)
    ? null : groups.reduce((sum, group) => sum + group.total, 0)
  return { left, total, groups, expiring }
}

export function formatCredits(value: number): string {
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value)
}
