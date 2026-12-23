import { AbstractResponse } from './AbstractResponse';
import { TXReward } from '../core/TXReward';
import { JsonProperty } from "jackson-js";

export class GetTXRewardListResponse extends AbstractResponse {
    @JsonProperty() private txReward: TXReward[] | null = null;
    @JsonProperty() private hasMore: boolean | null = null;
    @JsonProperty() private nextOffset: number | null = null;

    public static create(txReward: TXReward[]): GetTXRewardListResponse {
        const res = new GetTXRewardListResponse();
        res.txReward = txReward;
        return res;
    }

    public getTxReward(): TXReward[] | null {
        return this.txReward;
    }

    public setTxReward(txReward: TXReward[] | null): void {
        this.txReward = txReward;
    }

    public getHasMore(): boolean | null {
        return this.hasMore;
    }

    public setHasMore(hasMore: boolean | null): void {
        this.hasMore = hasMore;
    }

    public getNextOffset(): number | null {
        return this.nextOffset;
    }

    public setNextOffset(nextOffset: number | null): void {
        this.nextOffset = nextOffset;
    }
}
