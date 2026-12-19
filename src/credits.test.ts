import { assert, test } from 'orca/testing'
import { computeCredits, PACKAGE_CODE } from './credits'

const DAY = 86_400_000

test('resourceSummary packages decide the remaining total when present', () => {
  const body = {
    code: 0,
    data: {
      resourceSummary: {
        Packages: [
          { PackageCode: PACKAGE_CODE.proMon, CycleRemainCapacity: 1200.5, CycleTotalCapacity: 1500 },
          { PackageCode: PACKAGE_CODE.activity, CycleRemainCapacity: 34.5, CycleTotalCapacity: 100 }
        ]
      },
      resources: []
    }
  }
  const result = computeCredits(body)
  assert.equal(result.left, 1235)
  assert.equal(result.total, 1600)
  assert.deepEqual(result.groups, [])
})

test('groups resources by package code and keeps the highest-priority base package', () => {
  const now = Date.now()
  const body = {
    code: 0,
    data: {
      resources: [
        {
          PackageCode: PACKAGE_CODE.proMon,
          Status: 0,
          CycleCapacitySizePrecise: '500',
          CycleCapacityRemainPrecise: '300',
          CycleResetTime: '2099-01-01 00:00:00'
        },
        {
          PackageCode: PACKAGE_CODE.flagship,
          Status: 0,
          CycleCapacitySizePrecise: '1000',
          CycleCapacityRemainPrecise: '800'
        },
        {
          PackageCode: PACKAGE_CODE.activity,
          Status: 0,
          CycleCapacitySizePrecise: '100',
          CycleCapacityRemainPrecise: '60',
          DeductionEndTime: new Date(now + 2 * DAY).toISOString(),
          AccountAttributes: [{ Key: 'grantReason', Value: 'Buddy 加油站签到' }]
        },
        {
          PackageCode: PACKAGE_CODE.bonus29,
          Status: 0,
          CycleCapacitySizePrecise: '50',
          CycleCapacityRemainPrecise: '10',
          ExpiredTime: new Date(now + 20 * DAY).toISOString()
        },
        {
          PackageCode: PACKAGE_CODE.extra,
          Status: 3,
          CapacitySizePrecise: '100',
          CapacityRemainPrecise: '25',
          ExpiredTime: new Date(now + 9 * DAY).toISOString()
        },
        {
          PackageCode: PACKAGE_CODE.gift,
          Status: 2,
          CycleCapacitySizePrecise: '999',
          CycleCapacityRemainPrecise: '999'
        }
      ]
    }
  }
  const result = computeCredits(body, now)

  // 800 (flagship only; proMon is replaced) + 60 + 10 (benefit) + 25 (addon); expired gift ignored.
  assert.equal(result.left, 895)
  assert.equal(result.total, 1250)

  const base = result.groups.find((group) => group.kind === 'planBase')
  const benefit = result.groups.find((group) => group.kind === 'benefit')
  const addon = result.groups.find((group) => group.kind === 'addon')
  assert.ok(base && benefit && addon)
  assert.equal(base.left, 800)
  assert.equal(base.total, 1000)
  assert.equal(benefit.left, 70)
  assert.equal(benefit.total, 150)
  assert.equal(benefit.expiring, true, 'benefit package expiring within 3 days is flagged')
  assert.equal(addon.left, 25)
  assert.equal(addon.total, 100)
  assert.equal(addon.expiring, false)

  assert.equal(result.expiring.length, 3)
  assert.equal(result.expiring[0].name, 'Buddy 加油站签到')
  assert.equal(result.expiring[0].left, 60)
  assert.equal(result.expiring[1].packageCode, PACKAGE_CODE.extra)
  assert.equal(result.expiring[2].packageCode, PACKAGE_CODE.bonus29)
})

test('capacity type 4 reads the single-day slice amounts', () => {
  const now = Date.now()
  const body = {
    data: {
      resources: [
        {
          PackageCode: PACKAGE_CODE.activity,
          Status: 0,
          CapacityType: 4,
          CycleCapacitySizePrecise: '31',
          CycleCapacityRemainPrecise: '31',
          SlicePeriodUsageDetails: [
            { SlicePeriodCapacitySizePrecise: '30', SlicePeriodCapacityRemainPrecise: '7' }
          ],
          DeductionEndTime: new Date(now + 30 * DAY).toISOString()
        }
      ]
    }
  }
  const result = computeCredits(body, now)
  const benefit = result.groups.find((group) => group.kind === 'benefit')
  assert.ok(benefit)
  assert.equal(benefit.total, 30)
  assert.equal(benefit.left, 7)
  assert.equal(result.left, 7)
})

test('enterprise Accounts payload shows up as a base package', () => {
  const body = {
    code: 0,
    data: {
      Response: {
        Data: {
          Accounts: [
            {
              PackageCode: PACKAGE_CODE.enterprise,
              PackageName: '企业版',
              Status: 0,
              CycleCapacitySizePrecise: '1000',
              CycleCapacityRemainPrecise: '600',
              CycleEndTime: '2099-01-01 00:00:00'
            }
          ],
          TotalCount: 1
        }
      }
    }
  }
  const result = computeCredits(body)
  assert.equal(result.left, 600)
  const base = result.groups.find((group) => group.kind === 'planBase')
  assert.ok(base)
  assert.equal(base.left, 600)
  assert.equal(base.total, 1000)
})

test('paginated resources with simplified fields are normalized', () => {
  const body = {
    data: {
      resources: [
        {
          commodity_code: PACKAGE_CODE.extra,
          name: '加量包',
          total: 200,
          remaining: 45,
          expire_at: '2099-01-01 00:00:00'
        }
      ]
    }
  }
  const result = computeCredits(body)
  assert.equal(result.left, 45)
  const addon = result.groups.find((group) => group.kind === 'addon')
  assert.ok(addon)
  assert.equal(addon.left, 45)
  assert.equal(addon.total, 200)
})
