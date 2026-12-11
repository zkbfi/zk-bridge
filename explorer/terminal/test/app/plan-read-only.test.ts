import { describe, expect, test } from 'bun:test'
import { buildReadOnlyServices, buildServices, type BootstrapMachine } from '../../src/app/bootstrap'
import type { ProverSetupServices } from '../../src/app/services'
import { runPlanCommand } from '../../src/plan/plan-command'
import { memoryStore } from '../ui/harness'
import { LIVE_DEPLOYMENT } from '../support/live-support'

/** A live machine: no fixture data, so the deployment file is read, and the secret store opener is the test's. */
function liveMachine(openSecretStore: () => Promise<never>): BootstrapMachine {
  return {
    environment: {},
    workingDirectory: '/work/terminal',
    now: () => 1000,
    readTextFile: async () => JSON.stringify(LIVE_DEPLOYMENT),
    proverSetup: { openSecretStore } as unknown as ProverSetupServices,
    platform: 'linux',
  }
}

/** A fixture machine with no signer configured: no private key, no key file, no keystore. */
function machineWithoutSigner(): BootstrapMachine {
  return {
    environment: { EXPLORER_DATA: 'fixture' },
    workingDirectory: '/work/terminal',
    now: () => 1000,
    readTextFile: async () => {
      throw new Error('no file should be read')
    },
    proverSetup: {
      store: memoryStore(),
    } as unknown as BootstrapMachine['proverSetup'],
    platform: 'linux',
  } as BootstrapMachine
}

describe('plan runs without a signer', () => {
  test('the read-only startup opens no signer', async () => {
    const result = await buildReadOnlyServices(machineWithoutSigner())
    expect('initialSigner' in result).toBe(false)
  })

  test('a plan request reaches the planner with no signer configured', async () => {
    const { services } = await buildReadOnlyServices(machineWithoutSigner())
    const tokens = await services.dataSource.listTokens(services.pair.id)
    await expect(
      runPlanCommand({ symbol: 'NOT-A-TOKEN', amount: '1', destination: services.pair.second.name }, {
        pair: services.pair,
        tokens,
        now: 1000n,
        readBound: async () => null,
      }),
    ).rejects.toThrow(`No token NOT-A-TOKEN bridges to ${services.pair.second.name}`)
  })

  test('a live read-only startup never opens the secret store, so no keychain prompt', async () => {
    let opened = 0
    const result = await buildReadOnlyServices(
      liveMachine(async () => {
        opened += 1
        throw new Error('locked')
      }),
    )
    expect(opened).toBe(0)
    expect(result.services.pair.id).toBe('eth-pls')
  })

  test('a live dashboard startup opens the secret store once for the saved settings', async () => {
    let opened = 0
    await buildServices(
      liveMachine(async () => {
        opened += 1
        throw new Error('locked')
      }),
    )
    expect(opened).toBe(1)
  })

  test('the dashboard startup still returns a signer result for the same machine', async () => {
    const result = await buildServices(machineWithoutSigner())
    expect(result.initialSigner).toBeNull()
  })
})
