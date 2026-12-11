// Preloaded with `node --import` by asc-testflight.test.mjs: replaces fetch with the routes in
// ASC_MOCK_SCENARIO (JSON) and logs every request to ASC_MOCK_LOG, so no test reaches App Store
// Connect. Sleeps return at once and advance a fake clock, so poll deadlines pass instantly.
//
// A route is { method, path, responses }: `path` is a regular expression matched against the path
// and query after the API host, and the responses are used in order, the last one repeating. A
// response is { status, body } or { error } (the name of the error fetch throws, e.g. TimeoutError).
import { appendFileSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';

const API = 'https://api.appstoreconnect.apple.com';
const { routes } = JSON.parse(readFileSync(process.env.ASC_MOCK_SCENARIO, 'utf8'));
const used = routes.map(() => 0);
const log = process.env.ASC_MOCK_LOG;

let skew = 0;
const realNow = Date.now;
Date.now = () => realNow() + skew;
timers.setTimeout = async (ms) => {
  skew += ms;
};
syncBuiltinESMExports();

globalThis.fetch = async (url, init = {}) => {
  const method = init.method ?? 'GET';
  const path = decodeURIComponent(String(url).replace(API, ''));
  const body = init.body ? JSON.parse(init.body) : undefined;
  appendFileSync(log, `${JSON.stringify({ method, path, body })}\n`);
  const index = routes.findIndex((r) => r.method === method && new RegExp(r.path).test(path));
  if (index === -1) {
    return new Response(JSON.stringify({ errors: [{ title: 'Unmocked', detail: `${method} ${path}` }] }), { status: 418 });
  }
  const { responses } = routes[index];
  const response = responses[Math.min(used[index]++, responses.length - 1)];
  if (response.error) {
    const error = new Error(`mock ${response.error}`);
    error.name = response.error;
    throw error;
  }
  const status = response.status ?? 200;
  return new Response(status === 204 ? null : JSON.stringify(response.body ?? {}), { status });
};
