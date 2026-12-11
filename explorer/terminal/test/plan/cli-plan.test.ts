import { describe, expect, test } from 'bun:test'
import { HELP_TEXT, parseCliArguments } from '../../src/cli-arguments'

describe('parseCliArguments: plan', () => {
  test('plan takes the symbol, the amount and the destination', () => {
    expect(parseCliArguments(['plan', 'TST', '250', 'Dest'])).toEqual({ kind: 'plan', symbol: 'TST', amount: '250', destination: 'Dest' })
  })

  test('plan with a missing argument gives help with exit code 2', () => {
    expect(parseCliArguments(['plan', 'TST', '250'])).toEqual({ kind: 'help', exitCode: 2 })
  })

  test('plan with an extra argument gives help with exit code 2', () => {
    expect(parseCliArguments(['plan', 'TST', '250', 'Dest', 'extra'])).toEqual({ kind: 'help', exitCode: 2 })
  })

  test('the help text names the plan command', () => {
    expect(HELP_TEXT).toContain('plan SYMBOL AMOUNT DESTINATION')
  })
})
