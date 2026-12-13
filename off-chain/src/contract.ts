import {
  BuiltinByteString,
  BuiltTx,
  deserializeDatum,
  guard,
  IFetcher,
  Integer,
  ISubmitter,
  mConStr0,
  mConStr1,
  mConStr2,
  NetworkInput,
  output,
  resolvePaymentKeyHash,
  spend,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Legacy Vault contract. This
// module has no Node-only dependencies (no `fs`), so it is safe to import in
// a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the contract always knows its validator:
// consumers never supply it.
//
// Legacy Vault is a dead man's switch for ADA inheritance. The owner locks
// ADA at the script address with an inline datum naming the owner, a
// beneficiary, a deadline and a check-in interval. Heartbeat transactions
// signed by the owner push the deadline forward; if the deadline passes with
// no heartbeat, the beneficiary can claim; the owner can cancel at any time.
// See spec/legacy-vault.md for the full protocol specification.

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/**
 * The vault datum, stored inline on the locked UTxO. Key hashes are
 * verification key hashes in hex (56 characters). Times are POSIX
 * milliseconds: `deadline` is when the beneficiary may claim if no heartbeat
 * has landed, and `interval` is how far each heartbeat pushes the deadline
 * forward from the heartbeat transaction's validity upper bound.
 */
export type VaultDatum = {
  owner: string;
  beneficiary: string;
  deadline: bigint;
  interval: bigint;
};

/** The three ways a vault UTxO can be spent. */
export type VaultAction = "heartbeat" | "claim" | "cancel";

const KEY_HASH_PATTERN = /^[0-9a-fA-F]{56}$/;

function assertKeyHash(name: string, keyHash: string): string {
  if (!KEY_HASH_PATTERN.test(keyHash)) {
    throw new Error(
      `${name} must be a verification key hash in hex (56 characters), got "${keyHash}".`,
    );
  }
  return keyHash.toLowerCase();
}

/** The payment verification key hash of a bech32 address, in hex. */
export function paymentKeyHashOf(address: string): string {
  return resolvePaymentKeyHash(address);
}

/**
 * Encode a vault datum as Plutus data, matching the Aiken `VaultDatum`
 * record: constructor 0 with fields [owner, beneficiary, deadline,
 * interval].
 */
export function encodeVaultDatum(datum: VaultDatum) {
  // In Mesh Data, a hex string is a byte string and a bigint is an integer.
  return mConStr0([
    assertKeyHash("owner", datum.owner),
    assertKeyHash("beneficiary", datum.beneficiary),
    datum.deadline,
    datum.interval,
  ]);
}

/**
 * Decode a vault datum from the inline datum CBOR of a vault UTxO. Throws if
 * the data is not shaped like a `VaultDatum`.
 */
export function decodeVaultDatum(datumCbor: string): VaultDatum {
  const decoded = deserializeDatum<{
    constructor: number;
    fields: unknown[];
  }>(datumCbor);
  if (
    decoded === null ||
    typeof decoded !== "object" ||
    Number(decoded.constructor) !== 0 ||
    !Array.isArray(decoded.fields) ||
    decoded.fields.length !== 4
  ) {
    throw new Error("Datum is not a Legacy Vault datum (constructor 0, 4 fields).");
  }
  const [owner, beneficiary, deadline, interval] = decoded.fields as [
    BuiltinByteString,
    BuiltinByteString,
    Integer,
    Integer,
  ];
  return {
    owner: assertKeyHash("owner", owner.bytes),
    beneficiary: assertKeyHash("beneficiary", beneficiary.bytes),
    deadline: BigInt(deadline.int),
    interval: BigInt(interval.int),
  };
}

/**
 * Encode a vault redeemer as Plutus data, matching the Aiken
 * `VaultRedeemer` type: Heartbeat is constructor 0, Claim is constructor 1
 * and Cancel is constructor 2, each with no fields.
 */
export function encodeVaultRedeemer(action: VaultAction) {
  switch (action) {
    case "heartbeat":
      return mConStr0([]);
    case "claim":
      return mConStr1([]);
    case "cancel":
      return mConStr2([]);
  }
}

// Aiken prefixes validator titles with their module name, for example
// "legacy_vault.legacy_vault.spend". We match on the
// "<validator>.<purpose>" suffix so the lookup is independent of the module
// (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the legacy_vault spend validator out of a blueprint. */
export function getLegacyVaultValidator(blueprint: Blueprint): string {
  return findValidator(blueprint, "legacy_vault.spend");
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The Legacy Vault validator bundled at build time. Throws if none was
 * bundled: build the on-chain component and run the off-chain `just build`.
 */
export function getBundledValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain " +
        "component (its `just build` writes ../blueprint/plutus.json), " +
        "then run the off-chain `just build`.",
    );
  }
  return getLegacyVaultValidator(bundledBlueprint);
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both.
 */
export type LegacyVaultProvider = IFetcher & ISubmitter;

export type LegacyVaultContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached
   * for 10 s, and a submit through this provider clears that cache.
   */
  provider: LegacyVaultProvider;
  /**
   * The network transactions are built for: "preview", "preprod",
   * "mainnet", or a devnet's `customNetwork(...)`. Every address is checked
   * against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet
   * (backend) or a CIP-30 wallet API (frontend). For heartbeat and cancel
   * this must be the owner's wallet; for claim, the beneficiary's.
   */
  wallet: TxWallet;
};

export type LockVaultParams = {
  /** Lovelace to lock in the vault. */
  lovelace: bigint;
  /** Beneficiary verification key hash, in hex. */
  beneficiary: string;
  /**
   * Owner verification key hash, in hex. Defaults to the payment key hash
   * of the wallet's change address.
   */
  owner?: string;
  /**
   * Check-in interval in milliseconds: how far each heartbeat pushes the
   * deadline forward. Must be positive.
   */
  intervalMs: bigint;
  /**
   * First deadline in POSIX milliseconds. Defaults to now plus the
   * interval, so the owner has one full interval to make the first
   * heartbeat.
   */
  deadlineMs?: bigint;
};

export type HeartbeatOptions = {
  /**
   * Validity upper bound of the heartbeat transaction, in POSIX
   * milliseconds. The new deadline becomes this value plus the interval.
   * Defaults to ten minutes from now. It must be before the current
   * deadline, and late enough that the new deadline is later than the
   * current one: checking in too early is rejected here with a clear
   * message instead of failing on chain.
   */
  validUntilMs?: number;
  /** Extra lovelace to add to the vault while checking in. */
  topUpLovelace?: bigint;
};

export type ClaimOptions = {
  /**
   * Validity lower bound of the claim transaction, in POSIX milliseconds.
   * Defaults to the vault deadline, which is in the past once the claim is
   * allowed. Must be at or after the deadline.
   */
  validFromMs?: number;
};

/** A vault UTxO together with its decoded datum and locked lovelace. */
export type VaultUtxo = {
  utxo: UTxO;
  datum: VaultDatum;
  lovelace: bigint;
};

/** Decode the datum and locked lovelace of a vault UTxO. */
export function parseVaultUtxo(utxo: UTxO): VaultUtxo {
  if (utxo.output.plutusData === undefined) {
    throw new Error("UTxO has no inline datum, so it is not a Legacy Vault UTxO.");
  }
  const lovelace = utxo.output.amount.find((a) => a.unit === "lovelace");
  return {
    utxo,
    datum: decodeVaultDatum(utxo.output.plutusData),
    lovelace: BigInt(lovelace?.quantity ?? "0"),
  };
}

export class LegacyVaultContract {
  private readonly provider: LegacyVaultProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly validatorCode: string;

  constructor(input: LegacyVaultContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    // One builder builds every transaction. It reads protocol parameters
    // and cost models from the provider, and works out the script's
    // execution units with Mesh's local evaluator: no provider evaluation
    // endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.validatorCode = getBundledValidator();
  }

  /**
   * The script address every vault is locked at. The validator takes no
   * parameters, so all vaults share one address and are told apart by
   * their datums. Pure: no wallet or network access.
   */
  getScriptAddress(): string {
    return this.builder.scriptAddress({
      code: this.validatorCode,
      version: LANGUAGE_VERSION,
    });
  }

  /**
   * Build a transaction that locks `lovelace` in a new vault. Returns the
   * built, UNSIGNED transaction: `await built.sign()` then
   * `await built.submit()` (the wallet signs), or hand `built.tx` to your
   * own signer.
   */
  lockVault = async (params: LockVaultParams): Promise<BuiltTx> => {
    if (params.intervalMs <= 0n) {
      throw new Error("intervalMs must be positive.");
    }
    if (params.lovelace <= 0n) {
      throw new Error("lovelace must be positive.");
    }
    const owner =
      params.owner !== undefined
        ? assertKeyHash("owner", params.owner)
        : paymentKeyHashOf(await this.wallet.getChangeAddress());
    const datum: VaultDatum = {
      owner,
      beneficiary: assertKeyHash("beneficiary", params.beneficiary),
      deadline: params.deadlineMs ?? BigInt(Date.now()) + params.intervalMs,
      interval: params.intervalMs,
    };
    return this.builder.build(
      [
        output({
          address: this.getScriptAddress(),
          value: { lovelace: params.lovelace },
          datum: { type: "inline", data: encodeVaultDatum(datum) },
          label: "vault",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a heartbeat transaction for a vault UTxO: the owner checks in,
   * the deadline moves to the validity upper bound plus the interval, and
   * the full locked value returns to the vault address. The wallet must be
   * the owner's. Returns the built, UNSIGNED transaction.
   */
  heartbeatVault = async (
    vaultUtxo: UTxO,
    options: HeartbeatOptions = {},
  ): Promise<BuiltTx> => {
    const { datum } = parseVaultUtxo(vaultUtxo);
    // Align the validity upper bound down to a slot boundary. The ledger
    // converts the bound to a slot, and the validator pins the new
    // deadline to the bound it sees on chain (the slot start), so the
    // deadline computed here must use the aligned value, not the raw
    // requested time.
    const requestedUntilMs = options.validUntilMs ?? Date.now() + 10 * 60_000;
    const validUntilMs = this.builder.timeAt(
      this.builder.slotAt(requestedUntilMs),
    );
    const validUntil = BigInt(validUntilMs);
    if (validUntil >= datum.deadline) {
      throw new Error(
        `Heartbeat would be valid until ${new Date(validUntilMs).toISOString()}, ` +
          `which is not before the vault deadline ` +
          `${new Date(Number(datum.deadline)).toISOString()}. ` +
          "The deadline has passed or is too close: the vault can now only " +
          "be claimed by the beneficiary or cancelled by the owner.",
      );
    }
    const newDeadline = validUntil + datum.interval;
    if (newDeadline <= datum.deadline) {
      const earliest = datum.deadline - datum.interval;
      throw new Error(
        "Heartbeat is too early: it would not move the deadline forward. " +
          `The earliest useful check-in has a validity upper bound after ` +
          `${new Date(Number(earliest)).toISOString()}.`,
      );
    }
    // Preserve every locked asset exactly, plus any lovelace top-up. The
    // validator rejects a heartbeat that reduces the locked value or drops
    // native tokens.
    const value: Record<string, bigint> = {};
    for (const asset of vaultUtxo.output.amount) {
      value[asset.unit] = BigInt(asset.quantity);
    }
    value.lovelace = (value.lovelace ?? 0n) + (options.topUpLovelace ?? 0n);

    return this.builder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: { code: this.validatorCode, version: LANGUAGE_VERSION },
          redeemer: { data: encodeVaultRedeemer("heartbeat") },
          label: "vault",
        }),
        guard.pubKey({ keyHash: datum.owner }),
        validity({ until: validUntilMs }),
        output({
          address: this.getScriptAddress(),
          value,
          datum: {
            type: "inline",
            data: encodeVaultDatum({ ...datum, deadline: newDeadline }),
          },
          label: "vaultContinuing",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a claim transaction for a vault UTxO whose deadline has passed.
   * The wallet must be the beneficiary's; the locked funds are released to
   * the wallet as change. Returns the built, UNSIGNED transaction.
   */
  claimVault = async (
    vaultUtxo: UTxO,
    options: ClaimOptions = {},
  ): Promise<BuiltTx> => {
    const { datum } = parseVaultUtxo(vaultUtxo);
    const validFromMs = options.validFromMs ?? Number(datum.deadline);
    if (BigInt(validFromMs) < datum.deadline) {
      throw new Error(
        `Claim validity lower bound ${new Date(validFromMs).toISOString()} ` +
          `is before the vault deadline ` +
          `${new Date(Number(datum.deadline)).toISOString()}.`,
      );
    }
    return this.builder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: { code: this.validatorCode, version: LANGUAGE_VERSION },
          redeemer: { data: encodeVaultRedeemer("claim") },
          label: "vault",
        }),
        guard.pubKey({ keyHash: datum.beneficiary }),
        validity({ from: validFromMs }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a cancel transaction for a vault UTxO: the owner reclaims the
   * locked funds at any time. The wallet must be the owner's. Returns the
   * built, UNSIGNED transaction.
   */
  cancelVault = async (vaultUtxo: UTxO): Promise<BuiltTx> => {
    const { datum } = parseVaultUtxo(vaultUtxo);
    return this.builder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: { code: this.validatorCode, version: LANGUAGE_VERSION },
          redeemer: { data: encodeVaultRedeemer("cancel") },
          label: "vault",
        }),
        guard.pubKey({ keyHash: datum.owner }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Find the vault UTxO produced by a lock or heartbeat transaction: the
   * output carrying an inline datum at the vault script address.
   */
  getVaultUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const scriptAddress = this.getScriptAddress();
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find(
      (u) =>
        u.output.address === scriptAddress && u.output.plutusData !== undefined,
    );
  };

  /**
   * List every vault currently locked at the script address, with decoded
   * datums. Outputs whose datum does not decode as a vault datum are
   * skipped: anyone can send funds to a script address, and not every
   * output there is a well-formed vault.
   */
  listVaults = async (): Promise<VaultUtxo[]> => {
    const utxos = await this.provider.fetchAddressUTxOs(this.getScriptAddress());
    const vaults: VaultUtxo[] = [];
    for (const utxo of utxos) {
      try {
        vaults.push(parseVaultUtxo(utxo));
      } catch {
        // Not a well-formed vault UTxO; skip it.
      }
    }
    return vaults;
  };
}
