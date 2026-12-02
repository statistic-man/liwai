const DASHBOARD = 'http://127.0.0.1:8888/api/dashboard';
const BEIJING_OFFSET_SECONDS = 8 * 3600;
const DAY_SECONDS = 86400;

export async function previousMedianQuote(opening = Math.floor(Date.now() / 1000)) {
  const beijingDay = Math.floor((opening + BEIJING_OFFSET_SECONDS) / DAY_SECONDS);
  const sourceDate = new Date((beijingDay - 1) * DAY_SECONDS * 1000).toISOString().slice(0, 10);
  const todayStarts = beijingDay * DAY_SECONDS - BEIJING_OFFSET_SECONDS;
  const response = await fetch(DASHBOARD, { signal: AbortSignal.timeout(2000), cache: 'no-store' });
  if (!response.ok) throw new Error('Gas 看板暂不可用');
  const data = await response.json();
  if (data.meta?.chainId !== 6714 || !Array.isArray(data.weekly)
      || !Number.isSafeInteger(data.meta?.verifiedUntil) || data.meta.verifiedUntil < todayStarts - 1) {
    throw new Error('Gas 看板尚未核验完前一天的数据');
  }
  const row = data.weekly.find(item => item.date === sourceDate);
  const median = row?.medianGwei;
  if (!['filled', 'open'].includes(row?.state) || !Number.isSafeInteger(row.medianTransactionCount)
      || row.medianTransactionCount <= 0 || typeof median !== 'string' || !/^\d{1,8}(?:\.\d{1,18})?$/.test(median)) {
    throw new Error(`Gas 看板缺少 ${sourceDate} 的已核验中位数`);
  }
  const [whole, fraction = ''] = median.split('.');
  const denominator = 10n ** BigInt(fraction.length) * 10n;
  const numerator = BigInt(whole + fraction) * 11n;
  const rounded = (numerator + denominator - 1n) / denominator;
  if (numerator <= 0n || rounded > 99_999_999n) throw new Error('按中位数计算的 Gas 报价超出配置范围');
  return { sourceDate, medianGwei: median, gasGwei: rounded.toString(), samples: row.medianTransactionCount };
}
