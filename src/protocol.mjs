import { Contract, FetchRequest, Interface, JsonRpcProvider, getAddress, toQuantity, zeroPadValue } from 'ethers';
import fs from 'node:fs';
import { verifyContractIdentity } from './protocol-identity.mjs';

export const CHAIN = 6714;
export const AMOUNT = 500_000_000_000n;
export const POWER = 1000n * 10n ** 18n;
export const LEDGER = '0x9E68F61E2615cc1D2C4a2D0026bFc1EBFdf68C1b';
export const GATE = '0xb975Fd9B03fF440d6a43a52A7F072154CB520a4B';
export const CLOCK = '0x6C5352E15A8327C3F44898FE220100Edc2989C58';
export const TOKEN = '0x4D1D808a081FdAc440703b3765FC61f8028C06B8';
export const DEFAULT_RPC = ['https://rpc.anubispace.org', 'https://rpc2.anubispace.org', 'https://rpc3.anubispace.org'];
export const artifact = JSON.parse(fs.readFileSync(new URL('../contracts/WeeklyBurnOperator.json', import.meta.url)));
export const abi = new Interface(artifact.abi);
const ledgerAbi = [
  'function depositsOpen() view returns (bool)', 'function lgnsBurnGate() view returns(address)',
  'function lgns() view returns(address)', 'function lgnsPowerRate() view returns(uint256)',
  'function minimumLgns() view returns(uint256)', 'event PowerBurnQueued(address indexed user,uint256 lgnsAmount,uint256 power,uint256 indexed queueIndex)',
];
const gateAbi = [
  'function DAILY_OPENS_AFTER() view returns(uint256)', 'function BURN_OPENS_AT() view returns(uint256)',
  'function dailyMaximumLgns() view returns(uint256)', 'function burnedLgnsToday() view returns(uint256)',
  'function maximumLgns() view returns(uint256)', 'function minimumStake() view returns(uint256)',
  'function stakeOf(address wallet) view returns(uint256)', 'function burnEpochOf(address wallet) view returns(uint256)',
];
const clockAbi = [
  'function currentDay() view returns(uint256)', 'function currentEpoch() view returns(uint256)',
  'function dayStart(uint256 day) view returns(uint256)', 'function daySeconds() view returns(uint256)',
  'function epochDays() view returns(uint256)',
];
const tokenAbi = [
  'function balanceOf(address) view returns(uint256)', 'function decimals() view returns(uint8)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
];
const ledgerEvents = new Interface(ledgerAbi);
const tokenEvents = new Interface(tokenAbi);
const lower = value => value.toLowerCase();
const rpcTags = block => ({ blockTag: Number(BigInt(block.number)) });
const same = (a,b) => JSON.stringify(a, (_, value) => typeof value === 'bigint' ? String(value) : value)
  === JSON.stringify(b, (_, value) => typeof value === 'bigint' ? String(value) : value);

export function expectedRuntime(implementation, operator) {
  let runtime = artifact.runtimeTemplate.slice(2);
  for (const [name, address] of Object.entries({ implementation, operator })) {
    for (const reference of artifact.immutableReferences[name]) {
      const start = reference.start * 2;
      const end = start + reference.length * 2;
      runtime = runtime.slice(0, start) + lower(zeroPadValue(address, reference.length)).slice(2) + runtime.slice(end);
    }
  }
  return `0x${runtime}`;
}

export function chainProviders(list) {
  return list.map(url => {
    const request = new FetchRequest(url);
    request.timeout = 3000;
    return new JsonRpcProvider(request, CHAIN, { staticNetwork: true, batchStallTime: 1 });
  });
}

export class Protocol {
  constructor(providers, implementation, sender) {
    this.providers = providers;
    this.implementation = implementation ? getAddress(implementation) : null;
    this.sender = sender ? getAddress(sender) : null;
    this.marker = this.implementation ? `0xef0100${lower(this.implementation).slice(2)}` : null;
  }

  async pin() {
    const sources = this.providers.slice(0, 2);
    const latest = await Promise.all(sources.map(provider => provider.send('eth_getBlockByNumber', ['latest', false])));
    if (latest.some(block => !block || Math.abs(Math.floor(Date.now() / 1000) - Number(BigInt(block.timestamp))) > 12)) {
      throw new Error('RPC 区块过旧或系统时间偏移');
    }
    const height = latest.map(block => BigInt(block.number)).reduce((a,b) => a < b ? a : b);
    const agreed = await Promise.all(sources.map(provider => provider.send('eth_getBlockByNumber', [toQuantity(height), false])));
    if (!agreed[0]?.hash || agreed[0].hash !== agreed[1]?.hash) throw new Error('RPC 区块还未一致');
    return agreed[0];
  }

  async snapshot() {
    if (!this.implementation || !this.sender) throw new Error('待配置委托合约及发单钱包');
    const block = await this.pin();
    const tag = rpcTags(block);
    const states = await Promise.all(this.providers.slice(0,2).map(async provider => {
      const l = new Contract(LEDGER, ledgerAbi, provider);
      const g = new Contract(GATE, gateAbi, provider);
      const c = new Contract(CLOCK, clockAbi, provider);
      const token = new Contract(TOKEN, tokenAbi, provider);
      const [chain, day, epoch, opensAfter, initialOpen, open, gate, lgns, rate, min, max, daySpan, epochSpan, decimals, fees] = await Promise.all([
        provider.send('eth_chainId', []), c.currentDay(tag), c.currentEpoch(tag), g.DAILY_OPENS_AFTER(tag), g.BURN_OPENS_AT(tag), l.depositsOpen(tag),
        l.lgnsBurnGate(tag), l.lgns(tag), l.lgnsPowerRate(tag), l.minimumLgns(tag), g.maximumLgns(tag),
        c.daySeconds(tag), c.epochDays(tag), token.decimals(tag), provider.getBalance(this.sender, tag.blockTag),
      ]);
      if (Number(BigInt(chain)) !== CHAIN || gate !== GATE || lgns !== TOKEN || rate !== 2n * 10n ** 18n
          || min > AMOUNT || max < AMOUNT || daySpan !== 86400n || epochSpan !== 7n || decimals !== 9n || opensAfter >= daySpan) {
        throw new Error('链或协议规则已变化');
      }
      const [start, next, cap, used, stake] = await Promise.all([
        c.dayStart(day, tag), c.dayStart(day + 1n, tag), g.dailyMaximumLgns(tag), g.burnedLgnsToday(tag), g.minimumStake(tag),
        verifyContractIdentity(provider, tag.blockTag, gate), this.identity(provider, tag.blockTag),
      ]);
      return { day, epoch, opening: Number(start + opensAfter), nextOpening: Number(next + opensAfter), initialOpen: Number(initialOpen), open, cap, used, stake, fees };
    }));
    if (!same(...states)) throw new Error('RPC 协议状态不一致');
    return { ...states[0], block };
  }

  async identity(provider, blockTag) {
    const code = await provider.getCode(this.implementation, blockTag);
    if (lower(code) !== expectedRuntime(this.implementation, this.sender)) throw new Error('委托合约字节码不符');
    const contract = new Contract(this.implementation, abi, provider);
    const [implementation, owner] = await Promise.all([contract.implementation({ blockTag }), contract.operator({ blockTag })]);
    if (implementation !== this.implementation || owner !== this.sender) throw new Error('委托合约或发单钱包地址不符');
  }

  async wallet(wallet, block) {
    if (!this.marker) throw new Error('委托合约尚未开通');
    const fixed = block ?? await this.pin();
    const tag = rpcTags(fixed);
    const states = await Promise.all(this.providers.slice(0,2).map(async provider => {
      const code = await provider.getCode(wallet, tag.blockTag);
      if (lower(code) !== this.marker) return { code, delegated: false };
      const contract = new Contract(wallet, abi, provider);
      const token = new Contract(TOKEN, tokenAbi, provider);
      const gate = new Contract(GATE, gateAbi, provider);
      const [[limit, until, last], balance, stake, epoch] = await Promise.all([
        contract.policy(tag), token.balanceOf(wallet, tag), gate.stakeOf(wallet, tag), gate.burnEpochOf(wallet, tag),
      ]);
      return { code, delegated: true, limit, until, last, balance, stake, epoch };
    }));
    if (!same(...states)) throw new Error('RPC 钱包状态不一致');
    return states[0];
  }

  async receipt(hash, confirmations = 6) {
    const results = await Promise.all(this.providers.slice(0,2).map(async provider => {
      const receipt = await provider.send('eth_getTransactionReceipt', [hash]);
      if (!receipt) return null;
      if (receipt.transactionHash?.toLowerCase() !== hash.toLowerCase()) throw new Error('回执交易哈希不符');
      const [canonical, height] = await Promise.all([
        provider.send('eth_getBlockByNumber', [receipt.blockNumber, false]), provider.send('eth_blockNumber', []),
      ]);
      if (!canonical || canonical.hash !== receipt.blockHash || BigInt(height) + 1n - BigInt(receipt.blockNumber) < BigInt(confirmations)) return null;
      return receipt;
    }));
    if (!results.every(Boolean)) return null;
    const normalized = r => [r.transactionHash,r.from,r.to,r.status,r.blockHash,r.contractAddress,r.gasUsed,r.effectiveGasPrice,
      r.logs.map(log => [log.address,log.data,log.topics,log.logIndex,log.removed ?? false])];
    if (!same(...results.map(normalized))) throw new Error('RPC 回执不一致');
    return results[0];
  }

  async refund(hash, wallet) {
    const receipt = await this.receipt(hash);
    if (!receipt) return null;
    if (BigInt(receipt.status) !== 1n || lower(receipt.from ?? '') !== lower(this.sender ?? '') || lower(receipt.to ?? '') !== lower(wallet)) {
      throw new Error('退款必须由发单钱包成功原路转给此钱包');
    }
    const results = await Promise.all(this.providers.slice(0,2).map(provider => provider.send('eth_getTransactionByHash', [hash])));
    const normalize = tx => tx && [tx.hash, tx.blockHash, tx.from, tx.to, tx.input, tx.value];
    if (!results.every(Boolean) || !same(...results.map(normalize))) throw new Error('退款交易两路节点还未一致');
    const tx = results[0];
    if (lower(tx.hash) !== lower(hash) || tx.blockHash !== receipt.blockHash || lower(tx.from ?? '') !== lower(this.sender)
      || lower(tx.to ?? '') !== lower(wallet) || tx.input !== '0x' || BigInt(tx.value) <= 0n) {
      throw new Error('该哈希不是成功的原生 DAI 原路退款');
    }
    return BigInt(tx.value);
  }

  deposit(receipt) {
    if (BigInt(receipt.status) !== 1n || lower(receipt.to ?? '') !== lower(this.implementation ?? '')) throw new Error('充值回执无效');
    const credits = receipt.logs.filter(log => lower(log.address) === lower(this.implementation)).map(log => abi.parseLog(log)).filter(log => log?.name === 'GasDeposit');
    if (credits.length !== 1 || lower(credits[0].args.wallet) !== lower(receipt.from) || credits[0].args.amount <= 0n) throw new Error('未找到对应充值事件');
    return { wallet: getAddress(credits[0].args.wallet), amount: credits[0].args.amount };
  }
}

export function batchOutcome(receipt, implementation, sender, wallets) {
  if (getAddress(receipt.from) !== sender || getAddress(receipt.to) !== implementation) throw new Error('回执的发单账户或目标错误');
  if (!receipt.effectiveGasPrice) throw new Error('回执不含实际 Gas 费率');
  const gas = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
  if (BigInt(receipt.status) !== 1n) return { gas, state: 'reverted', succeeded: [] };
  const succeeded = receipt.logs.filter(log => lower(log.address) === lower(implementation)).map(log => abi.parseLog(log))
    .filter(log => log?.name === 'BurnResult' && log.args.succeeded).map(log => getAddress(log.args.wallet));
  const transfers = receipt.logs.filter(log => lower(log.address) === lower(TOKEN)).map(log => tokenEvents.parseLog(log))
    .filter(log => log?.name === 'Transfer' && wallets.includes(getAddress(log.args.from))
      && lower(log.args.to) === '0x0000000000000000000000000000000000000000');
  const credits = receipt.logs.filter(log => lower(log.address) === lower(LEDGER)).map(log => ledgerEvents.parseLog(log))
    .filter(log => log?.name === 'PowerBurnQueued');
  if (!succeeded.length || new Set(succeeded).size !== succeeded.length || transfers.length !== succeeded.length || credits.length !== succeeded.length
    || succeeded.some(wallet => !wallets.includes(wallet)
      || transfers.filter(log => getAddress(log.args.from) === wallet && log.args.value === AMOUNT).length !== 1
      || credits.filter(log => getAddress(log.args.user) === wallet && log.args.lgnsAmount === AMOUNT && log.args.power === POWER).length !== 1)) {
    throw new Error('实际销毁与 Power 排队回执未对上');
  }
  return { gas, state: 'confirmed', succeeded };
}
