import { Writable } from 'node:stream'

import { Cli } from 'clipanion'
import { createTempDir } from '@noahnu/internal-test-utils'
import { describe, expect, it } from 'vitest'

import { BaseCommand } from './command.mjs'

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

describe('unused-files CLI', () => {
  it('prints unused relative paths', async () => {
    await using context = await createTempDir()
    await context.writeFile('entry.ts', 'export {}')
    await context.writeFile('orphan.ts', 'export {}')

    const stdout = capture()
    const cli = new Cli()
    cli.register(BaseCommand)
    const previous = process.cwd()
    process.chdir(context.dir)
    try {
      const exitCode = await cli.run(['--entry', 'entry.ts'], { stdout: stdout.stream })

      expect(exitCode).toBe(0)
      expect(stdout.text()).toBe('orphan.ts')
    } finally {
      process.chdir(previous)
    }
  })
})
