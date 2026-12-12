// Node APIs used by the component-free trusted worker. No runtime dependencies.
declare const process: {
  readonly env: Record<string, string | undefined>
  readonly execArgv: readonly string[]
  readonly platform: string
  readonly pid: number
  readonly ppid: number
  readonly connected?: boolean
  getuid(): number
  geteuid(): number
  on(event: 'disconnect', listener: () => void): void
  removeListener(event: 'disconnect', listener: () => void): void
}

interface Buffer extends Uint8Array {
  toString(encoding?: string): string
  subarray(start?: number, end?: number): Buffer
}
declare const Buffer: {
  from(input: string | Uint8Array | ArrayBuffer | number[], encoding?: string): Buffer
  alloc(size: number): Buffer
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer
  byteLength(value: string): number
}

declare module 'node:child_process' {
  interface Input {
    end(input?: string): void
    destroy(): void
    on(event: 'error', listener: () => void): void
  }
  interface Output {
    on(event: 'data', listener: (chunk: Buffer) => void): void
  }
  export interface ChildProcess {
    readonly connected: boolean
    readonly stdin: Input
    readonly stdout: Output
    readonly stderr: Output
    on(event: 'message', listener: (message: unknown) => void): void
    on(event: 'error', listener: () => void): void
    on(event: 'close', listener: (code: number | null) => void): void
    send(message: object, callback: (error: Error | null) => void): void
    kill(signal?: 'SIGKILL' | 'SIGTERM'): void
  }
  export function spawn(program: string, args: readonly string[], options: {
    shell: false; cwd: string; env: Record<string, string>; stdio: readonly string[]
  }): ChildProcess
  export function execFile(
    file: string, args: readonly string[],
    options: { cwd: string; env: Record<string, string>; timeout: number; maxBuffer: number; signal?: AbortSignal },
    callback: (error: Error | null, stdout: string) => void
  ): ChildProcess
}

declare module 'node:crypto' {
  export function createHash(algorithm: string): {
    update(data: string | Uint8Array): { digest(encoding: 'hex'): string }
  }
  export function randomBytes(size: number): Buffer
  export function randomUUID(): string
}

declare module 'node:fs' {
  export const constants: { O_RDONLY: number; O_NONBLOCK: number }
}

declare module 'node:fs/promises' {
  export interface BigStat {
    dev: bigint; ino: bigint; uid: bigint; mode: bigint; nlink: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint
    isDirectory(): boolean
    isFile(): boolean
  }
  export interface FileHandle {
    stat(options: { bigint: true }): Promise<BigStat>
    read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }
  export function lstat(path: string, options?: { bigint: true }): Promise<BigStat>
  export function realpath(path: string): Promise<string>
  export function readFile(path: string): Promise<Buffer>
  export function open(path: string, flags: number): Promise<FileHandle>
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function writeFile(path: string, body: string | Uint8Array, options?: { mode?: number }): Promise<void>
  export function rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>
  export function symlink(target: string, path: string): Promise<void>
  export function link(from: string, to: string): Promise<void>
  export function rename(from: string, to: string): Promise<void>
  export function chmod(path: string, mode: number): Promise<void>
}

declare module 'node:os' {
  export function userInfo(): { uid: number; homedir: string }
  export function tmpdir(): string
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
}

declare module 'node:https' {
  export interface IncomingMessage {
    statusCode?: number
    headers: Record<string, string | string[] | undefined>
    on(event: 'data', listener: (chunk: Buffer) => void): this
    on(event: 'end' | 'aborted' | 'error', listener: () => void): this
    destroy(): void
  }
  export interface ClientRequest {
    on(event: 'error', listener: () => void): this
    end(body: Uint8Array): void
    destroy(): void
  }
  export interface HttpsRequestOptions {
    protocol: 'https:'; hostname: string; port: number; servername: string; path: string
    method: 'POST'; agent: false; rejectUnauthorized: true; headers: Record<string, string | number>
  }
  export function request(options: HttpsRequestOptions, callback: (response: IncomingMessage) => void): ClientRequest
}
