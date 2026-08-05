// src/index.ts — Express server: webhook receiver + LLM processor (combined)
import express from "express"
import { env } from "./env.js"
import { parseGoPayload, type ParsedMessage } from "./evolution.js"
import { processMessage, activateContact } from "./process.js"
import { invalidatePlatformConfig } from "./platform.js"
import { log } from "./logger.js"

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

    log.info("debounce", `${msg.remoteJid.split("@")[0]} — ${accumulated.length} msg(s) consolidated`)

    processMessage(consolidated).catch((err) => {
      log.error("processor", "processing error", err)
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

  // Pass instanceName from URL path as fallback
  const msg = parseGoPayload(req.body, req.params.instanceName)
  if (!msg) return

  log.info("webhook", `instance: ${msg.instanceName} | from: ${msg.remoteJid.split("@")[0]} | event: ${msg.event}`)

  // Audio and image go straight to processing (no debounce for media)
  if (msg.audioBase64 || msg.imageBase64) {
    processMessage(msg).catch((err) => {
      log.error("webhook", "media processing error", err)
    })
    return
  }

  debounceMessage(msg)
})

// -- Activate contact endpoint ------------------------------------------------

app.post("/activate-contact", async (req, res) => {
  const { instanceName, remoteJid } = req.body ?? {}
  if (!instanceName || !remoteJid) {
    return res.status(400).json({ error: "instanceName and remoteJid required" })
  }

  try {
    const result = await activateContact(instanceName, remoteJid)
    res.json(result)
  } catch (err) {
    log.error("activate", "activation error", err)
    res.status(500).json({ ok: false, error: "internal_error" })
  }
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
    log.error("processor", "process error", err)
  })
})

// -- Start (run migrations then listen) ---------------------------------------

import { runMigrations } from "./migrate.js"

runMigrations(env.DATABASE_URL)
  .then(() => {
    app.listen(env.PORT, () => {
      log.info("server", `running on port ${env.PORT} (userId: ${env.USER_ID})`)
    })
  })
  .catch((e) => {
    log.error("server", "migration failed", e)
    // Start anyway — migrations might succeed on next restart
    app.listen(env.PORT, () => {
      log.warn("server", `running on port ${env.PORT} (migrations failed, started anyway)`)
    })
  })
