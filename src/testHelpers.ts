// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host and a
// mocked global fetch that answers the WorkBuddy endpoints. Commands stand in for the status bar
// click and the command palette; panel requests stand in for the right-sidebar panel. Neither a
// browser window nor the Orca CLI is launched because the env switches disable them.
import { assert, mockHost } from 'orca/testing'
import type { AccountRecord } from './types'

const nodeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
if (nodeProcess?.env) {
  nodeProcess.env.WORKBUDDY_PLUGIN_DISABLE_BROWSER = '1'
  nodeProcess.env.WORKBUDDY_PLUGIN_DISABLE_OPEN_PANEL = '1'
}

export type Handler = (url: string, init?: RequestInit) => { status?: number; body: unknown }

export function installFetch(handler: Handler): { calls: Array<{ url: string; init?: RequestInit }>; restore: () => void } {
  const original = globalThis.fetch
  const calls: Array<{ url: string; init?: RequestInit }> = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init })
    const reply = handler(url, init)
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = original
    }
  }
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export function statusBarUpdates(host: ReturnType<typeof mockHost>): Array<Record<string, unknown>> {
  return host.callsOf('statusBar.update') as Array<Record<string, unknown>>
}

export function lastStatusBar(host: ReturnType<typeof mockHost>): Record<string, unknown> {
  const updates = statusBarUpdates(host)
  assert.ok(updates.length >= 1, 'statusBar.update was called')
  return updates[updates.length - 1]
}

export const account: AccountRecord = {
  uid: 'uid-1',
  nickname: 'Tester',
  email: 'tester@example.com',
  enterpriseId: null,
  enterpriseName: null,
  domain: 'www.workbuddy.cn',
  tokenType: 'Bearer',
  expiresAt: Date.now() + 50 * 86_400_000,
  updatedAt: Date.now()
}

export function quotaBody(left: number): unknown {
  return {
    code: 0,
    data: {
      resourceSummary: {
        Packages: [{ CycleRemainCapacity: left, CycleTotalCapacity: 2000 }]
      },
      resources: [
        {
          PackageCode: 'TCACA_code_026_BaESVICNoi',
          PackageName: '个人体验版',
          Status: 0,
          CycleCapacitySizePrecise: '500',
          CycleCapacityRemainPrecise: String(Math.min(500, left))
        }
      ]
    }
  }
}
