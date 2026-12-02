import http from 'node:http';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, scrypt as deriveKey, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { getAddress, formatEther, Wallet } from 'ethers';
import { Store } from './store.mjs';
import { Protocol, DEFAULT_RPC, chainProviders } from './protocol.mjs';
import { Worker, settingsFrom } from './worker.mjs';
import { previousMedianQuote } from './gas-quote.mjs';

process.umask(0o077);
const derive = promisify(deriveKey);
const env = process.env;
const port = Number(env.PORT || '8879');
const url = new URL(env.PUBLIC_ORIGIN || `http://127.0.0.1:${port}`);
if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','localhost'].includes(url.hostname))) {
  throw new Error('公网管理页面须使用 HTTPS');
}
if (!env.ADMIN_USER || !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(env.ADMIN_PASSWORD_HASH ?? '')) throw new Error('缺少管理员账号或密码哈希');
const directory = env.STATE_DIR || './local/state';
mkdirSync(directory, { recursive: true });
const store = new Store(join(directory,'state.sqlite'));
const privatePath = env.CREDENTIALS_DIRECTORY
  ? join(env.CREDENTIALS_DIRECTORY, 'operator.key') : env.OPERATOR_KEY_FILE;
const privateKey = privatePath && existsSync(privatePath) ? readFileSync(privatePath,'utf8').trim() : null;
const sender = privateKey ? new Wallet(privateKey).address : env.OPERATOR_ADDRESS || null;
const urls = env.RPC_URLS ? env.RPC_URLS.split(',').map(url => url.trim()).filter(Boolean) : DEFAULT_RPC;
if (new Set(urls).size < 2 || urls.some(item => new URL(item).protocol !== 'https:')) throw new Error('至少配置两个 HTTPS RPC');
const implementation = env.IMPLEMENTATION_ADDRESS || null;
const deployBlock = env.IMPLEMENTATION_DEPLOY_BLOCK ? Number(env.IMPLEMENTATION_DEPLOY_BLOCK) : null;
if (implementation && (!Number.isSafeInteger(deployBlock) || deployBlock <= 0)) throw new Error('委托合约应设置确认部署区块');
const protocol = new Protocol(chainProviders(urls), implementation, sender);
const worker = new Worker(store, protocol, privateKey, deployBlock);
let runtime = { ready: false, reason: '待配置发单账户和链上委托合约' };

async function refresh() {
  if (!implementation || !sender) return;
  try {
    await protocol.snapshot();
    runtime = { ready: Boolean(privateKey), reason: privateKey ? null : '待配置发单钱包' };
  } catch (error) {
    runtime = { ready: false, reason: error.shortMessage ?? error.message };
  }
}

const actions = [
  'function setPolicy(uint128 maxGasShare,uint48 validUntil)', 'function revoke()', 'function deposit() payable',
  'function policy() view returns (uint128 maxGasShare,uint48 validUntil,uint256 lastEpoch)',
];
const assets = new Map([
  ['/', ['../public/index.html','text/html; charset=utf-8']],
  ['/admin', ['../public/admin.html','text/html; charset=utf-8']],
  ['/styles.css', ['../public/styles.css','text/css; charset=utf-8']],
  ['/client.js', ['../public/client.js','text/javascript; charset=utf-8']],
  ['/admin.js', ['../public/admin.js','text/javascript; charset=utf-8']],
  ['/ethers.js', ['../node_modules/ethers/dist/ethers.min.js','text/javascript; charset=utf-8']],
]);
const attempts = new Map();
let purgeAt = 0;

function rate(request, key, limit) {
  const now = Date.now();
  if (now > purgeAt) {
    for (const [key, value] of attempts) if (value.end < now) attempts.delete(key);
    purgeAt = now + 60_000;
  }
  const identifier = `${key}:${request.headers['x-real-ip'] || request.socket.remoteAddress}`;
  const entry = attempts.get(identifier) ?? { end: 0, hits: 0 };
  if (entry.end < now) { entry.end = now + 60_000; entry.hits = 0; }
  attempts.set(identifier, entry);
  return ++entry.hits <= limit;
}

function security(response) {
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cache-Control', 'no-store');
  if (url.protocol === 'https:') response.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

function reply(res,status,data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, (_, value) => typeof value === 'bigint' ? String(value) : value));
}

async function body(request) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('需要 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 16_384) throw new Error('请求数据过长');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function cookie(token, expire = false) {
  return `liwai_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${expire ? 0 : 43200}${url.protocol === 'https:' ? '; Secure' : ''}`;
}

function showAccount(account) { return { ...account, dai: formatEther(account.balance) }; }

const server = http.createServer(async (req,res) => {
  security(res);
  try {
    if (req.headers.host !== url.host) return reply(res,421,{ error:'访问地址与配置不符' });
    const target = new URL(req.url,'http://127.0.0.1');
    const path = target.pathname;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      res.writeHead(200, {'Content-Type':type});
      return res.end(readFileSync(new URL(file,import.meta.url)));
    }
    if (req.method === 'GET' && path === '/healthz') return reply(res,200,{ online: true });
    if (req.method === 'GET' && path === '/api/info') return reply(res,200,{
      ready: runtime.ready, chainId: '0x1a3a', implementation, sender, rpc: DEFAULT_RPC[0], actions,
    });
    if (req.method === 'POST' && req.headers.origin !== url.origin) return reply(res,403,{ error:'请求来源不匹配' });
    const token = req.headers.cookie?.match(/(?:^|;\s*)liwai_session=([^;]*)/)?.[1] ?? '';

    if (path === '/api/login' && req.method === 'POST') {
      if (!rate(req,'login',6)) return reply(res,429,{ error:'尝试过多，请一分钟后再试' });
      const data = await body(req);
      const password = String(data.password ?? '');
      if (password.length > 512) return reply(res,401,{ error:'账号或密码不符' });
      const [salt,hash] = env.ADMIN_PASSWORD_HASH.split(':');
      const check = await derive(password, Buffer.from(salt,'hex'), 64);
      if (!timingSafeEqual(check,Buffer.from(hash,'hex')) || data.user !== env.ADMIN_USER) return reply(res,401,{ error:'账号或密码不符' });
      res.setHeader('Set-Cookie', cookie(store.login()));
      return reply(res,200,{ ok:true });
    }
    if (path.startsWith('/api/admin/')) {
      if (!store.loggedIn(token)) return reply(res,401,{ error:'请先登录' });
      if (req.method === 'POST') {
        const data = await body(req);
        if (path === '/api/admin/logout') {
          store.logout(token);
          res.setHeader('Set-Cookie',cookie('',true));
          return reply(res,200,{ ok:true });
        }
        if (path === '/api/admin/settings') {
          const settings = settingsFrom(data);
          if (settings.enabled && !runtime.ready) throw new Error(runtime.reason || '运行前检查未通过');
          store.set('config',settings);
          store.log('保存配置',settings.enabled ? '自动发单开启' : '自动发单暂停');
          return reply(res,200,{ ok:true });
        }
        if (path === '/api/admin/account') {
          if (!['approved','removed'].includes(data.state) || typeof data.label !== 'string' || data.label.length > 64) throw new Error('钱包操作无效');
          store.manage(getAddress(data.wallet), data.state, data.label.trim());
          return reply(res,200,{ ok:true });
        }
        if (path === '/api/admin/refund') {
          if (!/^0x[\da-fA-F]{64}$/.test(data.hash ?? '')) throw new Error('退款交易哈希无效');
          if (!sender) throw new Error('发单钱包尚未配置');
          const wallet = getAddress(data.wallet);
          const hash = data.hash.toLowerCase();
          const amount = await protocol.refund(hash,wallet);
          if (amount === null) return reply(res,202,{ pending:true });
          const result = store.recordRefund(hash,wallet,amount);
          return reply(res,200,{ recorded:result.recorded, amount:formatEther(amount), dai:formatEther(result.account.balance) });
        }
      }
      if (req.method === 'GET' && path === '/api/admin/status') {
        const settings = store.settings();
        const quote = settings.gasMode === 'previousMedian'
          ? await previousMedianQuote().catch(error => ({ error: error.message }))
          : { gasGwei: settings.gasGwei };
        return reply(res,200,{ runtime, worker: worker.health, settings, quote, accounts:store.accounts().map(showAccount),
          batches:store.recent().map(row=>({ ...row, wallets:JSON.parse(row.wallets), result:row.result ? JSON.parse(row.result) : null })), events:store.events(), sender, implementation });
      }
      return reply(res,404,{ error:'找不到接口' });
    }
    if (req.method === 'POST' && ['/api/account','/api/enroll','/api/deposit'].includes(path)) {
      if (!rate(req,'public',20)) return reply(res,429,{ error:'请稍后重试' });
      const data = await body(req);
      const wallet = getAddress(data.wallet);
      const account = store.account(wallet);
      if (path === '/api/account') {
        const chain = implementation ? await protocol.wallet(wallet).catch(() => null) : null;
        const active = chain == null ? null : Boolean(chain.delegated && chain.limit > 0n
          && (!chain.until || chain.until > BigInt(Math.floor(Date.now() / 1000))));
        let delegation = 'unknown';
        if (chain?.delegated) delegation = 'current';
        else if (chain?.code === '0x') delegation = 'none';
        else if (chain?.code?.startsWith('0xef0100')) delegation = 'other';
        else if (chain?.code) delegation = 'contract';
        return reply(res,200,{ state:account?.state ?? 'new', dai:formatEther(account?.balance || '0'), active, delegation });
      }
      if (!runtime.ready) return reply(res,503,{ error:'服务尚未开放授权与充值' });
      if (path === '/api/enroll') {
        const policy = await protocol.wallet(wallet);
        if (!policy.delegated || policy.limit <= 0n || (policy.until && policy.until <= BigInt(Math.floor(Date.now()/1000)))) throw new Error('还未查到有效链上授权');
        const enrolled = store.enroll(wallet);
        return reply(res,200,{ state:enrolled.state });
      }
      if (!/^0x[\da-fA-F]{64}$/.test(data.hash ?? '')) throw new Error('充值交易哈希无效');
      const hash = data.hash.toLowerCase();
      const receipt = await protocol.receipt(hash);
      if (!receipt) return reply(res,202,{ pending:true });
      const deposit = protocol.deposit(receipt);
      if (deposit.wallet !== wallet) throw new Error('充值钱包与回执不一致');
      return reply(res,200,{ dai:formatEther(store.credit(hash, wallet, deposit.amount).balance) });
    }
    return reply(res,404,{ error:'找不到页面' });
  } catch (error) {
    const message = String(error.shortMessage ?? error.message);
    if (message.startsWith('SQLITE') || message.includes('sqlite')) {
      console.error('SQLite database operation failed');
      return reply(res,500,{ error:'账本暂时不可用' });
    }
    return reply(res,400,{ error: message.slice(0,300) });
  }
});
server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
server.listen(port,'127.0.0.1',()=>console.log(`Liwai operator listening on 127.0.0.1:${port}`));
setInterval(refresh, 50_000).unref();
void refresh();
void worker.start();
function close(){ worker.closed = true; server.close(() => process.exit(0)); }
process.on('SIGTERM',close);
process.on('SIGINT',close);
