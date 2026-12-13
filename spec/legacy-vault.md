# Legacy Vault protocol

## Overview

Legacy Vault is a dead man's switch for ADA inheritance. An **owner** locks
ADA at a script address together with an inline datum naming a
**beneficiary**, a **deadline** and a check-in **interval**. While the owner
keeps checking in, each **heartbeat** transaction pushes the deadline
forward and the funds stay locked. If the deadline passes with no heartbeat,
the beneficiary may **claim** the funds. The owner may **cancel** and
reclaim the vault at any time.

The problem it solves: if a wallet owner dies or loses access, their ADA is
usually gone for good, because nobody else can sign. Legacy Vault moves the
decision on chain. The owner proves they are still around by signing a
heartbeat now and then; silence, measured by the deadline, is what releases
the funds to the beneficiary. No custodian, no shared seed phrase, no trust
in a third party staying honest or staying in business.

## Actors

| Actor       | Role                                                                 |
|-------------|----------------------------------------------------------------------|
| Owner       | Locks the funds, sends heartbeats, may cancel at any time.           |
| Beneficiary | Claims the funds if the deadline passes with no heartbeat.           |
| Anyone      | May observe vaults at the script address; cannot move the funds.     |

## Assets

- **Locked value**: lovelace locked at the `legacy_vault` script address.
  Native tokens may also sit in the vault; a heartbeat must preserve them
  exactly, and claim or cancel releases everything to the signer.
- There is no minting policy and no token. The validator takes no
  parameters, so every vault shares one script address and vaults are told
  apart by their datums.

## Validator

### `legacy_vault` (spending validator)

Parameters: none.

Datum, stored inline on the locked UTxO, as the Aiken record `VaultDatum`
(constructor 0):

| Field         | Type                | Meaning                                             |
|---------------|---------------------|-----------------------------------------------------|
| `owner`       | VerificationKeyHash | Who may heartbeat and cancel.                       |
| `beneficiary` | VerificationKeyHash | Who may claim after the deadline.                   |
| `deadline`    | Int (POSIX ms)      | Claim opens at this time if no heartbeat lands.     |
| `interval`    | Int (milliseconds)  | How far each heartbeat pushes the deadline forward. |

Redeemer, as the Aiken type `VaultRedeemer`:

| Redeemer    | Constructor | Who must sign | Time rule                                        |
|-------------|-------------|---------------|--------------------------------------------------|
| `Heartbeat` | 0           | Owner         | Validity upper bound finite and before deadline. |
| `Claim`     | 1           | Beneficiary   | Validity lower bound finite and at or after deadline. |
| `Cancel`    | 2           | Owner         | None.                                            |

Rules per redeemer:

**Heartbeat**

1. The owner is among the transaction's extra signatories.
2. The interval is positive.
3. The validity range has a finite upper bound, strictly before the
   current deadline. An open-ended validity range proves nothing about the
   current time, so it fails. A heartbeat after the deadline fails for the
   same reason: once the deadline has passed, only claim and cancel remain.
4. Exactly one output returns to the vault script address: the continuing
   output. Zero would let the funds leave during a check-in; two or more
   would let the vault be split or duplicated. One vault per heartbeat
   transaction is a deliberate restriction.
5. The continuing output carries an inline datum identical to the input
   datum except for the deadline: same owner, same beneficiary, same
   interval. A heartbeat can never swap the beneficiary.
6. The new deadline equals the validity upper bound plus the interval, so
   one check-in cannot push the deadline arbitrarily far into the future.
   The new deadline must also be later than the current deadline, so a
   heartbeat can never shorten the beneficiary's wait.
7. The continuing output holds at least the locked lovelace (topping up is
   allowed, taking funds out is not) and exactly the locked native tokens.

**Claim**

1. The beneficiary is among the extra signatories.
2. The validity range has a finite lower bound at or after the deadline,
   proving the deadline has passed. A claim before the deadline, or with
   no lower bound, fails.
3. No continuing output is required. The funds are released to the
   beneficiary's wallet as transaction change by the off-chain builder.

**Cancel**

1. The owner is among the extra signatories. That is the only rule: the
   owner can always reclaim their own vault, including after the deadline
   if they are still around to sign. If both a late cancel and a claim are
   possible, whichever transaction lands first wins, which is the correct
   outcome when the owner turns out to be alive after all.

Any other spend fails, including a spend with a missing or malformed datum.

## Transactions

### Lock

|         |                                                                 |
|---------|-----------------------------------------------------------------|
| Inputs  | The owner's funding UTxOs.                                      |
| Outputs | The locked lovelace at the script address, with the inline datum. The first deadline defaults to now plus the interval. |
| Signer  | Owner (as payer).                                               |

### Heartbeat

|         |                                                                 |
|---------|-----------------------------------------------------------------|
| Inputs  | The vault UTxO, plus the owner's funding UTxOs for fees.        |
| Outputs | One continuing vault output with the advanced deadline and at least the locked value. |
| Validity| Upper bound before the current deadline. The new deadline is the upper bound plus the interval. |
| Signer  | Owner, as a required signer (extra signatory).                  |

### Claim

|         |                                                                 |
|---------|-----------------------------------------------------------------|
| Inputs  | The vault UTxO, plus the beneficiary's funding UTxOs for fees and collateral. |
| Outputs | The released funds to the beneficiary.                          |
| Validity| Lower bound at or after the deadline.                           |
| Signer  | Beneficiary, as a required signer.                              |

### Cancel

|         |                                                                 |
|---------|-----------------------------------------------------------------|
| Inputs  | The vault UTxO, plus the owner's funding UTxOs for fees.        |
| Outputs | The released funds to the owner.                                |
| Signer  | Owner, as a required signer.                                    |

## Invariants

1. **Funds move only three ways.** Value leaves the script address only by
   claim (beneficiary, after the deadline) or cancel (owner, any time). A
   heartbeat returns the full value to the script address.
2. **The beneficiary cannot be changed.** Every heartbeat preserves the
   owner, beneficiary and interval exactly; only the deadline moves, and
   only by the pinned rule.
3. **The deadline only moves forward, and only before it expires.** Each
   heartbeat sets the deadline to the validity upper bound plus the
   interval, strictly later than before, and heartbeats stop working once
   the deadline passes.
4. **No early claim.** A claim transaction must prove, through its validity
   lower bound, that the deadline has passed, and must be signed by the
   beneficiary. The owner cannot claim, and a stranger cannot claim.
5. **No silent drain.** A heartbeat cannot reduce the locked lovelace or
   drop native tokens, and cannot split the vault into several outputs.

## Choosing the interval

The deadline after a heartbeat is roughly the check-in time plus the
interval, so the interval is the longest silence the vault tolerates.
Checking in early is allowed but only extends the deadline to the check-in
time plus the interval, so the sensible rhythm is to check in well before
each deadline, for example every half interval. A 30 day interval with a
check-in every two weeks tolerates a missed check-in, a lost phone and a
holiday, while still releasing funds within about a month of true silence.
Too short an interval risks an accidental release; too long an interval
makes the beneficiary wait. There is no on-chain minimum or maximum beyond
a positive interval, because the right value depends on the family, not the
protocol.

## Honest limits

- **Silence is ambiguous.** The protocol cannot distinguish death from a
  lost phone, incapacity, or forgetfulness. The interval is the only
  protection.
- **Cancel races claim after the deadline.** Cancel is allowed at any
  time, including after expiry, so after the deadline the first of the
  owner's cancel and the beneficiary's claim to land wins.
- The beneficiary must know the vault exists, know which wallet to claim
  with, and still hold that key when the time comes. The protocol cannot
  notify anyone.
- **Claiming needs fees and collateral** in the beneficiary's wallet, or
  a third party paying them while the beneficiary signs. An empty
  beneficiary wallet cannot claim unaided.
- **Heartbeats cost fees and can be too early.** A heartbeat whose
  validity upper bound plus interval is not later than the current
  deadline fails on chain and is rejected by the off-chain builder with a
  clear message.
- One beneficiary, no splits, no backup beneficiary, no partial claims,
  and one vault per heartbeat transaction.
- If the owner loses their key but is alive, they cannot heartbeat or
  cancel, and the beneficiary will be able to claim at the deadline.
  That is the switch working as designed, and it is why the interval
  matters.
- The owner and beneficiary are key hashes, not identities. Nothing on
  chain proves who they are, and the datum is public: anyone can see the
  locked amount, the deadline and both key hashes.
- A heartbeat transaction that is signed but never submitted proves
  nothing. Only landed transactions move the deadline.
- This is a hackathon build for devnet and testnet use. It has not been
  audited, and it should not hold real funds on mainnet without a
  professional audit and a careful review of the off-chain code.

## Safety roadmap

Roadmap, not built. These are the layers a production version needs
around the validator, in the order they should ship:

1. **Reminders before the deadline.** Email, SMS and push nudges to the
   owner at half interval, then daily in the final week, so silence
   means something before it triggers anything.
2. **Grace period.** A second, shorter window after the deadline during
   which only the owner can act, before the beneficiary claim opens.
3. **Second contact.** A named person who is alerted when a deadline is
   missed and can reach the owner through other channels.
4. **Beneficiary instruction pack.** A printable document the owner
   gives the beneficiary now: what the vault is, which wallet claims,
   how to get fees and collateral, and who to call.
5. **Backup beneficiary.** A fallback key hash that can claim if the
   primary beneficiary never does within a further window.

## Implementation

- Validator: `on-chain/validators/legacy_vault.ak` (Aiken, Plutus V3), with
  unit tests in the same file covering every rule above.
- Transactions: `off-chain/src/contract.ts` (MeshJS), with datum and
  redeemer encoding tests and a devnet integration test that locks,
  heartbeats, cancels, and claims an expired vault.
- Compiled validator: `blueprint/plutus.json` (CIP-57 blueprint), produced
  by the on-chain build and bundled into the off-chain library.
