# Legacy Vault

**A dead man's switch for ADA inheritance, built on Cardano.**

If a wallet owner dies or loses access, their ADA is usually gone for good:
nobody else can sign, so nobody else can move it. Legacy Vault fixes that
without a custodian and without sharing a seed phrase. The owner locks ADA
in a vault naming a beneficiary, a deadline and a check-in interval. While
the owner keeps checking in, the deadline keeps moving forward. If the
deadline ever passes in silence, the beneficiary can claim the funds. The
owner can cancel and take everything back at any time.

Built for the Cardano DevEx Hackathon with the cardano-init stack: Aiken
on chain, MeshJS off chain, Yaci DevKit for the local devnet.

**Live simulation:** https://oceanwavye.github.io/cardano-devex-defi/

## How it works

1. **Lock.** The owner locks ADA at the vault script address with an inline
   datum: `{ owner, beneficiary, deadline, interval }`. The first deadline
   is one interval from now, for example 30 days.
2. **Heartbeat.** Before the deadline, the owner signs a check-in
   transaction. The validator checks the signature, checks the transaction
   is valid strictly before the deadline, and requires exactly one
   continuing vault output with the same owner, beneficiary and interval,
   the full locked value, and a new deadline pinned to the transaction's
   validity upper bound plus the interval.
3. **Claim.** If the deadline passes with no heartbeat, the beneficiary
   signs a claim transaction whose validity lower bound is at or after the
   deadline, and the funds are released to them.
4. **Cancel.** The owner can reclaim the vault at any time with one signed
   transaction, including after the deadline if they are still around.

| Redeemer    | Who signs   | When it is allowed                                   |
|-------------|-------------|------------------------------------------------------|
| `Heartbeat` | Owner       | Validity upper bound finite and before the deadline. |
| `Claim`     | Beneficiary | Validity lower bound finite and at or after the deadline. |
| `Cancel`    | Owner       | Any time.                                            |

The full protocol specification, including every validator rule and the
invariants, is in [spec/legacy-vault.md](spec/legacy-vault.md).

## Why it is safe

- **The beneficiary cannot be swapped.** A heartbeat must preserve the
  owner, beneficiary and interval exactly. Only the deadline may change,
  and only by the pinned rule: validity upper bound plus interval.
- **Funds cannot leak during a check-in.** Exactly one continuing output
  may return to the vault address, holding at least the locked lovelace
  and exactly the locked native tokens. Topping up is allowed; taking
  funds out, splitting the vault or duplicating it is not.
- **No early claim.** A claim must be signed by the beneficiary and must
  prove through its validity lower bound that the deadline has passed.
  Open-ended validity ranges fail on both heartbeat and claim, because
  they prove nothing about the current time.
- **The deadline only moves forward, and only in time.** A heartbeat after
  the deadline fails, and a heartbeat can never shorten the beneficiary's
  wait.

## Honest limits

- The beneficiary must know the vault exists, know which wallet to claim
  with, and still hold that key when the time comes. The protocol cannot
  notify anyone.
- Choosing the interval matters. The deadline is roughly the last check-in
  plus the interval, so a 30 day interval with a check-in every two weeks
  tolerates a missed check-in or a lost phone, while still releasing funds
  within about a month of true silence.
- If the owner loses their key but is alive, they cannot check in, and the
  beneficiary will be able to claim at the deadline. That is the switch
  working as designed.
- The datum is public. Anyone can see the locked amount, the deadline and
  both key hashes.
- This is a hackathon build for devnet and testnet use. It has not been
  audited and should not hold real funds on mainnet without a professional
  audit.

## Quick start

You need `just`, Aiken, Node.js and Yaci DevKit on your path. Then, from
the repository root:

```bash
just build    # build the validator, write blueprint/plutus.json, build off-chain
just test     # Aiken tests, off-chain tests, then the devnet integration test
```

`just test` is self-contained: it builds the blueprint, runs the Aiken
unit tests, runs the MeshJS unit tests, then spins up a throwaway Yaci
devnet, runs the full vault round-trip against it (lock, heartbeat,
cancel, and a beneficiary claim after a short deadline), and tears the
devnet down.

## Using the CLI

The off-chain CLI talks to a local devnet when one is running (start one
with `just -f devnet/Justfile dev`), and otherwise to Demeter's
Blockfrost-compatible API. Configuration lives in `.env` and
`off-chain/.env.local`; see `off-chain/.env.example`.

```bash
cd off-chain

# Lock 5 ADA for a beneficiary (key hash in hex, or a bech32 address)
# with a 30 day check-in interval.
npx tsx src/cli.ts lock <beneficiary> 5000000 30d

# Check in before the deadline (owner wallet). Use the lock tx hash,
# then the hash of each heartbeat transaction after that.
npx tsx src/cli.ts heartbeat <vaultTxHash>

# Claim an expired vault (beneficiary wallet).
npx tsx src/cli.ts claim <vaultTxHash>

# Cancel and reclaim the vault (owner wallet).
npx tsx src/cli.ts cancel <vaultTxHash>

# List every vault locked at the script address.
npx tsx src/cli.ts list
```

The same commands are available as `just -f off-chain/Justfile lock ...`,
`heartbeat`, `claim`, `cancel` and `list`.

## Using the library

The off-chain package is importable from a backend or a frontend. The
blueprint is bundled in at build time, so consumers never supply the
validator themselves.

```ts
import { LegacyVaultContract } from "cardano-devex-defi-off-chain";

const contract = new LegacyVaultContract({ provider, network, wallet });

// Lock 5 ADA with a 30 day check-in interval.
const lock = await contract.lockVault({
  lovelace: 5_000_000n,
  beneficiary: beneficiaryKeyHash,
  intervalMs: 30n * 86_400_000n,
});
await lock.sign();
await lock.submit();

// Later, before the deadline, the owner checks in.
const vaultUtxo = await contract.getVaultUtxo(lock.txHash);
const heartbeat = await contract.heartbeatVault(vaultUtxo!);
await heartbeat.sign();
await heartbeat.submit();
```

`claimVault` and `cancelVault` follow the same pattern, and `listVaults`
returns every well-formed vault at the script address with its decoded
datum. Datum and redeemer encoding helpers (`encodeVaultDatum`,
`decodeVaultDatum`, `encodeVaultRedeemer`) are exported for frontends that
want to display vault state.

## Frontend simulation

`frontend/index.html` (served from `docs/index.html` on GitHub Pages) is a
single self-contained page that explains the
vault and simulates the countdown: lock a simulated vault, heartbeat to
push the deadline forward, watch it expire at demo speed, then claim as the
beneficiary or cancel as the owner. It needs no build step and no wallet,
and it can be deployed on its own to any static host. It is a simulation
only: the real transactions are built by the off-chain library and CLI
above.

## Testing

- **On chain** (`just test-on-chain`): Aiken unit tests in
  `on-chain/validators/legacy_vault.ak` cover heartbeat success and top-up,
  heartbeat by a non-owner and by the beneficiary, heartbeat at and after
  the deadline, heartbeat reducing the locked value, changing the
  beneficiary, owner or interval, extending the deadline too far, failing
  to extend it, and missing or duplicated continuing outputs; claim after
  and at the deadline, claim before the deadline, and claim by a stranger
  or by the owner; cancel by the owner, a stranger and the beneficiary;
  and spending with no datum.
- **Off chain** (`just test-off-chain`): datum and redeemer encoding
  round-trips, script address derivation, and builder guards that reject a
  heartbeat which would not extend the deadline and a claim dated before
  the deadline, with clear messages instead of on-chain failures.
- **Devnet integration** (`just test-integration`): a real Yaci devnet
  round-trip. The owner locks a vault, heartbeats and sees the deadline
  move forward with the value intact, then cancels. A second vault is
  locked with a deadline seconds in the future, left to expire, and
  claimed by the beneficiary. The devnet clock tracks real time, so the
  claim path is exercised honestly rather than simulated.

## Architecture

```
cardano-devex-defi/
├── Justfile                    # task orchestration: build, test, clean
├── on-chain/                   # Aiken validator and unit tests
│   ├── validators/legacy_vault.ak
│   └── lib/helpers.ak          # shared test helpers
├── off-chain/                  # MeshJS bindings, CLI and tests
│   └── src/contract.ts         # LegacyVaultContract, datum encoding
├── devnet/                     # Yaci DevKit local devnet and smoke test
├── frontend/index.html         # single file simulation page, no build step
├── blueprint/plutus.json       # CIP-57 blueprint, the on-chain to off-chain contract
├── spec/legacy-vault.md        # protocol specification
└── README.md
```

The components compose through two seams, as cardano-init intends: the
blueprint in `blueprint/plutus.json` is the only contract between the
on-chain and off-chain code, and the root `.env` is the only connection
seam between the devnet and its consumers. Each component builds and tests
on its own with `just -f <dir>/Justfile build` and `test`.

## Network

The active network is controlled by `CARDANO_NETWORK` in `.env` (`preview`,
`preprod` or `mainnet`). When a local devnet is running it publishes
`INDEXER_URL` into `.env` and the off-chain code uses it automatically;
otherwise it falls back to Demeter's Blockfrost-compatible API, which needs
`DEMETER_API_KEY` in `off-chain/.env.local`. Please use a throwaway test
wallet and test funds only: this build is not audited.
