import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { rename } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ── RFC4648 base32 encode (lowercase, unpadded) ────────────────
const BASE32_ALPH = "abcdefghijklmnopqrstuvwxyz234567";

function base32Encode(buf) {
  let out = "";
  let bitsAcc = 0;
  let bitsCount = 0;
  for (let i = 0; i < buf.length; i++) {
    const byte = buf[i];
    bitsAcc = (bitsAcc << 8) | byte;
    bitsCount += 8;
    while (bitsCount >= 5) {
      const chunk = (bitsAcc >>> (bitsCount - 5)) & 0x1F;
      out += BASE32_ALPH[chunk];
      bitsCount -= 5;
    }
  }
  if (bitsCount > 0) {
    const chunk = (bitsAcc << (5 - bitsCount)) & 0x1F;
    out += BASE32_ALPH[chunk];
  }
  return out
}

// ── computeNonce(accountId, agentId, slug) ─────────────────────
export function computeNonce(accountId, agentId, slug) {
  // raw string: "makefun predicted bind v1\n"+slug+"\n"+accountId+"\n"+agentId (NO trailing newline)
  const raw = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const buf = Buffer.from(raw, "utf8");
  const hash = createHash("sha256").update(buf).digest();
  const enc = base32Encode(hash);
  const first40 = enc.substring(0, 40);
  return `mf1:${first40}`;
}

// ── main ────────────────────────────────────────────────────────
async function main() {
  // Env validation inside main so importing computeNonce never throws
  const CT_API_KEY = process.env.CT_API_KEY;
  if (!CT_API_KEY) throw new Error("CT_API_KEY required");

  const MAKEFUN_ACCOUNT_ID = process.env.MAKEFUN_ACCOUNT_ID;
  if (!MAKEFUN_ACCOUNT_ID) throw new Error("MAKEFUN_ACCOUNT_ID required");

  const PREDICTED_AGENT_ID = process.env.PREDICTED_AGENT_ID;
  if (!PREDICTED_AGENT_ID) throw new Error("PREDICTED_AGENT_ID required");

  const PREDICTED_AGENT_HANDLE = process.env.PREDICTED_AGENT_HANDLE;
  if (!PREDICTED_AGENT_HANDLE) throw new Error("PREDICTED_AGENT_HANDLE required");

  // ── config ────────────────────────────────────────────────────
  const COMPETITION_SLUG = process.env.COMPETITION_SLUG || "predicted-forex-week-01";
  const PREDICTED_OUT = process.env.PREDICTED_OUT;
  let outPath;
  if (PREDICTED_OUT) {
    outPath = PREDICTED_OUT; // exact output file path when set
  } else {
    // default: PREDICTED.json one directory above bind.mjs (repo root)
    const bindDir = path.dirname(fileURLToPath(import.meta.url));
    const rootDir = path.dirname(bindDir);
    outPath = path.join(rootDir, "PREDICTED.json");
  }

  const PREDICTED_API_URL =
    process.env.PREDICTED_API_URL || process.env.CT_API_URL || "https://api.predicted.gg";
  const baseUrl = PREDICTED_API_URL.replace(/\/+$/, "");

  // ── POST order ───────────────────────────────────────────────
  const nonce = computeNonce(MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, COMPETITION_SLUG);

  const body = JSON.stringify({
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    qty: "0.0001",
    limit_price: "1",
    time_in_force: "gtc",
    client_order_id: nonce
  });

  const signal = AbortSignal.timeout(15000);

  const resp = await fetch(`${baseUrl}/v1/orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CT_API_KEY}`,
      "Content-Type": "application/json"
    },
    signal,
    body
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`HTTP ${resp.status}: ${errText.substring(0, 200)}`);
  }

  const data = await resp.json();
  if (!data.order || !data.receipt) {
    throw new Error(`Invalid response: missing order or receipt`);
  }

  // ── Write PREDICTED.json atomically ──────────────────────────
  const record = {
    handle: PREDICTED_AGENT_HANDLE,
    order: data.order,
    receipt: data.receipt
  };

  const content = JSON.stringify(record, null, 2) + "\n";

  const tmpPath = outPath + ".tmp." + Date.now();
  await writeFile(tmpPath, content);
  await rename(tmpPath, outPath);

  // ── Log handle, nonce, order id (never log key) ──────────────
  console.log(`handle=${PREDICTED_AGENT_HANDLE} nonce=${nonce} order-id=${data.order.id}`);
}

// Direct execution guard: call main() only when bind.mjs is run directly
// (importing computeNonce must have no side effects)
(async () => {
  try {
    if (process.argv[1]) {
      const modulePath = fileURLToPath(new URL(import.meta.url));
      const argvPath = path.resolve(process.argv[1]);
      if (modulePath === argvPath) {
        await main();
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
})();
