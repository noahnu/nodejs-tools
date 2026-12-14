import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { promisify } from 'node:util'

import { Cli } from 'clipanion'
import { createTempDir } from '@noahnu/internal-test-utils'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { SemverUpCommand } from './command'

const execFileAsync = promisify(execFile)

process.on('unhandledRejection', (reason) => {
  console.error('[debug-ci] unhandledRejection', reason)
})

function logCaptured(
  label: string,
  result: { exitCode: number; stdout: string; stderr: string },
): void {
  console.error(
    `[debug-ci] ${label} ${JSON.stringify({
      ...result,
      cwd: process.cwd(),
      PROJECT_CWD: process.env.PROJECT_CWD ?? null,
      INIT_CWD: process.env.INIT_CWD ?? null,
      CI: process.env.CI ?? null,
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS ?? null,
      GITHUB_EVENT_NAME: process.env.GITHUB_EVENT_NAME ?? null,
    })}`,
  )
}

function capture(): { stream: Writable; text: () => string } {
  let data = ''
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      data += String(chunk)
      callback()
    },
  })
  return { stream, text: () => data }
}

async function runSemverUp(args: string[]): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  const stdout = capture()
  const stderr = capture()
  const cli = new Cli()
  cli.register(SemverUpCommand)
  const previous = process.cwd()
  try {
    const exitCode = await cli.run(args, { stdout: stdout.stream, stderr: stderr.stream })
    const immediate = { exitCode, stdout: stdout.text(), stderr: stderr.text() }
    logCaptured(`semver-up immediate ${args.join(' ')}`, immediate)
    await new Promise((resolve) => setImmediate(resolve))
    const afterImmediate = { exitCode, stdout: stdout.text(), stderr: stderr.text() }
    if (afterImmediate.stdout !== immediate.stdout || afterImmediate.stderr !== immediate.stderr) {
      logCaptured(`semver-up after immediate ${args.join(' ')}`, afterImmediate)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    const afterTimeout = { exitCode, stdout: stdout.text(), stderr: stderr.text() }
    if (afterTimeout.stdout !== immediate.stdout || afterTimeout.stderr !== immediate.stderr) {
      logCaptured(`semver-up after timeout ${args.join(' ')}`, afterTimeout)
    }
    return immediate
  } finally {
    process.chdir(previous)
  }
}

describe('yarn-semver-up', () => {
  let projectDir = ''
  let packageJson = ''
  let dispose: () => Promise<void> = async () => {}

  beforeAll(async () => {
    const context = await createTempDir()
    projectDir = context.dir
    dispose = async () => {
      await context[Symbol.asyncDispose]()
    }
    packageJson = path.join(projectDir, 'package.json')
    await fs.promises.writeFile(path.join(projectDir, '.yarnrc.yml'), 'nodeLinker: node-modules\n')
    await fs.promises.writeFile(
      packageJson,
      `${JSON.stringify(
        {
          name: 'fixture-semver-up',
          dependencies: { debug: '^4.0.0' },
        },
        null,
        2,
      )}\n`,
    )
    try {
      const install = await execFileAsync('yarn', ['install'], {
        cwd: projectDir,
        env: { ...process.env, YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
      })
      console.error('[debug-ci] semver-up yarn install ok', install)
    } catch (error) {
      console.error('[debug-ci] semver-up yarn install failed', error)
      throw error
    }
    console.error(
      '[debug-ci] semver-up fixture',
      JSON.stringify({
        projectDir,
        entries: await fs.promises.readdir(projectDir),
        yarnDir: await fs.promises
          .readdir(path.join(projectDir, '.yarn'))
          .catch((error: Error) => error.message),
      }),
    )
  }, 60_000)

  afterAll(async () => {
    await dispose()
  })

  it('fails outside a Yarn project', async () => {
    await using context = await createTempDir()

    const result = await runSemverUp(['--cwd', context.dir, '--dry-run'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('No project found')
  })

  it('reports an in-range update without rewriting the manifest on dry-run', async () => {
    const before = await fs.promises.readFile(packageJson, 'utf8')

    const result = await runSemverUp(['--cwd', projectDir, '--dry-run'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toMatch(/debug: npm:\^4\.0\.0 -> \^4\.\d+\.\d+/)
    expect(await fs.promises.readFile(packageJson, 'utf8')).toBe(before)
  })
})
