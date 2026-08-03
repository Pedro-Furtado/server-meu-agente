// src/process.ts — Main LLM agentic processing logic
import { generateText } from "ai"
import { createOpenAI } from "@ai-sdk/openai"
import { env } from "./env.js"
import { query, queryOne } from "./db.js"
import { getRedis, contextKey, loadContext, saveContext, type ConversationMessage } from "./redis.js"
import { sendWithFragmentation } from "./fragmentation.js"
import { getPlatformConfig, invalidatePlatformConfig } from "./platform.js"
import type { ParsedMessage } from "./evolution.js"

// -- Types --------------------------------------------------------------------

interface Agent {
  id: string
  name: string
  system_prompt: string | null
  model: string | null
  temperature: number | null
  instance_id: string | null
  auto_reply_all: boolean
  agent_type: string | null
  flow_id: string | null
  history_reset_at: string | null
}

// -- Main export --------------------------------------------------------------

export async function processMessage(msg: ParsedMessage): Promise<void> {
  const TAG = `[processor][${msg.remoteJid.split("@")[0]}]`

  const mediaType = msg.audioBase64 ? "audio" : msg.imageBase64 ? "imagem" : "texto"
  console.log(`${TAG} iniciando — instancia: ${msg.instanceName}, tipo: ${mediaType}`)

  // 1. Find active agent linked to this instance
  const agent = await queryOne<Agent>(
    `SELECT a.id, a.name, a.system_prompt, a.model, a.temperature,
            a.instance_id, a.auto_reply_all, a.agent_type, a.flow_id, a.history_reset_at
     FROM agents a
     JOIN instances i ON i.id = a.instance_id
     WHERE a.active = true AND i.evolution_instance_name = $1
     LIMIT 1`,
    [msg.instanceName]
  )

  if (!agent) {
    console.warn(`${TAG} no active agent for instance "${msg.instanceName}"`)
    return
  }
  console.log(`${TAG} agent: "${agent.name}" (id: ${agent.id})`)

  // 2. Check contact permission
  const autoReplyAll = agent.auto_reply_all ?? true

  const control = await queryOne<{ is_active: boolean }>(
    `SELECT is_active FROM chat_controls WHERE instance_id = $1 AND remote_jid = $2`,
    [agent.instance_id, msg.remoteJid]
  )

  if (autoReplyAll) {
    if (control && control.is_active === false) {
      console.log(`${TAG} contact blocked`)
      return
    }
  } else {
    if (!control || control.is_active !== true) {
      console.log(`${TAG} contact not authorized (whitelist mode)`)
      return
    }
  }

  // 3. Resolve media (audio → transcription)
  let finalText = msg.text
  let imageBase64: string | null = msg.imageBase64

  if (msg.audioBase64) {
    const { openaiApiKey: audioKey } = await getPlatformConfig()
    const key = audioKey ?? env.OPENAI_API_KEY ?? ""
    if (!key) { console.warn(`${TAG} no OpenAI key for transcription`); return }
    const transcription = await transcribeAudio(msg.audioBase64, key)
    if (!transcription) { console.warn(`${TAG} audio transcription failed`); return }
    finalText = transcription
    console.log(`${TAG} audio transcribed: "${transcription.slice(0, 80)}"`)
  }

  if (msg.imageBase64) {
    finalText = msg.imageCaption || "[Imagem recebida]"
  }

  // 4. Conversation history via Redis
  const redis = getRedis()
  const resetAt = agent.history_reset_at ? new Date(agent.history_reset_at).getTime() : null
  const redisKey = contextKey(msg.instanceName, msg.remoteJid)

  let history: { role: "user" | "assistant"; content: string }[] = []
  let ctxMsgs: ConversationMessage[] = []

  if (redis) {
    ctxMsgs = await loadContext(redis, redisKey, resetAt)
    history = ctxMsgs.map(({ role, content }) => ({ role, content }))
    console.log(`${TAG} Redis history: ${history.length} msgs`)
  }

  // 5. Resolve OpenAI key
  const { openaiApiKey } = await getPlatformConfig()
  const resolvedKey = openaiApiKey ?? env.OPENAI_API_KEY ?? ""

  if (!resolvedKey) {
    console.warn(`${TAG} OPENAI_API_KEY not configured — aborting`)
    return
  }

  // 6. Build system prompt
  const systemPrompt = buildSystemPrompt(agent)

  // 7. Build messages
  type TextPart  = { type: "text"; text: string }
  type ImagePart = { type: "image"; image: string }
  type UserMsg   = { role: "user"; content: string | Array<TextPart | ImagePart> }
  type AsstMsg   = { role: "assistant"; content: string }

  const lastUserMsg: UserMsg = (msg.imageBase64 && imageBase64)
    ? {
        role: "user",
        content: [
          ...(msg.imageCaption ? [{ type: "text" as const, text: msg.imageCaption }] : []),
          { type: "image" as const, image: `data:image/jpeg;base64,${imageBase64}` },
        ],
      }
    : { role: "user", content: finalText }

  const messages: Array<UserMsg | AsstMsg> = [
    ...history.map((m) => ({ role: m.role, content: m.content }) as UserMsg | AsstMsg),
    lastUserMsg,
  ]

  // 8. Agentic loop
  const openai = createOpenAI({ apiKey: resolvedKey })

  console.log(`${TAG} calling LLM (${agent.model ?? "gpt-4o-mini"})...`)
  const result = await generateText({
    model: openai.chat(agent.model ?? "gpt-4o-mini"),
    temperature: agent.temperature ?? 0.7,
    maxOutputTokens: 1000,
    system: systemPrompt,
    messages,
    maxSteps: 5,
  })

  console.log(`${TAG} LLM responded — finishReason: ${result.finishReason}, steps: ${result.steps.length}`)

  // 9. Send response
  const reply = result.text?.trim()
  if (!reply) {
    console.warn(`${TAG} no text in response (finishReason: ${result.finishReason})`)
    return
  }

  await sendWithFragmentation(msg.instanceName, msg.remoteJid, reply)
  console.log(`${TAG} message sent`)

  // 10. Persist context in Redis
  if (redis) {
    const ts = Date.now()
    const updated = [
      ...ctxMsgs,
      { role: "user" as const, content: finalText, ts },
      { role: "assistant" as const, content: reply, ts },
    ]
    await saveContext(redis, redisKey, updated).catch((e) =>
      console.warn(`${TAG} Redis save failed (non-fatal):`, e)
    )
  }
}

// -- Helpers ------------------------------------------------------------------

function buildSystemPrompt(agent: Agent): string {
  const base = agent.system_prompt ?? "Voce e um assistente de atendimento via WhatsApp."
  return `${base}

---
Regras de formatacao WhatsApp:
- Use *negrito* para destaques (nao **negrito**)
- Use _italico_ para enfase suave
- Mensagens curtas e naturais — evite paredoes de texto
- Nunca use markdown com # ou ## — WhatsApp nao suporta
- Seja conversacional como um humano, nao como um bot`
}

async function transcribeAudio(base64Audio: string, apiKey: string): Promise<string | null> {
  try {
    const buffer = Buffer.from(base64Audio, "base64")
    const blob = new Blob([buffer], { type: "audio/ogg" })
    const form = new FormData()
    form.append("file", blob, "audio.ogg")
    form.append("model", "whisper-1")
    form.append("language", "pt")

    const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    })
    if (!res.ok) return null
    const data = await res.json()
    return (data.text as string) ?? null
  } catch {
    return null
  }
}
