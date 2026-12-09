// Shared OAuth token store for Oura, backed by any tiny key-value backend.
// `kv` contract (implemented per platform in ./yc-kv.js, ./gcs-kv.js, or the
// Durable Object adapter `durableKv` below):
//   read(): Promise<{found: boolean, value: any|null, etag: any}>
//   write(value, etag): Promise<{ok: boolean}>   // ok:false = someone else won, retry
// All state lives in one JSON object: { states: {<state>: expiryEpochMs}, tokens: {...}|null }.
// Mutations are read-modify-write with the etag as a precondition; {ok:false} triggers
// a re-read and a bounded retry, which is what keeps the single-use Oura refresh token
// safe when several instances race to rotate it.

const RETRIES = 5;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TOKEN_URL = "https://api.ouraring.com/oauth/token";

const defaultSerialize = (() => {
  let tail = Promise.resolve();
  return (fn) => {
    const p = tail.then(fn);
    tail = p.catch(() => {});
    return p;
  };
})();

const blank = () => ({ states: {}, tokens: null });

export function createKvTokenStore(kv, env, opts = {}) {
  const { fetchImpl = fetch, tokenUrl = DEFAULT_TOKEN_URL, now = () => Date.now(), serialize = defaultSerialize } = opts;

  const decodeSeed = () => {
    if (!env.OURA_TOKENS_B64) return null;
    try {
      return JSON.parse(atob(env.OURA_TOKENS_B64));
    } catch {
      throw new Error("OURA_TOKENS_B64 is set but is not base64 JSON {accessToken, refreshToken, expiresAt}.");
    }
  };

  const readState = async () => {
    const { found, value } = await kv.read();
    return found && value && typeof value === "object" ? value : blank();
  };

  // Read-modify-write with optimistic concurrency and bounded retries.
  const mutate = (fn) =>
    serialize(async () => {
      for (let attempt = 0; attempt < RETRIES; attempt++) {
        const { etag } = await kv.read();
        const next = fn(await readState());
        const { ok } = await kv.write(next, etag);
        if (ok) return next;
      }
      throw new Error(`Could not update Oura MCP state after ${RETRIES} attempts (another writer keeps winning).`);
    });

  return {
    async saveState(state) {
      await mutate((s) => {
        s.states[state] = now() + STATE_TTL_MS;
        return s;
      });
    },

    async consumeState(state) {
      return serialize(async () => {
        for (let attempt = 0; attempt < RETRIES; attempt++) {
          const { etag } = await kv.read();
          const s = await readState();
          const exp = s.states?.[state];
          if (exp === undefined) return false;
          delete s.states[state];
          const { ok } = await kv.write(s, etag);
          if (ok) return typeof exp === "number" && exp > now();
        }
        throw new Error(`Could not update Oura MCP state after ${RETRIES} attempts (another writer keeps winning).`);
      });
    },

    async saveTokens(t) {
      await mutate((s) => {
        s.tokens = t;
        return s;
      });
    },

    async isConnected() {
      return Boolean((await kv.read()).value?.tokens);
    },

    async accessToken() {
      return serialize(async () => {
        for (let attempt = 0; attempt < RETRIES; attempt++) {
          const { etag } = await kv.read();
          const s = await readState();
          let tokens = s.tokens;

          if (!tokens) {
            const seed = decodeSeed();
            if (!seed) {
              throw new Error("Not connected to Oura yet. Open https://<your-host>/<MCP_SECRET>/login in a browser once.");
            }
            tokens = seed;
          }

          if (tokens.expiresAt - now() > REFRESH_MARGIN_MS) {
            if (s.tokens !== tokens) {
              // First use of the OURA_TOKENS_B64 seed: persist it best-effort.
              await kv.write({ ...s, tokens }, etag);
            }
            return tokens.accessToken;
          }

          const res = await fetchImpl(tokenUrl, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: tokens.refreshToken,
              client_id: env.OURA_CLIENT_ID,
              client_secret: env.OURA_CLIENT_SECRET,
            }),
          });
          if (!res.ok) throw new Error(`Oura token refresh failed (${res.status}). Open /<MCP_SECRET>/login again to reconnect.`);
          const j = await res.json();
          const fresh = {
            accessToken: j.access_token,
            refreshToken: j.refresh_token,
            expiresAt: now() + (j.expires_in ?? 86400) * 1000,
          };
          const { ok } = await kv.write({ ...s, tokens: fresh }, etag);
          if (ok) return fresh.accessToken;
          // Another instance rotated first; re-read — if its tokens are fresh we adopt them.
        }
        throw new Error(`Could not persist rotated Oura tokens after ${RETRIES} attempts (another writer keeps winning).`);
      });
    },
  };
}

// Map a Cloudflare Durable Object's storage onto the KV contract. blockConcurrencyWhile
// already serializes access inside the object, so writes are unconditional.
export function durableKv(ctx) {
  return {
    async read() {
      let value = await ctx.storage.get("state");
      if (value == null) {
        // Pre-refactor layout: tokens under "tokens", per-state keys "state:<state>".
        // Adopt the legacy tokens once so existing deployments keep working after upgrade;
        // the next write persists everything under the single "state" key.
        const legacyTokens = await ctx.storage.get("tokens");
        if (legacyTokens) value = { states: {}, tokens: legacyTokens };
      }
      return value == null ? { found: false, value: null, etag: null } : { found: true, value, etag: 1 };
    },
    async write(value) {
      await ctx.storage.put("state", value);
      return { ok: true };
    },
  };
}
