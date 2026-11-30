/**
 * The testnet-only dev wallet, read from ~/.secrets/qorechain/testnet-wallet.env.
 * Used to deploy contracts and to fund disposable test personas. Its secret
 * values are never printed.
 */
import { deriveAccount, newPhrase, type AccountKeys } from "@mizuhiki/core";
import { DENOMS, msgSend, sendTx, type Signer } from "@mizuhiki/chain";
import type { Address } from "viem";
import { devPhrase } from "./devphrase";

export type Persona = AccountKeys & Signer & { evm: Address; label: string };

export function asSigner(a: AccountKeys, label: string): Persona {
  return { ...a, address: a.address, evm: a.address.hex as Address, label } as unknown as Persona;
}

export function persona(phrase: string, label: string): Persona {
  const a = deriveAccount(phrase);
  return { ...a, address: a.address.bech32, evm: a.address.hex as Address, label } as unknown as Persona;
}

export function devWallet(): Persona {
  return persona(devPhrase(), "dev");
}

/** A fresh disposable persona funded with `qor` test QOR from the dev wallet. */
export async function fundedPersona(label: string, qor = 3n): Promise<Persona> {
  const p = persona(newPhrase(), label);
  const dev = devWallet();
  await sendTx(dev, [msgSend(dev.address, p.address, DENOMS.QOR.denom, qor * 1_000_000n)], `mzk:test-fund:${label}`);
  return p;
}
