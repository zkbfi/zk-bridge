/**
 * Entry point: `bun run src/main.tsx`. It starts the renderer with the services that `app/bootstrap.ts` builds.
 * The environment variables are described there. `--version` and `--help` answer first and exit, so they never
 * load the renderer or its native library.
 */
import packageJson from '../package.json'
import { HELP_TEXT, parseCliArguments, renderVersionLine } from './cli-arguments'
import { runPlanCommand } from './plan/plan-command'

/** Set at build time by `script/build-terminal.sh` through `--define`. It is absent when the source runs directly. */
declare const BUILD_COMMIT: string | undefined

/** Starts the dashboard. The renderer modules load here, after the arguments are known. */
async function runDashboard(): Promise<void> {
  const [{ readFile }, { createCliRenderer }, { createRoot }, { App }, { buildServices }] = await Promise.all([
    import('node:fs/promises'),
    import('@opentui/core'),
    import('@opentui/react'),
    import('./app/App'),
    import('./app/bootstrap'),
  ])
  const { services, initialSigner } = await buildServices({
    environment: process.env,
    workingDirectory: process.cwd(),
    readTextFile: (path) => readFile(path, 'utf8'),
    now: () => Math.floor(Date.now() / 1000),
  })
  const renderer = await createCliRenderer({ exitOnCtrlC: true })
  createRoot(renderer).render(<App services={{ ...services, quit: () => renderer.destroy() }} initialSigner={initialSigner} />)
}

/**
 * Prints the split of one amount and exits. It reads the destination's bound views and sends nothing. A bad request or an
 * unreadable view exits with code 1 and a message on standard error.
 */
async function runPlan(request: { readonly symbol: string; readonly amount: string; readonly destination: string }): Promise<void> {
  try {
    const [{ readFile }, { buildReadOnlyServices }] = await Promise.all([import('node:fs/promises'), import('./app/bootstrap')])
    const { services } = await buildReadOnlyServices({
      environment: process.env,
      workingDirectory: process.cwd(),
      readTextFile: (path) => readFile(path, 'utf8'),
      now: () => Math.floor(Date.now() / 1000),
    })
    const tokens = await services.dataSource.listTokens(services.pair.id)
    const lines = await runPlanCommand(request, {
      pair: services.pair,
      tokens,
      now: BigInt(services.now()),
      readBound: ({ chainId, token }) => services.chainAccess.readBound({ chainId, token }),
    })
    lines.forEach((line) => console.log(line))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

const action = parseCliArguments(process.argv.slice(2))

if (action.kind === 'version') {
  console.log(renderVersionLine({ version: packageJson.version, commit: typeof BUILD_COMMIT === 'string' ? BUILD_COMMIT : 'source' }))
} else if (action.kind === 'plan') {
  await runPlan({ symbol: action.symbol, amount: action.amount, destination: action.destination })
  process.exit(process.exitCode ?? 0)
} else if (action.kind === 'help') {
  // Help for a mistake goes to standard error, so a script that reads standard output sees nothing.
  const write = action.exitCode === 0 ? console.log : console.error
  write(HELP_TEXT)
  process.exitCode = action.exitCode
} else {
  try {
    await runDashboard()
  } catch (error) {
    // The renderer is not running here, so a plain message on standard error is safe. The exit code tells scripts.
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
