import path from 'node:path'
import { Writable } from 'node:stream'

import { Cli } from 'clipanion'
import { createTempDir } from '@noahnu/internal-test-utils'
import { describe, expect, it } from 'vitest'

import { ValidateSchemaCommand } from './command.mjs'

const personSchema = JSON.stringify({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  properties: {
    name: { type: 'string' },
  },
  required: ['name'],
})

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

async function runValidate(args: string[]): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  const stdout = capture()
  const stderr = capture()
  const cli = new Cli()
  cli.register(ValidateSchemaCommand)
  const previous = process.cwd()
  try {
    const exitCode = await cli.run(args, { stdout: stdout.stream, stderr: stderr.stream })
    return { exitCode, stdout: stdout.text(), stderr: stderr.text() }
  } finally {
    process.chdir(previous)
  }
}

describe('validate-schema', () => {
  it('accepts a document that matches its local schema', async () => {
    await using context = await createTempDir()
    await context.writeFile('person.schema.json', personSchema)
    const document = await context.writeFile(
      'person.json',
      JSON.stringify({ $schema: './person.schema.json', name: 'Ada' }),
    )

    const result = await runValidate(['--cwd', context.dir, '--format', 'text', document])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('1 file processed')
    expect(result.stdout).toContain('0 validation errors')
    expect(result.stderr).toBe('')
  })

  it('exits 1 and prints a validation error when the document does not match', async () => {
    await using context = await createTempDir()
    await context.writeFile('person.schema.json', personSchema)
    const document = await context.writeFile(
      'person.json',
      JSON.stringify({ $schema: './person.schema.json' }),
    )

    const result = await runValidate(['--cwd', context.dir, '--format', 'text', document])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('[Validation Error]')
    expect(result.stderr).toContain("required property 'name'")
  })

  it('writes a GitHub annotation when the github format is requested', async () => {
    await using context = await createTempDir()
    await context.writeFile('person.schema.json', personSchema)
    const document = await context.writeFile(
      'person.json',
      JSON.stringify({ $schema: './person.schema.json' }),
    )

    const result = await runValidate(['--cwd', context.dir, '--format', 'github', document])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(
      `::error file=${path.basename(document)},title=Schema Validation Failure::`,
    )
    expect(result.stderr).not.toContain('[Validation Error]')
  })

  it('exits 2 when the document cannot be parsed', async () => {
    await using context = await createTempDir()
    const document = await context.writeFile('broken.json', '{')

    const result = await runValidate(['--cwd', context.dir, document])

    expect(result.exitCode).toBe(2)
    expect(result.stdout).toContain('1 parse error')
  })

  it('exits 2 when the detected schema is draft-04', async () => {
    await using context = await createTempDir()
    await context.writeFile(
      'legacy.schema.json',
      JSON.stringify({ $schema: 'http://json-schema.org/draft-04/schema#', type: 'object' }),
    )
    const document = await context.writeFile(
      'legacy.json',
      JSON.stringify({ $schema: './legacy.schema.json', name: 'Ada' }),
    )

    const result = await runValidate(['--cwd', context.dir, document])

    expect(result.exitCode).toBe(2)
    expect(result.stdout).toContain('1 parse error')
  })

  it('exits 3 when the schema cannot be compiled', async () => {
    await using context = await createTempDir()
    await context.writeFile('broken.schema.json', JSON.stringify({ type: 1 }))
    const document = await context.writeFile(
      'data.json',
      JSON.stringify({ $schema: './broken.schema.json' }),
    )

    const result = await runValidate(['--cwd', context.dir, document])

    expect(result.exitCode).toBe(3)
    expect(result.stdout).toContain('1 compile error')
  })

  it('reads the schema from a yaml-language-server directive', async () => {
    await using context = await createTempDir()
    await context.writeFile('person.schema.json', personSchema)
    const document = await context.writeFile(
      'person.yaml',
      ['# yaml-language-server: $schema=./person.schema.json', 'name: Ada', ''].join('\n'),
    )

    const result = await runValidate(['--cwd', context.dir, document])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('0 validation errors')
  })

  it('parses json5 documents', async () => {
    await using context = await createTempDir()
    await context.writeFile('person.schema.json', personSchema)
    const document = await context.writeFile(
      'person.json5',
      [
        '{',
        '  // trailing commas and comments are json5',
        "  $schema: './person.schema.json',",
        "  name: 'Ada',",
        '}',
      ].join('\n'),
    )

    const result = await runValidate(['--cwd', context.dir, document])

    expect(result.exitCode).toBe(0)
  })

  it('does not validate files matched by --exclude', async () => {
    await using context = await createTempDir()
    await context.writeFile('schemas/person.schema.json', personSchema)
    await context.writeFile('bad.json', JSON.stringify({ $schema: './schemas/person.schema.json' }))
    const good = await context.writeFile(
      'good.json',
      JSON.stringify({ $schema: './schemas/person.schema.json', name: 'Ada' }),
    )

    const result = await runValidate([
      '--cwd',
      context.dir,
      '--exclude',
      '**/bad.json',
      good,
      path.join(context.dir, 'bad.json'),
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('1 file processed')
  })

  it('succeeds when a document does not declare a schema', async () => {
    await using context = await createTempDir()
    const document = await context.writeFile('plain.json', JSON.stringify({ name: 'Ada' }))

    const result = await runValidate(['--cwd', context.dir, document])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('1 file processed')
    expect(result.stdout).toContain('0 validation errors')
  })
})
