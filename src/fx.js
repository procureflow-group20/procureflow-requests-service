// External integration: ExchangeRate-API (open access, no key) converts quote currencies to EGP.
// Rates are cached in the DynamoDB table fx-rate-cache until the provider's next update time.
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand } = require('@aws-sdk/lib-dynamodb');
const { AppError, logger } = require('procureflow-lib');

const CURRENCIES = ['EGP', 'USD', 'EUR', 'GBP', 'SAR', 'AED', 'CNY'];
const API = process.env.FX_API_URL || 'https://open.er-api.com/v6/latest';
const TABLE = process.env.FX_TABLE || 'fx-rate-cache';

let ddb;
const doc = () => { ddb = ddb || DynamoDBDocumentClient.from(new DynamoDBClient({})); return ddb; };

async function readCache(currency) {
  try {
    const out = await doc().send(new GetCommand({ TableName: TABLE, Key: { currency } }));
    const item = out.Item;
    if (item && item.ttl > Math.floor(Date.now() / 1000)) return item;
  } catch (e) {
    logger.warn('FX_CACHE_READ_FAILED', { message: e.message });
  }
  return null;
}

async function writeCache(item) {
  try {
    await doc().send(new PutCommand({ TableName: TABLE, Item: item }));
  } catch (e) {
    logger.warn('FX_CACHE_WRITE_FAILED', { message: e.message });
  }
}

async function fetchRate(currency) {
  let body;
  try {
    const res = await fetch(`${API}/${currency}`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    body = await res.json();
  } catch (e) {
    logger.error('FX_API_UNAVAILABLE', { currency, message: e.message });
    throw new AppError(503, 'FX_UNAVAILABLE', 'Exchange-rate service is unavailable, please try again later');
  }
  const rate = body && body.result === 'success' && body.rates && Number(body.rates.EGP);
  if (!rate || !(rate > 0)) {
    logger.error('FX_API_BAD_RESPONSE', { currency });
    throw new AppError(503, 'FX_UNAVAILABLE', 'Exchange-rate service returned no EGP rate');
  }
  const now = Math.floor(Date.now() / 1000);
  const next = Number(body.time_next_update_unix) || now + 3600;
  return {
    currency,
    rateToEgp: rate,
    providerUpdatedAt: new Date((Number(body.time_last_update_unix) || now) * 1000).toISOString(),
    ttl: Math.max(next, now + 300),
  };
}

// Returns { rate, date } to convert 1 unit of currency into EGP.
async function rateToEgp(currency) {
  if (!CURRENCIES.includes(currency)) throw new AppError(400, 'UNSUPPORTED_CURRENCY', `Currency must be one of ${CURRENCIES.join(', ')}`);
  if (currency === 'EGP') return { rate: 1, date: new Date().toISOString(), cached: false };
  const cached = await readCache(currency);
  if (cached) return { rate: Number(cached.rateToEgp), date: cached.providerUpdatedAt, cached: true };
  const fresh = await fetchRate(currency);
  await writeCache(fresh);
  logger.info('FX_RATE_FETCHED', { currency, rate: fresh.rateToEgp });
  return { rate: fresh.rateToEgp, date: fresh.providerUpdatedAt, cached: false };
}

const toEgp = (amount, rate) => Math.round(amount * rate * 100) / 100;

module.exports = { rateToEgp, toEgp, CURRENCIES };
