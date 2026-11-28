import { JsonProperty, JsonSerialize, JsonDeserialize } from 'jackson-js';
import { bigIntToJsonString, jsonToBigInt } from '../core/BigIntegerJson';
import { MatchResult } from './MatchResult';

export class AVGMatchResult extends MatchResult {
    @JsonProperty() private avgprice: string | null = null; // Using string for BigDecimal
    @JsonProperty() private matchday: string | null = null;
    @JsonProperty()
    @JsonSerialize({ using: bigIntToJsonString })
    @JsonDeserialize({ using: jsonToBigInt })
    private hignprice: bigint = 0n;
    @JsonProperty()
    @JsonSerialize({ using: bigIntToJsonString })
    @JsonDeserialize({ using: jsonToBigInt })
    private lowprice: bigint = 0n;

    public getAvgprice(): string | null {
        return this.avgprice;
    }

    public setAvgprice(avgprice: string | null): void {
        this.avgprice = avgprice;
    }

    public getMatchday(): string | null {
        return this.matchday;
    }

    public setMatchday(matchday: string | null): void {
        this.matchday = matchday;
    }

    public getHignprice(): bigint {
        return this.hignprice;
    }

    public setHignprice(hignprice: bigint): void {
        this.hignprice = hignprice;
    }

    public getLowprice(): bigint {
        return this.lowprice;
    }

    public setLowprice(lowprice: bigint): void {
        this.lowprice = lowprice;
    }
}
