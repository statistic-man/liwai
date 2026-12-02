# 里外 Anubis 每周销毁

手机授权页和登录后台。客户使用原有钱包批准 500 LGNS 的固定销毁权限，Power 仍排队记在原钱包。后台可审核、停用任意数量的钱包，并配置每批上限、提前量、Gas 报价及每日预算。批准且有预存余额的账号才参与。单批以同一笔交易执行，协议时间、链上额度或对应记账异常时停止或回滚。

## 开通与停用

1. 客户用钱包内置浏览器打开服务页面，切换 Anubis 主网 `6714`，设置每批 Gas 分摊上限和授权期限。
2. 钱包已正确委托时，可发送普通交易设置权限。未委托时，页面使用钱包主动公开的 `eip7702Auth` 能力请求委托和设置权限。钱包须识别链及指定的委托合约。独立钱包只有普通连接能力时页面会提示不开通。
3. 链上权限核对成功后提交报名。管理员登录 `/admin` 审批后，客户可用原钱包确认充值。原生 DAI 通过固定合约转入独立发单钱包。充值从部署区块开始核对两路回执，按哈希只记一次。
4. 客户用网页的「撤销代抢权限」从原钱包发链上撤销交易，使该服务停用。钱包要清除整个 7702 委托时，可用该钱包支持的账户重置功能。管理员可以立即停用钱包并停止重播涉及它的批次。已广播的交易继续跟踪，直到实际结算。当前预算预存进入运营方发单钱包。退出时，运营方先停用钱包并等待待确认批次结算，再从发单钱包以原生 DAI 原路退款。后台凭双方地址和两路链上回执入账，每个哈希只扣减一次。

导入私钥、通用钱包执行权限与新的钱包地址都不属于这个流程。TokenPocket 的第三方委托能力在链 `6714` 上仍需钱包方确认。合约上线前需要独立检查钱包兼容性及自助撤销路径。

## 批次和结算

- 开窗按官方 BurnGate 与 EpochClock 读取。发单前校验双 RPC、官方代理和实现身份、授权、客户余额及发单钱包 Gas 余额。份额预算按整个批次最坏费用向上取整。每个协议日最多一个新批次，最多 64 个钱包，跨日按最近参与时间轮换。
- 报价、每日预算、最大人数和提前量支持网页登录后配置。默认暂停。开窗前核对 nonce 并预签，到点直接发送。开启提前量后，在至少两路 RPC 刚观察到同一最新父块时绑定其后两块，否则用同一 nonce 的到点交易。每轮只选一个签名广播，重播也使用同一哈希。广播记录包含实际发出时间相对开窗的偏差和最快 RPC 的响应耗时。
- 批次未确认时保留原哈希。符合窗口条件时只可能重播相同签名。两路确认同一规范回执后按 `gasUsed × effectiveGasPrice` 平摊，包括已入链回滚。合约可在额度不足时更早退出，入块的回滚仍消费 Gas。
- 成功必须同时满足钱包减少 500 LGNS、增加 1000 Power 排队记录和当期已参与检查。回执再次核对销毁、Power 事件和钱包归属。Power 排队与生效、收益到账各为独立状态。

## 安装

使用 Node.js 22.13+、npm、systemd 和 Nginx。安装 `npm ci --omit=dev --ignore-scripts --no-audit --no-fund`。Solidity 编译器固定为 0.8.28，`npm run build:contract` 可从源码重建随仓库提供的 ABI 和字节码。

- 发布目录为 `/opt/liwai-operator/current`，独立 Node 运行时目录 `/opt/liwai-operator/runtime`。安装服务前创建系统用户和组 `liwai`。
- `/etc/liwai-operator/config.env` 按 `.env.example` 设置，权限 0600。用 `scripts/admin-hash.mjs` 从标准输入生成密码哈希。用 `scripts/signer.mjs /etc/liwai-operator/operator.key` 创建仅 root 可读的独立发单钱包，systemd 通过 `LoadCredential` 交给服务。`/var/lib/liwai-operator` 保存账本、登录会话、配置和待确认状态。
- `deploy/liwai-operator.service` 用于部署服务。初次可用 SSH 本地转发访问 `http://127.0.0.1:8879/admin`。对外使用 HTTPS，配置 `PUBLIC_ORIGIN` 和同源反向代理。`deploy/nginx-acme.conf` 与 `deploy/nginx-https.conf` 提供指定服务器的 Nginx 配置。保留公网看板 8888 及采集器。
- 使用 `scripts/deploy-contract.mjs plan|deploy|confirm KEY JOURNAL` 估算、部署、核对正式链上合约。部署时设置 `DEPLOY_GAS_BUDGET_DAI`，发单钱包先备足原生 Anubis DAI。两路确认同一回执和字节码后，将 `implementation` 与 `block` 写入 `IMPLEMENTATION_ADDRESS`、`IMPLEMENTATION_DEPLOY_BLOCK`，重启服务，再在后台设置预算与启用。

仓库只保留源码、合约构建产物和部署模板。所有密钥、初始登录信息、运行配置、充值账本和待确认事务仅放在受控环境。应用展示的正式回执来自公开链上数据。
