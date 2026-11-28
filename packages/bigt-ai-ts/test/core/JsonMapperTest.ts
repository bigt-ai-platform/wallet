
import { Buffer } from 'buffer';
import { ByteListResp } from './ByteListResp';
import { ByteResp } from './ByteResp';
import { Sha256Hash } from '../../src/net/bigt-ai/core/Sha256Hash';
import { Coin } from '../../src/net/bigt-ai/core/Coin';
import { NetworkParameters } from '../../src/net/bigt-ai/params/NetworkParameters';
import { BlockMCMC } from '../../src/net/bigt-ai/core/BlockMCMC';
import { Utils } from '../../src/net/bigt-ai/utils/Utils';
import { Json } from '../../src/net/bigt-ai/utils/Json';
import { OrderRecord } from '../../src/net/bigt-ai/core/OrderRecord';
import { MatchLastdayResult } from '../../src/net/bigt-ai/ordermatch/MatchLastdayResult';
import { OrderdataResponse } from '../../src/net/bigt-ai/response/OrderdataResponse';
import { describe, test, expect } from 'vitest';

describe('JsonMapperTest', () => {
    test('testJsonMapperByteList', () => {
        const byteListResp = new ByteListResp();
        const byteResp = new ByteResp();
        byteResp.setData(Buffer.from([0x00, 0x01, 0x02, 0x03]));
        byteListResp.getList().push(byteResp);
        const jsonStr = JSON.stringify(byteListResp);

        console.log(jsonStr);
        const parsedByteListResp = new ByteListResp();
        const parsedJson = JSON.parse(jsonStr);
        const list = parsedJson.list.map((item: any) => {
            const byteResp = new ByteResp();
            byteResp.setData(Buffer.from(item.data.data));
            return byteResp;
        });
        parsedByteListResp.setList(list);
        const parsedByteResp = parsedByteListResp.getList()[0];
        for (const b of parsedByteResp.getData()) {
            console.log(b.toString(16).padStart(2, '0'));
        }
    });

    test('testJsonMapperSha256Hash', () => {
        const rawHashBytes = Buffer.alloc(32);
        for (let i = 0; i < rawHashBytes.length; i++) {
            rawHashBytes[i] = Math.floor(Math.random() * 256);
        }
        let sha256Hash = Sha256Hash.wrap(rawHashBytes);
        if (sha256Hash === null) {
            throw new Error('Failed to create Sha256Hash from raw bytes');
        }
        console.log(Utils.HEX.encode(sha256Hash.getBytes()));
        let jsonStr = JSON.stringify(sha256Hash);

        const parsedJson2 = JSON.parse(jsonStr);
        sha256Hash = Sha256Hash.wrap(Buffer.from(parsedJson2.bytes.data));
        if (sha256Hash === null) {
            throw new Error('Failed to create Sha256Hash from parsed JSON bytes');
        }
        console.log(Utils.HEX.encode(sha256Hash.getBytes()));

        let coin = Coin.valueOf(BigInt(10000), NetworkParameters.getBIGT_AI_TOKENID() );
        jsonStr = JSON.stringify(coin);

        console.log(jsonStr);

        const parsedCoin = JSON.parse(jsonStr);
        coin = Coin.valueOf(BigInt(parsedCoin.value), parsedCoin.tokenid);
        console.log(coin);
    });

    test('testOrderRecordMoneyJson', () => {
        const offerValue = 123456789012345678901234567890n;
        const targetValue = 2n ** 200n;
        const price = 12345678901234567890n;
        const order = new OrderRecord(
            undefined, undefined, offerValue, 'bc', true, false, undefined,
            targetValue, 'targettoken', undefined, 1, 2, 'BUY', 'address', 'bc', price, 6
        );

        // The Java API serializes every BigInteger money field as a decimal
        // string; jackson-js must not emit a native bigint ("...n").
        const json = Json.jsonmapper().stringify(order);
        const parsed = JSON.parse(json);
        expect(parsed.offerValue).toBe(offerValue.toString());
        expect(parsed.targetValue).toBe(targetValue.toString());
        expect(parsed.price).toBe(price.toString());

        const back = Json.jsonmapper().parse(json, { mainCreator: () => [OrderRecord] });
        expect(back.getOfferValue()).toBe(offerValue);
        expect(back.getTargetValue()).toBe(targetValue);
        expect(back.getPrice()).toBe(price);
    });

    test('testMatchLastdayMoneyJson', () => {
        const json = '{"price":"123456789012345678901","executedQuantity":"7","txhash":"h",'
            + '"tokenid":"t","basetokenid":"bc","inserttime":1,'
            + '"lastdayprice":"99","lastdayQuantity":"8"}';
        const ticker = Json.jsonmapper().parse(json, { mainCreator: () => [MatchLastdayResult] });
        expect(ticker.getPrice()).toBe(123456789012345678901n);
        expect(ticker.getExecutedQuantity()).toBe(7n);
        expect(ticker.getLastdayprice()).toBe(99n);
        expect(ticker.getLastdayQuantity()).toBe(8n);
    });

    test('testOrderdataResponseMoneyJson', () => {
        // The Java `getOrders` response nests String-serialized BigInteger money.
        const json = '{"allOrdersSorted":[{"offerValue":"100000000000000000001",'
            + '"targetValue":"200000000000000000002","price":"300000000000000000003",'
            + '"offerTokenid":"bc","targetTokenid":"t","side":"BUY","orderBaseToken":"bc","tokenDecimals":6}]}';
        const response = Json.jsonmapper().parse(json, {
            mainCreator: () => [OrderdataResponse],
        });
        const orders = response.getAllOrdersSorted();
        expect(orders).not.toBeNull();
        expect(orders!.length).toBe(1);
        expect(orders![0].getOfferValue()).toBe(100000000000000000001n);
        expect(orders![0].getTargetValue()).toBe(200000000000000000002n);
        expect(orders![0].getPrice()).toBe(300000000000000000003n);
    });

    test('testJsonBlockMCMC', () => {
        const blockMCMC = BlockMCMC.defaultBlockMCMC(Sha256Hash.ZERO_HASH);

        const jsonStr = JSON.stringify(blockMCMC);

        console.log(jsonStr);
     const   b= new BlockMCMC( JSON.parse(jsonStr));
      console.log(b.toString); 
     
    });
});
