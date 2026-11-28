import { Side } from '../core/Side';
import { Order } from './Order';
import { OrderBookListener } from './OrderBookListener';
import { FillPolicy } from './FillPolicy';

export class PriceLevel {
    private side: Side;
    /** Price in scaled base units: a rate, bigint like the amounts, ordered by value. */
    private price: bigint;
    private orders: Order[];

    constructor(side: Side, price: bigint) {
        this.side = side;
        this.price = price;
        this.orders = [];
    }

    public getSide(): Side {
        return this.side;
    }

    public getPrice(): bigint {
        return this.price;
    }

    public isEmpty(): boolean {
        return this.orders.length === 0;
    }

    public add(orderId: string, size: bigint): Order {
        const order = new Order(this, orderId, size);
        this.orders.push(order);
        return order;
    }

    /**
     * Match the incoming quantity against this price level.
     *
     * When a `FillPolicy` rejects a candidate fill, the resting order is left
     * untouched and the walk moves to the next order at this level: a fill
     * that rounds the base leg to zero must not consume the resting quantity.
     */
    public match(orderId: string, side: Side, quantity: bigint, listener: OrderBookListener, fillPolicy?: FillPolicy | null): bigint {
        let index = 0;
        while (quantity > 0n && index < this.orders.length) {
            const order = this.orders[index];

            const orderQuantity = order.getRemainingQuantity();
            const fill = orderQuantity < quantity ? orderQuantity : quantity;
            if (fillPolicy !== null && fillPolicy !== undefined && !fillPolicy.payable(this.price, fill)) {
                index++;
                continue;
            }

            if (orderQuantity > quantity) {
                order.reduce(quantity);

                listener.match(order.getId(), orderId, side, this.price, quantity, order.getRemainingQuantity());

                quantity = 0n;
            } else {
                this.orders.splice(index, 1);

                listener.match(order.getId(), orderId, side, this.price, orderQuantity, 0n);

                quantity = quantity - orderQuantity;
            }
        }

        return quantity;
    }

    public delete(order: Order): void {
        const index = this.orders.indexOf(order);
        if (index >= 0) {
            this.orders.splice(index, 1);
        }
    }
}
