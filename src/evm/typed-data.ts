// EIP-712 typed data: the hash a wallet signs, and the fields that hash covers.
// Strict: a value that does not fit its type, or a type that is not one, throws, so nobody signs a hash of something
// other than what was shown.

import { ByowError, isPlainObject } from "../protocol.js";
import { concat, fromHex, isAddress, isHex, keccak, utf8, word } from "./encoding.js";

export interface TypedDataField {
  name: string;
  type: string;
}
export interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, TypedDataField[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

const DOMAIN = "EIP712Domain";
/** The domain's fields, in the order EIP-712 gives them. */
const DOMAIN_FIELDS: readonly TypedDataField[] = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
  { name: "salt", type: "bytes32" },
];
/** Chains built on cosmos/evm, the XRPL EVM among them, sign their own transactions as typed data whose domain has these two as text. */
const AS_TEXT = ["verifyingContract", "salt"];

const bad = (why: string): never => {
  throw new ByowError("bad_params", `typedData: ${why}`);
};

const NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,127}$/;
/** The standard says an identifier. Apps in wide use put a colon in theirs, and other libraries let them. */
const TYPE_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$:]{0,127}$/;
const ATOMIC_RE = /^(?:address|bool|string|bytes|bytes([1-9]|[12]\d|3[0-2])|u?int(\d{1,3}))$/;

/** "Mail[2][]" is an array of unknown length of arrays of 2 Mail. null when it is not an array. */
function arrayOf(type: string): { item: string; length: number | null } | null {
  const m = /^(.+)\[(\d{0,6})\]$/.exec(type);
  return m ? { item: m[1]!, length: m[2] === "" ? null : Number(m[2]) } : null;
}
const baseType = (type: string): string => type.replace(/(\[\d{0,6}\])+$/, "");

function isAtomic(type: string): boolean {
  const m = ATOMIC_RE.exec(type);
  if (!m) return false;
  const bits = m[2];
  return bits === undefined || (!bits.startsWith("0") && Number(bits) % 8 === 0 && Number(bits) >= 8 && Number(bits) <= 256);
}

/** Check the shape and give the domain its type when the site left that to be worked out. */
export function parseTypedData(x: unknown): TypedData {
  if (!isPlainObject(x)) return bad("must be an object { domain, types, primaryType, message }");
  const { domain, types, primaryType, message } = x;
  if (!isPlainObject(domain) || !isPlainObject(types) || !isPlainObject(message)) return bad("domain, types and message must be objects");
  if (typeof primaryType !== "string" || primaryType === DOMAIN) return bad("primaryType must name the type of the message");
  const out: Record<string, TypedDataField[]> = Object.create(null);
  for (const [name, list] of Object.entries(types)) {
    if (!TYPE_NAME_RE.test(name) || ATOMIC_RE.test(name)) bad(`${name.slice(0, 40)} is not a type name`);
    if (!Array.isArray(list)) bad(`${name} must be a list of fields`);
    const seen = new Set<string>();
    out[name] = (list as unknown[]).map((f) => {
      if (!isPlainObject(f) || typeof f.name !== "string" || typeof f.type !== "string" || !NAME_RE.test(f.name)) return bad(`${name} has a malformed field`);
      if (seen.has(f.name)) bad(`${name}.${f.name} is there twice`);
      seen.add(f.name);
      return { name: f.name, type: f.type };
    });
  }
  out[DOMAIN] ??= DOMAIN_FIELDS.filter((f) => domain[f.name] !== undefined);
  for (const f of out[DOMAIN]) {
    const known = DOMAIN_FIELDS.find((k) => k.name === f.name);
    if (!known || (known.type !== f.type && !(f.type === "string" && AS_TEXT.includes(f.name)))) bad(`the domain has no field ${f.name} of type ${f.type.slice(0, 40)}`);
  }
  // A domain field its type leaves out is shown to nobody and signed by nobody: the site thinks it bound something it did not.
  for (const k of Object.keys(domain)) if (!out[DOMAIN].some((f) => f.name === k)) bad(`domain.${k.slice(0, 40)} is not covered by the domain's type`);
  if (!Object.hasOwn(out, primaryType)) bad(`types has no ${primaryType.slice(0, 40)}`);
  for (const [name, list] of Object.entries(out)) {
    for (const f of list) if (!isAtomic(baseType(f.type)) && !Object.hasOwn(out, baseType(f.type))) bad(`${name}.${f.name} has the unknown type ${f.type.slice(0, 40)}`);
  }
  return { domain, types: out, primaryType, message };
}

/** "Mail(Person from,string contents)Person(string name)": the type, then every type it uses, in alphabetical order. */
function encodeType(primary: string, types: TypedData["types"]): string {
  const used = new Set<string>();
  const visit = (type: string) => {
    if (used.has(type) || !Object.hasOwn(types, type)) return;
    used.add(type);
    for (const f of types[type]!) visit(baseType(f.type));
  };
  visit(primary);
  used.delete(primary);
  return [primary, ...[...used].sort()].map((t) => `${t}(${types[t]!.map((f) => `${f.type} ${f.name}`).join(",")})`).join("");
}

function integer(v: unknown, at: string): bigint {
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && (/^-?\d{1,78}$/.test(v) || /^0x[0-9a-fA-F]{1,64}$/.test(v))) return BigInt(v);
  return bad(`${at} must be an integer, as a string when it is large`);
}

/** Visits every value the signature covers, in order. `path` reads like "order.items[0].amount". */
export type Visit = (path: string, type: string, value: unknown) => void;

function encodeValue(type: string, v: unknown, types: TypedData["types"], at: string, visit: Visit): Uint8Array {
  const array = arrayOf(type);
  if (array) {
    if (!Array.isArray(v)) return bad(`${at} must be a list`);
    if (array.length !== null && v.length !== array.length) bad(`${at} must have ${array.length} items`);
    if (v.length === 0) visit(at, type, v);
    return keccak(concat(...v.map((x, i) => encodeValue(array.item, x, types, `${at}[${i}]`, visit))));
  }
  if (Object.hasOwn(types, type)) return hashStruct(type, v, types, at, visit);
  const whole = /^u?int/.test(type) ? integer(v, at) : null;
  visit(at, type, whole === null ? v : whole.toString()); // a number is shown as one, however it was written
  if (type === "string") return typeof v === "string" ? keccak(utf8(v)) : bad(`${at} must be text`);
  if (type === "bytes") return isHex(v) ? keccak(fromHex(v)) : bad(`${at} must be 0x-prefixed hex`);
  if (type === "bool") return typeof v === "boolean" ? word(v ? 1n : 0n) : bad(`${at} must be true or false`);
  if (type === "address") return isAddress(v) ? word(BigInt(v)) : bad(`${at} must be an address, with a correct checksum if it has one`);
  if (type.startsWith("bytes")) {
    const size = Number(type.slice(5));
    if (!isHex(v) || v.length !== 2 + size * 2) return bad(`${at} must be ${size} bytes of 0x-prefixed hex`);
    return concat(fromHex(v), new Uint8Array(32 - size));
  }
  const signed = type.startsWith("int");
  const bits = BigInt(type.slice(signed ? 3 : 4) || "0");
  const n = whole!;
  const [min, max] = signed ? [-(1n << (bits - 1n)), (1n << (bits - 1n)) - 1n] : [0n, (1n << bits) - 1n];
  if (n < min || n > max) return bad(`${at} does not fit ${type}`);
  return word(n < 0n ? (1n << 256n) + n : n);
}

function hashStruct(type: string, v: unknown, types: TypedData["types"], at: string, visit: Visit): Uint8Array {
  if (!isPlainObject(v)) return bad(`${at || "message"} must be an object`);
  const parts = [keccak(utf8(encodeType(type, types)))];
  for (const f of types[type]!) {
    const path = at ? `${at}.${f.name}` : f.name;
    if (!Object.hasOwn(v, f.name) || v[f.name] === null || v[f.name] === undefined) return bad(`${path} is missing`);
    parts.push(encodeValue(f.type, v[f.name], types, path, visit));
  }
  return keccak(concat(...parts));
}

const NOTHING: Visit = () => {};

/** Typed data as a developer writes it (JSON text, bigints, fields left undefined) as the plain JSON that travels. */
export function plainTypedData(x: unknown): unknown {
  if (typeof x === "string") {
    try {
      return JSON.parse(x); // the EIP-1193 form is JSON text
    } catch {
      return bad("is text that is not JSON");
    }
  }
  const plain = (v: unknown): unknown => {
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v)) return v.map(plain);
    if (isPlainObject(v) && Object.prototype.toString.call(v) === "[object Object]") return Object.fromEntries(Object.entries(v).flatMap(([k, y]) => (y === undefined ? [] : [[k, plain(y)]])));
    return v;
  };
  return plain(x);
}

/**
 * The 32 bytes to sign, from typed data as a site writes it. Throws bad_params when it is malformed. `visit` sees every value of
 * the message the hash covers, and only those: show these, not the object.
 */
export function hashTypedData(typedData: unknown, visit: Visit = NOTHING): Uint8Array {
  const td = parseTypedData(plainTypedData(typedData));
  const domain = hashStruct(DOMAIN, td.domain, td.types, "domain", NOTHING);
  return keccak(concat(Uint8Array.of(0x19, 0x01), domain, hashStruct(td.primaryType, td.message, td.types, "", visit)));
}

/** The chain the domain binds the signature to, if it names one. */
export function typedDataChainId(td: TypedData): bigint | null {
  return td.domain.chainId === undefined ? null : integer(td.domain.chainId, "domain.chainId");
}
