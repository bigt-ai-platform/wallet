/**
 * Jackson adapters for the order money fields.
 *
 * The Java API serializes every `BigInteger` money value (amount and scaled
 * price) as a decimal string so a JS client can read it exactly. jackson-js
 * would instead render a native `bigint` as `"123n"`, so the fields opt into
 * these functions explicitly.
 */

/** Serialize a money value as the decimal string the Java API emits. */
export function bigIntToJsonString(value: bigint | number | string | null | undefined): string | null {
    if (value === null || value === undefined) {
        return null;
    }
    return value.toString();
}

/** Parse a decimal string (or a legacy JSON number) into a bigint. */
export function jsonToBigInt(value: any): bigint | null {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === 'bigint') {
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error('money value is not a finite number: ' + value);
        }
        return BigInt(Math.trunc(value));
    }
    const text = String(value).trim();
    if (!/^-?[0-9]+$/.test(text)) {
        throw new Error('money value is not a decimal integer: ' + text);
    }
    return BigInt(text);
}
