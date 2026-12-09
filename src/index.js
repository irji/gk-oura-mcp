// Oura Ring MCP server as a Cloudflare Worker (streamable HTTP, stateless JSON).
// Routing and OAuth flow live in ./core.js; this entry point only provides the
// Cloudflare-specific token store (one Durable Object so the single-use refresh
// token is rotated safely) and wires it into the shared core.
import { DurableObject } from "cloudflare:workers";
import { handleRequest } from "./core.js";

const TOKEN_URL = "https://api.ouraring.com/oauth/token";

// ---- Token store: one Durable Object so the single-use refresh token is rotated safely ----
export class TokenStore extends DurableObject {
  async saveState(state) {
    await this.ctx.storage.put(`state:${state}`, Date.now() + 10 * 60 * 1000);
  }

  async consumeState(state) {
    const exp = await this.ctx.storage.get(`state:${state}`);
    await this.ctx.storage.delete(`state:${state}`);
    return typeof exp === "number" && exp > Date.now();
  }

  async saveTokens(t) {
    await this.ctx.storage.put("tokens", t);
  }

  async isConnected() {
    return Boolean(await this.ctx.storage.get("tokens"));
  }

  async accessToken() {
    return this.ctx.blockConcurrencyWhile(async () => {
      let t = await this.ctx.storage.get("tokens");
      if (!t) {
        if (!this.env.OURA_TOKENS_B64) throw new Error("Not connected to Oura yet. Open https://<your-worker-host>/<MCP_SECRET>/login in a browser once.");
        t = JSON.parse(atob(this.env.OURA_TOKENS_B64));
        await this.ctx.storage.put("tokens", t);
      }
      if (t.expiresAt - Date.now() > 5 * 60 * 1000) return t.accessToken;

      const res = await fetch(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: t.refreshToken,
          client_id: this.env.OURA_CLIENT_ID,
          client_secret: this.env.OURA_CLIENT_SECRET,
        }),
      });
      if (!res.ok) throw new Error(`Oura token refresh failed (${res.status}). Open /<MCP_SECRET>/login again to reconnect.`);
      const j = await res.json();
      t = {
        accessToken: j.access_token,
        refreshToken: j.refresh_token,
        expiresAt: Date.now() + (j.expires_in ?? 86400) * 1000,
      };
      await this.ctx.storage.put("tokens", t);
      return t.accessToken;
    });
  }
}

export default {
  fetch(req, env) {
    return handleRequest(req, env, env.TOKENS.get(env.TOKENS.idFromName("main")));
  },
};
