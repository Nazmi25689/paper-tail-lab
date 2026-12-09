/** Load required OHLCV and best-effort metadata independently. */
export async function fetchBacktestMarketData(encodedMint, key, fetchPath) {
  const metadata = Promise.resolve()
    .then(() => fetchPath(`/${encodedMint}`, key))
    .catch(() => ({ ok: false, status: null, data: null }));
  const ohlcv = fetchPath(`/${encodedMint}/ohlcv/day?aggregate=1&limit=90`, key);
  const [tokenResult, ohlcvResult] = await Promise.all([metadata, ohlcv]);
  return { tokenResult, ohlcvResult };
}
