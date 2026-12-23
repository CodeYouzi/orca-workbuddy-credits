import {
  atom, Box, Button, Callout, IconButton, plugin, read,
  Row, Separator, set, Skeleton, Stack, Text, Toolbar
} from 'orca'
import { EXPIRY_WINDOW_MS } from './types'
import type { CreditGroup, StatusView, UsageRecord } from './types'
import { formatBillingTime, formatDateTime, formatNumber, formatUsed, percentOf } from './format'

type UsageState = { data: UsageRecord[] | null; loading: boolean; error: string | null; at: number }
const emptyUsage: UsageState = { data: null, loading: false, error: null, at: 0 }
const usage = atom<UsageState>(emptyUsage)
const section = atom('overview')
const groupKey = atom('')
const page = atom(0)
let session = 0

export function resetDetails() {
  session++
  set(usage, emptyUsage)
  set(section, 'overview')
  set(groupKey, '')
  set(page, 0)
}

async function loadUsage(force = false) {
  const previous = read(usage)
  if (previous.loading || (!force && previous.data && Date.now() - previous.at < 60_000)) return
  const owner = session
  set(usage, { ...previous, error: null, loading: true })
  try {
    const data = await plugin.request('usage.recent')
    if (owner === session) set(usage, { data, loading: false, error: null, at: Date.now() })
  } catch (error) {
    if (owner === session) set(usage, {
      ...previous, loading: false, error: error instanceof Error ? error.message : '加载失败，请重试'
    })
  }
}

function Pager({ count, index }: { count: number; index: number }) {
  if (count <= 5) return null
  return (
    <Row justify="between" align="center">
      <Button size="xs" variant="ghost" disabled={!index} onPress={() => set(page, index - 1)}>上一页</Button>
      <Text size="xs" muted>{index + 1} / {Math.ceil(count / 5)}</Text>
      <Button size="xs" variant="ghost" disabled={(index + 1) * 5 >= count} onPress={() => set(page, index + 1)}>下一页</Button>
    </Row>
  )
}

function GroupDetails({ group }: { group: CreditGroup }) {
  const packages = group.packages ?? []
  const index = Math.min(read(page), Math.max(0, Math.ceil(packages.length / 5) - 1))
  return (
    <Box background="muted" radius="md" padding="sm" gap="sm">
      {packages.slice(index * 5, index * 5 + 5).map((pack, i) => (
        <Stack gap="xs">
          {i ? <Separator /> : null}
          <Row justify="between" align="center" gap="xs">
            <Box grow minWidth={0}><Text size="sm" weight="medium" truncate>{pack.name}</Text></Box>
            <Box shrink={false}>
              <Text size="xs" weight="medium" muted={pack.left === 0}>
                {pack.left === 0 ? '已用完' : '剩余 ' + formatNumber(pack.left)}
              </Text>
            </Box>
          </Row>
          <Row justify="between" gap="xs" wrap>
            {pack.expireAt ? (
              <Text size="xs" muted={pack.expireAt - Date.now() > EXPIRY_WINDOW_MS || pack.left === 0}
                tone={pack.expireAt - Date.now() <= EXPIRY_WINDOW_MS && pack.left > 0 ? 'warning' : 'neutral'}>
                {formatDateTime(pack.expireAt)} 到期
              </Text>
            ) : null}
            {pack.total != null ? <Text size="xs" muted>总额 {formatNumber(pack.total)}</Text> : null}
          </Row>
          {pack.resetAt ? <Text size="xs" muted>{formatDateTime(pack.resetAt)} 刷新</Text> : null}
        </Stack>
      ))}
      <Pager count={packages.length} index={index} />
    </Box>
  )
}

// Orca's Progress always uses the accent color. Its success surface is translucent,
// so composite the same theme tint to keep a thin meter visible in either theme.
function MeterFill({ percent }: { percent: number }) {
  let tint = <Box height={6} background="success" radius="full" />
  for (let i = 0; i < 7; i++) {
    tint = <Box height={6} background="success" radius="full" gap="none">{tint}</Box>
  }
  return <Box width={`${percent}%`} height={6}>{tint}</Box>
}

// The fill represents consumption. The label reports the complementary balance.
export function UsageMeter({ left, total, used }: { left: number; total: number; used: number }) {
  if (total <= 0 || left > total || used < 0 || used > total) {
    return <Text size="xs" muted>剩余 {formatNumber(left)} 积分</Text>
  }
  const remaining = percentOf(left, total)
  const fill = percentOf(used, total)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text size="xs" muted>{formatUsed(used, total)}</Text>
        <Text size="xs" weight="semibold">{`剩余${remaining}%`}</Text>
      </Row>
      <Box background="muted" radius="full" height={6} gap="none">
        {fill > 0 ? <MeterFill percent={fill} /> : null}
      </Box>
    </Stack>
  )
}

function CreditRow({ group }: { group: CreditGroup }) {
  const open = read(groupKey) === group.kind
  const count = group.packages?.length ?? 0
  const canExpand = count > 0 && (group.kind !== 'planBase' || count > 1)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs" wrap>
        <Text weight="semibold" size="sm">{group.label}</Text>
        {canExpand ? (
          <Button variant="ghost" size="xs" tooltip={group.label + '明细'} onPress={() => {
            set(page, 0)
            set(groupKey, open ? '' : group.kind)
          }}>
            {open ? '收起明细 ‹' : '查看明细 ›'}
          </Button>
        ) : null}
      </Row>
      {group.time != null ? (
        <Text size="xs" muted={!group.expiring} tone={group.expiring ? 'warning' : 'neutral'}>
          {(group.usesExpiry ? '最近到期时间 ' : '下次刷新时间 ') + formatBillingTime(group.time)}
        </Text>
      ) : null}
      <UsageMeter left={group.left} used={group.used} total={group.total} />
      {open && canExpand ? <GroupDetails group={group} /> : null}
    </Stack>
  )
}

function QueryState() {
  const state = read(usage)
  if (state.loading && !state.data) return <Skeleton label="正在查询明细" lines={3} />
  if (!state.error) return null
  return (
    <Callout tone="warning" title={state.data ? '更新失败，保留上次结果' : '暂时无法加载'}>
      <Stack gap="xs">
        <Text size="xs">{state.error}</Text>
        <Button variant="outline" size="xs" onPress={() => loadUsage(true)}>重试</Button>
      </Stack>
    </Callout>
  )
}

function Overview({ view }: { view: StatusView }) {
  const { quota } = view
  const partial = quota.left != null && quota.groups.length > 0 &&
    Math.abs(quota.groups.reduce((sum, group) => sum + group.left, 0) - quota.left) > 0.005
  const now = Date.now()
  const soon = quota.expiring.filter(item => item.expireAt > now && item.expireAt <= now + EXPIRY_WINDOW_MS)
  return (
    <Box gap="lg" paddingY="sm">
      {!quota.groups.length ? (
        <Text muted size="sm">{quota.unlimited ? '企业账号不限额' : '暂无分组明细'}</Text>
      ) : quota.groups.map(group => <CreditRow group={group} />)}
      {partial ? <Text muted size="xs">分组明细与汇总有差异，余额以汇总为准。</Text> : null}
      {soon.length > 0 ? (
        <Callout tone="warning" title="7 天内到期">
          <Stack gap="xs">
            <Text size="sm">{soon.length} 个包 · 共 {formatNumber(soon.reduce((sum, item) => sum + item.left, 0))} 积分</Text>
            <Text size="xs">最早 {formatDateTime(soon[0].expireAt)} 到期 · {soon[0].name}</Text>
          </Stack>
        </Callout>
      ) : null}
    </Box>
  )
}

function UsageList() {
  const state = read(usage)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" muted>近 30 天 · 最近 5 笔消耗</Text>
        <IconButton label="刷新消耗明细" icon="refresh" variant="ghost" size="xs"
          disabled={state.loading} onPress={() => loadUsage(true)} />
      </Row>
      <QueryState />
      {state.data?.length === 0 ? <Text muted size="sm">近 30 天没有消耗记录</Text> : null}
      {state.data?.map((item, i) => (
        <Stack gap="sm">
          {i ? <Separator /> : null}
          <Row justify="between" align="center" gap="sm">
            <Box grow minWidth={0} gap="xs">
              <Text size="sm" weight="medium" truncate>{item.model ?? '未知模型'}</Text>
              <Text size="xs" muted>{formatDateTime(item.time)}</Text>
            </Box>
            <Box align="end" shrink={false}>
              <Text size="sm" weight="semibold">{item.credit == null ? '—' : formatNumber(item.credit) + ' 积分'}</Text>
            </Box>
          </Row>
        </Stack>
      ))}
      {state.data ? <Text muted size="xs">更新于 {formatDateTime(state.at)}</Text> : null}
    </Stack>
  )
}

function SectionTab({ active, label, onPress }: { active: boolean; label: string; onPress: () => void }) {
  return (
    <Box background={active ? 'muted' : 'none'} radius="md" height={30}>
      <Button size="sm" variant="ghost" onPress={onPress}>{label}</Button>
    </Box>
  )
}

export function Details({ view }: { view: StatusView }) {
  const active = read(section)
  const switchTo = (value: string) => {
    if (value === active) return
    set(section, value)
    if (value === 'usage') void loadUsage()
  }
  return (
    <Box background="card" border radius="md" padding="md">
      <Stack gap="md">
        <Toolbar label="积分详情" gap="xs">
          <SectionTab active={active === 'overview'} label="积分概览" onPress={() => switchTo('overview')} />
          <SectionTab active={active === 'usage'} label="消耗明细" onPress={() => switchTo('usage')} />
        </Toolbar>
        {active === 'overview' ? <Overview view={view} /> : <UsageList />}
      </Stack>
    </Box>
  )
}
