import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { promisify } from 'node:util'

import { Cli } from 'clipanion'
import { createTempDir } from '@noahnu/internal-test-utils'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DependencyCheckerCommand } from './command.mjs'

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

async function runChecker(args: string[]): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  const stdout = capture()
  const stderr = capture()
  const cli = new Cli()
  cli.register(DependencyCheckerCommand)
  const previous = process.cwd()
  try {
    const exitCode = await cli.run(args, { stdout: stdout.stream, stderr: stderr.stream })
    const immediate = { exitCode, stdout: stdout.text(), stderr: stderr.text() }
    logCaptured(`checker immediate ${args.join(' ')}`, immediate)
    await new Promise((resolve) => setImmediate(resolve))
    const afterImmediate = { exitCode, stdout: stdout.text(), stderr: stderr.text() }
    if (afterImmediate.stdout !== immediate.stdout || afterImmediate.stderr !== immediate.stderr) {
      logCaptured(`checker after immediate ${args.join(' ')}`, afterImmediate)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    const afterTimeout = { exitCode, stdout: stdout.text(), stderr: stderr.text() }
    if (afterTimeout.stdout !== immediate.stdout || afterTimeout.stderr !== immediate.stderr) {
      logCaptured(`checker after timeout ${args.join(' ')}`, afterTimeout)
    }
    return immediate
  } finally {
    process.chdir(previous)
  }
}

async function writeJson(filename: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filename), { recursive: true })
  await fs.promises.writeFile(filename, `${JSON.stringify(value, null, 2)}\n`)
}

describe('yarn-dependency-checker', () => {
  let root = ''
  let appDir = ''
  let dispose: () => Promise<void> = async () => {}

  beforeAll(async () => {
    const context = await createTempDir()
    root = context.dir
    dispose = async () => {
      await context[Symbol.asyncDispose]()
    }
    appDir = path.join(root, 'packages', 'app')

    await fs.promises.writeFile(path.join(root, '.yarnrc.yml'), 'nodeLinker: node-modules\n')
    await writeJson(path.join(root, 'package.json'), {
      name: 'fixture-root',
      private: true,
      workspaces: ['packages/*'],
    })
    await writeJson(path.join(appDir, 'package.json'), {
      name: '@fixture/app',
      dependencies: { debug: '^4.4.3', semver: '^7.6.0' },
    })
    await fs.promises.mkdir(path.join(appDir, 'src'), { recursive: true })
    await fs.promises.writeFile(path.join(appDir, 'src', 'index.ts'), 'import "debug"\n')
    await fs.promises.writeFile(path.join(root, 'index.ts'), 'import "debug"\n')

    try {
      const install = await execFileAsync('yarn', ['install'], {
        cwd: root,
        env: { ...process.env, YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
      })
      console.error('[debug-ci] checker yarn install ok', install)
    } catch (error) {
      console.error('[debug-ci] checker yarn install failed', error)
      throw error
    }
    console.error(
      '[debug-ci] checker fixture',
      JSON.stringify({
        root,
        entries: await fs.promises.readdir(root),
        yarnDir: await fs.promises
          .readdir(path.join(root, '.yarn'))
          .catch((error: Error) => error.message),
      }),
    )
  }, 60_000)

  afterAll(async () => {
    await dispose()
  })

  async function writeApp({
    dependencies,
    devDependencies,
    source,
    test,
  }: {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    source?: string
    test?: string
  }): Promise<void> {
    await writeJson(path.join(appDir, 'package.json'), {
      name: '@fixture/app',
      dependencies,
      devDependencies,
    })
    const sourceFile = path.join(appDir, 'src', 'index.ts')
    const testFile = path.join(appDir, 'src', 'index.test.ts')
    if (source === undefined) {
      await fs.promises.rm(sourceFile, { force: true })
    } else {
      await fs.promises.writeFile(sourceFile, source)
    }
    if (test === undefined) {
      await fs.promises.rm(testFile, { force: true })
    } else {
      await fs.promises.writeFile(testFile, test)
    }
  }

  it('reports a package imported from source that is only declared as a dev dependency', async () => {
    await writeApp({
      devDependencies: { debug: '^4.4.3' },
      source: 'import "debug"\n',
    })

    const result = await runChecker(['--cwd', appDir])

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('Missing dependencies: debug')
  })

  it('reports a package imported only from tests when it is not declared', async () => {
    await writeApp({
      dependencies: { debug: '^4.4.3' },
      test: 'import "semver"\n',
    })

    const result = await runChecker(['--cwd', appDir])

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('Missing dev dependencies: semver')
  })

  it('accepts a package imported from source and declared as a dependency', async () => {
    await writeApp({
      dependencies: { debug: '^4.4.3' },
      source: 'import "debug"\n',
    })

    const result = await runChecker(['--cwd', appDir])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('Missing')
  })

  it('ignores packages matched by --ignore-packages', async () => {
    await writeApp({
      source: 'import "debug"\n',
    })

    const result = await runChecker(['--cwd', appDir, '--ignore-packages', 'debug'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('Missing dependencies: debug')
  })

  it('reads ignore rules from a yaml config file', async () => {
    await writeApp({
      source: 'import "debug"\n',
    })
    const config = path.join(root, 'checker.yaml')
    await fs.promises.writeFile(config, 'ignorePackages:\n  - debug\n')

    const result = await runChecker(['--cwd', appDir, '--config', config])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('Missing dependencies: debug')
  })

  it('skips the top-level workspace unless asked to include it', async () => {
    await writeApp({
      dependencies: { debug: '^4.4.3' },
      source: 'import "debug"\n',
    })

    const skipped = await runChecker(['--cwd', root])
    expect(skipped.exitCode).toBe(0)
    expect(skipped.stdout).not.toContain('Missing dependencies: debug')

    const included = await runChecker(['--cwd', root, '--include-top-level-workspace'])
    expect(included.exitCode).not.toBe(0)
    expect(included.stdout).toContain('Missing dependencies: debug')
  })
})
