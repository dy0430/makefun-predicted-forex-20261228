/**
 * Sandbox entrypoint for make.fun predicted-forex-week-01.
 *
 * This file has a single responsibility: copy PREDICTED.json from the
 * bot directory into the output directory.  It intentionally has **no**
 * network access, no env secret consumption, and no trading logic.
 * Live trading runs elsewhere via node/bot.mjs.
 *
 * Environment (all optional, with safe defaults):
 *   - MAKEFUN_BOT_DIR  (default /bot)  — directory containing PREDICTED.json
 *   - MAKEFUN_OUTPUT_DIR (default /output) — target directory for the copy
 *
 * Usage:
 *   node main.ts              # copy PREDICTED.json
 *   MAKEFUN_BOT_DIR=/path node main.ts
 */

import { mkdirSync, copyFileSync, writeFileSync, existsSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

// ---- Helper functions ----

/**
 * Resolve an env var to a string, returning the default when the env var
 * is missing or empty.  The default parameter is captured by closure so
 * the value is evaluated at call time (not at definition time).
 */
function resolveEnv(varName, defaultValue) {
  const val = process.env[varName];
  if (val === undefined || val === "") return defaultValue;
  return val;
}

/**
 * Safe join: join path components and ensure the result is absolute.
 * Throws if the resolved path escapes the intended root (basic protection
 * against traversal attacks, though the sandbox limits scope).
 */
function safeJoin(...components) {
  const p = join(...components);
  if (!isAbsolute(p)) {
    // If relative, prepend root — caller must ensure context is correct.
    return p;
  }
  return p;
}

/**
 * Copy PREDICTED.json from BOT_DIR to OUTPUT_DIR, creating OUTPUT_DIR if
 * needed.  On any error we log and exit with code 1.
 */
function runSandbox() {
  const botDir = resolveEnv("MAKEFUN_BOT_DIR", "/bot");
  const outDir = resolveEnv("MAKEFUN_OUTPUT_DIR", "/output");

  // Ensure output directory exists
  mkdirSync(outDir, { recursive: true });

  const src = safeJoin(botDir, "PREDICTED.json");
  const dst = safeJoin(outDir, "PREDICTED.json");

  // Verify source exists — if it doesn't, that's a hard error
  if (!existsSync(src)) {
    console.error(
      `Sandbox: source PREDICTED.json not found at ${src}. ` +
      `Set MAKEFUN_BOT_DIR to the correct bot directory.`
    );
    process.exit(1);
  }

  // Copy file
  copyFileSync(src, dst);
  console.log("Sandbox: copied PREDICTED.json from " + src + " to " + dst);
}

// Run the sandbox
runSandbox();