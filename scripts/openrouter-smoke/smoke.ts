// OpenRouter end-to-end smoke test (free models only).
//
// Usage:
//   npm install
//   npm run smoke                          -> default free model
//   npm run smoke -- nvidia/nemotron-3.5-lightning:free
//   npm run smoke -- openrouter/free       -> random free model router
//
// API key resolution, in order:
//   1. the OPENROUTER_API_KEY environment variable
//   2. OPENROUTER_API_KEY=... in the gitignored agent/.env
//   3. OPENROUTER_API_KEY=... in a gitignored ./.env
// Never commit the key; create one at https://openrouter.ai/keys

import { OpenRouter } from "@openrouter/sdk";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Proven working from this repo; `openrouter/free` is the resilient alternative
// (a router over free models) when a specific one is rate-limited.
const DEFAULT_MODEL = "nvidia/nemotron-3.5-lightning:free";
const PROMPT = "Reply with exactly: OPENROUTER OK";

function loadApiKey(): string {
  const fromEnv = process.env.OPENROUTER_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../agent/.env", "../../.env"]) {
    try {
      const text = readFileSync(join(here, rel), "utf8");
      const match = text.match(/^\s*OPENROUTER_API_KEY\s*=\s*(.*)$/m);
      const value = match?.[1]?.trim().replace(/^["']|["']$/g, "");
      if (value) return value;
    } catch {
      // File absent or unreadable: keep looking.
    }
  }
  return "";
}

function describeError(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as {
      name?: string;
      message?: string;
      status?: number;
      statusCode?: number;
      body?: unknown;
      cause?: { message?: string } & Record<string, unknown>;
    };
    const status = e.status ?? e.statusCode;
    const body =
      typeof e.body === "string"
        ? e.body
        : e.body !== undefined && e.body !== null
          ? JSON.stringify(e.body)
          : undefined;

    if (status === 401 || status === 403) {
      return `authentication failed (HTTP ${status}) - check OPENROUTER_API_KEY in agent/.env`;
    }
    if (status === 402) {
      return `insufficient credit (HTTP 402) - free models need no credit; the key may be tied to an unpaid request`;
    }
    if (status === 404) {
      return `model or endpoint not found (HTTP 404)${body ? `: ${body}` : ""} - check the slug at https://openrouter.ai/models`;
    }
    if (status === 429) {
      return `rate limited (HTTP 429) - free models have tight per-day limits; wait and retry, or pass openrouter/free to let the router pick a free model`;
    }
    if (status !== undefined) {
      return `request failed (HTTP ${status})${body ? `: ${body}` : ""}`;
    }
    if (e.name === "TypeError" && e.cause?.message) {
      return `network error: ${e.cause.message}`;
    }
    if (e.message) return e.message;
  }
  return String(err);
}

async function main(): Promise<void> {
  const apiKey = loadApiKey();
  if (!apiKey) {
    console.error("OPENROUTER_API_KEY is not set.");
    console.error("Create a key at https://openrouter.ai/keys, then add this line to the gitignored agent/.env:");
    console.error("  OPENROUTER_API_KEY=sk-or-v1-...");
    process.exit(1);
  }

  const model = process.argv[2] ?? process.env.OPENROUTER_MODEL ?? DEFAULT_MODEL;
  console.log(`model:  ${model}`);
  console.log(`prompt: ${PROMPT}`);

  const client = new OpenRouter({ apiKey });
  const started = Date.now();

  try {
    const result = await client.chat.send({
      chatRequest: {
        model,
        messages: [{ role: "user", content: PROMPT }],
      },
    });

    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    const choice = (result as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0];
    const raw = choice?.message?.content;
    const text = typeof raw === "string" ? raw : raw !== undefined ? JSON.stringify(raw) : null;

    if (text === null) {
      console.error(`No message content in response after ${elapsed}s:`);
      console.error(JSON.stringify(result, null, 2));
      process.exit(2);
    }

    const usage = (result as { usage?: unknown }).usage;
    console.log(`ok in ${elapsed}s${usage ? ` usage: ${JSON.stringify(usage)}` : ""}`);
    console.log(`reply: ${text.trim()}`);
    process.exit(0);
  } catch (err) {
    console.error(`request failed: ${describeError(err)}`);
    process.exit(2);
  }
}

main();
