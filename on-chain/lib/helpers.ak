use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, OutputReference}

/// Test verification key hash for the vault owner (28 bytes).
pub const owner_key_hash =
  #"11111111111111111111111111111111111111111111111111111111"

/// Test verification key hash for the vault beneficiary (28 bytes).
pub const beneficiary_key_hash =
  #"22222222222222222222222222222222222222222222222222222222"

/// Test verification key hash for a third party who is neither (28 bytes).
pub const stranger_key_hash =
  #"33333333333333333333333333333333333333333333333333333333"

/// Test script hash standing in for the Legacy Vault script (28 bytes).
pub const vault_script_hash =
  #"44444444444444444444444444444444444444444444444444444444"

pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// The address of the vault script in tests: a script payment credential
/// with no stake credential, exactly as the off-chain code derives it.
pub fn vault_address() -> address.Address {
  address.from_script(vault_script_hash)
}

/// An output locked at the vault script address, carrying `datum` inline
/// and `lovelace` lovelace.
pub fn mock_vault_output(datum: Data, lovelace: Int) -> Output {
  Output {
    address: vault_address(),
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// The vault UTxO as a transaction input, at output reference index 0.
pub fn mock_vault_input(datum: Data, lovelace: Int) -> Input {
  Input {
    output_reference: mock_output_reference(0),
    output: mock_vault_output(datum, lovelace),
  }
}

/// A validity range with finite lower and upper bounds, both in POSIX
/// milliseconds. The upper bound is exclusive, as on chain in Plutus V3.
pub fn validity_between(lower: Int, upper: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lower), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: False,
    },
  }
}
