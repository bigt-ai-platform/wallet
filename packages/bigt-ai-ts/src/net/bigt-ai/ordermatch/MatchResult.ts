import { JsonProperty, JsonSerialize, JsonDeserialize } from "jackson-js";
import { bigIntToJsonString, jsonToBigInt } from "../core/BigIntegerJson";

function toAmount(value: bigint | number | string | null | undefined): bigint {
    if (value === null || value === undefined) {
        return 0n;
    }
    return typeof value === 'bigint' ? value : BigInt(value.toString().trim());
}

export class MatchResult {
    /** Scaled price: a decimal string on the Java API so JS reads it exactly. */
    @JsonProperty()
    @JsonSerialize({ using: bigIntToJsonString })
    @JsonDeserialize({ using: jsonToBigInt })
    private price: bigint = 0n;
    @JsonProperty()
    @JsonSerialize({ using: bigIntToJsonString })
    @JsonDeserialize({ using: jsonToBigInt })
    private executedQuantity: bigint = 0n;
    @JsonProperty() private txhash: string | null = null;
    @JsonProperty() private tokenid: string | null = null;
    @JsonProperty() private basetokenid: string | null = null;
    @JsonProperty() private inserttime: number = 0;

    constructor(
        txhash?: string,
        tokenid?: string,
        basetokenid?: string,
        price?: bigint | number | string,
        executedQuantity?: bigint | number | string,
        inserttime?: number
    ) {
        if (txhash) this.txhash = txhash;
        if (tokenid) this.tokenid = tokenid;
        if (basetokenid) this.basetokenid = basetokenid;
        if (price !== undefined) this.price = toAmount(price);
        if (executedQuantity !== undefined) this.executedQuantity = toAmount(executedQuantity);
        if (inserttime !== undefined) this.inserttime = inserttime;
    }

    public getPrice(): bigint {
        return this.price;
    }

    public setPrice(price: bigint): void {
        this.price = price;
    }

    public getExecutedQuantity(): bigint {
        return this.executedQuantity;
    }

    public setExecutedQuantity(executedQuantity: bigint): void {
        this.executedQuantity = executedQuantity;
    }

    public getTokenid(): string | null {
        return this.tokenid;
    }

    public setTokenid(tokenid: string | null): void {
        this.tokenid = tokenid;
    }

    public getInserttime(): number {
        return this.inserttime;
    }

    public setInserttime(inserttime: number): void {
        this.inserttime = inserttime;
    }

    public getTxhash(): string | null {
        return this.txhash;
    }

    public setTxhash(txhash: string | null): void {
        this.txhash = txhash;
    }

    public getBasetokenid(): string | null {
        return this.basetokenid;
    }

    public setBasetokenid(basetokenid: string | null): void {
        this.basetokenid = basetokenid;
    }

    public toString(): string {
        return `MatchResult [price=${this.price}, executedQuantity=${this.executedQuantity}, txhash=${this.txhash}` +
               `, tokenid=${this.tokenid}, basetokenid=${this.basetokenid}, inserttime=${this.inserttime}]`;
    }
}
