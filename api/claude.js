// Vercel serverless proxy for the Anthropic Messages API.
// Browser hits /api/claude → this function adds the API key + version → Anthropic.
// API key lives in Vercel env var, never in the browser.
//
// Includes a basic IP-based rate limiter using a Vercel KV store IF you set one up,
// otherwise falls back to in-memory (good enough until first viral post).

const WINDOW_MS = 60 * 60 * 1000;     // 1 hour
const LIMIT_PER_IP = 5;                // 5 investigations per IP per hour
const CALLS_PER_INVESTIGATION = 40;    // one investigation = 8 parallel steps + search continuations
const buckets = new Map();             // in-memory fallback: ip -> Map(investigationId -> {t, calls})

function ipFrom(req) {
  return (
    req.headers['x-forwarded-for']?.split(',')[0].trim() ||
    req.headers['x-real-ip'] ||
    'unknown'
  );
}

// Counts investigations, not requests: the page sends one x-investigation-id for
// all the calls of one run. Requests without an id count as a run each.
function rateLimited(ip, invId) {
  const now = Date.now();
  const runs = buckets.get(ip) || new Map();
  for (const [id, r] of runs) if (now - r.t >= WINDOW_MS) runs.delete(id);
  buckets.set(ip, runs);

  const id = (typeof invId === 'string' && invId.length <= 64) ? invId : `anon-${now}-${Math.random()}`;
  const run = runs.get(id);
  if (run) {
    if (run.calls >= CALLS_PER_INVESTIGATION) return true;
    run.calls++;
    return false;
  }
  if (runs.size >= LIMIT_PER_IP) return true;
  runs.set(id, { t: now, calls: 1 });
  return false;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: { message: 'Method not allowed' } });
  }

  const ip = ipFrom(req);
  if (rateLimited(ip, req.headers['x-investigation-id'])) {
    return res.status(429).json({
      error: { message: 'Rate limit: 5 investigations/hour per IP. Try again later.' }
    });
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(500).json({
      error: { message: 'Server misconfigured: ANTHROPIC_API_KEY not set in Vercel env.' }
    });
  }

  try {
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(req.body),
    });

    const data = await upstream.json();
    return res.status(upstream.status).json(data);
  } catch (err) {
    return res.status(502).json({
      error: { message: 'Proxy error: ' + (err?.message || 'unknown') }
    });
  }
}
