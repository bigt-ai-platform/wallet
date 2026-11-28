/**
 * Abstract class representing network parameters for different blockchain networks.
 */
import { BitcoinSerializer } from "../core/BitcoinSerializer";

export abstract class NetworkParameters {
  // Static constants
  static readonly HEADER_SIZE = 168;
  /*
    80 + // Standard Bitcoin block header size
    32 + // additional branch prev block
    2 * 4 + // time and difftarget from int to long (8 bytes each instead of 4)
    8 + // sequence (lastMiningReward) long
    20 + // miner address
    4 + // blockType
    8; // height
    */
  static readonly BLOCK_VERSION_GENESIS = 1;
  static readonly MAX_DEFAULT_BLOCK_SIZE = 1000000;
  static readonly MAX_REWARD_BLOCK_SIZE = 1000000;
  static readonly ALLOWED_TIME_DRIFT = 2 * 60 * 60; // 2 hours
  static readonly MAX_BLOCK_SIGOPS = 20000;
  static readonly ORDER_TIMEOUT_MAX = 8 * 60 * 60; // 8 hours in seconds (matches Java)
  static readonly BIGT_AI_TOKENID_STRING = "bc";
  public static getBIGT_AI_TOKENID() {
    // Simple hex decoder to avoid circular dependencies
    const tokenString = this.BIGT_AI_TOKENID_STRING;
    const bytes = [];
    for (let i = 0; i < tokenString.length; i += 2) {
      bytes.push(parseInt(tokenString.substr(i, 2), 16));
    }
    return new Uint8Array(bytes);
  }
  static readonly BIGT_AI_TOKENNAME = "Bigt-Ai";
  static readonly BIGT_AI_DECIMAL = 6;
  static readonly ID_MAINNET = "main";
  static readonly ID_UNITTESTNET = "test";
  static readonly BigtAiCoinTotal = BigInt(10) ** BigInt(11 + NetworkParameters.BIGT_AI_DECIMAL);

  protected chainId: string = "L0";

  /** The chain id (e.g. "L0", "ordermatch"). Never null. */
  public getChainId(): string {
    return this.chainId;
  }

  public setChainId(chainId: string): void {
    this.chainId = chainId;
  }

  /** Whether this chain's genesis block should mint the native BIG token. */
  public genesisMintsBIG(): boolean {
    return true;
  }

  abstract getP2SHHeader(): number;
  abstract getAddressHeader(): number;
  abstract getAcceptableAddressCodes(): number[];
  abstract getId(): string;

  // Additional required methods
  abstract getMaxTarget(): bigint;

  abstract getProtocolVersionNum(version: number): number;
  abstract getBip32HeaderPub(): number;
  abstract getBip32HeaderPriv(): number;
  abstract getDumpedPrivateKeyHeader(): number;
  abstract serverSeeds(): string[];
  abstract getDnsSeeds(): string[];
  abstract getGenesisPub(): string;
  abstract getPacketMagic(): number;

  /**
   * "Never" for a chainlength activation: far above any real height, so the
   * rule stays inert until a chain pins its agreed rollout height (Java uses
   * `Long.MAX_VALUE`).
   */
  static readonly NEVER_ACTIVATE_CHAINLENGTH = Number.MAX_SAFE_INTEGER;

  /**
   * First chainlength at which this chain's hardening rules bind. Default
   * "never": a chain that has not opted in keeps computing the original
   * result at every height.
   */
  protected hardeningChainlength: number = NetworkParameters.NEVER_ACTIVATE_CHAINLENGTH;

  public getHardeningChainlength(): number {
    return this.hardeningChainlength;
  }

  public setHardeningChainlength(chainlength: number): void {
    this.hardeningChainlength = chainlength;
  }

  /** True when the hardening rules bind at `chainlength`. */
  public isHardeningActive(chainlength: number): boolean {
    return chainlength >= this.hardeningChainlength;
  }

  /**
   * First chainlength at which the fixed-width (32-byte) order money format
   * (version-3 `OrderOpenInfo`) is valid. Below it only v1/v2 payloads are
   * accepted. Default 0: the wallet always builds v3.
   */
  protected moneyFormatChainlength: number = 0;

  public getMoneyFormatChainlength(): number {
    return this.moneyFormatChainlength;
  }

  public setMoneyFormatChainlength(chainlength: number): void {
    this.moneyFormatChainlength = chainlength;
  }

  public isMoneyFormatActive(chainlength: number): boolean {
    return chainlength >= this.moneyFormatChainlength;
  }

  /** Whether this chain settles an ORDER book (Java `orderSettlementChain()`). */
  public orderSettlementChain(): boolean {
    return false;
  }

  protected readonly pqSuiteActivation: Map<number, number> = new Map<number, number>();

  public getPqSuites(): number[] {
    return Array.from(this.pqSuiteActivation.keys());
  }

  public addPqSuite(suiteId: number): void {
    this.pqSuiteActivation.set(suiteId, 0);
  }

  public removePqSuite(suiteId: number): void {
    this.pqSuiteActivation.delete(suiteId);
  }

  public getPqSuiteActivationHeight(suiteId: number): number {
    const h = this.pqSuiteActivation.get(suiteId);
    return h === undefined ? -1 : h;
  }

  public setPqSuiteActivationHeight(suiteId: number, height: number): void {
    this.pqSuiteActivation.set(suiteId, height);
  }

  public isPqEnabled(): boolean {
    return this.pqSuiteActivation.size > 0;
  }

  public isPqSuiteActive(suiteId: number): boolean;
  public isPqSuiteActive(suiteId: number, height: number): boolean;
  public isPqSuiteActive(suiteId: number, height?: number): boolean {
    if (height === undefined) return this.pqSuiteActivation.has(suiteId);
    const h = this.pqSuiteActivation.get(suiteId);
    return h !== undefined && height >= h;
  }

  public getSerializer(parseRetain: boolean): BitcoinSerializer {
    return new BitcoinSerializer(this, parseRetain);
  }

  private defaultSerializer: BitcoinSerializer | null = null;

  /**
   * Return the default serializer for this network. This is a shared serializer.
   */
  public getDefaultSerializer(): BitcoinSerializer {
    // Construct a default serializer if we don't have one
    if (this.defaultSerializer === null) {
      // Don't grab a lock unless we absolutely need it
      // In TypeScript/JavaScript we don't need synchronization as it's single-threaded
      // Now we have a lock, double check there's still no serializer
      // and create one if so.
      if (this.defaultSerializer === null) {
        // As the serializers are intended to be immutable, creating
        // two due to a race condition should not be a problem,
        // however to be safe we ensure only one exists for each network.
        this.defaultSerializer = this.getSerializer(false);
      }
    }
    return this.defaultSerializer;
  }
}
