type Manifest = Array<{ name: string; bookmark: string }>;

async function manifestKey(manifest: Manifest): Promise<{ key: string; content: string; digest: string }> {
  const content = JSON.stringify(manifest);
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(content));
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  return { key: `synthetic-checkpoints/${digest}.json`, content, digest };
}

export async function storeManifest(bucket: R2Bucket, manifest: Manifest): Promise<string | null> {
  const { key, content, digest } = await manifestKey(manifest);
  try {
    const created = await bucket.put(key, content, { onlyIf: new Headers({ "If-None-Match": "*" }) });
    if (!created && !await manifestMatches(bucket, manifest)) return null;
    return digest;
  } catch {
    return null;
  }
}

export async function manifestMatches(bucket: R2Bucket, manifest: Manifest, testMissing = false): Promise<boolean> {
  const { key, content } = await manifestKey(manifest);
  try {
    const copy = await bucket.get(testMissing ? `${key}.missing` : key);
    return !!copy && copy.size === new TextEncoder().encode(content).length && await copy.text() === content;
  } catch {
    return false;
  }
}
