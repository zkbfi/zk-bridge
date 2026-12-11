import { describe, expect, test } from 'bun:test'
import { buildReadOnlyServices, buildServices, type BootstrapMachine } from '../../src/app/bootstrap'
import { runPlanCommand } from '../../src/plan/plan-command'
import { memoryStore } from '../ui/harness'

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

  test('the dashboard startup still returns a signer result for the same machine', async () => {
    const result = await buildServices(machineWithoutSigner())
    expect(result.initialSigner).toBeNull()
  })
})
