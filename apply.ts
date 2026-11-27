// hvm apply and hvm secrets, from files sent as text: hvm.yaml, Dockerfile.hvm and, when given, hvm.secrets.yaml are
// written to a fresh folder only this user can read, the hvm command line is run on them there, as it would be in a
// workspace's own folder, and the folder is removed after. The build context is that folder: the two files, so
// hvm.yaml may not name a build context or Dockerfile of its own (`build.context: /` would send this machine's whole
// disk to the host). The same two files always make the same context, so an unchanged apply rebuilds nothing.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parse } from 'yaml'

import { runHvm } from './cli.ts'
import type { CliResult } from './cli.ts'
import { HvmdError } from './hvmd.ts'

export interface Files {
  yaml: string // hvm.yaml
  dockerfile?: string // Dockerfile.hvm; apply needs it, secrets does not
  secrets?: string // hvm.secrets.yaml
}

const bad = (message: string) => new HvmdError(400, 'WORKSPACES_BAD_REQUEST', message)

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// The workspace's name from hvm.yaml, after checking it leaves the build to the files sent. hvm checks the rest.
export function checkYaml(text: string): string {
  let doc: unknown
  try {
    doc = parse(text)
  } catch (err) {
    throw bad(`hvm.yaml is not YAML: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!isObject(doc)) throw bad('hvm.yaml must be a mapping')
  if (typeof doc.name !== 'string') throw bad('hvm.yaml has no name')
  if (doc.build !== undefined) {
    if (!isObject(doc.build)) throw bad('build in hvm.yaml must be a mapping')
    const { context, dockerfile } = doc.build
    if (context !== undefined && context !== '.') {
      throw bad('build.context in hvm.yaml must be left out: the build context is the files sent')
    }
    if (dockerfile !== undefined && dockerfile !== 'Dockerfile.hvm') {
      throw bad('build.dockerfile in hvm.yaml must be left out: the Dockerfile is the one sent')
    }
  }
  return doc.name
}

// Runs fn with the files written to a fresh private folder, and removes the folder after, whatever fn does.
async function withFiles<T>(files: Files, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'argus-hvm-'))
  try {
    await fs.promises.chmod(dir, 0o700)
    await fs.promises.writeFile(path.join(dir, 'hvm.yaml'), files.yaml, { mode: 0o644 })
    if (files.dockerfile !== undefined) {
      await fs.promises.writeFile(path.join(dir, 'Dockerfile.hvm'), files.dockerfile, { mode: 0o644 })
    }
    if (files.secrets !== undefined) {
      await fs.promises.writeFile(path.join(dir, 'hvm.secrets.yaml'), files.secrets, { mode: 0o600 })
    }
    return await fn(dir)
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true })
  }
}

export interface ApplyFlags {
  dryRun?: boolean
  dropData?: boolean
  noStart?: boolean
}

type OnLine = (line: string, stream: 'stdout' | 'stderr') => void

// `hvm --context CONTEXT apply -f hvm.yaml [--dry-run] [--drop-data] [--no-start]`, its output line by line.
export async function runApply(
  hvm: string,
  context: string,
  files: Files,
  flags: ApplyFlags,
  onLine: OnLine,
): Promise<CliResult> {
  checkYaml(files.yaml)
  if (files.dockerfile === undefined) throw bad('apply needs the Dockerfile: send dockerfile')
  const args = ['--context', context, 'apply', '-f', 'hvm.yaml']
  if (flags.dryRun === true) args.push('--dry-run')
  if (flags.dropData === true) args.push('--drop-data')
  if (flags.noStart === true) args.push('--no-start')
  return withFiles(files, (dir) => runHvm(hvm, args, { cwd: dir, onLine }))
}

// `hvm --context CONTEXT secrets -f hvm.yaml [--check]`: resolve the declared secrets here and store them in the
// workspace (a running one gets them at once), or with check, only say whether each resolves.
export async function runSecrets(
  hvm: string,
  context: string,
  files: Files,
  check: boolean,
  onLine: OnLine,
): Promise<CliResult> {
  checkYaml(files.yaml)
  const args = ['--context', context, 'secrets', '-f', 'hvm.yaml']
  if (check) args.push('--check')
  return withFiles({ yaml: files.yaml, ...(files.secrets !== undefined && { secrets: files.secrets }) }, (dir) =>
    runHvm(hvm, args, { cwd: dir, onLine }),
  )
}
