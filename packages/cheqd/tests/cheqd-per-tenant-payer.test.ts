import { DirectSecp256k1HdWallet, DirectSecp256k1Wallet } from '@cosmjs/proto-signing'
import type { AgentContext } from '@credo-ts/core'
import { TypedArrayEncoder } from '@credo-ts/core'
import { type Mock, vi } from 'vitest'
import { CheqdModuleConfig, CheqdPayerError, getTenantIdFromAgentContext } from '../src/CheqdModuleConfig'
import { getCosmosPayerWallet } from '../src/dids/didCheqdUtil'
import {
  assertTxSucceeded,
  CheqdLedgerError,
  CheqdLedgerService,
  MAX_PAYER_SDKS,
  registrarFailureReason,
} from '../src/ledger'

vi.mock('@cheqd/sdk', async (importOriginal) => {
  const original = await importOriginal<typeof import('@cheqd/sdk')>()
  return { ...original, createCheqdSDK: vi.fn() }
})

const { createCheqdSDK } = await import('@cheqd/sdk')
const createSdkMock = createCheqdSDK as unknown as Mock

const DID = 'did:cheqd:testnet:b06256ce-8820-4c8b-b2b2-d8e8d0526080'
const MNEMONIC_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const KEY_B_HEX = '11'.repeat(32)

const logger = {
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  trace: vi.fn(),
  test: vi.fn(),
  fatal: vi.fn(),
}

function context(contextCorrelationId: string) {
  return { contextCorrelationId } as unknown as AgentContext
}

function fakeSdk() {
  return {
    createDidDocTx: vi.fn().mockResolvedValue({ code: 0 }),
    updateDidDocTx: vi.fn().mockResolvedValue({ code: 0 }),
    deactivateDidDocTx: vi.fn().mockResolvedValue({ code: 0 }),
    createLinkedResourceTx: vi.fn().mockResolvedValue({ code: 0 }),
    signer: { disconnect: vi.fn() },
    querier: { disconnect: vi.fn() },
  }
}

const didPayload = { id: DID } as never

beforeEach(() => {
  createSdkMock.mockReset()
  createSdkMock.mockImplementation(async () => fakeSdk())
})

describe('getCosmosPayerWallet', () => {
  test('a hex private key is decoded to its 32 bytes, not the bytes of the hex text', async () => {
    const wallet = await getCosmosPayerWallet(`0x${KEY_B_HEX}`)
    const expected = await DirectSecp256k1Wallet.fromKey(TypedArrayEncoder.fromHex(KEY_B_HEX), 'cheqd')
    expect((await wallet.getAccounts())[0].address).toBe((await expected.getAccounts())[0].address)
  })

  test('a 64-letter hex key made only of a to f is a key, not a mnemonic', async () => {
    const allLetters = `${'abcdef'.repeat(10)}abcd`
    expect(allLetters).toHaveLength(64)
    const wallet = await getCosmosPayerWallet(allLetters)
    expect(wallet).toBeInstanceOf(DirectSecp256k1Wallet)
  })

  test('a mnemonic gives an HD wallet with the cheqd prefix', async () => {
    const wallet = await getCosmosPayerWallet(MNEMONIC_A)
    expect(wallet).toBeInstanceOf(DirectSecp256k1HdWallet)
    expect((await wallet.getAccounts())[0].address.startsWith('cheqd1')).toBe(true)
  })

  test.each([undefined, '', '   '])('no secret (%j) throws instead of generating a random wallet', (secret) => {
    expect(() => getCosmosPayerWallet(secret)).toThrow('No cosmos payer secret provided')
  })

  test('an unusable secret throws', () => {
    expect(() => getCosmosPayerWallet('not a mnemonic 123')).toThrow('neither a mnemonic nor')
  })
})

describe('getTenantIdFromAgentContext', () => {
  test('reads the tenant id from a tenants-module context', () => {
    expect(getTenantIdFromAgentContext(context('tenant-abc'))).toBe('abc')
  })
  test('the root context has no tenant', () => {
    expect(getTenantIdFromAgentContext(context('default'))).toBeUndefined()
  })
})

describe('CheqdLedgerService: per-tenant payer', () => {
  const make = (options: Partial<ConstructorParameters<typeof CheqdModuleConfig>[0]> = {}) =>
    new CheqdLedgerService(
      new CheqdModuleConfig({ networks: [{ network: 'testnet', rpcUrl: 'http://rpc.invalid' }], ...options }),
      logger as never
    )

  test('the hook is called per write with the tenant id and network, and each tenant gets its own signer', async () => {
    const wallets: Record<string, DirectSecp256k1HdWallet | DirectSecp256k1Wallet> = {
      one: await DirectSecp256k1HdWallet.fromMnemonic(MNEMONIC_A, { prefix: 'cheqd' }),
      two: await DirectSecp256k1Wallet.fromKey(TypedArrayEncoder.fromHex(KEY_B_HEX), 'cheqd'),
    }
    const resolvePayer = vi.fn(async ({ tenantId }: { tenantId?: string }) => ({ signer: wallets[tenantId as string] }))
    const ledger = make({ resolvePayer })

    await ledger.create(context('tenant-one'), didPayload, [])
    await ledger.update(context('tenant-two'), didPayload, [])
    await ledger.deactivate(context('tenant-one'), didPayload, [])
    await ledger.createResource(context('tenant-two'), DID, {}, [])

    expect(resolvePayer).toHaveBeenCalledTimes(4)
    expect(resolvePayer.mock.calls.map(([c]) => [c.tenantId, c.network])).toEqual([
      ['one', 'testnet'],
      ['two', 'testnet'],
      ['one', 'testnet'],
      ['two', 'testnet'],
    ])
    // One signing SDK per payer address, reused on later writes
    expect(createSdkMock).toHaveBeenCalledTimes(2)
    expect(createSdkMock.mock.calls.map(([o]) => o.wallet)).toEqual([wallets.one, wallets.two])
  })

  test('accepts a mnemonic or a hex key from the hook', async () => {
    const ledger = make({
      resolvePayer: async ({ tenantId }) =>
        tenantId === 'one' ? { mnemonic: MNEMONIC_A } : { privateKeyHex: `0x${KEY_B_HEX}` },
    })
    await ledger.create(context('tenant-one'), didPayload, [])
    await ledger.create(context('tenant-two'), didPayload, [])
    expect(createSdkMock).toHaveBeenCalledTimes(2)
  })

  test('two tenants resolving to the same account share one SDK', async () => {
    const ledger = make({ resolvePayer: async () => ({ mnemonic: MNEMONIC_A }) })
    await ledger.create(context('tenant-one'), didPayload, [])
    await ledger.create(context('tenant-two'), didPayload, [])
    expect(createSdkMock).toHaveBeenCalledTimes(1)
  })

  test('without a hook or a seed a write is refused and nothing is generated', async () => {
    const ledger = make()
    await expect(ledger.create(context('tenant-one'), didPayload, [])).rejects.toBeInstanceOf(CheqdPayerError)
    expect(createSdkMock).not.toHaveBeenCalled()
  })

  test('an empty seed does not fall back to a random payer', async () => {
    const ledger = make({ networks: [{ network: 'testnet', cosmosPayerSeed: '' }] })
    await expect(ledger.create(context('default'), didPayload, [])).rejects.toBeInstanceOf(CheqdPayerError)
  })

  test('the deprecated static seed still works when there is no hook', async () => {
    const ledger = make({ networks: [{ network: 'testnet', cosmosPayerSeed: MNEMONIC_A }] })
    await ledger.create(context('default'), didPayload, [])
    expect(createSdkMock).toHaveBeenCalledTimes(1)
  })

  test('a failing hook becomes a payer error that carries the reason, and no SDK is built', async () => {
    const ledger = make({
      resolvePayer: async () => {
        throw new Error('customer has no payment account')
      },
    })
    const error = await ledger.create(context('tenant-one'), didPayload, []).catch((e) => e)
    expect(error).toBeInstanceOf(CheqdPayerError)
    expect(error.message).toContain('customer has no payment account')
    expect(registrarFailureReason(error)).toMatch(/^payerError: .*customer has no payment account/)
    expect(createSdkMock).not.toHaveBeenCalled()
  })

  test('a stated address that does not match the signer is refused', async () => {
    const ledger = make({
      resolvePayer: async () => ({ mnemonic: MNEMONIC_A, address: 'cheqd1someoneelse' }),
    })
    await expect(ledger.create(context('tenant-one'), didPayload, [])).rejects.toThrow('does not match the signer')
  })

  test('reads never need a payer and never use one', async () => {
    const sdk = { ...fakeSdk(), queryDidDoc: vi.fn().mockResolvedValue({ didDocument: {} }) }
    createSdkMock.mockResolvedValue(sdk)
    const resolvePayer = vi.fn()
    const ledger = make({ resolvePayer })
    await ledger.resolve(DID)
    expect(resolvePayer).not.toHaveBeenCalled()
    expect(sdk.queryDidDoc).toHaveBeenCalled()
  })

  test('a failed SDK start is retried on the next write rather than cached', async () => {
    createSdkMock.mockRejectedValueOnce(new Error('rpc down'))
    const ledger = make({ resolvePayer: async () => ({ mnemonic: MNEMONIC_A }) })
    await expect(ledger.create(context('tenant-one'), didPayload, [])).rejects.toThrow('rpc down')
    await expect(ledger.create(context('tenant-one'), didPayload, [])).resolves.toBeDefined()
  })

  test('the read-only SDK failure reason is reported, not only logged', async () => {
    createSdkMock.mockRejectedValue(new Error('rpc down'))
    const ledger = make()
    await expect(ledger.resolve(DID)).rejects.toThrow(/not initialized.*rpc down/)
  })

  test('disconnect closes every open SDK and a later write reconnects', async () => {
    const sdks: ReturnType<typeof fakeSdk>[] = []
    createSdkMock.mockImplementation(async () => {
      const sdk = fakeSdk()
      sdks.push(sdk)
      return sdk
    })
    const ledger = make({ resolvePayer: async () => ({ mnemonic: MNEMONIC_A }) })
    await ledger.connect()
    await ledger.create(context('tenant-one'), didPayload, [])
    expect(sdks).toHaveLength(2)

    await ledger.disconnect()
    for (const sdk of sdks) expect(sdk.signer.disconnect).toHaveBeenCalledTimes(1)
    // disconnect must not open connections
    expect(createSdkMock).toHaveBeenCalledTimes(2)

    await ledger.create(context('tenant-one'), didPayload, [])
    expect(createSdkMock).toHaveBeenCalledTimes(3)
  })

  test('the payer SDK cache is bounded and evicts the least recently used', async () => {
    const sdks: ReturnType<typeof fakeSdk>[] = []
    createSdkMock.mockImplementation(async () => {
      const sdk = fakeSdk()
      sdks.push(sdk)
      return sdk
    })
    let counter = 0
    const ledger = make({
      resolvePayer: async () => ({ privateKeyHex: (++counter).toString(16).padStart(64, '0') }),
    })
    for (let i = 0; i < MAX_PAYER_SDKS + 1; i++) await ledger.create(context('tenant-x'), didPayload, [])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sdks[0].signer.disconnect).toHaveBeenCalledTimes(1)
    expect(sdks[1].signer.disconnect).not.toHaveBeenCalled()
  })
})

describe('registrar failure reasons', () => {
  test('a rejected transaction reports the chain code and log', () => {
    expect(() => assertTxSucceeded({ code: 5, rawLog: 'insufficient funds' } as never)).toThrow(CheqdLedgerError)
    const error = new CheqdLedgerError(5, 'insufficient funds')
    expect(registrarFailureReason(error)).toBe(
      'ledgerError: ledger rejected the transaction (code 5): insufficient funds'
    )
  })

  test('other errors keep the unknownError prefix', () => {
    expect(registrarFailureReason(new Error('boom'))).toBe('unknownError: boom')
  })

  test('a successful transaction passes', () => {
    expect(() => assertTxSucceeded({ code: 0 } as never)).not.toThrow()
  })
})

describe('CheqdDidRegistrar failure reasons', () => {
  const registrarContext = (ledger: Partial<CheqdLedgerService>) => {
    const logger = { error: vi.fn(), debug: vi.fn() }
    return {
      config: { logger },
      dependencyManager: {
        resolve: (token: unknown) => (token === CheqdLedgerService ? ledger : {}),
      },
    } as unknown as AgentContext
  }

  test('createResource returns a failed state when the ledger cannot be read, instead of throwing', async () => {
    const { CheqdDidRegistrar } = await import('../src')
    const result = await new CheqdDidRegistrar().createResource(
      registrarContext({ resolve: vi.fn().mockRejectedValue(new Error('rpc down')) }),
      DID,
      { id: 'x', name: 'n', resourceType: 't', version: '1', data: 'aGk=' } as never
    )
    expect(result.resourceState).toMatchObject({ state: 'failed', reason: 'unknownError: rpc down' })
  })

  test('deactivate reports a payer problem as the reason', async () => {
    const { CheqdDidRegistrar } = await import('../src')
    const result = await new CheqdDidRegistrar().deactivate(
      registrarContext({ resolve: vi.fn().mockRejectedValue(new CheqdPayerError('no payer')) }),
      { did: DID } as never
    )
    expect(result.didState).toMatchObject({ state: 'failed', reason: 'payerError: no payer' })
  })
})
