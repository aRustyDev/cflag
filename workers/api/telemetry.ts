// Publication identifiers, credentials, definitions and provider errors are intentionally excluded.
export async function observePublication<T extends { status: number }>(run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let outcome: "confirmed" | "conflict" | "unavailable" | "error" = "error";
  try {
    const result = await run();
    outcome = result.status === 200 ? "confirmed" : result.status === 409 ? "conflict" : "unavailable";
    return result;
  } finally {
    try {
      console.log(JSON.stringify({ event: "publication_completed", role: "api", operation: "publish", outcome, duration_ms: Math.max(0, Date.now() - started) }));
    } catch { /* Observation must not change publication behavior. */ }
  }
}

// Counts are aggregate results only; never include producer, event, subject or run identifiers.
export async function observeCapture<T extends { ok: true; inserted: number; duplicates: number } | { ok: false; error: "invalid" | "unknown_run" | "conflict" }>(run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let outcome: "accepted" | "invalid" | "unknown_run" | "conflict" | "error" = "error";
  let inserted = 0;
  let duplicates = 0;
  try {
    const result = await run();
    if (result.ok) { outcome = "accepted"; inserted = result.inserted; duplicates = result.duplicates; }
    else outcome = result.error;
    return result;
  } finally {
    try {
      console.log(JSON.stringify({ event: "capture_completed", role: "capture", operation: "append", outcome, duration_ms: Math.max(0, Date.now() - started), inserted, duplicates }));
    } catch { /* Telemetry must not affect capture. */ }
  }
}

// Facts observations describe committed batch outcomes; receipts and identifiers stay private.
export async function observeFacts<T extends { ok: true; inserted: number; duplicates: number } | { ok: false; error: "invalid" | "unknown_run" | "conflict" }>(run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let outcome: "committed" | "invalid" | "unknown_run" | "conflict" | "error" = "error";
  let inserted = 0, duplicates = 0;
  try {
    const result = await run();
    if (result.ok) { outcome = "committed"; inserted = result.inserted; duplicates = result.duplicates; }
    else outcome = result.error;
    return result;
  } finally {
    try { console.log(JSON.stringify({ event: "facts_append", role: "facts", operation: "append", outcome, duration_ms: Math.max(0, Date.now() - started), inserted, duplicates })); }
    catch { /* Observation must not change durable behavior. */ }
  }
}

// The catalog event describes lease outcomes only, never report IDs or lease tokens.
export async function observeCatalog<T>(operation: "claim" | "watermark" | "complete" | "failure" | "invalid", run: () => Promise<T>, correlation?: string): Promise<T> {
  const started = Date.now();
  let outcome: "accepted" | "rejected" | "error" = "error";
  let claimWatermark: number | null | undefined;
  let claimAttempt: number | undefined;
  try { const result = await run(); outcome = result ? "accepted" : "rejected";
    if (operation === "claim" && result && typeof result === "object" && "watermark" in result && "attempts" in result) {
      const claim = result as { watermark: unknown; attempts: unknown };
      if (typeof claim.watermark === "number" && Number.isSafeInteger(claim.watermark) && claim.watermark >= 0) claimWatermark = claim.watermark;
      else if (claim.watermark === null) claimWatermark = null;
      if (typeof claim.attempts === "number" && Number.isSafeInteger(claim.attempts) && claim.attempts >= 0) claimAttempt = claim.attempts;
    }
    return result; }
  finally {
    try { console.log(JSON.stringify({ event: "catalog_report", role: "catalog", operation, outcome, correlation: safeCorrelation(correlation), claim_watermark: claimWatermark, claim_attempt: claimAttempt, duration_ms: Math.max(0, Date.now() - started) })); }
    catch { /* Telemetry must not affect catalog state. */ }
  }
}

// Only internally generated UUIDs may cross the telemetry boundary.
export function safeCorrelation(value?: string): string | undefined {
  return value && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : undefined;
}
