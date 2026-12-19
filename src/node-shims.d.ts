// Minimal typings for the Node builtins the worker imports; @types/node is not part of the plugin toolchain.
declare module 'node:child_process' {
  export type SpawnOptions = {
    detached?: boolean
    stdio?: 'ignore' | 'pipe' | 'inherit'
    windowsHide?: boolean
    windowsVerbatimArguments?: boolean
  }
  export type ExecFileOptions = {
    timeout?: number
    windowsHide?: boolean
    maxBuffer?: number
  }
  export type ExecFileException = Error & { code?: string | number | null }
  export type ChildProcess = {
    on(event: 'error', listener: (error: unknown) => void): ChildProcess
    on(event: 'spawn', listener: () => void): ChildProcess
    on(event: 'exit', listener: (code: number | null, signal: string | null) => void): ChildProcess
    unref(): void
  }
  export function spawn(command: string, args?: readonly string[], options?: SpawnOptions): ChildProcess
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void
  ): ChildProcess
}
