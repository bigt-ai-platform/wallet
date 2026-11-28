import { DataClass } from './DataClass';
import { NetworkParameters } from '../params/NetworkParameters';
import { Side } from './Side';
import { DataInputStream } from '../utils/DataInputStream';
import { UnsafeByteArrayOutputStream } from './UnsafeByteArrayOutputStream';
import { JsonProperty } from "jackson-js";

/**
 * Version 3 of the order-open payload (Java `OrderOpenInfo`).
 *
 * `targetValue`, `price` and `offerValue` are money and are written as exactly
 * 32 unsigned big-endian bytes so a value above `2^63` is not narrowed. v1/v2
 * payloads are still decoded (signed `long` fields) and are the only payloads
 * valid below `NetworkParameters.moneyFormatChainlength`.
 */
export class OrderOpenInfo extends DataClass {
    private static readonly FROMTIME = Math.floor(Date.now() / 1000) - 5;

    /** 2^256 - 1: the largest unsigned 256-bit value (the wire field). */
    private static readonly UINT256_MAX = (1n << 256n) - 1n;

    @JsonProperty()
    private targetValue: bigint = 0n;
    @JsonProperty()
    private targetTokenid: string | null = null;
    @JsonProperty()
    private beneficiaryPubKey: Uint8Array | null = null;
    @JsonProperty()
    private validToTime: number | null = null;
    @JsonProperty()
    private validFromTime: number | null = null;
    @JsonProperty()
    private beneficiaryAddress: string | null = null;
    @JsonProperty()
    private orderBaseToken: string | null = null;
    @JsonProperty()
    private price: bigint | null = null;
    @JsonProperty()
    private offerValue: bigint = 0n;
    @JsonProperty()
    private offerTokenid: string | null = null;

    constructor(
        targetValue?: bigint | number | string,
        targetTokenid?: string | null,
        beneficiaryPubKey?: Uint8Array,
        validToTimeMilli?: number,
        validFromTimeMilli?: number,
        side?: Side,
        beneficiaryAddress?: string,
        orderBaseToken?: string,
        price?: bigint | number | string,
        offerValue?: bigint | number | string,
        offerTokenid?: string | null
    ) {
        super();
        // Java OrderOpenInfo now always builds version 3 (fixed-width money).
        this.setVersion(3);
        if (targetValue !== undefined) this.targetValue = OrderOpenInfo.toAmount(targetValue);
        if (targetTokenid) this.targetTokenid = targetTokenid;
        if (beneficiaryPubKey) this.beneficiaryPubKey = beneficiaryPubKey;

        if (validFromTimeMilli === undefined || validFromTimeMilli === null) {
            this.validFromTime = OrderOpenInfo.FROMTIME;
        } else {
            this.validFromTime = Math.floor(validFromTimeMilli / 1000);
        }
        if (validToTimeMilli === undefined || validToTimeMilli === null) {
            this.validToTime = (this.validFromTime || 0) + NetworkParameters.ORDER_TIMEOUT_MAX;
        } else {
            this.validToTime = Math.min(Math.floor(validToTimeMilli / 1000), (this.validFromTime || 0) + NetworkParameters.ORDER_TIMEOUT_MAX);
        }
        if (beneficiaryAddress) this.beneficiaryAddress = beneficiaryAddress;
        if (orderBaseToken) this.orderBaseToken = orderBaseToken;
        if (price !== undefined && price !== null) this.price = OrderOpenInfo.toAmount(price);
        if (offerValue !== undefined) this.offerValue = OrderOpenInfo.toAmount(offerValue);
        if (offerTokenid) this.offerTokenid = offerTokenid;
    }

    /** Accept the numeric forms a caller (or JSON) may hand us. */
    private static toAmount(value: bigint | number | string): bigint {
        return typeof value === 'bigint' ? value : BigInt(value.toString().trim());
    }

    /** A payload that predates the field writes zero, not a null reference. */
    private static amount(value: bigint | null | undefined): bigint {
        return value === null || value === undefined ? 0n : value;
    }

    /** Exactly 32 unsigned big-endian bytes: the fixed-width v3 money field. */
    private static writeUint256(dos: UnsafeByteArrayOutputStream, value: bigint | null | undefined): void {
        const v = OrderOpenInfo.amount(value);
        if (v < 0n || v > OrderOpenInfo.UINT256_MAX) {
            throw new Error("value does not fit an unsigned 256-bit field: " + v.toString());
        }
        const out = new Uint8Array(32);
        let rest = v;
        for (let i = 31; i >= 0 && rest > 0n; i--) {
            out[i] = Number(rest & 0xFFn);
            rest >>= 8n;
        }
        dos.write(out);
    }

    private static readUint256(dis: DataInputStream): bigint {
        const raw = dis.readBytes(32);
        if (raw.length !== 32) {
            throw new Error("truncated unsigned 256-bit money field");
        }
        let value = 0n;
        for (let i = 0; i < raw.length; i++) {
            value = (value << 8n) | BigInt(raw[i]);
        }
        return value;
    }

    /** Signed 64-bit, mirroring Java `DataOutputStream.writeLong`. */
    private static writeInt64(dos: UnsafeByteArrayOutputStream, value: bigint | null | undefined): void {
        const v = OrderOpenInfo.amount(value);
        if (v < -(1n << 63n) || v > (1n << 63n) - 1n) {
            throw new Error("value does not fit a signed 64-bit field: " + v.toString());
        }
        const out = new Uint8Array(8);
        let rest = v;
        for (let i = 7; i >= 0; i--) {
            out[i] = Number(rest & 0xFFn);
            rest >>= 8n;
        }
        dos.write(out);
    }

    private static readInt64(dis: DataInputStream): bigint {
        const raw = dis.readBytes(8);
        if (raw.length !== 8) {
            throw new Error("truncated signed 64-bit money field");
        }
        let value = 0n;
        for (let i = 0; i < raw.length; i++) {
            value = (value << 8n) | BigInt(raw[i]);
        }
        if ((raw[0] & 0x80) !== 0) {
            value -= 1n << 64n;
        }
        return value;
    }

    public toByteArray(): Uint8Array {
        const dos = new UnsafeByteArrayOutputStream();
        try {
            dos.write(new Uint8Array(super.toByteArray()));

            if (this.getVersion() >= 3) {
                OrderOpenInfo.writeUint256(dos, this.targetValue);
            } else {
                OrderOpenInfo.writeInt64(dos, this.targetValue);
            }
            dos.writeLong(this.validToTime || 0);
            dos.writeLong(this.validFromTime || 0);
            dos.writeInt(this.beneficiaryPubKey ? this.beneficiaryPubKey.length : 0);
            if (this.beneficiaryPubKey) {
                dos.write(new Uint8Array(this.beneficiaryPubKey));
            }

            dos.writeBoolean(this.targetTokenid !== null);
            if (this.targetTokenid !== null) {
                const bytes = new TextEncoder().encode(this.targetTokenid);
                dos.writeInt(bytes.length);
                dos.write(new Uint8Array(bytes));
            }

            dos.writeBoolean(this.beneficiaryAddress !== null);
            if (this.beneficiaryAddress !== null) {
                const bytes = new TextEncoder().encode(this.beneficiaryAddress);
                dos.writeInt(bytes.length);
                dos.write(new Uint8Array(bytes));
            }
            dos.writeBoolean(this.orderBaseToken !== null);
            if (this.orderBaseToken !== null) {
                const bytes = new TextEncoder().encode(this.orderBaseToken);
                dos.writeInt(bytes.length);
                dos.write(new Uint8Array(bytes));
            }
            if (this.getVersion() >= 3) {
                OrderOpenInfo.writeUint256(dos, this.price);
            } else {
                OrderOpenInfo.writeInt64(dos, this.price);
            }
            if (this.getVersion() >= 3) {
                OrderOpenInfo.writeUint256(dos, this.offerValue);
            } else {
                OrderOpenInfo.writeInt64(dos, this.offerValue);
            }
            dos.writeBoolean(this.offerTokenid !== null);
            if (this.offerTokenid !== null) {
                const bytes = new TextEncoder().encode(this.offerTokenid);
                dos.writeInt(bytes.length);
                dos.write(new Uint8Array(bytes));
            }
            dos.close();
        } catch (e: any) {
           throw new Error(e);
        }
        return dos.toByteArray();
    }

    public parseDIS(dis: DataInputStream): this {
        super.parseDIS(dis);
        this.targetValue = this.getVersion() >= 3
            ? OrderOpenInfo.readUint256(dis)
            : OrderOpenInfo.readInt64(dis);
        this.validToTime = dis.readLong();
        this.validFromTime = dis.readLong();
        const size = dis.readInt();
        this.beneficiaryPubKey = dis.readBytes(size);
        this.targetTokenid = dis.readNBytesString();
        this.beneficiaryAddress = dis.readNBytesString();
        if (this.getVersion() > 1) {
            this.orderBaseToken = dis.readNBytesString();
            this.price = this.getVersion() >= 3
                ? OrderOpenInfo.readUint256(dis)
                : OrderOpenInfo.readInt64(dis);
            this.offerValue = this.getVersion() >= 3
                ? OrderOpenInfo.readUint256(dis)
                : OrderOpenInfo.readInt64(dis);
            this.offerTokenid = dis.readNBytesString();      
        } else {
            this.orderBaseToken = NetworkParameters.BIGT_AI_TOKENID_STRING;
        }
        return this;
    }

    public parse(buf: Uint8Array): this {
        const bain = new DataInputStream(new Uint8Array(buf));
        try {
            this.parseDIS(bain);
            bain.close();
        } catch (e: any) {
            throw new Error(e);
        }
        return this;
    }

    public buy(): boolean {
        return  this.targetTokenid !== null && this.orderBaseToken !== null && this.targetTokenid !== this.getOrderBaseToken();
    }

    public toString(): string {
        return `OrderOpenInfo  \n targetValue=${this.targetValue}, \n targetTokenid=${this.targetTokenid}` +
               `, \n validToTime=${this.validToTime},  \n validFromTime=${this.validFromTime}` +
               `, \n beneficiaryAddress=${this.beneficiaryAddress} \n offerValue=${this.offerValue}` +
               `, \n offerTokenid=${this.offerTokenid}, \n orderBaseToken=${this.orderBaseToken}` +
               `, \n price=${this.price}`;
    }

    public getValidToTime(): number | null {
        return this.validToTime;
    }

    public setValidToTime(validToTime: number | null): void {
        this.validToTime = validToTime;
    }

    public getValidFromTime(): number | null {
        return this.validFromTime;
    }

    public setValidFromTime(validFromTime: number | null): void {
        this.validFromTime = validFromTime;
    }

    public getBeneficiaryAddress(): string | null {
        return this.beneficiaryAddress;
    }

    public setBeneficiaryAddress(beneficiaryAddress: string | null): void {
        this.beneficiaryAddress = beneficiaryAddress;
    }

    public getOrderBaseToken(): string | null {
        return this.orderBaseToken;
    }

    public setOrderBaseToken(orderBaseToken: string | null): void {
        this.orderBaseToken = orderBaseToken;
    }

    public getPrice(): bigint | null {
        return this.price;
    }

    public setPrice(price: bigint | null): void {
        this.price = price;
    }

    public getBeneficiaryPubKey(): Uint8Array | null {
        return this.beneficiaryPubKey;
    }

    public setBeneficiaryPubKey(beneficiaryPubKey: Uint8Array | null): void {
        this.beneficiaryPubKey = beneficiaryPubKey;
    }

    public getTargetValue(): bigint {
        return this.targetValue;
    }

    public setTargetValue(targetValue: bigint): void {
        this.targetValue = targetValue;
    }

    public getTargetTokenid(): string | null {
        return this.targetTokenid;
    }

    public setTargetTokenid(targetTokenid: string | null): void {
        this.targetTokenid = targetTokenid;
    }

    public getOfferValue(): bigint {
        return this.offerValue;
    }

    public setOfferValue(offerValue: bigint): void {
        this.offerValue = offerValue;
    }

    public getOfferTokenid(): string | null {
        return this.offerTokenid;
    }

    public setOfferTokenid(offerTokenid: string | null): void {
        this.offerTokenid = offerTokenid;
    }
}
