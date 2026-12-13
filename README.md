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
(a browser simulation with an event log, not wallet connected; the real
transactions are built by the off-chain library and CLI below)

## Proof it works

Verified by running the full suite, not by assertion:

- **23 Aiken checks, 0 errors** (`aiken check` in `on-chain/`): heartbeat,
  claim and cancel rules, including the attack cases: early claim, wrong
  signer, beneficiary swap, value drain, duplicated continuing output,
  open-ended validity, and spending with no datum.
- **8 off-chain unit tests** (MeshJS): datum and redeemer encoding
  round-trips, script address derivation, and builder guards that reject a
  too-early heartbeat and an early claim with clear messages.
- **Devnet round trip** (Yaci DevKit): lock 5 ADA, heartbeat and verify
  the deadline moved with value and parties intact, cancel; then lock a
  second vault with a deadline 20 seconds out, wait for expiry, and claim
  as the beneficiary. The devnet clock tracks real time, so the claim path
  is exercised honestly.

Reproduce all of it from the repository root:

```bash
just test
```

The validator takes no parameters, so every vault shares one script
address per network, derived from `blueprint/plutus.json` by
`LegacyVaultContract.getScriptAddress()`:

- Preview and preprod: `addr_test1wz7384j5udz56rgg5a0tcpsv034axvzgrn662f7j0e8na5crpnk7q`
- Mainnet: `addr1wx7384j5udz56rgg5a0tcpsv034axvzgrn662f7j0e8na5ccf8239`

Plainly stated: there is no public testnet deployment yet, so there are
no preview transaction hashes to link. The evidence today is the test
suite above, which any judge can rerun. A preview deployment with public
transaction hashes is the first post-hackathon step.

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

Named here so nobody has to discover them the hard way:

- **Silence is ambiguous.** The switch cannot distinguish death from a
  lost phone, a hospital stay, or plain forgetfulness. The interval is
  the only protection, which is why choosing it matters: a 30 day
  interval with a check-in every two weeks tolerates a missed check-in,
  while still releasing funds within about a month of true silence.
- **Cancel races claim after the deadline.** The owner can cancel at any
  time, including after expiry, so after the deadline whichever of the
  owner's cancel and the beneficiary's claim lands first wins. The
  beneficiary's right is certain only once their claim is on chain.
- **Nobody is notified.** The beneficiary must know the vault exists,
  know which wallet to claim with, and still hold that key. The protocol
  cannot contact anyone.
- **Claiming costs money.** A script spend needs transaction fees and
  collateral from the beneficiary's wallet. A beneficiary with an empty
  wallet cannot claim until someone funds it. The intended answer is a
  third party paying fees and collateral while the beneficiary only
  signs; the datum check only requires the beneficiary's signature.
- **Heartbeats cost fees and can be too early.** Each check-in is a real
  transaction. Checking in too early fails, because the new deadline
  (check-in time plus interval) would not move forward. The sensible
  rhythm is checking in well before each deadline, for example every
  half interval.
- **One beneficiary, one vault at a time.** No splits among children, no
  backup beneficiary, no partial claims, and one vault per heartbeat
  transaction. Real estates are messier than this datum.
- **The datum is public.** Anyone can see the locked amount, the
  deadline and both key hashes at the script address.
- **Lost owner key means eventual claim.** If the owner loses their key
  but is alive, they cannot check in, and the beneficiary will be able
  to claim at the deadline. That is the switch working as designed.
- **Not audited.** This is a hackathon build for devnet and testnet use.
  It should not hold real funds on mainnet without a professional audit.

The spec carries a safety roadmap (reminders, grace period, second
contact, beneficiary instruction pack, backup beneficiary), clearly
marked as roadmap, not built.

## Quick start

You need `just`, Aiken, Node.js and Yaci DevKit on your path. No `.env`
file is required: the code defaults to the preview network and tolerates
its absence. Copy `.env.example` to `.env` only if you want to override
the network or endpoints. Then, from the repository root:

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
Blockfrost-compatible API. Configuration lives in an optional root `.env` (copy `.env.example`)
and `off-chain/.env.local` for secrets; see `off-chain/.env.example`.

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

`frontend/index.html` is the source page; `docs/index.html` is the copy
GitHub Pages serves. After editing the frontend, run `just sync-docs`
(or `scripts/sync-docs.sh`) so the two stay byte-identical. It is a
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
├── docs/index.html             # GitHub Pages copy, kept in sync by just sync-docs
├── scripts/sync-docs.sh        # copies frontend/index.html to docs/index.html
├── blueprint/plutus.json       # CIP-57 blueprint, the on-chain to off-chain contract
├── spec/legacy-vault.md        # protocol specification
├── pitch.pdf                   # hackathon pitch deck
├── LICENSE                     # MIT
├── .env.example                # optional local config template, no secrets
├── .github/workflows/ci.yml    # Aiken checks on push and pull request
└── README.md
```

The components compose through two seams, as cardano-init intends: the
blueprint in `blueprint/plutus.json` is the only contract between the
on-chain and off-chain code, and an optional root `.env` (see `.env.example`) is the connection
seam between the devnet and its consumers; it is gitignored and the code
tolerates its absence. Each component builds and tests
on its own with `just -f <dir>/Justfile build` and `test`.

## Network

The active network is controlled by `CARDANO_NETWORK` in an optional
root `.env` (`preview`, `preprod` or `mainnet`; copy `.env.example` to
create one, the default is preview). When a local devnet is running it
publishes `INDEXER_URL` into `.env` and the off-chain code uses it
automatically;
otherwise it falls back to Demeter's Blockfrost-compatible API, which needs
`DEMETER_API_KEY` in `off-chain/.env.local`. Please use a throwaway test
wallet and test funds only: this build is not audited.
