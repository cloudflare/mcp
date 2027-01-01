import type { Project } from '../project.js'
import { DEPENDENCIES, DEV_DEPENDENCIES, NODE_ENGINES } from '../versions.js'

export function renderPackageJson({ options }: Project): string {
  const manifest = {
    name: options.name,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: {
      dev: 'cf dev',
      build: 'cf build',
      deploy: 'cf deploy',
      test: 'vitest run',
      typecheck: 'cf workers types && tsc --noEmit'
    },
    dependencies: DEPENDENCIES,
    devDependencies: DEV_DEPENDENCIES,
    engines: { node: NODE_ENGINES }
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}
