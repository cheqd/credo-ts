import type { OfflineSigner } from '@cosmjs/proto-signing'
import type { AgentContext } from '@credo-ts/core'

/**
 * The fee payer for one ledger write.
 *
 * Return a ready `signer` (any cosmjs `OfflineSigner`, for example a `DirectSecp256k1HdWallet`), or a `mnemonic`,
 * or a 32-byte `privateKeyHex` (optionally `0x` prefixed). `address` is optional; when given it must equal the
 * address the signer controls, so a hook that looks up the wrong account fails loudly instead of paying from it.
 */
export type CheqdPayer =
  | { signer: OfflineSigner; address?: string }
  | { mnemonic: string; address?: string }
  | { privateKeyHex: string; address?: string }

export interface CheqdPayerContext {
  /** The tenant the write runs for, or `undefined` for the root agent context */
  tenantId?: string
  agentContext: AgentContext
  /** The cheqd network the write targets, for example `testnet` or `mainnet` */
  network: string
}

/** Resolves who pays the fee for one ledger write. Called once per write, never cached by the module across tenants. */
export type CheqdResolvePayer = (context: CheqdPayerContext) => Promise<CheqdPayer>

/**
 * CheqdModuleConfigOptions defines the interface for the options of the CheqdModuleConfig class.
 */
export interface CheqdModuleConfigOptions {
  networks: NetworkConfig[]
  /**
   * Resolves the fee payer per write, from the tenant context. Takes precedence over `cosmosPayerSeed`.
   * Without this hook and without a `cosmosPayerSeed`, writes are refused (reads still work).
   */
  resolvePayer?: CheqdResolvePayer
}

export interface NetworkConfig {
  rpcUrl?: string
  /**
   * A single payer for every write on this network (mnemonic or raw hex key).
   * @deprecated use `resolvePayer` so each tenant pays from its own account
   */
  cosmosPayerSeed?: string
  network: string
}

/** Thrown when a write cannot be paid for: no payer configured, or the hook failed or returned a bad payer. */
export class CheqdPayerError extends Error {
  public constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'CheqdPayerError'
  }
}

/** The tenant id of an agent context created by the tenants module (`tenant-<id>`), otherwise `undefined`. */
export function getTenantIdFromAgentContext(agentContext: AgentContext): string | undefined {
  const id = agentContext.contextCorrelationId
  return typeof id === 'string' && id.startsWith('tenant-') ? id.slice('tenant-'.length) : undefined
}

export class CheqdModuleConfig {
  private options: CheqdModuleConfigOptions

  public constructor(options: CheqdModuleConfigOptions) {
    this.options = options
  }

  /** See {@link CheqdModuleConfigOptions.networks} */
  public get networks() {
    return this.options.networks
  }

  /** See {@link CheqdModuleConfigOptions.resolvePayer} */
  public get resolvePayer() {
    return this.options.resolvePayer
  }
}
