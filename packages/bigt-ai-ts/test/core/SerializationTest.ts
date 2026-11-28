import { Buffer } from 'buffer';
import { describe, test, expect } from 'vitest';
import { Sha256Hash } from '../../src/net/bigt-ai/core/Sha256Hash';
import { ContactInfo } from '../../src/net/bigt-ai/core/ContactInfo';
import { Contact } from '../../src/net/bigt-ai/core/Contact';
import { OrderOpenInfo } from '../../src/net/bigt-ai/core/OrderOpenInfo';
import { Side } from '../../src/net/bigt-ai/core/Side';
import { NetworkParameters } from '../../src/net/bigt-ai/params/NetworkParameters';
import { ContractEventInfo } from '../../src/net/bigt-ai/core/ContractEventInfo';
import { OrderCancelInfo } from '../../src/net/bigt-ai/core/OrderCancelInfo';
import { ContractEventCancelInfo } from '../../src/net/bigt-ai/core/ContractEventCancelInfo';
import { MyHomeAddress } from '../../src/net/bigt-ai/core/MyHomeAddress';
import { RewardInfo } from '../../src/net/bigt-ai/core/RewardInfo';
import { TokenInfo } from '../../src/net/bigt-ai/core/TokenInfo';
import { Token } from '../../src/net/bigt-ai/core/Token';
import { MultiSignAddress } from '../../src/net/bigt-ai/core/MultiSignAddress';
import { KeyValue } from '../../src/net/bigt-ai/core/KeyValue';
import { KeyValueList } from '../../src/net/bigt-ai/core/KeyValueList';
import { IdentityCoreClass as IdentityCore } from '../../src/net/bigt-ai/apps/data/IdentityCore';
import { IdentityDataClass as IdentityData } from '../../src/net/bigt-ai/apps/data/IdentityData';
import { Utils } from '../../src/net/bigt-ai/utils/Utils';

describe('SerializationTest', () => {
    function getRandomSha256Hash(): Sha256Hash {
        const rawHashBytes = Buffer.alloc(32);
        for (let i = 0; i < rawHashBytes.length; i++) {
            rawHashBytes[i] = Math.floor(Math.random() * 256);
        }
        const hash = Sha256Hash.wrap(rawHashBytes);
        if (hash === null) {
            throw new Error('Failed to create Sha256Hash');
        }
        return hash;
    }

    test('testContactInfoSerialization', () => {
        const info1 = new ContactInfo();
        info1.setVersion(3);
        const e = new Contact();
        e.setAddress('test1');
        e.setName('test2');
        info1.getContactList().push(e);
        const info2 = new ContactInfo().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info1.getVersion()).toBe(info2.getVersion());
        expect(info1.getContactList()[0].getAddress()).toBe(
            info2.getContactList()[0].getAddress(),
        );
        expect(info1.getContactList()[0].getName()).toBe(
            info2.getContactList()[0].getName(),
        );
    });

    test('testContactInfo2Serialization', () => {
        const info1 = new ContactInfo();
        info1.setVersion(3);
        const e = new Contact();
        e.setAddress('test1');
        e.setName('');
        info1.getContactList().push(e);
        const info2 = new ContactInfo().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info1.getVersion()).toBe(info2.getVersion());
        expect(info1.getContactList()[0].getAddress()).toBe(
            info2.getContactList()[0].getAddress(),
        );
        expect(info1.getContactList()[0].getName()).toBe(
            info2.getContactList()[0].getName(),
        );
    });

    test('testOrderOpenInfoSerialization', () => {
        const info1 = new OrderOpenInfo(
            3, // targetValue (number)
            'test1', // targetTokenid
            Buffer.from([2]), // beneficiaryPubKey
            1, // validToTimeMilli (number)
            4, // validFromTimeMilli (number)
            Side.SELL, // side
            'test2', // beneficiaryAddress
            NetworkParameters.BIGT_AI_TOKENID_STRING, // orderBaseToken
            5, // price (number)
            2, // offerValue (number)
            NetworkParameters.BIGT_AI_TOKENID_STRING, // offerTokenid
        );
        const info2 = new OrderOpenInfo().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info1.getBeneficiaryAddress()).toBe(info2.getBeneficiaryAddress());
        expect(
            Buffer.compare(
                info1.getBeneficiaryPubKey()!,
                info2.getBeneficiaryPubKey()!,
            ),
        ).toBe(0);
        expect(info1.getTargetTokenid()).toBe(info2.getTargetTokenid());
        expect(info1.getTargetValue()).toBe(info2.getTargetValue());
        expect(info1.getValidFromTime()).toBe(info2.getValidFromTime());
        expect(info1.getValidToTime()).toBe(info2.getValidToTime());
        expect(info1.getVersion()).toBe(info2.getVersion());
        expect(info1.getPrice()).toBe(info2.getPrice());
        expect(info1.getOfferValue()).toBe(info2.getOfferValue());
        expect(info1.getOfferTokenid()).toBe(info2.getOfferTokenid());
        console.log(Utils.HEX.encode(info1.toByteArray()));
    });

    test('testOrderOpenInfoV3Money', () => {
        // Price and amount above 2^200, i.e. beyond any 64-bit field.
        const amount = 1n << 200n;
        const price = (1n << 255n) - 1n;
        const info1 = new OrderOpenInfo(
            amount,
            'targettoken',
            Buffer.from([2]),
            1,
            4,
            Side.BUY,
            'beneficiary',
            NetworkParameters.BIGT_AI_TOKENID_STRING,
            price,
            amount + 12345n,
            'offertoken',
        );
        expect(info1.getVersion()).toBe(3);

        const bytes = info1.toByteArray();
        const info2 = new OrderOpenInfo().parse(bytes);
        expect(info2.getVersion()).toBe(3);
        expect(info2.getTargetValue()).toBe(amount);
        expect(info2.getPrice()).toBe(price);
        expect(info2.getOfferValue()).toBe(amount + 12345n);
        expect(Buffer.compare(bytes, info2.toByteArray())).toBe(0);

        // Exactly 32 unsigned big-endian bytes, not a two's-complement field.
        const priceBytes = Utils.HEX.decode(price.toString(16).padStart(64, '0'));
        expect(Utils.HEX.encode(bytes)).toContain(Utils.HEX.encode(priceBytes));
    });

    test('testOrderOpenInfoV2StillParses', () => {
        const info1 = new OrderOpenInfo(
            3,
            'targettoken',
            Buffer.from([2]),
            1,
            4,
            Side.SELL,
            'beneficiary',
            NetworkParameters.BIGT_AI_TOKENID_STRING,
            5,
            2,
            'offertoken',
        );
        info1.setVersion(2);
        const bytes = info1.toByteArray();
        const info2 = new OrderOpenInfo().parse(bytes);
        expect(info2.getVersion()).toBe(2);
        expect(info2.getTargetValue()).toBe(3n);
        expect(info2.getPrice()).toBe(5n);
        expect(info2.getOfferValue()).toBe(2n);
        expect(Buffer.compare(bytes, info2.toByteArray())).toBe(0);
    });

    test('testOrderOpenInfoRejectsAboveUint256', () => {
        const info = new OrderOpenInfo();
        info.setTargetValue(1n << 256n);
        expect(() => info.toByteArray()).toThrow();
    });

    test('testOrderCancelInfoCommittedAuthorization', () => {
        const hash = getRandomSha256Hash();
        const signerPubKey = new Uint8Array([5, 1, 2, 3, 4]);
        const authorization = new Uint8Array([9, 8, 7, 6]);
        const info1 = new OrderCancelInfo(hash, signerPubKey, authorization);
        const info2 = new OrderCancelInfo().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info2.getBlockHash()!.equals(hash)).toBe(true);
        expect(Array.from(info2.getSignerPubKey()!)).toEqual(Array.from(signerPubKey));
        expect(Array.from(info2.getAuthorization()!)).toEqual(Array.from(authorization));

        const expected = Sha256Hash.of(
            new TextEncoder().encode('order-cancel:' + hash.toString()),
        );
        expect(OrderCancelInfo.authorizationHash(hash).equals(expected)).toBe(true);

        // A legacy target-only payload still parses.
        const legacy = new OrderCancelInfo(hash);
        const parsedLegacy = new OrderCancelInfo().parse(legacy.toByteArray());
        expect(parsedLegacy.getBlockHash()!.equals(hash)).toBe(true);
        expect(parsedLegacy.getSignerPubKey()).toBeNull();
    });

    test('testContractEventCancelInfoCommittedAuthorization', () => {
        const hash = getRandomSha256Hash();
        const signerPubKey = new Uint8Array([5, 1, 2, 3, 4]);
        const authorization = new Uint8Array([9, 8, 7, 6]);
        const info1 = new ContractEventCancelInfo(hash, signerPubKey, authorization);
        const info2 = new ContractEventCancelInfo().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info2.getBlockHash()!.equals(hash)).toBe(true);
        expect(Array.from(info2.getAuthorization()!)).toEqual(Array.from(authorization));

        const expected = Sha256Hash.of(
            new TextEncoder().encode('contract-event-cancel:' + hash.toString()),
        );
        expect(ContractEventCancelInfo.authorizationHash(hash).equals(expected)).toBe(true);

        const legacy = new ContractEventCancelInfo(hash);
        const parsedLegacy = new ContractEventCancelInfo().parse(legacy.toByteArray());
        expect(parsedLegacy.getSignerPubKey()).toBeNull();
    });

    test('testOrderCancelInfoRejectsOversizedAuthorization', () => {
        const hash = getRandomSha256Hash();
        const bytes = new Uint8Array(32 + 1 + 1 + 4);
        bytes.set(hash.getBytes(), 0);
        bytes[32] = 1; // has authorization
        bytes[33] = 1; // signer key present
        new DataView(bytes.buffer).setInt32(34, 8 * 1024 + 1, false); // declared key too long
        expect(() => new OrderCancelInfo().parse(bytes)).toThrow();

        const eventBytes = new Uint8Array(32 + 1 + 1 + 4);
        eventBytes.set(hash.getBytes(), 0);
        eventBytes[32] = 1;
        eventBytes[33] = 1;
        new DataView(eventBytes.buffer).setInt32(34, 8 * 1024 + 1, false);
        expect(() => new ContractEventCancelInfo().parse(eventBytes)).toThrow();
    });

    test('testContractEventInfoSerialization', () => {
        const info1 = new ContractEventInfo(
            'contracttokenid',
            BigInt("1"), // version
            'tokenid',
            'address',
            3, // offerValue (number)
            4, // offerSystem (number)
            '',
        );
        const info2 = new ContractEventInfo().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info1.getBeneficiaryAddress()).toBe(info2.getBeneficiaryAddress());
        expect(info1.getOfferValue()).toStrictEqual(info2.getOfferValue());
        expect(info1.getOfferTokenid()).toBe(info2.getOfferTokenid());
        expect(info1.getOfferSystem()).toBe(info2.getOfferSystem());
        expect(info1.getContractTokenid()).toBe(info2.getContractTokenid());
        expect(info1.getVersion()).toBe(info2.getVersion());
    });

    test('testOrderCancelInfoSerialization', () => {
        const info1 = new OrderCancelInfo(getRandomSha256Hash());
        const info2 = new OrderCancelInfo().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info1.getBlockHash().equals(info2.getBlockHash())).toBe(true);
    });

    test('testMyHomeAddressSerialization', () => {
        const info1 = new MyHomeAddress();
        info1.setCity('test1');
        info1.setCountry('test2');
        info1.setEmail('test3');
        info1.setProvince('test4');
        info1.setRemark('test5');
        info1.setStreet('test6');
        const info2 = new MyHomeAddress().parse(info1.toByteArray());

        expect(Buffer.compare(info1.toByteArray(), info2.toByteArray())).toBe(0);
        expect(info1.getCity()).toBe(info2.getCity());
        expect(info1.getCountry()).toBe(info2.getCountry());
        expect(info1.getEmail()).toBe(info2.getEmail());
        expect(info1.getProvince()).toBe(info2.getProvince());
        expect(info1.getRemark()).toBe(info2.getRemark());
        expect(info1.getStreet()).toBe(info2.getStreet());
    });

    test('testRewardInfoSerialization', () => {
        const randomHash = getRandomSha256Hash();
        const blocks = new Set<Sha256Hash>();
        blocks.add(randomHash);
        const info1 = new RewardInfo(randomHash, 2, blocks, 2);
        const bytes1 = info1.toByteArray();
        const info2 = new RewardInfo().parse(bytes1);
        const bytes2 = info2.toByteArray();

        expect(Buffer.compare(bytes1, bytes2)).toBe(0);
        expect(info1.getPrevRewardHash().equals(info2.getPrevRewardHash())).toBe(true);
        expect(info1.getChainlength()).toBe(info2.getChainlength());
        expect(Array.from(info1.getBlocks())[0].equals(Array.from(info2.getBlocks())[0])).toBe(true);
    });

    test('testTokenInfoSerialization', () => {
        const addresses: MultiSignAddress[] = [];
        
        // Create some MultiSignAddress objects to test serialization
        const multiSignAddr1 = new MultiSignAddress('token1', 'address1', 'pubKeyHex1', 1);
        multiSignAddr1.setPosIndex(0);
        multiSignAddr1.setBlockhash(getRandomSha256Hash());
        
        const multiSignAddr2 = new MultiSignAddress('token2', 'address2', 'pubKeyHex2', 2);
        multiSignAddr2.setPosIndex(1);
        multiSignAddr2.setBlockhash(getRandomSha256Hash());
        
        addresses.push(multiSignAddr1, multiSignAddr2);
        
        const tokens = Token.buildSimpleTokenInfo(
            true, // confirmed
            null, // prevblockhash
            '2', // tokenid
            '3', // tokenname
            '4', // description
            3, // signnumber
            2, // tokenindex
            4n, // amount (native bigint)
            true, // tokenstop
            null, // tokenKeyValues
            false, // revoked
            null, // language
            null, // classification
            0, // tokentype
            0, // decimals
            null, // domainName
            null  // domainNameBlockHash
        );
        const info1 = new TokenInfo();
        info1.setToken(tokens);
        info1.setMultiSignAddresses(addresses);
        const bytes1 = info1.toByteArray();
        
        // Test the parse functionality specifically
        const info2 = new TokenInfo().parse(bytes1);
        const bytes2 = info2.toByteArray();
        console.log(Utils.HEX.encode(bytes1));

        expect(Buffer.compare(bytes1, bytes2)).toBe(0);
        expect(info1.getMultiSignAddresses().length).toBe(
            info2.getMultiSignAddresses().length,
        );
        // Verify that the MultiSignAddress data is preserved after serialization/deserialization
        expect(info1.getMultiSignAddresses()[0].getAddress()).toBe(
            info2.getMultiSignAddresses()[0].getAddress()
        );
        expect(info1.getMultiSignAddresses()[0].getTokenid()).toBe(
            info2.getMultiSignAddresses()[0].getTokenid()
        );
        expect(info1.getMultiSignAddresses()[0].getPubKeyHex()).toBe(
            info2.getMultiSignAddresses()[0].getPubKeyHex()
        );
        expect(info1.getMultiSignAddresses()[0].getTokenHolder()).toBe(
            info2.getMultiSignAddresses()[0].getTokenHolder()
        );
        expect(info1.getMultiSignAddresses()[1].getAddress()).toBe(
            info2.getMultiSignAddresses()[1].getAddress()
        );
        expect(info1.getToken()!.getAmount()).toBe(info2.getToken()!.getAmount());
        expect(info1.getToken()!.getBlockHash()).toBe(
            info2.getToken()!.getBlockHash(),
        );
        expect(info1.getToken()!.getDescription()).toBe(
            info2.getToken()!.getDescription(),
        );
        expect(info1.getToken()!.getPrevblockhash()).toBe(
            info2.getToken()!.getPrevblockhash(),
        );
        expect(info1.getToken()!.getSignnumber()).toBe(
            info2.getToken()!.getSignnumber(),
        );
        expect(info1.getToken()!.getTokenid()).toBe(info2.getToken()!.getTokenid());
        expect(info1.getToken()!.getTokenindex()).toBe(
            info2.getToken()!.getTokenindex(),
        );
        expect(info1.getToken()!.getTokenname()).toBe(
            info2.getToken()!.getTokenname(),
        );
        expect(info1.getToken()!.getTokentype()).toBe(
            info2.getToken()!.getTokentype(),
        );
        expect(info1.getToken()!.getDomainName()).toBe(
            info2.getToken()!.getDomainName(),
        );
        expect(info1.getToken()!.isConfirmed()).toBe(
            info2.getToken()!.isConfirmed(),
        );
        expect(info1.getToken()!.isTokenstop()).toBe(
            info2.getToken()!.isTokenstop(),
        );
          expect(info1.getToken()!.getDomainNameBlockHash()).toBe(
            info2.getToken()!.getDomainNameBlockHash(),
        );
       
    });

    test('testKeyValueSerialization', () => {
        const kv = new KeyValue();
        kv.setKey('identity');
        kv.setValue('value');
        const bytes1 = kv.toByteArray();
        const k2 = new KeyValue().parse(bytes1);
        expect(kv.getKey()).toBe(k2.getKey());
        expect(kv.getValue()).toBe(k2.getValue());
    });

    test('testKeyValueListSerialization', () => {
        const kvs = new KeyValueList();

        const first = Buffer.from('my first file');
        let kv = new KeyValue();
        kv.setKey('myfirst');
        kv.setValue(Utils.HEX.encode(first));
        kvs.addKeyvalue(kv);
        kv = new KeyValue();
        kv.setKey('second.pdf');
        kv.setValue(Utils.HEX.encode(Buffer.from('second.pdf')));
        kvs.addKeyvalue(kv);
        const id = new KeyValueList().parse(kvs.toByteArray());

        expect(id.getKeyvalues().length).toBe(2);
    });

    test('testIdentityCoreSerialization', () => {
        const identityCore = new IdentityCore();
        identityCore.setSurname('zhang');
        identityCore.setForenames('san');
        identityCore.setSex('man');
        identityCore.setDateofissue('20200101');
        identityCore.setDateofexpiry('20201231');

        const id = IdentityCore.parse(identityCore.toByteArray());
        expect(id.getDateofissue()).toBe('20200101');
    });

    test('testIdentityCoreDataSerialization', () => {
        const identityCore = new IdentityCore();
        identityCore.setSurname('zhang');
        identityCore.setForenames('san');
        identityCore.setSex('man');
        identityCore.setDateofissue('20200101');
        identityCore.setDateofexpiry('20201231');
        const identityData = new IdentityData();
        identityData.setIdentityCore(identityCore);
        identityData.setIdentificationnumber('120123456789012345');
        identityCore.setDateofbirth('20201231');
        identityData.setPhoto(Buffer.from('readFile'));
        identityData.setIdentityCore(identityCore);
        const id = IdentityData.parse(identityData.toByteArray());
        expect(id.getIdentificationnumber()).toBe('120123456789012345');
        expect(identityData.uniqueNameIdentity()).toBe(
            identityData.uniqueNameIdentity(),
        );
        const identityData2 = new IdentityData();
        identityData2.setIdentificationnumber('546120123456789012345');
        expect(identityData.uniqueNameIdentity()).not.toBe(
            identityData2.uniqueNameIdentity(),
        );
        const identityData3 = new IdentityData();
        expect(identityData.uniqueNameIdentity()).not.toBe(
            identityData3.uniqueNameIdentity(),
        );
        const identityData4 = new IdentityData();
        identityData2.setIdentificationnumber('');
        expect(identityData4.uniqueNameIdentity()).toBe(
            identityData4.uniqueNameIdentity(),
        );
        expect(identityData3.uniqueNameIdentity()).toBe(
            identityData4.uniqueNameIdentity(),
        );
    });

    test.skip('testIdentitySerialization', () => {
        // ECIES encryption not available in TypeScript
    });
});
