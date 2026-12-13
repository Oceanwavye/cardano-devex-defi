use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/assets
use cardano/transaction.{InlineDatum, OutputReference, Transaction, placeholder}
use helpers.{
  beneficiary_key_hash, mock_output_reference, mock_vault_input,
  mock_vault_output, owner_key_hash, stranger_key_hash, validity_between,
}

// Legacy Vault: a dead man's switch for ADA inheritance.
//
// The owner locks ADA at the script address with an inline datum naming
// themselves, a beneficiary, a deadline and a check-in interval. While the
// owner keeps checking in (Heartbeat) the deadline keeps moving forward and
// the funds stay locked. If the deadline passes with no check-in, the
// beneficiary may Claim. The owner may Cancel and reclaim the vault at any
// time. See spec/legacy-vault.md for the full protocol specification.

/// The vault datum, stored inline on the locked UTxO.
///
/// `deadline` and `interval` are POSIX times in milliseconds. The deadline
/// is the moment after which the beneficiary may claim; the interval is how
/// far each heartbeat pushes the deadline forward.
pub type VaultDatum {
  owner: VerificationKeyHash,
  beneficiary: VerificationKeyHash,
  deadline: Int,
  interval: Int,
}

/// The three ways a vault UTxO can be spent.
///
/// Constructor indices are part of the off-chain encoding: Heartbeat is 0,
/// Claim is 1 and Cancel is 2. Do not reorder.
pub type VaultRedeemer {
  Heartbeat
  Claim
  Cancel
}

validator legacy_vault {
  spend(
    datum: Option<VaultDatum>,
    redeemer: VaultRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    // A vault without a well-formed inline datum can never be spent. The
    // typed datum also means malformed datum data fails before this runs.
    expect Some(vault) = datum
    let signed_by = fn(key_hash) { list.has(tx.extra_signatories, key_hash) }
    when redeemer is {
      Heartbeat -> {
        // Only the owner can check in.
        expect signed_by(vault.owner)
        // The interval must be positive, or a heartbeat could move the
        // deadline backwards or not at all.
        expect vault.interval > 0
        // The transaction must carry a finite validity upper bound, and the
        // whole transaction must be valid strictly before the deadline.
        // An open-ended validity range proves nothing about "now", so it
        // fails here. A heartbeat after the deadline therefore fails too:
        // once the deadline has passed, only Claim and Cancel remain.
        expect Finite(valid_until) = tx.validity_range.upper_bound.bound_type
        expect valid_until < vault.deadline
        // Find this vault's own input to learn its address and locked value.
        expect Some(own_input) = list.find(
          tx.inputs,
          fn(input) { input.output_reference == own_ref },
        )
        // Exactly one continuing output may return to the vault address.
        // Zero would let the funds leave during a heartbeat; two or more
        // would let the vault be split or duplicated. One vault per
        // heartbeat transaction is a deliberate restriction.
        expect [continuing] = list.filter(
          tx.outputs,
          fn(output) { output.address == own_input.output.address },
        )
        // The continuing output must carry the next vault datum inline.
        expect InlineDatum(continuing_data) = continuing.datum
        expect next_vault: VaultDatum = continuing_data
        // Nothing about the vault may change except the deadline: same
        // owner, same beneficiary, same interval. This is what stops a
        // heartbeat from quietly swapping the beneficiary.
        expect next_vault.owner == vault.owner
        expect next_vault.beneficiary == vault.beneficiary
        expect next_vault.interval == vault.interval
        // The new deadline is pinned to the transaction's validity upper
        // bound plus the interval, so the owner cannot push it arbitrarily
        // far into the future in a single check-in. It must also be later
        // than the current deadline, so a heartbeat can never shorten the
        // beneficiary's wait.
        expect next_vault.deadline == valid_until + vault.interval
        expect next_vault.deadline > vault.deadline
        // The locked value must survive the heartbeat: lovelace may only
        // grow (topping up is allowed, taking funds out is not) and any
        // native tokens locked in the vault must be preserved exactly.
        assets.match(
          continuing.value,
          own_input.output.value,
          fn(continuing_lovelace, locked_lovelace) {
            continuing_lovelace >= locked_lovelace
          },
        )
      }
      Claim -> {
        // Only the named beneficiary can claim.
        expect signed_by(vault.beneficiary)
        // The transaction must carry a finite validity lower bound at or
        // after the deadline, proving the deadline has passed. A claim
        // before the deadline, or with no lower bound at all, fails.
        expect Finite(valid_from) = tx.validity_range.lower_bound.bound_type
        valid_from >= vault.deadline
      }
      Cancel ->
        // The owner can always reclaim their own vault, at any time,
        // including after the deadline if they are still around to sign.
        signed_by(vault.owner)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
//
// Times are small POSIX millisecond values chosen for readability: the vault
// deadline is 100000 and the check-in interval is 50000, so a heartbeat
// valid until 60000 moves the deadline to 110000.

const test_deadline = 100000

const test_interval = 50000

const test_lovelace = 5000000

fn test_datum() -> VaultDatum {
  VaultDatum {
    owner: owner_key_hash,
    beneficiary: beneficiary_key_hash,
    deadline: test_deadline,
    interval: test_interval,
  }
}

fn test_datum_data(datum: VaultDatum) -> Data {
  let data: Data = datum
  data
}

// A heartbeat transaction signed by `signer`, valid between `lower` and
// `upper`, returning `continuing_lovelace` to the vault with `next_datum`.
fn heartbeat_tx(
  signer: VerificationKeyHash,
  lower: Int,
  upper: Int,
  next_datum: VaultDatum,
  continuing_lovelace: Int,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_vault_input(test_datum_data(test_datum()), test_lovelace)],
    outputs: [
      mock_vault_output(test_datum_data(next_datum), continuing_lovelace),
    ],
    validity_range: validity_between(lower, upper),
    extra_signatories: [signer],
  }
}

fn next_datum_after(upper: Int) -> VaultDatum {
  VaultDatum { ..test_datum(), deadline: upper + test_interval }
}

test heartbeat_succeeds() {
  let tx = heartbeat_tx(
    owner_key_hash,
    0,
    60000,
    next_datum_after(60000),
    test_lovelace,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_with_top_up_succeeds() {
  // Topping the vault up during a check-in is allowed.
  let tx = heartbeat_tx(
    owner_key_hash,
    0,
    60000,
    next_datum_after(60000),
    test_lovelace + 1000000,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_by_non_owner_fails() fail {
  let tx = heartbeat_tx(
    stranger_key_hash,
    0,
    60000,
    next_datum_after(60000),
    test_lovelace,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_by_beneficiary_fails() fail {
  // The beneficiary cannot keep the vault alive on the owner's behalf.
  let tx = heartbeat_tx(
    beneficiary_key_hash,
    0,
    60000,
    next_datum_after(60000),
    test_lovelace,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_after_deadline_fails() fail {
  // Validity upper bound after the deadline: too late to check in.
  let tx = heartbeat_tx(
    owner_key_hash,
    test_deadline,
    test_deadline + 10000,
    next_datum_after(test_deadline + 10000),
    test_lovelace,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_at_deadline_fails() fail {
  // The upper bound must be strictly before the deadline.
  let tx = heartbeat_tx(
    owner_key_hash,
    0,
    test_deadline,
    next_datum_after(test_deadline),
    test_lovelace,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_reducing_value_fails() fail {
  // A heartbeat must not let lovelace leak out of the vault.
  let tx = heartbeat_tx(
    owner_key_hash,
    0,
    60000,
    next_datum_after(60000),
    test_lovelace - 1,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_changing_beneficiary_fails() fail {
  let swapped = VaultDatum {
    ..next_datum_after(60000),
    beneficiary: stranger_key_hash,
  }
  let tx = heartbeat_tx(owner_key_hash, 0, 60000, swapped, test_lovelace)
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_changing_owner_fails() fail {
  let swapped = VaultDatum {
    ..next_datum_after(60000),
    owner: stranger_key_hash,
  }
  let tx = heartbeat_tx(owner_key_hash, 0, 60000, swapped, test_lovelace)
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_changing_interval_fails() fail {
  let changed = VaultDatum { ..next_datum_after(60000), interval: 999999999 }
  let tx = heartbeat_tx(owner_key_hash, 0, 60000, changed, test_lovelace)
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_extending_deadline_too_far_fails() fail {
  // The new deadline is pinned to validity upper bound plus interval. A
  // heartbeat claiming a deadline far beyond that fails.
  let greedy = VaultDatum {
    ..test_datum(),
    deadline: test_deadline + 999999999,
  }
  let tx = heartbeat_tx(owner_key_hash, 0, 60000, greedy, test_lovelace)
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_not_extending_deadline_fails() fail {
  // Checking in very early with a short remaining window must not move the
  // deadline backwards: 10000 + 50000 = 60000 is before the current
  // deadline of 100000, so this heartbeat fails.
  let tx = heartbeat_tx(
    owner_key_hash,
    0,
    10000,
    next_datum_after(10000),
    test_lovelace,
  )
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_without_continuing_output_fails() fail {
  // A heartbeat that sends the funds elsewhere instead of back to the
  // vault address fails: there is no continuing output.
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_vault_input(test_datum_data(test_datum()), test_lovelace)],
    outputs: [],
    validity_range: validity_between(0, 60000),
    extra_signatories: [owner_key_hash],
  }
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

test heartbeat_with_two_continuing_outputs_fails() fail {
  // Splitting the vault into two continuing outputs fails, even if each
  // one looks correct on its own.
  let continuing = mock_vault_output(
    test_datum_data(next_datum_after(60000)),
    test_lovelace,
  )
  let tx = Transaction {
    ..placeholder,
    inputs: [mock_vault_input(test_datum_data(test_datum()), test_lovelace)],
    outputs: [continuing, continuing],
    validity_range: validity_between(0, 60000),
    extra_signatories: [owner_key_hash],
  }
  legacy_vault.spend(
    Some(test_datum()),
    Heartbeat,
    mock_output_reference(0),
    tx,
  )
}

fn claim_tx(signer: VerificationKeyHash, lower: Int, upper: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_vault_input(test_datum_data(test_datum()), test_lovelace)],
    outputs: [],
    validity_range: validity_between(lower, upper),
    extra_signatories: [signer],
  }
}

test claim_after_deadline_succeeds() {
  let tx = claim_tx(
    beneficiary_key_hash,
    test_deadline + 1,
    test_deadline + 100000,
  )
  legacy_vault.spend(Some(test_datum()), Claim, mock_output_reference(0), tx)
}

test claim_at_deadline_succeeds() {
  // A lower bound exactly at the deadline is enough.
  let tx = claim_tx(beneficiary_key_hash, test_deadline, test_deadline + 100000)
  legacy_vault.spend(Some(test_datum()), Claim, mock_output_reference(0), tx)
}

test claim_before_deadline_fails() fail {
  let tx = claim_tx(beneficiary_key_hash, 0, test_deadline - 1)
  legacy_vault.spend(Some(test_datum()), Claim, mock_output_reference(0), tx)
}

test claim_by_non_beneficiary_fails() fail {
  let tx = claim_tx(
    stranger_key_hash,
    test_deadline + 1,
    test_deadline + 100000,
  )
  legacy_vault.spend(Some(test_datum()), Claim, mock_output_reference(0), tx)
}

test claim_by_owner_fails() fail {
  // The owner cannot use Claim; Cancel is the owner's path.
  let tx = claim_tx(owner_key_hash, test_deadline + 1, test_deadline + 100000)
  legacy_vault.spend(Some(test_datum()), Claim, mock_output_reference(0), tx)
}

fn cancel_tx(signer: VerificationKeyHash) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_vault_input(test_datum_data(test_datum()), test_lovelace)],
    outputs: [],
    extra_signatories: [signer],
  }
}

test cancel_by_owner_succeeds() {
  let tx = cancel_tx(owner_key_hash)
  legacy_vault.spend(Some(test_datum()), Cancel, mock_output_reference(0), tx)
}

test cancel_by_non_owner_fails() fail {
  let tx = cancel_tx(stranger_key_hash)
  legacy_vault.spend(Some(test_datum()), Cancel, mock_output_reference(0), tx)
}

test cancel_by_beneficiary_fails() fail {
  let tx = cancel_tx(beneficiary_key_hash)
  legacy_vault.spend(Some(test_datum()), Cancel, mock_output_reference(0), tx)
}

test spend_without_datum_fails() fail {
  let tx = cancel_tx(owner_key_hash)
  legacy_vault.spend(None, Cancel, mock_output_reference(0), tx)
}
