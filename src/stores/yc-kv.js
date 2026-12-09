// Yandex Object Storage as the KV backend for the Oura token store.
// Plain S3-REST-style calls over fetch, authorized with the IAM token of the
// service account attached to the function version (available as `context.token`
// in Yandex Cloud Functions) — no static access keys and no request signing.
// Optimistic concurrency via the object's ETag: read returns it, write sends it
// as If-Match; a 412 means another instance wrote first.

const ENDPOINT = "https://storage.yandexcloud.net";

export function createYcKv({ iamToken, bucket, object = "oura-mcp-state.json", endpoint = ENDPOINT, fetchImpl = fetch }) {
  if (!bucket) throw new Error("STATE_BUCKET is required: create a Yandex Object Storage bucket and pass its name.");
  const url = `${endpoint}/${bucket}/${object}`;
  const auth = { authorization: `Bearer ${iamToken}` };

  return {
    async read() {
      const res = await fetchImpl(url, { method: "GET", headers: auth });
      if (res.status === 404) return { found: false, value: null, etag: null };
      const text = await res.text();
      if (!res.ok) throw new Error(`Object Storage GET ${res.status}: ${text.slice(0, 200)}`);
      try {
        return { found: true, value: JSON.parse(text), etag: res.headers.get("etag") };
      } catch {
        throw new Error(`Object Storage GET: stored state is not valid JSON (parse failed). Delete the object ${url} and log in again.`);
      }
    },

    async write(value, etag) {
      const headers = { ...auth, "content-type": "application/json" };
      if (etag != null) headers["if-match"] = etag;
      const res = await fetchImpl(url, { method: "PUT", headers, body: JSON.stringify(value) });
      if (res.status === 412) return { ok: false };
      const text = await res.text().catch(() => "");
      if (!res.ok) throw new Error(`Object Storage PUT ${res.status}: ${text.slice(0, 200)}`);
      return { ok: true };
    },
  };
}
