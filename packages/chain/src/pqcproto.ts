/**
 * The two PQC module queries the recipient check makes, encoded and decoded here rather than by loading the whole
 * QoreChain SDK into every page (field numbers from `qorechain/pqc/v1/query.proto`; checked against the SDK's own
 * codec in `test/pqcproto.test.ts`). Unknown fields are skipped, as protobuf requires; a malformed message throws.
 */

interface Field {
  num: number;
  wire: number;
  /** varint value (wire 0). */
  int?: bigint;
  /** bytes (wire 2). */
  bytes?: Uint8Array;
}

function readVarint(b: Uint8Array, pos: { i: number }): bigint {
  let v = 0n;
  let shift = 0n;
  for (;;) {
    if (pos.i >= b.length) throw new Error("truncated protobuf");
    const byte = b[pos.i++] ?? 0;
    v |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return v;
    shift += 7n;
    if (shift > 63n) throw new Error("protobuf varint too long");
  }
}

function fields(b: Uint8Array): Field[] {
  const out: Field[] = [];
  const pos = { i: 0 };
  while (pos.i < b.length) {
    const key = Number(readVarint(b, pos));
    const num = key >>> 3;
    const wire = key & 7;
    if (wire === 0) out.push({ num, wire, int: readVarint(b, pos) });
    else if (wire === 2) {
      const len = Number(readVarint(b, pos));
      if (pos.i + len > b.length) throw new Error("truncated protobuf");
      out.push({ num, wire, bytes: b.slice(pos.i, pos.i + len) });
      pos.i += len;
    } else if (wire === 1) pos.i += 8;
    else if (wire === 5) pos.i += 4;
    else throw new Error(`unsupported protobuf wire type ${String(wire)}`);
  }
  return out;
}

const last = (fs: Field[], num: number) => fs.filter((f) => f.num === num).pop();
const str = (f: Field | undefined) => (f?.bytes ? new TextDecoder().decode(f.bytes) : "");
const bytes = (f: Field | undefined) => f?.bytes ?? new Uint8Array();
const int = (f: Field | undefined) => f?.int ?? 0n;

/** `{ address = 1 }`, the request of both queries. */
export function encodeAddressRequest(address: string): Uint8Array {
  const a = new TextEncoder().encode(address);
  const len: number[] = [];
  let n = a.length;
  while (n > 0x7f) {
    len.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  len.push(n);
  return new Uint8Array([0x0a, ...len, ...a]);
}

export interface AccountView {
  found: boolean;
  account?: {
    address: string;
    publicKey: Uint8Array;
    algorithmId: number;
    algorithmName: string;
    possessionProven: boolean;
  };
}

/** QueryAccountResponse { bool found = 1; PQCAccountView account = 2 }. */
export function decodeAccountResponse(b: Uint8Array): AccountView {
  const top = fields(b);
  const found = int(last(top, 1)) !== 0n;
  const inner = last(top, 2);
  if (!inner?.bytes) return { found };
  const a = fields(inner.bytes);
  return {
    found,
    account: {
      address: str(last(a, 1)),
      publicKey: bytes(last(a, 2)),
      algorithmId: Number(int(last(a, 3))),
      algorithmName: str(last(a, 4)),
      possessionProven: int(last(a, 11)) !== 0n,
    },
  };
}

export interface KemView {
  found: boolean;
  key?: {
    address: string;
    algorithmId: number;
    algorithmName: string;
    publicKey: Uint8Array;
    registeredHeight: bigint;
  };
}

/** QueryKEMKeyResponse { bool found = 1; KEMKeyView key = 2 }. */
export function decodeKemResponse(b: Uint8Array): KemView {
  const top = fields(b);
  const found = int(last(top, 1)) !== 0n;
  const inner = last(top, 2);
  if (!inner?.bytes) return { found };
  const k = fields(inner.bytes);
  return {
    found,
    key: {
      address: str(last(k, 1)),
      algorithmId: Number(int(last(k, 2))),
      algorithmName: str(last(k, 3)),
      publicKey: bytes(last(k, 4)),
      registeredHeight: int(last(k, 5)),
    },
  };
}
