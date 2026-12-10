// An outside API sold on ChainPe: a thin local wrapper around Open-Meteo (https://open-meteo.com, free, no key, CC BY 4.0).
// It knows nothing about ChainPe; `chainpe wrap http://127.0.0.1:3100/weather …` puts the payment check in front of it.
//   node examples/outside-api-weather/server.mjs        # POST /weather {"input":"Paris"}  or  GET /weather?city=Paris
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 3100);
const getJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`upstream HTTP ${r.status}`);
  return r.json();
};

async function weather(city) {
  const q = new URLSearchParams({ name: city, count: '1' });
  const place = (await getJson(`https://geocoding-api.open-meteo.com/v1/search?${q}`)).results?.[0];
  if (!place) return { status: 404, body: { error: `no place named "${city}"` } };
  const w = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: 'temperature_2m,wind_speed_10m,relative_humidity_2m',
  });
  const now = (await getJson(`https://api.open-meteo.com/v1/forecast?${w}`)).current;
  return {
    status: 200,
    body: {
      place: `${place.name}, ${place.country}`,
      observedAt: now.time,
      temperatureC: now.temperature_2m,
      windKmh: now.wind_speed_10m,
      humidityPct: now.relative_humidity_2m,
      source: 'Weather data by Open-Meteo.com (CC BY 4.0)',
    },
  };
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let city = url.searchParams.get('city') ?? '';
  if (req.method === 'POST') {
    let raw = '';
    for await (const chunk of req) if ((raw += chunk).length > 4096) break;
    try {
      city = String(JSON.parse(raw || '{}').input ?? city);
    } catch {
      city = raw;
    }
  }
  city = city.trim().slice(0, 80);
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname !== '/weather') return send(404, { error: 'POST /weather {"input":"<city>"}' });
  if (!city) return send(400, { error: 'say which city, e.g. {"input":"Paris"}' });
  try {
    const r = await weather(city);
    send(r.status, r.body);
  } catch (e) {
    send(502, { error: String(e.message ?? e) });
  }
}).listen(PORT, '127.0.0.1', () => console.log(`weather API on http://127.0.0.1:${PORT}/weather`));
