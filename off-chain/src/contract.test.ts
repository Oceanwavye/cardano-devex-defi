import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  decodeVaultDatum,
  encodeVaultDatum,
  encodeVaultRedeemer,
  getBundledValidator,
  hasBundledBlueprint,
  LegacyVaultContract,
  VaultDatum,
} from "./contract.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so the blueprint tests run only once the
// on-chain component has been built. They need no wallet or network: datum
// encoding and address derivation are pure.
const bundled = hasBundledBlueprint();

const OWNER = "11".repeat(28);
const BENEFICIARY = "22".repeat(28);

const DATUM: VaultDatum = {
  owner: OWNER,
  beneficiary: BENEFICIARY,
  deadline: 1_800_000_000_000n,
  interval: 2_592_000_000n, // 30 days in milliseconds
};

describe("Legacy Vault datum and redeemer encoding", () => {
  it("round-trips a vault datum through Plutus data CBOR", () => {
    const cbor = serializeData(encodeVaultDatum(DATUM));
    expect(decodeVaultDatum(cbor)).toEqual(DATUM);
  });

  it("encodes the datum as constructor 0 with four fields in order", () => {
    const encoded = encodeVaultDatum(DATUM) as unknown as {
      alternative: number;
      fields: unknown[];
    };
    expect(encoded.alternative).toBe(0);
    expect(encoded.fields).toHaveLength(4);
    expect(encoded.fields[0]).toBe(OWNER);
    expect(encoded.fields[1]).toBe(BENEFICIARY);
    expect(encoded.fields[2]).toBe(DATUM.deadline);
    expect(encoded.fields[3]).toBe(DATUM.interval);
  });

  it("rejects a malformed owner key hash", () => {
    expect(() => encodeVaultDatum({ ...DATUM, owner: "abcd" })).toThrow(
      /verification key hash/,
    );
  });

  it("encodes redeemers as constructors 0, 1 and 2 with no fields", () => {
    // These indices must match the Aiken VaultRedeemer type order:
    // Heartbeat, Claim, Cancel.
    expect(encodeVaultRedeemer("heartbeat")).toMatchObject({
      alternative: 0,
      fields: [],
    });
    expect(encodeVaultRedeemer("claim")).toMatchObject({
      alternative: 1,
      fields: [],
    });
    expect(encodeVaultRedeemer("cancel")).toMatchObject({
      alternative: 2,
      fields: [],
    });
  });
});

describe("Legacy Vault off-chain", () => {
  it.runIf(bundled)("bundles the legacy_vault validator from the blueprint", () => {
    expect(getBundledValidator().length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("derives a script address from the bundled blueprint", () => {
    // Address derivation is pure, so dummy provider and wallet are fine.
    const contract = new LegacyVaultContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
    });
    // Preview and preprod script addresses are bech32 with the addr_test
    // prefix.
    expect(contract.getScriptAddress().startsWith("addr_test")).toBe(true);
  });

  it.runIf(bundled)("rejects a heartbeat that is too early to extend the deadline", async () => {
    const contract = new LegacyVaultContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
    });
    const now = Date.now();
    const datum: VaultDatum = {
      owner: OWNER,
      beneficiary: BENEFICIARY,
      deadline: BigInt(now + 30 * 86_400_000),
      interval: BigInt(30 * 86_400_000),
    };
    const vaultUtxo = {
      input: { txHash: "00".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getScriptAddress(),
        amount: [{ unit: "lovelace", quantity: "5000000" }],
        plutusData: serializeData(encodeVaultDatum(datum)),
      },
    };
    // A heartbeat whose validity upper bound is exactly one interval
    // before the deadline would set the new deadline equal to the current
    // one, and the builder says so instead of building a transaction the
    // validator would reject.
    await expect(
      contract.heartbeatVault(vaultUtxo, { validUntilMs: now }),
    ).rejects.toThrow(/too early/);
  });

  it.runIf(bundled)("rejects a claim dated before the deadline", async () => {
    const contract = new LegacyVaultContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
    });
    const datum: VaultDatum = {
      owner: OWNER,
      beneficiary: BENEFICIARY,
      deadline: BigInt(Date.now() + 86_400_000),
      interval: BigInt(86_400_000),
    };
    const vaultUtxo = {
      input: { txHash: "00".repeat(32), outputIndex: 0 },
      output: {
        address: contract.getScriptAddress(),
        amount: [{ unit: "lovelace", quantity: "5000000" }],
        plutusData: serializeData(encodeVaultDatum(datum)),
      },
    };
    await expect(
      contract.claimVault(vaultUtxo, { validFromMs: Date.now() }),
    ).rejects.toThrow(/before the vault deadline/);
  });
});
