import { Wallet, formatEther, keccak256, parseEther, parseUnits, toQuantity, ZeroHash } from 'ethers';
import { abi, AMOUNT, batchOutcome, CHAIN } from './protocol.mjs';
import { previousMedianQuote } from './gas-quote.mjs';

const SECOND = 1000;
const WINDOW = 4;
const BATCH_OVERHEAD = 135_000n;
const WALLET_LIMIT = 545_000n;
const NONCE_PREPARE_MS = 3500;
const PARENT_OBSERVE_MS = 950;
const HEAD_MAX_AGE_MS = 420;
const HEAD_SAMPLE_INTERVAL_MS = 130;
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export function settingsFrom(body) {
  const enabled = body.enabled === true;
  const gasMode = body.gasMode ?? 'fixed';
  const gasGwei = String(body.gasGwei ?? '');
  const dailyGasDai = String(body.dailyGasDai ?? '');
  const batchSize = Number(body.batchSize);
  const advanceMs = Number(body.advanceMs);
  if (!['fixed', 'previousMedian'].includes(gasMode) || !/^\d{1,8}(?:\.\d{1,9})?$/.test(gasGwei) || !/^\d{1,8}(?:\.\d{1,18})?$/.test(dailyGasDai)
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 64
    || !Number.isInteger(advanceMs) || advanceMs < 0 || advanceMs > 300) throw new Error('报价、预算、钱包数或提前量超出范围');
  if (enabled && (parseEther(dailyGasDai) === 0n || (gasMode === 'fixed' && parseUnits(gasGwei, 9) === 0n))) {
    throw new Error('启用前设置每日预算，使用手动报价时填写正数报价');
  }
  return { enabled, gasMode, gasGwei, dailyGasDai, batchSize, advanceMs };
}

function choose(candidates, settings, fees, quote) {
  const gasPrice = parseUnits(quote, 9);
  const cap = parseEther(settings.dailyGasDai);
  // Largest affordable split first; keep the persisted round-robin ordering.
  for (let count = Math.min(candidates.length, settings.batchSize); count >= 1; count--) {
    const gasLimit = BATCH_OVERHEAD + BigInt(count) * WALLET_LIMIT;
    const maximum = gasLimit * gasPrice;
    if (maximum > cap || maximum > fees) continue;
    const share = (maximum + BigInt(count) - 1n) / BigInt(count);
    const eligible = candidates.filter(row => row.limit >= share && BigInt(row.balance) >= share);
    if (eligible.length >= count) return { gasPrice, gasLimit, maximum, share, wallets: eligible.slice(0, count).map(row => row.wallet) };
  }
  return null;
}

export class Worker {
  constructor(store, protocol, privateKey, deployBlock) {
    this.store = store;
    this.protocol = protocol;
    this.signer = privateKey ? new Wallet(privateKey) : null;
    this.deployBlock = deployBlock;
    this.health = { mode: '启动中' };
    this.closed = false;
    this.prepared = null;
    this.replayed = null;
    this.nextScan = 0;
  }

  status(mode, details = {}) { this.health = { mode, ...details }; }

  async start() {
    while (!this.closed) {
      let wait = SECOND;
      try {
        wait = await this.tick();
        if (Date.now() >= this.nextScan && !this.prepared && this.protocol.implementation && this.deployBlock != null) {
          this.nextScan = Date.now() + 25 * SECOND;
          await this.scanDeposits().catch(error => console.error('充值同步', error.shortMessage ?? error.message));
        }
      } catch (error) {
        const previous = this.health.reason;
        const reason = error.shortMessage ?? error.message;
        this.status('等待核查', { reason });
        if (previous !== reason) console.error('批量销毁', reason);
      }
      await delay(wait);
    }
  }

  async tick() {
    const settings = this.store.settings();
    const pending = this.store.pending();
    if (pending) {
      this.prepared = null;
      await this.track(pending, settings);
      return 1300;
    }
    if (!settings.enabled || !this.signer || !this.protocol.implementation) {
      this.prepared = null;
      this.status('已暂停', { reason: settings.enabled ? '待配置发单钱包或委托合约' : null });
      return 1700;
    }
    let plan = this.prepared;
    if (!plan || Date.now() > plan.expires * SECOND || JSON.stringify(settings) !== plan.settingsKey) {
      const snapshot = await this.protocol.snapshot();
      const next = (snapshot.opening + WINDOW) * SECOND < Date.now() || this.store.hasDay(snapshot.day)
        ? snapshot.nextOpening : snapshot.opening;
      this.status('等待开窗', { opening: next });
      const remaining = next * SECOND - Date.now();
      if (remaining > 18 * SECOND || next !== snapshot.opening) {
        this.prepared = null;
        return Math.max(750, Math.min(3500, remaining - 17 * SECOND));
      }
      if (snapshot.epoch <= 0n || !snapshot.open || snapshot.initialOpen > snapshot.opening) {
        this.status('等待协议开放', { opening: next });
        return 1500;
      }
      if (remaining <= 0 && snapshot.cap - snapshot.used < AMOUNT) {
        this.status('当日额度已满', { opening: snapshot.nextOpening });
        return 1500;
      }
      const rows = this.store.approved();
      const candidates = [];
      for (let offset = 0; offset < rows.length; offset += 12) {
        const group = await Promise.allSettled(rows.slice(offset, offset + 12).map(async account => {
          if (BigInt(account.balance) === 0n) return null;
          const policy = await this.protocol.wallet(account.wallet, snapshot.block);
          return policy.delegated && policy.limit > 0n && (!policy.until || policy.until > BigInt(snapshot.opening + WINDOW))
            && policy.epoch !== snapshot.epoch && policy.last !== snapshot.epoch && policy.balance >= AMOUNT && policy.stake >= snapshot.stake
            ? { ...account, limit: policy.limit } : null;
        }));
        for (const item of group) if (item.status === 'fulfilled' && item.value) candidates.push(item.value);
        if (candidates.length >= 64 || Date.now() >= (snapshot.opening + 1) * SECOND) break;
      }
      let quote = settings.gasGwei;
      if (candidates.length && settings.gasMode === 'previousMedian') {
        try {
          quote = (await previousMedianQuote(snapshot.opening)).gasGwei;
        } catch (error) {
          this.status('等待 Gas 看板', { opening: next, reason: error.message });
          return 1500;
        }
      }
      const budget = choose(candidates, settings, snapshot.fees, quote);
      if (!budget) {
        this.status('本轮无符合条件的钱包', { opening: next, checked: rows.length, eligible: candidates.length, quote });
        return 1500;
      }
      plan = {
        ...budget, day: snapshot.day, epoch: snapshot.epoch, opens: snapshot.opening, expires: snapshot.opening + WINDOW,
        settingsKey: JSON.stringify(settings),
      };
      this.prepared = plan;
    }
    const first = plan.opens * SECOND - settings.advanceMs;
    let remaining = first - Date.now();
    if (!plan.envelope && remaining <= NONCE_PREPARE_MS) {
      plan.envelope = await this.prepareEnvelope(plan);
      remaining = first - Date.now();
    }
    const nextStage = plan.envelope ? PARENT_OBSERVE_MS : NONCE_PREPARE_MS;
    if (remaining > nextStage) {
      this.status('批次已准备', { opening: plan.opens, count: plan.wallets.length, maximum: formatEther(plan.maximum) });
      return Math.max(30, Math.min(900, remaining - nextStage));
    }
    await this.release(plan, settings);
    this.prepared = null;
    return 1100;
  }

  async verifiedNonce() {
    const sources = this.protocol.providers.slice(0, 2);
    const nonceReads = await Promise.all(sources.map(async source => {
      const [previous, pending] = await Promise.all(['latest','pending'].map(tag => source.send('eth_getTransactionCount', [this.signer.address, tag])));
      return { previous: BigInt(previous), pending: BigInt(pending) };
    }));
    const nonce = nonceReads[0].previous;
    if (nonceReads.some(row => row.previous !== nonce || row.pending !== nonce)) throw new Error('发单钱包有未确认的 nonce');
    return nonce;
  }

  async prepareEnvelope(plan) {
    const nonce = await this.verifiedNonce();
    const fallback = await this.signEnvelope(plan, nonce, 0n, ZeroHash);
    return { nonce, fallback };
  }

  async signEnvelope(plan, nonce, parent, parentHash) {
    const data = abi.encodeFunctionData('runBatch', [plan.wallets, [plan.opens, plan.expires, parent, parentHash, plan.day, plan.epoch], plan.share]);
    const raw = await this.signer.signTransaction({ type: 0, chainId: CHAIN, nonce: Number(nonce), gasPrice: plan.gasPrice,
      gasLimit: plan.gasLimit, to: this.protocol.implementation, data, value: 0 });
    return { raw, hash: keccak256(raw) };
  }

  async observeParent(opens, cutoff) {
    if (cutoff <= Date.now()) return null;
    const observed = new Map();
    const sample = async (provider, index) => {
      while (Date.now() < cutoff - 40 && !this.closed) {
        const started = Date.now();
        try {
          const header = await provider.send('eth_getBlockByNumber', ['latest', false]);
          if (header && Date.now() <= cutoff && /^0x[\da-fA-F]{64}$/.test(header.hash)) {
            observed.set(index, { hash: header.hash, number: BigInt(header.number), timestamp: Number(BigInt(header.timestamp)), started });
          }
        } catch {
          // Keep a prior observation only while its request is still fresh.
        }
        await delay(Math.max(0, started + HEAD_SAMPLE_INTERVAL_MS - Date.now()));
      }
    };
    for (const [index, provider] of this.protocol.providers.entries()) void sample(provider, index);
    await delay(Math.max(0, cutoff - Date.now()));
    const now = Date.now();
    const heads = [...observed.values()].filter(head => now - head.started <= HEAD_MAX_AGE_MS);
    if (heads.length < 2 || heads.some(head => head.timestamp >= opens)) return null;
    const highest = heads.reduce((height, head) => head.number > height ? head.number : height, 0n);
    const latest = heads.filter(head => head.number === highest && head.timestamp === opens - 1);
    if (latest.length < 2 || latest.some(head => head.hash !== latest[0].hash)) return null;
    return latest[0];
  }

  async release(plan, settings) {
    const { nonce, fallback } = plan.envelope ?? await this.prepareEnvelope(plan);
    const opensAt = plan.opens * SECOND;
    const first = opensAt - settings.advanceMs;
    const [candidate, latestNonce] = await Promise.all([
      settings.advanceMs ? this.observeParent(plan.opens, first) : null,
      this.verifiedNonce(),
    ]);
    if (latestNonce !== nonce) throw new Error('发单钱包 nonce 已变化，取消本轮预签批次');
    let parent = candidate;
    let envelope = parent ? await this.signEnvelope(plan, nonce, parent.number, parent.hash) : fallback;
    if (parent && Date.now() >= opensAt) {
      parent = null;
      envelope = fallback;
    }
    const submitAt = parent ? first : opensAt;
    if (submitAt > Date.now()) await delay(submitAt - Date.now());
    if (this.closed || Date.now() >= (plan.expires + 1) * SECOND) throw new Error('批次已错过开窗或服务停止，未广播');
    this.store.reserve({ ...plan, ...envelope, nonce });
    // Persist the selected envelope before any send. Recovery only rebroadcasts this hash.
    this.store.released(envelope.hash);
    await this.broadcast(envelope.raw, envelope.hash, { submitAt, opensAt });
    this.status('等待批次回执', { hash: envelope.hash });
  }

  async broadcast(raw, hash, timing) {
    const sentAt = Date.now();
    const results = await Promise.allSettled(this.protocol.providers.map(async provider => {
      const reported = await provider.send('eth_sendRawTransaction', [raw]);
      return { reported, ms: Date.now() - sentAt };
    }));
    const accepted = results.filter(result => result.status === 'fulfilled'
      && typeof result.value.reported === 'string' && result.value.reported.toLowerCase() === hash);
    const arrival = accepted.length ? ` · 首个 RPC 接受耗时 ${Math.min(...accepted.map(result => result.value.ms))}ms` : '';
    const launch = timing ? ` · 相对开窗 ${sentAt - timing.opensAt}ms · 相对计划 ${sentAt - timing.submitAt}ms` : '';
    this.store.log('广播', `${hash} · ${accepted.length}/${results.length} 个 RPC 返回同一哈希${launch}${arrival}`);
  }

  async track(batch, settings) {
    const receipt = await this.protocol.receipt(batch.hash);
    if (receipt) {
      const { gas, ...result } = batchOutcome(receipt, this.protocol.implementation, this.signer.address, JSON.parse(batch.wallets));
      this.store.settle(batch, gas, { ...result, blockHash: receipt.blockHash });
      this.status('批次已结算', { hash: batch.hash });
      return;
    }
    const wallets = JSON.parse(batch.wallets);
    if (settings.enabled && this.replayed !== batch.hash && Date.now() < (batch.expires + 1) * SECOND
      && this.signer && batch.raw && wallets.every(wallet => this.store.account(wallet)?.state === 'approved')) {
      this.replayed = batch.hash;
      this.store.released(batch.hash);
      await this.broadcast(batch.raw, batch.hash);
    }
    this.status('等待批次回执', { hash: batch.hash,
      reason: Date.now() >= (batch.expires + 1) * SECOND ? '窗口已结束，保留原哈希和预算，等两路 RPC 核对' : null });
  }

  async scanDeposits() {
    const sources = this.protocol.providers.slice(0,2);
    const last = this.store.get('depositCursor', this.deployBlock - 1);
    const latest = (await Promise.all(sources.map(provider => provider.send('eth_blockNumber', []))))
      .map(value => Number(BigInt(value))).reduce((a,b) => Math.min(a,b));
    const cap = Math.min(latest - 6, last + 250);
    if (cap <= last) return;
    const filter = { fromBlock: toQuantity(last + 1), toBlock: toQuantity(cap), address: this.protocol.implementation, topics: [abi.getEvent('GasDeposit').topicHash] };
    const logs = await Promise.all(sources.map(provider => provider.send('eth_getLogs', [filter])));
    const hashes = entries => [...new Set(entries.map(entry => entry.transactionHash.toLowerCase()))].sort();
    const entries = hashes(logs[0]);
    if (JSON.stringify(entries) !== JSON.stringify(hashes(logs[1]))) throw new Error('充值日志两路结果不一致');
    for (const hash of entries) {
      const receipt = await this.protocol.receipt(hash);
      if (!receipt) throw new Error('充值回执等待链上确认');
      const credit = this.protocol.deposit(receipt);
      this.store.credit(hash, credit.wallet, credit.amount);
    }
    this.store.set('depositCursor', cap);
  }
}
