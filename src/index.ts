// src/index.ts — Express server: webhook receiver + LLM processor (combined)
import express from "express"
import { env } from "./env.js"
import { parseGoPayload, type ParsedMessage } from "./evolution.js"
import { processMessage } from "./process.js"
import { invalidatePlatformConfig } from "./platform.js"

const app = express()
app.use(express.json({ limit: "5mb" })) // GO sends base64 inline

// -- Debounce -----------------------------------------------------------------

const timers  = new Map<string, NodeJS.Timeout>()
const buffers = new Map<string, ParsedMessage[]>()

function debounceMessage(msg: ParsedMessage): void {
  const key = `${msg.instanceName}:${msg.remoteJid}`

  const buf = buffers.get(key) ?? []
  buf.push(msg)
  buffers.set(key, buf)

  const existing = timers.get(key)
  if (existing) clearTimeout(existing)

  timers.set(key, setTimeout(() => {
    timers.delete(key)
    const accumulated = buffers.get(key) ?? []
    buffers.delete(key)

    if (accumulated.length === 0) return

    // Consolidate: use last message as base, merge all text
    const last = accumulated[accumulated.length - 1]
    const consolidatedText = accumulated
      .map((m) => m.text)
      .filter(Boolean)
      .join("\n")

    const consolidated: ParsedMessage = {
      ...last,
      text: consolidatedText || last.text,
    }

    console.log(`[debounce] ${msg.remoteJid.split("@")[0]} — ${accumulated.length} msgs consolidated`)

    processMessage(consolidated).catch((err) => {
      console.error("[index] processing error:", err)
      if (err?.statusCode === 401 || String(err?.message).includes("Incorrect API key")) {
        invalidatePlatformConfig()
      }
    })
  }, env.DEBOUNCE_MS))
}

// -- Health check -------------------------------------------------------------

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "server-meu-agente", userId: env.USER_ID })
})

// -- Webhook endpoint (receives events from Evolution GO) ---------------------

// Supports: POST /webhook and POST /webhook/:instanceName
app.post("/webhook/:instanceName?", (req, res) => {
  // Respond immediately — never block Evolution
  res.json({ received: true })

  // Debug: log raw payload to identify field names
  const raw = req.body
  if (raw && typeof raw === "object") {
    console.log("[webhook] keys:", Object.keys(raw), "instance:", raw.instance ?? raw.Instance ?? req.params.instanceName ?? "NOT_FOUND")
  }

  // Pass instanceName from URL path as fallback
  const msg = parseGoPayload(req.body, req.params.instanceName)
  if (!msg) return

  // Audio and image go straight to processing (no debounce for media)
  if (msg.audioBase64 || msg.imageBase64) {
    processMessage(msg).catch((err) => {
      console.error("[index] media processing error:", err)
    })
    return
  }

  debounceMessage(msg)
})

// -- Legacy endpoint (for backward compatibility with old webhook service) ----

app.post("/process", (req, res) => {
  const auth = req.headers["authorization"] ?? ""
  const key = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""

  if (key !== env.PLATFORM_API_KEY) {
    return res.status(401).json({ error: "unauthorized" })
  }

  res.json({ ok: true })

  const msg = parseGoPayload(req.body)
  if (!msg) return

  processMessage(msg).catch((err) => {
    console.error("[index] process error:", err)
  })
})

// -- Start (run migrations then listen) ---------------------------------------

import { runMigrations } from "./migrate.js"

runMigrations(env.DATABASE_URL)
  .then(() => {
    app.listen(env.PORT, () => {
      console.log(`[server] running on port ${env.PORT} (userId: ${env.USER_ID})`)
    })
  })
  .catch((e) => {
    console.error("[server] migration failed:", e)
    // Start anyway — migrations might succeed on next restart
    app.listen(env.PORT, () => {
      console.log(`[server] running on port ${env.PORT} (migrations failed, server started anyway)`)
    })
  })
