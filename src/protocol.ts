// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type { CheckinOutcome, LoginView, StatusView, UsageRecord } from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Full snapshot of account, quota, check-in state and effective settings. */
    'account.status': { input: { syncToday?: boolean } | undefined; output: StatusView }
    'usage.recent': { output: UsageRecord[] }
    /** Force a token/quota refresh and answer the new snapshot. */
    'quota.refresh': { output: StatusView }
    /** Read today's status without submitting a check-in. */
    'checkin.sync': { output: StatusView }
    /** Sign in today (ignores the auto check-in schedule) and answer the outcome. */
    'checkin.run': { output: { outcome: CheckinOutcome; status: StatusView } }
    /** Start browser OAuth and open the default browser; the worker keeps polling in the background. */
    'account.loginStart': { output: { loginId: string; verificationUri: string; expiresIn: number; browserOpened: boolean } }
    /** Stop a pending browser login. */
    'account.loginCancel': { output: { ok: true } }
    /** Forget the stored tokens and snapshot. */
    'account.logout': { output: StatusView }
    /** Fallback login with a pasted access token. */
    'account.setToken': { input: { accessToken: string }; output: StatusView }
    /** Change one of the panel-editable settings and answer the new snapshot. */
    'settings.update': {
      input: { key: 'refreshMinutes' | 'autoCheckin' | 'checkinHour'; value: number | boolean }
      output: StatusView
    }
  }
  interface PluginPanelEvents {
    /** Posted to every open panel after account, quota, check-in or settings state changes. */
    'status.changed': StatusView
    /** Posted while the browser login starts, finishes, fails or is cancelled. */
    'login.changed': LoginView
  }
}
