import { intro, log, note, outro, spinner } from '@clack/prompts'
import { readFile } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { USAGE, parseCommand } from './args.js'
import type { Command } from './args.js'
import { install } from './install.js'
import { loadOpenApi } from './openapi.js'
import type { OpenApiDocument } from './openapi.js'
import { flagProblems, resolveAgentOptions } from './options.js'
import type { ProjectOptions } from './options.js'
import { describeProject, renderProject } from './project.js'
import type { Project } from './project.js'
import { isCancelled, promptOptions } from './prompts.js'
import { runScript } from './templates/text.js'
import { DEV_PORT, MCP_PATH } from './versions.js'
import { isEmptyDirectory, writeProject } from './write.js'

/** What the command reads from and writes to, so tests can supply their own. */
export interface Io {
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly stdinIsTTY: boolean
  readonly stdout: NodeJS.WritableStream
  readonly stderr: NodeJS.WritableStream
  readonly fetch?: typeof fetch
}

/** The result agent mode prints with `--json`. */
export type JsonResult =
  | {
      readonly ok: true
      readonly directory: string
      readonly name: string
      readonly files: ReadonlyArray<string>
      /** `null` when the install was skipped. */
      readonly installed: boolean | null
      readonly openItems: ReadonlyArray<string>
      readonly next: ReadonlyArray<string>
    }
  | { readonly ok: false; readonly problems: ReadonlyArray<string> }

/** Runs the command. Resolves with the process's exit code. */
export async function main(argv: ReadonlyArray<string>, io: Io): Promise<number> {
  let command: Command
  try {
    command = parseCommand(argv)
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`)
    return 1
  }
  if (command.help) {
    io.stdout.write(USAGE)
    return 0
  }
  if (command.version) {
    io.stdout.write(`${await version()}\n`)
    return 0
  }
  return command.agent || !io.stdinIsTTY ? runAgent(command, io) : runInteractive(command, io)
}

async function runAgent(command: Command, io: Io): Promise<number> {
  const fail = (problems: ReadonlyArray<string>): number => {
    if (command.json) {
      writeJson(io, { ok: false, problems })
    } else {
      const why = command.agent
        ? ''
        : 'stdin is not a terminal, so nothing can be asked: pass every choice as a flag.\n'
      io.stderr.write(
        `${why}${problems.map((problem) => `error: ${problem}`).join('\n')}\n\nRun with --help for every flag.\n`
      )
    }
    return 1
  }

  const resolution = resolveAgentOptions(command.flags, io.env.npm_config_user_agent)
  if (!resolution.ok) {
    return fail(resolution.problems)
  }
  const { options } = resolution
  const root = resolve(io.cwd, options.directory)
  if (!options.force && !(await isEmptyDirectory(root))) {
    return fail([`${options.directory} isn't empty: pass --force to write into it anyway`])
  }
  let document: OpenApiDocument | undefined
  if (options.openapi !== undefined) {
    try {
      document = await loadOpenApi(options.openapi, io.cwd, io.fetch)
    } catch (error) {
      return fail([`--openapi: ${error instanceof Error ? error.message : String(error)}`])
    }
  }

  const project = describeProject(options, document)
  const files = renderProject(project)
  await writeProject(root, files)
  const log = (line: string) => (command.json ? io.stderr : io.stdout).write(`${line}\n`)
  log(`Created ${options.name} in ${root}`)

  let installed: boolean | null = null
  if (options.install) {
    log(`Installing dependencies with ${options.packageManager}…`)
    // With --json, stdout carries only the result, so the install writes to stderr.
    installed = await install(
      options.packageManager,
      root,
      command.json ? ['ignore', 2, 2] : ['ignore', 'inherit', 'inherit']
    )
    log(
      installed
        ? 'Installed dependencies.'
        : `The install failed. Run ${options.packageManager} install in ${root}.`
    )
  }

  const next = nextSteps(project, io.cwd, root, installed)
  if (command.json) {
    writeJson(io, {
      ok: true,
      directory: root,
      name: options.name,
      files: files.map((file) => file.path),
      installed,
      openItems: project.openItems,
      next
    })
  } else {
    io.stdout.write(`\nNext steps:\n${next.map((step) => `  ${step}`).join('\n')}\n`)
  }
  return 0
}

async function runInteractive(command: Command, io: Io): Promise<number> {
  const problems = flagProblems(command.flags)
  if (problems.length > 0) {
    io.stderr.write(`${problems.map((problem) => `error: ${problem}`).join('\n')}\n`)
    return 1
  }
  intro('Create an MCP server on Cloudflare')
  let options: ProjectOptions
  let document: OpenApiDocument | undefined
  try {
    ;({ options, document } = await promptOptions(command.flags, {
      cwd: io.cwd,
      userAgent: io.env.npm_config_user_agent
    }))
  } catch (error) {
    if (isCancelled(error)) {
      return 1
    }
    throw error
  }

  const project = describeProject(options, document)
  const root = resolve(io.cwd, options.directory)
  const writing = spinner()
  writing.start('Writing the project')
  await writeProject(root, renderProject(project))
  writing.stop(`Created ${options.name} in ${root}`)

  let installed: boolean | null = null
  if (options.install) {
    log.step(`Installing dependencies with ${options.packageManager}`)
    installed = await install(options.packageManager, root, 'inherit')
    if (!installed) {
      log.warn(`The install failed. Run ${options.packageManager} install in the project.`)
    }
  }
  if (project.openItems.length > 0) {
    note(project.openItems.map((item) => `• ${item}`).join('\n'), 'Still to decide (SETUP.md)')
  }
  note(nextSteps(project, io.cwd, root, installed).join('\n'), 'Next steps')
  outro('Your coding agent can take it from here with SETUP.md.')
  return 0
}

function nextSteps(
  project: Project,
  cwd: string,
  root: string,
  installed: boolean | null
): Array<string> {
  const pm = project.options.packageManager
  const fromCwd = relative(cwd, root)
  const path = fromCwd.startsWith('..') ? root : fromCwd
  return [
    ...(path === '' ? [] : [`cd ${path.includes(' ') ? JSON.stringify(path) : path}`]),
    ...(installed === true ? [] : [`${pm} install`]),
    `${runScript(pm, 'dev')}   # MCP endpoint at http://localhost:${DEV_PORT}${MCP_PATH}`,
    'Ask your coding agent to follow SETUP.md: sources, authentication, cf deploy, AGENTS.md.'
  ]
}

function writeJson(io: Io, result: JsonResult): void {
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

async function version(): Promise<string> {
  const manifest: unknown = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url), 'utf8')
  )
  return typeof manifest === 'object' &&
    manifest !== null &&
    'version' in manifest &&
    typeof manifest.version === 'string'
    ? manifest.version
    : 'unknown'
}
