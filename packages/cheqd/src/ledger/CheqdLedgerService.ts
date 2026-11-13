import type { AbstractCheqdSDKModule, CheqdSDK, DIDDocument, DidFeeOptions, DidStdFee } from '@cheqd/sdk'
import { CheqdNetwork, createCheqdSDK, DIDModule, ResourceModule } from '@cheqd/sdk'
import type { QueryAllDidDocVersionsMetadataResponse, SignInfo } from '@cheqd/ts-proto/cheqd/did/v2'
import type {
  Metadata,
  MsgCreateResourcePayload,
  QueryCollectionResourcesResponse,
  ResourceWithMetadata,
} from '@cheqd/ts-proto/cheqd/resource/v2'
import type { OfflineSigner } from '@cosmjs/proto-signing'
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing'
import type { DeliverTxResponse } from '@cosmjs/stargate'
import type { AgentContext, DidDocumentMetadata } from '@credo-ts/core'
import { InjectionSymbols, inject, injectable, type Logger } from '@credo-ts/core'
import { parseCheqdDid } from '../anoncreds/utils/identifiers'
import type { CheqdPayer, CheqdResolvePayer } from '../CheqdModuleConfig'
import { CheqdModuleConfig, CheqdPayerError, getTenantIdFromAgentContext } from '../CheqdModuleConfig'
import { getCosmosPayerWallet } from '../dids/didCheqdUtil'
import { retryOnTransientError } from './retryTransient'

export interface ICheqdLedgerConfig {
  network: string
  rpcUrl: string
  cosmosPayerSeed?: string
  /** Read-only SDK. Backed by an ephemeral, unfunded wallet that is never used to sign or pay. */
  sdk?: Promise<CheqdSDK>
  /** Why the last attempt to start the read-only SDK failed, so callers get the reason and not a bare "not initialized" */
  lastInitError?: string
}

export enum DefaultRPCUrl {
  Mainnet = 'https://rpc.cheqd.net',
  Testnet = 'https://rpc.cheqd.network',
}

/** Most payer SDKs kept open at once. The least recently used is disconnected beyond this. */
export const MAX_PAYER_SDKS = 64

/** The chain accepted the request but rejected the transaction. Carries the chain's code and log. */
export class CheqdLedgerError extends Error {
  public constructor(
    public readonly code: number,
    public readonly rawLog?: string
  ) {
    super(`ledger rejected the transaction (code ${code})${rawLog ? `: ${rawLog}` : ''}`)
    this.name = 'CheqdLedgerError'
  }
}

/** Throws `CheqdLedgerError` unless the transaction succeeded (code 0). */
export function assertTxSucceeded(response: DeliverTxResponse): void {
  if (response.code !== 0) throw new CheqdLedgerError(response.code, response.rawLog)
}

/** The reason a registrar reports for a failed write: it names the cause, so callers can act on it. */
export function registrarFailureReason(error: unknown): string {
  if (error instanceof CheqdPayerError) return `payerError: ${error.message}`
  if (error instanceof CheqdLedgerError) return `ledgerError: ${error.message}`
  return `unknownError: ${(error as Error)?.message ?? String(error)}`
}

@injectable()
export class CheqdLedgerService {
  private networks: ICheqdLedgerConfig[]
  private logger: Logger
  private resolvePayer?: CheqdResolvePayer
  /** One signing SDK per (network, payer address). Keyed by address, so tenants never share a payer by accident. */
  private payerSdks = new Map<string, Promise<CheqdSDK>>()

  public constructor(cheqdSdkModuleConfig: CheqdModuleConfig, @inject(InjectionSymbols.Logger) logger: Logger) {
    this.logger = logger
    this.resolvePayer = cheqdSdkModuleConfig.resolvePayer
    this.networks = cheqdSdkModuleConfig.networks.map((config) => {
      const { network, rpcUrl, cosmosPayerSeed } = config
      return {
        network,
        rpcUrl: rpcUrl ? rpcUrl : network === CheqdNetwork.Mainnet ? DefaultRPCUrl.Mainnet : DefaultRPCUrl.Testnet,
        cosmosPayerSeed: cosmosPayerSeed || undefined,
      }
    })
  }

  public async connect() {
    for (const network of this.networks) {
      if (!network.sdk) {
        await this.initializeSdkForNetwork(network)
      } else {
        this.logger.debug(`Not connecting to network ${network.network} as SDK already initialized`)
      }
    }
  }

  /** Closes every open connection (read-only and payer SDKs). The service can connect again afterwards. */
  public async disconnect() {
    const sdks: Promise<CheqdSDK>[] = []
    for (const network of this.networks) {
      if (network.sdk) sdks.push(network.sdk)
      network.sdk = undefined
    }
    sdks.push(...this.payerSdks.values())
    this.payerSdks.clear()

    await Promise.all(
      sdks.map(async (sdkPromise) => {
        try {
          await closeSdk(await sdkPromise)
        } catch (error) {
          this.logger.debug(`Error closing cheqd sdk connection: ${(error as Error).message}`)
        }
      })
    )
  }

  private findNetwork(did: string) {
    const parsedDid = parseCheqdDid(did)
    if (!parsedDid) {
      throw new Error('Invalid DID')
    }
    if (this.networks.length === 0) {
      throw new Error('No cheqd networks configured')
    }

    const network = this.networks.find((network) => network.network === parsedDid.network)
    if (!network) {
      throw new Error(`Network ${parsedDid.network} not found in cheqd networks configuration`)
    }
    return network
  }

  /** The read-only SDK for the network of this DID. */
  private async getSdk(did: string) {
    const network = this.findNetwork(did)

    if (!network.sdk) {
      const sdk = await this.initializeSdkForNetwork(network)
      if (!sdk) {
        throw new Error(
          `Cheqd SDK not initialized for network ${network.network}${network.lastInitError ? `: ${network.lastInitError}` : ''}`
        )
      }
      return sdk
    }

    try {
      return await network.sdk
    } catch (error) {
      throw new Error(`Error initializing cheqd sdk for network ${network.network}: ${(error as Error).message}`)
    }
  }

  private async initializeSdkForNetwork(network: ICheqdLedgerConfig) {
    try {
      // Reads need an SDK, and the SDK needs a wallet. This one is generated in memory, holds no funds and is never
      // handed to a write: writes use `getPayerSdk`, which refuses to run without a real payer.
      const readOnlyWallet = await DirectSecp256k1HdWallet.generate(12, { prefix: 'cheqd' })
      network.sdk = createCheqdSDK({
        modules: [DIDModule as unknown as AbstractCheqdSDKModule, ResourceModule as unknown as AbstractCheqdSDKModule],
        rpcUrl: network.rpcUrl,
        wallet: readOnlyWallet,
      })

      const sdk = await network.sdk
      network.lastInitError = undefined
      return sdk
    } catch (error) {
      network.lastInitError = (error as Error).message
      this.logger.error(
        `Skipping connection for network ${network.network} in cheqd sdk due to error in initialization: ${(error as Error).message}`
      )
      network.sdk = undefined
      return undefined
    }
  }

  /**
   * Resolves the payer for this write and returns the signing SDK for that payer's address.
   * Never falls back to a generated wallet: no payer means no write.
   */
  private async getPayerSdk(agentContext: AgentContext, did: string): Promise<CheqdSDK> {
    const network = this.findNetwork(did)

    let payer: CheqdPayer
    if (this.resolvePayer) {
      try {
        payer = await this.resolvePayer({
          tenantId: getTenantIdFromAgentContext(agentContext),
          agentContext,
          network: network.network,
        })
      } catch (error) {
        throw new CheqdPayerError(
          `Could not resolve the fee payer for network ${network.network}: ${(error as Error).message}`,
          { cause: error }
        )
      }
    } else if (network.cosmosPayerSeed) {
      payer = { mnemonic: network.cosmosPayerSeed }
    } else {
      throw new CheqdPayerError(
        `No fee payer configured for network ${network.network}: set CheqdModuleConfig.resolvePayer (or the deprecated cosmosPayerSeed)`
      )
    }

    const { signer, address } = await toSigner(payer)
    const cacheKey = `${network.network}|${address}`

    const cached = this.payerSdks.get(cacheKey)
    if (cached) {
      // Refresh the position so the map stays in least-recently-used order
      this.payerSdks.delete(cacheKey)
      this.payerSdks.set(cacheKey, cached)
      try {
        return await cached
      } catch (error) {
        this.payerSdks.delete(cacheKey)
        throw new Error(`Error initializing cheqd sdk for network ${network.network}: ${(error as Error).message}`)
      }
    }

    const sdkPromise = createCheqdSDK({
      modules: [DIDModule as unknown as AbstractCheqdSDKModule, ResourceModule as unknown as AbstractCheqdSDKModule],
      rpcUrl: network.rpcUrl,
      wallet: signer,
    })
    this.payerSdks.set(cacheKey, sdkPromise)
    this.evictOldPayerSdks()

    try {
      return await sdkPromise
    } catch (error) {
      this.payerSdks.delete(cacheKey)
      throw new Error(`Error initializing cheqd sdk for network ${network.network}: ${(error as Error).message}`)
    }
  }

  private evictOldPayerSdks() {
    while (this.payerSdks.size > MAX_PAYER_SDKS) {
      const oldestKey = this.payerSdks.keys().next().value as string
      const oldest = this.payerSdks.get(oldestKey)
      this.payerSdks.delete(oldestKey)
      void oldest?.then(closeSdk).catch(() => undefined)
    }
  }

  public async create(
    agentContext: AgentContext,
    didPayload: DIDDocument,
    signInputs: SignInfo[],
    versionId?: string | undefined,
    fee?: DidStdFee,
    feeOptions?: DidFeeOptions
  ): Promise<DeliverTxResponse> {
    const sdk = await this.getPayerSdk(agentContext, didPayload.id)
    return sdk.createDidDocTx(
      signInputs,
      didPayload,
      '',
      fee,
      undefined,
      versionId,
      feeOptions || { slippageBps: 1000 }
    )
  }

  public async update(
    agentContext: AgentContext,
    didPayload: DIDDocument,
    signInputs: SignInfo[],
    versionId?: string | undefined,
    fee?: DidStdFee,
    feeOptions?: DidFeeOptions
  ): Promise<DeliverTxResponse> {
    const sdk = await this.getPayerSdk(agentContext, didPayload.id)
    return sdk.updateDidDocTx(
      signInputs,
      didPayload,
      '',
      fee,
      undefined,
      versionId,
      feeOptions || { slippageBps: 1000 }
    )
  }

  public async deactivate(
    agentContext: AgentContext,
    didPayload: DIDDocument,
    signInputs: SignInfo[],
    versionId?: string | undefined,
    fee?: DidStdFee,
    feeOptions?: DidFeeOptions
  ): Promise<DeliverTxResponse> {
    const sdk = await this.getPayerSdk(agentContext, didPayload.id)
    return sdk.deactivateDidDocTx(
      signInputs,
      didPayload,
      '',
      fee,
      undefined,
      versionId,
      feeOptions || { slippageBps: 1000 }
    )
  }

  /** Retries idempotent chain reads on transient transport errors only. Never use for transactions. */
  private retryRead<T>(operation: () => Promise<T>): Promise<T> {
    return retryOnTransientError(operation, {
      onRetry: (error, attempt, delayMs) =>
        this.logger.debug(`Retrying cheqd read after transient error (attempt ${attempt}, in ${delayMs}ms)`, { error }),
    })
  }

  public async resolve(did: string, version?: string) {
    const sdk = await this.getSdk(did)
    return this.retryRead(() => (version ? sdk.queryDidDocVersion(did, version) : sdk.queryDidDoc(did)))
  }

  public async resolveMetadata(did: string): Promise<{
    didDocumentVersionsMetadata: DidDocumentMetadata[]
    pagination: QueryAllDidDocVersionsMetadataResponse['pagination']
  }> {
    const sdk = await this.getSdk(did)
    return this.retryRead(() => sdk.queryAllDidDocVersionsMetadata(did))
  }

  public async createResource(
    agentContext: AgentContext,
    did: string,
    resourcePayload: Partial<MsgCreateResourcePayload>,
    signInputs: SignInfo[],
    fee?: DidStdFee,
    feeOptions?: DidFeeOptions
  ): Promise<DeliverTxResponse> {
    const sdk = await this.getPayerSdk(agentContext, did)
    return sdk.createLinkedResourceTx(
      signInputs,
      resourcePayload,
      '',
      fee,
      undefined,
      feeOptions || { slippageBps: 1000 }
    )
  }

  public async resolveResource(did: string, collectionId: string, resourceId: string): Promise<ResourceWithMetadata> {
    const sdk = await this.getSdk(did)
    return this.retryRead(() => sdk.queryLinkedResource(collectionId, resourceId))
  }

  /** The latest version of a resource, in one request, however many resources the collection holds */
  public async resolveLatestResource(
    did: string,
    collectionId: string,
    name: string,
    type: string
  ): Promise<ResourceWithMetadata> {
    const sdk = await this.getSdk(did)
    return this.retryRead(() => sdk.queryLatestLinkedResourceVersion(collectionId, name, type))
  }

  public async resolveCollectionResources(
    did: string,
    collectionId: string
  ): Promise<QueryCollectionResourcesResponse> {
    const sdk = await this.getSdk(did)
    return this.retryRead(() => sdk.queryLinkedResources(collectionId))
  }

  public async resolveResourceMetadata(did: string, collectionId: string, resourceId: string): Promise<Metadata> {
    const sdk = await this.getSdk(did)
    return this.retryRead(() => sdk.queryLinkedResourceMetadata(collectionId, resourceId))
  }
}

/** Turns whatever the payer hook returned into a signer and its address, and checks a stated address against it. */
async function toSigner(payer: CheqdPayer): Promise<{ signer: OfflineSigner; address: string }> {
  let signer: OfflineSigner
  try {
    if ('signer' in payer && payer.signer) {
      signer = payer.signer
    } else if ('mnemonic' in payer && payer.mnemonic) {
      signer = await getCosmosPayerWallet(payer.mnemonic)
    } else if ('privateKeyHex' in payer && payer.privateKeyHex) {
      signer = await getCosmosPayerWallet(payer.privateKeyHex)
    } else {
      throw new Error('the payer has no signer, mnemonic or privateKeyHex')
    }
  } catch (error) {
    throw new CheqdPayerError(`Invalid fee payer: ${(error as Error).message}`, { cause: error })
  }

  const [account] = await signer.getAccounts()
  if (!account) throw new CheqdPayerError('Invalid fee payer: the signer has no account')
  if (payer.address && payer.address !== account.address) {
    throw new CheqdPayerError('Invalid fee payer: the stated address does not match the signer')
  }
  return { signer, address: account.address }
}

/** Closes the RPC connections an SDK holds. Missing members are skipped: the SDK does not guarantee them. */
async function closeSdk(sdk: CheqdSDK) {
  const signer = sdk.signer as unknown as { disconnect?: () => void } | undefined
  signer?.disconnect?.()
  const querier = sdk.querier as unknown as {
    disconnect?: () => void
    forceGetCometClient?: () => { disconnect?: () => void }
  }
  if (typeof querier?.disconnect === 'function') querier.disconnect()
  else querier?.forceGetCometClient?.().disconnect?.()
}
