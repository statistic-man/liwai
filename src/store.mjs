import { DatabaseSync } from 'node:sqlite';
import { randomBytes, createHash } from 'node:crypto';

const timestamp = () => Math.floor(Date.now() / 1000);
const digest = token => createHash('sha256').update(token).digest('hex');
const json = JSON.stringify;
const defaults = { enabled: false, gasMode: 'fixed', gasGwei: '0', dailyGasDai: '0', batchSize: 12, advanceMs: 0 };

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts (
        wallet TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'pending',
        balance TEXT NOT NULL DEFAULT '0', created INTEGER NOT NULL, tried INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS credits (hash TEXT PRIMARY KEY, wallet TEXT NOT NULL, amount TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS refunds (hash TEXT PRIMARY KEY, wallet TEXT NOT NULL, amount TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS batches (
        day TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, nonce TEXT NOT NULL, raw TEXT NOT NULL, wallets TEXT NOT NULL,
        maximum TEXT NOT NULL, share TEXT NOT NULL, released INTEGER NOT NULL DEFAULT 0,
        opens INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', result TEXT, created INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, expiry INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, name TEXT NOT NULL, note TEXT NOT NULL);`);
  }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const outcome = action();
      this.db.exec('COMMIT');
      return outcome;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  get(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE name = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  set(key, value) {
    this.db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(key, json(value));
  }

  settings() { return { ...defaults, ...this.get('config', {}) }; }
  account(wallet) { return this.db.prepare('SELECT * FROM accounts WHERE wallet = ?').get(wallet); }
  accounts() { return this.db.prepare('SELECT * FROM accounts ORDER BY created, wallet').all(); }
  approved() { return this.db.prepare("SELECT * FROM accounts WHERE state='approved' ORDER BY tried, created, wallet").all(); }
  isPendingWallet(wallet) { return JSON.parse(this.pending()?.wallets ?? '[]').includes(wallet); }
  hasDay(day) { return Boolean(this.db.prepare('SELECT 1 FROM batches WHERE day=?').get(String(day))); }
  pending() { return this.db.prepare("SELECT * FROM batches WHERE state='pending' LIMIT 1").get(); }
  recent() { return this.db.prepare('SELECT day,hash,wallets,opens,expires,state,result,created FROM batches ORDER BY created DESC LIMIT 20').all(); }
  events() { return this.db.prepare('SELECT at,name,note FROM events ORDER BY id DESC LIMIT 25').all(); }
  log(name, note) { this.db.prepare('INSERT INTO events(at,name,note) VALUES (?,?,?)').run(timestamp(), name, note); }

  enroll(wallet) {
    const result = this.db.prepare('INSERT OR IGNORE INTO accounts(wallet,created) VALUES (?,?)').run(wallet, timestamp());
    if (result.changes) this.log('报名', wallet);
    return this.account(wallet);
  }

  manage(wallet, next, label) {
    this.transaction(() => {
      const row = this.account(wallet);
      if (!row) throw new Error('找不到此钱包');
      if (next === 'approved' && this.isPendingWallet(wallet)) throw new Error('此钱包有待确认的批次，请等回执后接纳');
      this.db.prepare('UPDATE accounts SET state=?, label=? WHERE wallet=?').run(next, label, wallet);
      this.log(next === 'approved' ? '接纳钱包' : '停用钱包', wallet);
    });
  }

  credit(hash, wallet, amount) {
    return this.transaction(() => {
      this.enroll(wallet);
      const row = this.account(wallet);
      if (this.db.prepare('SELECT 1 FROM credits WHERE hash = ?').get(hash)) return row;
      this.db.prepare('INSERT INTO credits VALUES (?, ?, ?, ?)').run(hash, wallet, String(amount), timestamp());
      this.db.prepare('UPDATE accounts SET balance=? WHERE wallet=?').run(String(BigInt(row.balance) + amount), wallet);
      this.log('Gas 到账', wallet);
      return this.account(wallet);
    });
  }

  recordRefund(hash, wallet, amount) {
    return this.transaction(() => {
      const row = this.account(wallet);
      const previous = this.db.prepare('SELECT wallet,amount FROM refunds WHERE hash=?').get(hash);
      if (previous) {
        if (previous.wallet !== wallet || previous.amount !== String(amount)) throw new Error('该退款哈希与原记录不符');
        return { account: row, recorded: false };
      }
      if (row?.state !== 'removed' || this.isPendingWallet(wallet)) throw new Error('请先停用钱包，并等它的待确认批次结算');
      if (amount <= 0n || BigInt(row.balance) < amount) throw new Error('退款金额无效或超出账本余额');
      this.db.prepare('INSERT INTO refunds VALUES (?,?,?,?)').run(hash,wallet,String(amount),timestamp());
      this.db.prepare('UPDATE accounts SET balance=? WHERE wallet=?').run(String(BigInt(row.balance)-amount),wallet);
      this.log('退款已入账', `${wallet} · ${hash}`);
      return { account: this.account(wallet), recorded: true };
    });
  }

  reserve(batch) {
    this.transaction(() => {
      const current = this.settings();
      if (!current.enabled || JSON.stringify(current) !== batch.settingsKey || this.pending() || this.hasDay(batch.day)) {
        throw new Error('发单配置已变、批次已安排或服务已暂停');
      }
      for (const wallet of batch.wallets) {
        const account = this.account(wallet);
        if (!account || account.state !== 'approved' || BigInt(account.balance) < batch.share) throw new Error('参与钱包状态或余额已变');
      }
      this.db.prepare(`INSERT INTO batches(day,hash,nonce,raw,wallets,maximum,share,opens,expires,created)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(String(batch.day), batch.hash, String(batch.nonce), batch.raw, json(batch.wallets),
          String(batch.maximum), String(batch.share), batch.opens, batch.expires, timestamp());
      const touch = this.db.prepare('UPDATE accounts SET tried=? WHERE wallet=?');
      for (const wallet of batch.wallets) touch.run(timestamp(), wallet);
      this.log('记录待确认批次', batch.hash);
    });
  }

  released(hash) { this.db.prepare('UPDATE batches SET released=1 WHERE hash=?').run(hash); }

  settle(batch, gas, result) {
    this.transaction(() => {
      const pending = this.pending();
      if (pending?.hash !== batch.hash) throw new Error('批次状态已经变化');
      if (gas > BigInt(batch.maximum)) throw new Error('回执 Gas 超出预留总额，暂停结算');
      const wallets = JSON.parse(batch.wallets);
      const size = BigInt(wallets.length);
      const base = gas / size;
      const extra = Number(gas % size);
      const shares = {};
      wallets.forEach((wallet, index) => {
        const charge = base + (index < extra ? 1n : 0n);
        const row = this.account(wallet);
        if (!row || charge > BigInt(batch.share) || BigInt(row.balance) < charge) throw new Error('Gas 分摊超出单钱包预留');
        this.db.prepare('UPDATE accounts SET balance=? WHERE wallet=?').run(String(BigInt(row.balance) - charge), wallet);
        shares[wallet] = String(charge);
      });
      this.db.prepare('UPDATE batches SET state=?, result=?, raw=? WHERE hash=?').run(result.state, json({ ...result, gas: String(gas), shares }), '', batch.hash);
      this.log('批次已结算', batch.hash);
    });
  }

  login() {
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expiry < ?').run(timestamp());
    this.db.prepare('INSERT INTO sessions VALUES (?,?)').run(digest(token), timestamp() + 12 * 3600);
    return token;
  }

  loggedIn(token) {
    return /^[\da-f]{64}$/.test(token) && Boolean(this.db.prepare('SELECT 1 FROM sessions WHERE hash=? AND expiry>=?').get(digest(token), timestamp()));
  }

  logout(token) { this.db.prepare('DELETE FROM sessions WHERE hash=?').run(digest(token)); }
}
