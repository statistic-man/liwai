import { Interface, getAddress, isHexString, parseEther, toQuantity } from '/ethers.js';

const element = id => document.getElementById(id);
const chain = '0x1a3a';
let config, provider, address;
let busy = false;
let activePolicy = null;
let delegation = 'unknown';
const otherDelegation = '此钱包已有其他 EIP-7702 委托。切换会影响原服务，须由钱包本人确认迁移。';
const status = (message, error = false) => {
  element('status').textContent = message;
  element('status').dataset.error = error;
};

async function api(path, data) {
  const options = data ? { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(data) } : {};
  const response = await fetch(path,options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error);
  return payload;
}

const request = (method, params = []) => provider.request({method,params});
const stateName = { approved:'已接纳', pending:'待接纳', new:'尚未报名', removed:'已停用' };
const marker = () => `0xef0100${config.implementation.toLowerCase().slice(2)}`;
const encoder = () => new Interface(config.actions);

function controls(state) {
  element('connect').disabled = busy;
  element('grant').disabled = busy || !address || !config?.ready || ['other', 'contract'].includes(delegation);
  element('check').disabled = busy || !address;
  const canDeposit = Boolean(address && config?.ready && state === 'approved' && activePolicy === true);
  element('deposit').disabled = busy || !canDeposit;
  element('depositHint').hidden = canDeposit;
  element('depositHint').textContent = activePolicy === true ? '后台接纳此钱包后可充值。' : '授权生效且后台接纳后可充值。';
  element('revoke').disabled = busy || !address || !config?.implementation || activePolicy !== true;
}

async function activeWallet() {
  const [first] = await request('eth_accounts');
  if (!first || getAddress(first) !== address) throw new Error('当前钱包账号已切换，请重新连接');
  if (await request('eth_chainId') !== chain) throw new Error('请切换到 Anubis 主网再操作');
}

async function connect() {
  config ??= await api('/api/info');
  provider = window.tokenpocket?.ethereum ?? window.ethereum;
  if (!provider?.request) throw new Error('未检测到钱包，请用钱包 App 内置浏览器打开网页');
  const [first] = await request('eth_requestAccounts');
  if (!first) throw new Error('钱包未返回账号');
  if (await request('eth_chainId') !== chain) {
    try { await request('wallet_switchEthereumChain', [{chainId:chain}]); }
    catch (error) {
      if (Number(error.code) !== 4902) throw error;
      await request('wallet_addEthereumChain', [{ chainId:chain, chainName:'Anubis Mainnet', rpcUrls:[config.rpc],
        nativeCurrency:{ name:'DAI',symbol:'DAI',decimals:18 }, blockExplorerUrls:['https://anubisscan.io'] }]);
      if (await request('eth_chainId') !== chain) await request('wallet_switchEthereumChain', [{chainId:chain}]);
    }
  }
  address = getAddress(first);
  activePolicy = null;
  delegation = 'unknown';
  await activeWallet();
  element('address').textContent = address;
  return refresh();
}

async function refresh() {
  const result = await api('/api/account',{wallet:address});
  element('credit').textContent = `${result.dai} DAI`;
  activePolicy = result.active;
  delegation = result.delegation ?? 'unknown';
  if (delegation === 'other') {
    status(otherDelegation, true);
    return result.state;
  }
  if (delegation === 'contract') {
    status('此地址已有合约代码，请连接可签署 EIP-7702 的普通钱包。', true);
    return result.state;
  }
  const chainState = activePolicy === true ? '链上授权有效' : activePolicy === false ? '链上授权未生效或已撤销' : '链上授权待核对';
  status(`${stateName[result.state] ?? result.state} · ${config?.ready ? chainState : '服务未开放授权和充值'}`);
  return result.state;
}

async function reportEnrollment() {
  let result;
  try { result = await api('/api/enroll',{wallet:address}); }
  catch (error) {
    if (error.message.includes('还未查到')) throw new Error('授权可能仍在确认中，稍后点「刷新授权状态」');
    throw error;
  }
  await refresh();
  return result.state;
}

function positiveAmount(id) {
  const amount = element(id).value.trim();
  if (!/^\d{1,8}(?:\.\d{1,18})?$/.test(amount) || parseEther(amount) <= 0n) throw new Error('请输入大于 0 的有效金额');
  return parseEther(amount);
}

async function grant() {
  await activeWallet();
  const limit = positiveAmount('limit');
  const days = Number(element('lifetime').value);
  const until = days ? Math.floor(Date.now()/1000) + days * 86400 : 0;
  const data = encoder().encodeFunctionData('setPolicy',[limit,until]);
  const code = (await request('eth_getCode',[address,'latest'])).toLowerCase();
  if (code === marker()) {
    await request('eth_sendTransaction',[{from:address,to:address,data,value:'0x0'}]);
  } else if (code === '0x') {
    try {
      const capabilities = await request('wallet_getCapabilities',[address,[chain]]);
      if (capabilities?.[chain]?.eip7702Auth == null || capabilities[chain].eip7702Auth === false) {
        throw new Error('钱包未公开 Anubis 的第三方委托能力');
      }
      await request('wallet_sendCalls',[{ version:'2.0.0', from:address, chainId:chain, atomicRequired:false,
        calls:[{to:address,data,value:'0x0'}], capabilities:{eip7702Auth:{delegation:config.implementation,optional:false}} }]);
    } catch (error) {
      if (Number(error.code) === 4001) throw new Error('你已取消钱包确认');
      throw new Error(`未能开通此钱包的 Anubis 7702 委托。${error.shortMessage ?? error.message ?? '钱包未提供对应入口'}`);
    }
  } else {
    throw new Error(otherDelegation);
  }
  return reportEnrollment();
}

async function revoke() {
  await activeWallet();
  const code = (await request('eth_getCode',[address,'latest'])).toLowerCase();
  if (code !== marker()) throw new Error('此地址没有指向本服务的链上委托');
  await request('eth_sendTransaction',[{from:address,to:address,data:encoder().encodeFunctionData('revoke'),value:'0x0'}]);
  activePolicy = null;
  status('撤销已提交。钱包回执确认后，代抢权限会失效。');
}

async function deposit() {
  await activeWallet();
  const requirements = await api('/api/account',{wallet:address});
  if (requirements.state !== 'approved' || requirements.active !== true) throw new Error('充值前请确认已经接纳，且链上授权有效');
  const value = toQuantity(positiveAmount('amount'));
  const hash = await request('eth_sendTransaction',[{from:address,to:config.implementation,data:encoder().encodeFunctionData('deposit'),value}]);
  if (!isHexString(hash,32)) throw new Error('钱包未返回充值交易哈希');
  const result = await api('/api/deposit',{wallet:address,hash});
  if (result.pending) status('充值已提交，账本会在链上确认后更新。');
  else { await refresh(); status('充值已入账'); }
}

let accountState = 'new';
function action(fn) {
  return async () => {
    if (busy) return;
    busy = true;
    controls(accountState);
    try { const result = await fn(); if (typeof result === 'string') accountState = result; }
    catch (error) { status(error.shortMessage ?? error.message ?? '钱包操作失败',true); }
    finally { busy = false; controls(accountState); }
  };
}

element('connect').onclick = action(connect);
element('grant').onclick = action(grant);
element('check').onclick = action(async () => {
  config = await api('/api/info');
  if (config.ready) {
    await activeWallet();
    const code = (await request('eth_getCode',[address,'latest'])).toLowerCase();
    if (code === marker() && accountState === 'new') return reportEnrollment();
  }
  return refresh();
});
element('revoke').onclick = action(revoke);
element('deposit').onclick = action(deposit);
api('/api/info').then(info => {
  config = info;
  status(info.ready ? '请连接钱包查看开通状态' : '服务尚未开放授权和充值');
}).catch(error=>status(error.message,true));
