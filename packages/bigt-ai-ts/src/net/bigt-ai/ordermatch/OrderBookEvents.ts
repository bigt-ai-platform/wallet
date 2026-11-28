import { Side } from '../core/Side';
import type { OrderBookListener } from './OrderBookListener';

export type { OrderBookListener } from './OrderBookListener';

export class OrderBookEvents implements OrderBookListener {
    private events: OrderBookEvents.Event[];

    constructor() {
        this.events = [];
    }

    public collect(): OrderBookEvents.Event[] {
        return this.events;
    }

    public match(restingOrderId: string, incomingOrderId: string, incomingSide: Side, price: bigint, executedQuantity: bigint, remainingQuantity: bigint): void {
        this.events.push(
            new OrderBookEvents.Match(restingOrderId, incomingOrderId, incomingSide, price, executedQuantity, remainingQuantity)
        );
    }

    public add(orderId: string, side: Side, price: bigint, size: bigint): void {
        this.events.push(new OrderBookEvents.Add(orderId, side, price, size));
    }

    public cancel(orderId: string, canceledQuantity: bigint, remainingQuantity: bigint): void {
        this.events.push(new OrderBookEvents.Cancel(orderId, canceledQuantity, remainingQuantity));
    }
}

export namespace OrderBookEvents {
    export interface Event {}

    export class Match implements Event {
        public readonly restingOrderId: string;
        public readonly incomingOrderId: string;
        public readonly incomingSide: Side;
        public readonly price: bigint;
        public readonly executedQuantity: bigint;
        public readonly remainingQuantity: bigint;

        constructor(restingOrderId: string, incomingOrderId: string, incomingSide: Side, price: bigint, executedQuantity: bigint, remainingQuantity: bigint) {
            this.restingOrderId = restingOrderId;
            this.incomingOrderId = incomingOrderId;
            this.incomingSide = incomingSide;
            this.price = price;
            this.executedQuantity = executedQuantity;
            this.remainingQuantity = remainingQuantity;
        }

        public equals(o: any): boolean {
            return o instanceof Match ? this.toString() === o.toString() : false;
        }
        
        public toString(): string {
            return `Match [restingOrderId=${this.restingOrderId}, incomingOrderId=${this.incomingOrderId}` +
                   `, incomingSide=${this.incomingSide}, price=${this.price}, executedQuantity=${this.executedQuantity}` +
                   `, remainingQuantity=${this.remainingQuantity}]`;
        }
    }

    export class Add implements Event {
        public readonly orderId: string;
        public readonly side: Side;
        public readonly price: bigint;
        public readonly size: bigint;

        constructor(orderId: string, side: Side, price: bigint, size: bigint) {
            this.orderId = orderId;
            this.side = side;
            this.price = price;
            this.size = size;
        }

        public equals(o: any): boolean {
            return o instanceof Add ? this.toString() === o.toString() : false;
        }
        
        public toString(): string {
            return `Add [orderId=${this.orderId}, side=${this.side}, price=${this.price}, size=${this.size}]`;
        }
    }

    export class Cancel implements Event {
        public readonly orderId: string;
        public readonly canceledQuantity: bigint;
        public readonly remainingQuantity: bigint;

        constructor(orderId: string, canceledQuantity: bigint, remainingQuantity: bigint) {
            this.orderId = orderId;
            this.canceledQuantity = canceledQuantity;
            this.remainingQuantity = remainingQuantity;
        }

        public equals(o: any): boolean {
            return o instanceof Cancel ? this.toString() === o.toString() : false;
        }
        
        public toString(): string {
            return `Cancel [orderId=${this.orderId}, canceledQuantity=${this.canceledQuantity}, remainingQuantity=${this.remainingQuantity}]`;
        }
    }
}
