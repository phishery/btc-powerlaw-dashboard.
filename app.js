
const express = require('express');
const app = express();
const port = process.env.PORT || 3000;

// Serve static files from /public (for our frontend)
app.use(express.static('public'));

// --- Bitcoin Power Law Model ---
// Simple power law: price = A * (days_since_genesis)^N
const A = 1.0117e-17; // scaling constant
const N = 5.82;       // growth exponent

// Channel multipliers (very rough "bands" you can tweak)
const LOWER_MULTIPLIER = 0.3;  // 30% of model (deep undervaluation band)
const UPPER_MULTIPLIER = 3.0;  // 3x model (strong overvaluation band)

// Simple classification thresholds
const FAIR_THRESHOLD = 0.20;   // +/- 20% = "fair value"

const GENESIS = new Date('2009-01-03T00:00:00Z'); // Bitcoin Genesis Block

function daysSinceGenesis(date = new Date()) {
  const msPerDay = 1000 * 60 * 60 * 24;
  const diffMs = date - GENESIS;
  return Math.floor(diffMs / msPerDay) + 1; // start counting at 1
}

function powerLawFairPrice(date = new Date()) {
  const t = daysSinceGenesis(date);
  const price = A * Math.pow(t, N);
  return { t, price };
}

function classifyDeviation(deviation) {
  const absDev = Math.abs(deviation);
  if (absDev <= FAIR_THRESHOLD) return 'fair_value';
  if (deviation > 0) return 'overvalued';
  return 'undervalued';
}

// ---- Simple in-memory caches to avoid API rate limits ----
const BTC_CACHE_TTL_MS = 60 * 1000;         // 1 min for current price
const HISTORY_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min for history

let btcCache = null; // { timestamp, payload }
const historyCache = new Map(); // key = days, value = { timestamp, payload }

// Simple health check
app.get('/health', (req, res) => {
  res.send('OK');
});

// --- Current-day endpoint: /api/btc ---
app.get('/api/btc', async (req, res) => {
  const now = Date.now();

  // Serve from cache if fresh
  if (btcCache && now - btcCache.timestamp < BTC_CACHE_TTL_MS) {
    return res.json({ ...btcCache.payload, cached: true });
  }

  try {
    const nowDate = new Date();
    const { t, price: modelPrice } = powerLawFairPrice(nowDate);

    const url =
      'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd';

    const response = await fetch(url, {
      headers: {
        // Being a bit nicer/clearer to the API
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch BTC price: HTTP ${response.status}`);
    }

    const data = await response.json();
    const marketPrice = data.bitcoin.usd;

    const deviation = (marketPrice - modelPrice) / modelPrice;
    const deviationPct = deviation * 100;
    const classification = classifyDeviation(deviation);

    const lowerBand = modelPrice * LOWER_MULTIPLIER;
    const upperBand = modelPrice * UPPER_MULTIPLIER;

    const payload = {
      date: nowDate.toISOString(),
      tDays: t,
      modelPrice,
      marketPrice,
      deviation,
      deviationPct,
      classification,
      lowerBand,
      upperBand,
    };

    // Update cache
    btcCache = { timestamp: now, payload };

    res.json(payload);
  } catch (err) {
    console.error('Error in /api/btc:', err);

    // If we have a previous cached value, serve it as "stale" instead of 500
    if (btcCache) {
      return res.json({
        ...btcCache.payload,
        cached: true,
        stale: true,
        error: 'Using cached BTC data because live fetch failed.',
      });
    }

    res.status(500).json({ error: 'Unable to fetch BTC price or compute model.' });
  }
});

// --- Historical endpoint: /api/history?days=365 ---
app.get('/api/history', async (req, res) => {
  try {
    const days = Number(req.query.days || 365);
    const now = Date.now();

    const cached = historyCache.get(days);
    if (cached && now - cached.timestamp < HISTORY_CACHE_TTL_MS) {
      return res.json({ ...cached.payload, cached: true });
    }

    const url =
      `https://api.coingecko.com/api/v3/coins/bitcoin/market_chart` +
      `?vs_currency=usd&days=${days}&interval=daily`;

    const response = await fetch(url, {
      headers: {
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch BTC market chart: HTTP ${response.status}`);
    }

    const data = await response.json();
    // data.prices is an array of [timestamp_ms, price]
    const prices = data.prices || [];

    const points = prices.map(([ts, price]) => {
      const date = new Date(ts);
      const { t, price: modelPrice } = powerLawFairPrice(date);
      const lowerBand = modelPrice * LOWER_MULTIPLIER;
      const upperBand = modelPrice * UPPER_MULTIPLIER;
      const deviation = (price - modelPrice) / modelPrice;
      const deviationPct = deviation * 100;

      return {
        date: date.toISOString(),
        tDays: t,
        marketPrice: price,
        modelPrice,
        lowerBand,
        upperBand,
        deviationPct,
      };
    });

    const payload = {
      days,
      points,
    };

    // Cache history for this range
    historyCache.set(days, { timestamp: now, payload });

    res.json(payload);
  } catch (err) {
    console.error('Error in /api/history:', err);

    const days = Number(req.query.days || 365);
    const cached = historyCache.get(days);

    if (cached) {
      return res.json({
        ...cached.payload,
        cached: true,
        stale: true,
        error: 'Using cached history because live fetch failed.',
      });
    }

    res.status(500).json({ error: 'Unable to fetch BTC history or compute model.' });
  }
});

app.listen(port, () => {
  console.log(`BTC power-law server listening at http://localhost:${port}`);
});