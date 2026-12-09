// Oura Ring MCP server as a Cloudflare Worker (streamable HTTP, stateless JSON).
// Routing and OAuth flow live in ./core.js; this entry point only provides the
// Cloudflare-specific token store (one Durable Object so the single-use refresh
// token is rotated safely) and wires it into the shared core.
import { DurableObject } from "cloudflare:workers";
import { handleRequest } from "./core.js";
import { createKvTokenStore, durableKv } from "./stores/kv-token-store.js";

// ---- Token store: one Durable Object so the single-use refresh token is rotated safely ----
export class TokenStore extends DurableObject {
  #store;
  get store() {
    return (this.#store ??= createKvTokenStore(durableKv(this.ctx), this.env, {
      serialize: (fn) => this.ctx.blockConcurrencyWhile(fn),
    }));
  }

  saveState(state) {
    return this.store.saveState(state);
  }

  consumeState(state) {
    return this.store.consumeState(state);
  }

  saveTokens(t) {
    return this.store.saveTokens(t);
  }

  isConnected() {
    return this.store.isConnected();
  }

  accessToken() {
    return this.store.accessToken();
  }
}

export default {
  fetch(req, env) {
    return handleRequest(req, env, env.TOKENS.get(env.TOKENS.idFromName("main")));
  },
};
