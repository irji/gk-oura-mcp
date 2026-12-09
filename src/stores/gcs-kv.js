// Google Cloud Storage as the KV backend for the Oura token store.
// JSON API over fetch, authorized with the function's service account token from
// the metadata server — no client libraries. Optimistic concurrency via the object
// generation: read returns the X-Goog-Generation header, write pins it with
// ifGenerationMatch (0 = only create if absent); a 412 means another writer won.

const API = "https://storage.googleapis.com";
const METADATA_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const TOKEN_CACHE = new Map(); // metadataUrl → { token, expiresAt }

async function metadataToken(metadataUrl, fetchImpl) {
  const cached = TOKEN_CACHE.get(metadataUrl);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const res = await fetchImpl(metadataUrl, { headers: { "metadata-flavor": "Google" } });
  if (!res.ok) throw new Error(`GCS metadata server ${res.status}: could not fetch the service account token (are we running on Google Cloud?).`);
  const j = await res.json();
  TOKEN_CACHE.set(metadataUrl, { token: j.access_token, expiresAt: Date.now() + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

export function createGcsKv({ bucket, object = "oura-mcp-state.json", fetchImpl = fetch, metadataUrl = METADATA_URL }) {
  if (!bucket) throw new Error("GCS_BUCKET is required: create a Cloud Storage bucket and pass its name.");
  const auth = async () => ({ authorization: `Bearer ${await metadataToken(metadataUrl, fetchImpl)}` });

  return {
    async read() {
      const res = await fetchImpl(`${API}/storage/v1/b/${bucket}/o/${encodeURIComponent(object)}?alt=media`, {
        method: "GET",
        headers: await auth(),
      });
      if (res.status === 404) return { found: false, value: null, etag: null };
      const text = await res.text();
      if (!res.ok) throw new Error(`GCS GET ${res.status}: ${text.slice(0, 200)}`);
      try {
        return { found: true, value: JSON.parse(text), etag: res.headers.get("x-goog-generation") };
      } catch {
        throw new Error(`GCS GET: stored state is not valid JSON (parse failed). Delete the object gs://${bucket}/${object} and log in again.`);
      }
    },

    async write(value, etag) {
      const cond = etag == null ? "0" : etag;
      const url = `${API}/upload/storage/v1/b/${bucket}/o?uploadType=media&name=${encodeURIComponent(object)}&ifGenerationMatch=${cond}`;
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { ...(await auth()), "content-type": "application/json" },
        body: JSON.stringify(value),
      });
      if (res.status === 412) return { ok: false };
      const text = await res.text().catch(() => "");
      if (!res.ok) throw new Error(`GCS PUT ${res.status}: ${text.slice(0, 200)}`);
      return { ok: true };
    },
  };
}
