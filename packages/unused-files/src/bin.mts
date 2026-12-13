import { createRequire } from 'node:module'

import { Cli } from 'clipanion'

import { BaseCommand } from './command.mjs'

const require = createRequire(import.meta.url)

const cli = new Cli({
  binaryLabel: '@noahnu/unused-files',
  binaryName: 'yarn @noahnu/unused-files',

  binaryVersion: require('../package.json').version,
  enableCapture: true,
})

cli.register(BaseCommand)

await cli.runExit(process.argv.slice(2))
