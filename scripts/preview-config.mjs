import { readFileSync, writeFileSync } from 'node:fs'
import { buildPreviewConfig, extractReservedPreviewTargets } from './preview-config-lib.mjs'

const [prNumber, domainSuffix, kvId, bucketName, forgeToolsService] = process.argv.slice(2)
const wranglerJsoncPath = new URL('../wrangler.jsonc', import.meta.url)
const reservedTargets = extractReservedPreviewTargets(readFileSync(wranglerJsoncPath, 'utf8'))

const config = buildPreviewConfig({
  prNumber,
  domainSuffix,
  kvId,
  bucketName,
  forgeToolsService,
  reservedTargets
})

writeFileSync('.preview/wrangler.json', JSON.stringify(config, null, 2))
console.log(JSON.stringify({ name: config.name, url: config.vars.MCP_RESOURCE }))
