import { PriceLevel } from './PriceLevel';

export class Order {
    private level: PriceLevel;
    private id: string;
    private remainingQuantity: bigint;

    constructor(level: PriceLevel, id: string, size: bigint) {
        this.level = level;
        this.id = id;
        this.remainingQuantity = size;
    }

    public getLevel(): PriceLevel {
        return this.level;
    }

    public getId(): string {
        return this.id;
    }

    public getRemainingQuantity(): bigint {
        return this.remainingQuantity;
    }

    public reduce(quantity: bigint): void {
        this.remainingQuantity = this.remainingQuantity - quantity;
    }

    public resize(size: bigint): void {
        this.remainingQuantity = size;
    }
}
