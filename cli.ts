// Running the hvm command line on the machine the Argus server runs on: for what only the CLI does (apply, secrets,
// the contexts file). Output can be followed line by line as it comes.
import { spawn } from 'node:child_process'

export interface CliResult {
  code: number | null // null when a signal ended it
  stdout: string
  stderr: string
}

// Runs `hvm ...args` and resolves when it exits; each line of its output, stdout or stderr, goes to onLine as it
// comes. A missing binary rejects.
export function runHvm(
  hvm: string,
  args: string[],
  opts: { cwd?: string; onLine?: (line: string, stream: 'stdout' | 'stderr') => void; signal?: AbortSignal } = {},
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(hvm, args, {
      cwd: opts.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(opts.signal !== undefined && { signal: opts.signal }),
    })
    const out = { stdout: '', stderr: '' }
    const partial = { stdout: '', stderr: '' }
    const take = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      out[stream] += text
      const lines = (partial[stream] + text).split('\n')
      partial[stream] = lines.pop() ?? ''
      for (const line of lines) opts.onLine?.(line, stream)
    }
    child.stdout.on('data', take('stdout'))
    child.stderr.on('data', take('stderr'))
    child.on('error', reject)
    child.on('close', (code) => {
      for (const stream of ['stdout', 'stderr'] as const) {
        if (partial[stream] !== '') opts.onLine?.(partial[stream], stream)
      }
      resolve({ code, ...out })
    })
  })
}
