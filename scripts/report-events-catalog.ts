import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { parse } from 'yaml'
import { catalogReport, producerRegistry } from './events-catalog'

function* registryFiles(directory: string) {
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (file.isFile() && /\.ya?ml$/.test(file.name)) {
      yield parse(readFileSync(join(directory, file.name), 'utf8'), { prettyErrors: false })
    }
  }
}

const { values } = parseArgs({ options: { registry: { type: 'string' } } })

const input = readFileSync(0, 'utf8')
if (!input.trim()) {
  throw new Error('Pipe the generic available_alerts response into this command')
}
const registry =
  values.registry === undefined ? undefined : producerRegistry(registryFiles(values.registry))
const report = catalogReport(JSON.parse(input), registry)
console.log(JSON.stringify(report, null, 2))
