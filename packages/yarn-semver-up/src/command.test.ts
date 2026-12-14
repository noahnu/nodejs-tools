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

// Corepack reads the closest package.json. A fixture without packageManager
// makes `yarn` resolve to Yarn 1, and the Yarn 4 API then rejects that lockfile.
async function repoPackageManager(): Promise<string> {
  const repoRoot = process.env.PROJECT_CWD ?? process.cwd()
  const manifest = JSON.parse(
    await fs.promises.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
  ) as { packageManager?: string }
  if (!manifest.packageManager) {
    throw new Error(`No packageManager field in ${repoRoot}/package.json`)
  }
  return manifest.packageManager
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
    return { exitCode, stdout: stdout.text(), stderr: stderr.text() }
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
          packageManager: await repoPackageManager(),
          dependencies: { debug: '^4.0.0' },
        },
        null,
        2,
      )}\n`,
    )
    await execFileAsync('yarn', ['install'], {
      cwd: projectDir,
      env: { ...process.env, YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
    })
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
