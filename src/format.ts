export function dateKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(v => String(v).padStart(2, '0')).join('-')
}

export function formatBillingTime(ms: number): string {
  const date = new Date(ms)
  const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(v => String(v).padStart(2, '0')).join(':')
  return dateKey(date).replaceAll('-', '/') + ' ' + clock
}

const amount = new Intl.NumberFormat('zh-CN', { useGrouping: false, maximumFractionDigits: 2 })

export function formatUsed(used: number, total: number): string {
  return `已使用 ${amount.format(used)}/${amount.format(total)}`
}

export function formatNumber(value: number | null): string {
  if (value == null) return '—'
  return new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 }).format(value)
}

export function formatDateTime(ms: number | null): string {
  if (ms == null) return '时间未知'
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  })
}

export function percentOf(value: number, total: number): number {
  if (total <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((value / total) * 100)))
}
