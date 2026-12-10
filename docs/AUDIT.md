# Audit notes: the post-quantum design of our contracts

Mizuhiki's six contracts (`contracts/src`, deployed on `qorechain-diana`; addresses in the [README](../README.md#contracts-on-qorechain-testnet))
take authority from an account's ML-DSA-87 signature, never from the EVM sender; the one with no signed calls,
EscrowDepositAddresses, can only move what reached a one-time address into the escrow entry its terms fix, or back to the
buyer. This page maps every call to
QoreChain's PQC precompiles to what it protects and the tests that cover it, as the fest FAQ asks. The full review,
with every finding of four independent review rounds, Slither, mutation testing and the QoreChain Dashboard auditor,
is in [SECURITY_REVIEW.md](../SECURITY_REVIEW.md). Every algorithm the code uses, with the file and line, is in the
cryptography bill of materials ([docs/cbom](cbom/README.md): a CycloneDX 1.6 CBOM made with QoreScan, checked in CI by
`pnpm cbom:check`), and how each could be replaced is in its [crypto-agility statement](cbom/crypto-agility.md).

## Where the precompiles are called

| Call                                                                       | What it protects                                                                                                                                                                                                                                                                                                                                                                               | Tests                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pqcKeyStatus` (`0x…0a02`) in [`_pqKey`](../contracts/src/PqAuth.sol#L57)  | Reads the signer's registered key. Refuses an account with no key, a key of another algorithm or size, or a key registered without proof of possession, so nobody can act for an account whose post-quantum key is not really its own. The answer's length is checked before decoding: an inactive precompile answers success with empty data.                                                 | `Registry.t.sol`: `test_unregistered_or_unproven_key_reverts`, `test_a_key_of_another_algorithm_or_size_is_refused`, `test_inactive_precompile_reverts`; `AnchorBook.t.sol`: `test_unregistered_or_unproven_keys_are_refused`                                                                                                                                                              |
| `pqcVerify` (`0x…0a01`) in [`_authorise`](../contracts/src/PqAuth.sol#L75) | Verifies the ML-DSA-87 signature over a fixed prefix and the action digest: domain, chain id, this contract, the signer, its nonce, a deadline at most an hour ahead, and the action. A forged, copied, replayed, expired or retargeted signature is refused; the nonce is spent only on success. A signature of the wrong length is refused before the precompile is asked.                   | `Authority.t.sol`: every one of the 19 signed functions refused five ways (forged, another action, expired, too far ahead, replayed); `Events.t.sol`: `test_a_wrong_length_signature_is_refused_before_the_precompile_is_trusted`; `Registry.t.sol`: `test_an_inactive_verify_precompile_refuses_everything`; `Vectors.t.sol`: signatures made by the app's own code, replayed in Solidity |
| Both, in [`_pqcAnswers`](../contracts/src/PqAuth.sol#L47)                  | Tells a silent precompile from a refusal. CapsuleVault uses it so that an outage of QoreChain's post-quantum service never opens a capsule: [`finalize`](../contracts/src/CapsuleVault.sol#L295) records the outage instead of releasing, and [`noteOutage`](../contracts/src/CapsuleVault.sol#L312) lets anyone record a real one. Nothing opens until a day after the service answers again. | `Capsule.t.sol`: `test_releases_wait_through_a_key_service_outage_and_a_day_after`, `test_anyone_can_record_an_outage_but_only_a_real_one`, `test_a_silent_signature_check_alone_is_an_outage_too`, `test_an_outage_cannot_be_faked_by_starving_the_check_of_gas`; invariant 10 in `test/invariant/Invariants.t.sol`                                                                       |
| `_pqKey` in [`transferRoom`](../contracts/src/MizuhikiRegistry.sol#L279)   | A room goes only to an account with a registered, proven key, so a typo or a key-less address cannot lock a room.                                                                                                                                                                                                                                                                              | `Authority.t.sol` `test_transferRoom`; the live suite's "handing the room to an address with no post-quantum key" (refused: `NoPqKey`)                                                                                                                                                                                                                                                     |

`_authorise` is called by every function that acts for an account: in
[MizuhikiRegistry](../contracts/src/MizuhikiRegistry.sol) (claim, release, primary name, card, register, create room,
rotate room, set role, transfer room, close room, publish), [CapsuleVault](../contracts/src/CapsuleVault.sol) (create,
guardians, check-in, reject, release now, cancel, request), [AnchorBook](../contracts/src/AnchorBook.sol) (anchor),
[ShopEscrow](../contracts/src/ShopEscrow.sol) (deliver, refund) and [RecoveryVault](../contracts/src/RecoveryVault.sol)
(set contacts, approve, veto). Calls that need no signature can only do what the stored state already fixes: `commit` (a
name reservation that names its owner inside a hash), CapsuleVault's and RecoveryVault's `finalize` (on time alone,
paying no one), ShopEscrow's `deposit` (the payer's own coins), `release`, `refundUndelivered` and `claimRefund` (paid
only to the seller or the buyer's refund address the entry names; a guaranteed refund needs the buyer's secret), and
RecoveryVault's `open` (an attempt the contacts must still approve and the owner can veto).

## How it is tested

- 407 Foundry tests, 22 of them invariants (`pnpm test:contracts`); the other 385 also run with real ML-DSA-87 keys and signatures made
  by QoreSign through `vm.ffi` (`pnpm test:contracts:realsig`), and a deep profile at 20,000 fuzz runs.
- Mutation testing: every mutant that was not equivalent is caught; the score and each class of survivor are in
  SECURITY_REVIEW.md.
- On chain: `pnpm --filter @mizuhiki/testnet contracts:live` attacks the deployed contracts with real keys against the
  real precompiles (102 checks across all six contracts, 61 attacks refused, 24 as real transactions), and `pnpm verify` checks the deployed code
  byte for byte against this source on both QoreChain nodes.

## The Dashboard auditor (QCAI)

The auditor read the first release of `MizuhikiRegistry` with an EVM setting and scored it 85 of 100; quantum readiness
is "Not scored" for EVM settings, as the FAQ says. Each of its findings is answered in SECURITY_REVIEW.md ("QCAIA
results"): the high (room roles) and medium (commit sum overflow) are not defects, with the tests that show it; the low
(name loop) is bounded by the length check.

The second release of `MizuhikiRegistry` was put through the auditor again (flattened source in
[`audit/source`](audit/source/MizuhikiRegistry.flat.sol), report in
[`audit/qcai/MizuhikiRegistry-qcai.pdf`](audit/qcai/MizuhikiRegistry-qcai.pdf)): 85 of 100, the same four findings.
Its high, that `transferRoom` does not check the new owner has a post-quantum key, is not so: `transferRoom` calls
[`_pqKey`](../contracts/src/MizuhikiRegistry.sol#L279) on the new owner and reverts with `NoPqKey`, covered by
`Registry.t.sol` `test_a_room_is_only_handed_to_an_account_that_can_sign`, a fuzz test in `Fuzz.t.sol`, and the live
suite's refused transfer to a key-less address. Its low (two
callers racing for one commitment) is the intended behaviour: a commitment names its owner inside its hash, so only one
claim can succeed and the other reverts without effect. CapsuleVault was also run once (82 of 100). Its high, that anyone may call `finalize`, is by design: `finalize`
releases only on time, after an outage rule, and pays no one, as this page says above; its unchecked-precompile medium
is answered by `_pqcAnswers` and the length checks in [`_pqKey`](../contracts/src/PqAuth.sol#L57). The auditor is
required only in the Post-Quantum dApp track; Mizuhiki is in Encrypted Apps, so these runs are extra checks.
AnchorBook has not been through the auditor.
