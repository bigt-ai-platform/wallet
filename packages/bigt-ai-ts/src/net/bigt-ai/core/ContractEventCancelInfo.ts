import { Sha256Hash } from './Sha256Hash';
import { DataInputStream } from '../utils/DataInputStream';
import { UnsafeByteArrayOutputStream } from './UnsafeByteArrayOutputStream';
import { Utils } from '../utils/Utils';
import { PQConstants } from '../crypto/pq/PQConstants';

// This object being part of a signed transaction's data legitimates it
export class ContractEventCancelInfo {
    /**
     * The owner authorization is part of the transaction data, so the block
     * hash (tx hash / Merkle leaf) commits to the exact bytes the consensus
     * handler verifies. `Transaction.dataSignature` is deliberately not used
     * for the decision: it is excluded from the transaction hash.
     */
    private blockHash: Sha256Hash | null = null;
    private signerPubKey: Uint8Array | null = null;
    private authorization: Uint8Array | null = null;

    constructor(initialBlockHash?: Sha256Hash, signerPubKey?: Uint8Array | null, authorization?: Uint8Array | null) {
        if (initialBlockHash) {
            this.blockHash = initialBlockHash;
        }
        if (signerPubKey) {
            this.signerPubKey = signerPubKey.slice();
        }
        if (authorization) {
            this.authorization = authorization.slice();
        }
    }

    /**
     * The deterministic message the owner signs to authorize cancelling this
     * event. It is independent of the cancellation transaction's own inputs
     * and of the uncommitted `dataSignature` field.
     */
    public static authorizationHash(eventBlockHash: Sha256Hash): Sha256Hash {
        return Sha256Hash.of(new TextEncoder().encode("contract-event-cancel:" + eventBlockHash.toString()));
    }

    public getSignerPubKey(): Uint8Array | null {
        return this.signerPubKey === null ? null : this.signerPubKey.slice();
    }

    public setSignerPubKey(signerPubKey: Uint8Array | null): void {
        this.signerPubKey = signerPubKey === null || signerPubKey === undefined ? null : signerPubKey.slice();
    }

    public getAuthorization(): Uint8Array | null {
        return this.authorization === null ? null : this.authorization.slice();
    }

    public setAuthorization(authorization: Uint8Array | null): void {
        this.authorization = authorization === null || authorization === undefined ? null : authorization.slice();
    }

    public getBlockHash(): Sha256Hash | null {
        return this.blockHash;
    }

    public setBlockHash(blockHash: Sha256Hash | null): void {
        this.blockHash = blockHash;
    }

    public toByteArray(): Uint8Array {
        const baos = new UnsafeByteArrayOutputStream();
        try {
            const bytes = this.blockHash === null ? Sha256Hash.ZERO_HASH.getBytes() : this.blockHash.getBytes();
            baos.writeBytes(bytes, 0, bytes.length);
            const hasAuthorization = this.signerPubKey !== null && this.authorization !== null;
            baos.writeBoolean(hasAuthorization);
            if (hasAuthorization) {
                Utils.writeNBytes(baos, this.signerPubKey);
                Utils.writeNBytes(baos, this.authorization);
            }
            baos.close();
        } catch (e: any) {
            throw new Error(e);
        }
        return baos.toByteArray();
    }
    
    public parseDIS(dis: DataInputStream): ContractEventCancelInfo {
        const buf = dis.readBytes(Sha256Hash.LENGTH);
        this.blockHash = Sha256Hash.wrap(buf);
        // Old (pre-authorization) payloads end after the target hash. New ones
        // append the committed owner authorization; parsing it is optional so
        // historical blocks remain readable.
        if (dis.available() > 0) {
            const hasAuthorization = dis.readBoolean();
            if (hasAuthorization) {
                this.signerPubKey = Utils.readNBytes(dis, PQConstants.MAX_KEY_BUNDLE_BYTES);
                this.authorization = Utils.readNBytes(dis, PQConstants.MAX_SIGNATURE_BUNDLE_BYTES);
            }
        }
        return this;
    }

    public parse(buf: Uint8Array): ContractEventCancelInfo {
        const bain = new DataInputStream(new Uint8Array(buf));
        try {
            this.parseDIS(bain);
            bain.close();
        } catch (e: any) {
            throw new Error(e);
        }
        return this;
    }

    public parseChecked(buf: Uint8Array): ContractEventCancelInfo {
        try {
            return this.parse(buf);
        } catch (e: any) {
            throw new Error(e);
        }
    }
}
