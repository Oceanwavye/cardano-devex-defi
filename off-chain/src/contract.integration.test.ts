import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  hasBundledBlueprint,
  LegacyVaultContract,
  parseVaultUtxo,
  paymentKeyHashOf,
} from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test against a real local devnet (Yaci DevKit):
//
//   1. The owner locks a vault, heartbeats to push the deadline forward,
//      then cancels and reclaims the funds.
//   2. The owner locks a second vault with a short deadline, waits for the
//      deadline to pass with no heartbeat, and the beneficiary claims it.
//
// The devnet runs on real time with one second slots, so a deadline a few
// seconds in the future is enough to exercise the claim path honestly.
//
// It is gated so it runs ONLY when a devnet is available and the on-chain
// blueprint has been built:
//
//   - INDEXER_URL, written to ../.env by the devnet `just dev`, or exported
//     by the devnet component's ephemeral `just test`.
//   - a bundled blueprint, produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file
// ends in `.test.ts`, so it is excluded from the library build (tsconfig)
// and never reaches the importable package: only the unit-tested
// `contract.ts` does.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure, but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just
// test` also runs this suite standalone with no devnet (blank INDEXER_URL)
// before the devnet phase; that skip is expected and must stay green. So
// strict mode fails only when the devnet is up yet the round-trip still
// cannot run (for example the on-chain blueprint was not bundled): a real,
// actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Legacy Vault round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint: build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and
 * retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet, keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

/** A fresh throwaway wallet funded from the devnet faucet. */
async function fundedWallet(
  provider: YaciProvider,
  network: Awaited<ReturnType<typeof resolveNetwork>>,
): Promise<{ wallet: MeshWallet; contract: LegacyVaultContract; address: string }> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  // A small UTxO usable as collateral plus a large one to spend. Yaci's
  // topup amount is in ADA, not lovelace.
  await provider.addressTopup(address, "10");
  await provider.addressTopup(address, "10000");
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  const contract = new LegacyVaultContract({ provider, network, wallet });
  return { wallet, contract, address };
}

(canRun ? describe : describe.skip)("Legacy Vault round-trip on a Yaci devnet", () => {
  it(
    "locks, heartbeats and cancels a vault, then a beneficiary claims an expired vault",
    async () => {
      const provider = new YaciProvider(indexerUrl, adminUrl);
      const network = await resolveNetwork(
        {
          network: "preview",
          networkId: 0,
          provider: { kind: "yaci", url: indexerUrl, adminUrl },
          mnemonic: [],
        },
        provider,
      );

      const owner = await fundedWallet(provider, network);
      const beneficiary = await fundedWallet(provider, network);
      const beneficiaryKeyHash = paymentKeyHashOf(beneficiary.address);

      // 1. Lock 5 ADA with a ten minute check-in interval.
      const lock = await owner.contract.lockVault({
        lovelace: 5_000_000n,
        beneficiary: beneficiaryKeyHash,
        intervalMs: 600_000n,
      });
      await lock.sign();
      await lock.submit();
      await confirmed(provider, lock.txHash);

      const lockedUtxo = await owner.contract.getVaultUtxo(lock.txHash);
      expect(lockedUtxo, "the lock tx should produce a vault UTxO").toBeDefined();
      const locked = parseVaultUtxo(lockedUtxo!);
      expect(locked.lovelace).toBe(5_000_000n);
      expect(locked.datum.beneficiary).toBe(beneficiaryKeyHash);
      expect(locked.datum.interval).toBe(600_000n);

      // 2. Heartbeat: check in with a validity upper bound one minute from
      // now, so the deadline moves to that bound plus the interval, later
      // than the original deadline.
      const heartbeat = await owner.contract.heartbeatVault(lockedUtxo!, {
        validUntilMs: Date.now() + 60_000,
      });
      await heartbeat.sign();
      await heartbeat.submit();
      await confirmed(provider, heartbeat.txHash);

      const continuedUtxo = await owner.contract.getVaultUtxo(heartbeat.txHash);
      expect(
        continuedUtxo,
        "the heartbeat tx should produce a continuing vault UTxO",
      ).toBeDefined();
      const continued = parseVaultUtxo(continuedUtxo!);
      expect(continued.lovelace).toBe(5_000_000n);
      expect(continued.datum.owner).toBe(locked.datum.owner);
      expect(continued.datum.beneficiary).toBe(beneficiaryKeyHash);
      expect(continued.datum.deadline).toBeGreaterThan(locked.datum.deadline);

      // 3. Cancel: the owner reclaims the vault.
      const cancel = await owner.contract.cancelVault(continuedUtxo!);
      await cancel.sign();
      await cancel.submit();
      await confirmed(provider, cancel.txHash);
      expect(cancel.txHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await owner.contract.getVaultUtxo(cancel.txHash)).toBeUndefined();

      // 4. Lock a second vault with a deadline a few seconds out, let it
      // expire with no heartbeat, and let the beneficiary claim it.
      const shortDeadline = BigInt(Date.now() + 20_000);
      const expiringLock = await owner.contract.lockVault({
        lovelace: 5_000_000n,
        beneficiary: beneficiaryKeyHash,
        intervalMs: 600_000n,
        deadlineMs: shortDeadline,
      });
      await expiringLock.sign();
      await expiringLock.submit();
      await confirmed(provider, expiringLock.txHash);

      const expiringUtxo = await owner.contract.getVaultUtxo(expiringLock.txHash);
      expect(expiringUtxo).toBeDefined();
      expect(parseVaultUtxo(expiringUtxo!).datum.deadline).toBe(shortDeadline);

      // Wait until the deadline has passed on the devnet clock, with a
      // margin for slot rounding and indexer lag.
      const waitMs = Number(shortDeadline) + 5_000 - Date.now();
      if (waitMs > 0) await wait(waitMs);

      const claim = await beneficiary.contract.claimVault(expiringUtxo!);
      await claim.sign();
      await claim.submit();
      await confirmed(provider, claim.txHash);
      expect(claim.txHash).toMatch(/^[0-9a-f]{64}$/);
      expect(await beneficiary.contract.getVaultUtxo(claim.txHash)).toBeUndefined();
    },
    300_000,
  );
});
