/**
 * The `@cloudflare/mcp` build new projects install. It isn't on npmjs.com yet,
 * so this is a pkg.pr.new build of a commit on `main`, published by
 * .github/workflows/publish-preview.yml.
 */
export const MCP_PACKAGE = 'https://pkg.pr.new/cloudflare/mcp/@cloudflare/mcp@616f5db'

/**
 * Versions written into a new project. Keep them in step with what `cf init`
 * writes, so a scaffolded project builds the way `cf` expects.
 */
export const DEPENDENCIES = {
  '@cloudflare/mcp': MCP_PACKAGE,
  zod: '^4.6.7'
} as const

export const DEV_DEPENDENCIES = {
  '@cloudflare/vite-plugin': '^2.2.0',
  '@cloudflare/vitest-plugin': '^1.13.0',
  cf: '^1.1.0',
  typescript: '^7.0.2',
  vite: '^8.4.4',
  vitest: '^5.1.2'
} as const

/** The Node.js versions `cf` supports. */
export const NODE_ENGINES = '^22.23.0 || ^24.22.0 || ^26.12.0'

/** The Workers compatibility date of a new project: one the pinned `@cloudflare/vite-plugin` supports. */
export const COMPATIBILITY_DATE = '2026-12-08'

/**
 * The agent guide `@cloudflare/mcp` ships, relative to a project's root. A
 * project's AGENTS.md points here, so agents read the guide for the installed
 * version rather than a copy that goes stale.
 */
export const AGENT_GUIDE_PATH = 'node_modules/@cloudflare/mcp/docs/agent-guide.md'

/** The package's reference, for builds that predate the agent guide, as {@link MCP_PACKAGE} does. */
export const MCP_README_PATH = 'node_modules/@cloudflare/mcp/README.md'

/** The MCP endpoint's path in a new project. */
export const MCP_PATH = '/mcp'

/** The port `cf dev` serves on by default (Vite's). */
export const DEV_PORT = 5173
