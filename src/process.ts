// src/process.ts — Main LLM agentic processing logic (full version with tools + flow executor)
import { generateText } from "ai"
import { createOpenAI } from "@ai-sdk/openai"
import { env } from "./env.js"
import { query, queryOne, execute, pool } from "./db.js"
import { getRedis, contextKey, loadContext, saveContext, type ConversationMessage } from "./redis.js"
import { sendWithFragmentation } from "./fragmentation.js"
import { getPlatformConfig } from "./platform.js"
import { buildSystemPrompt } from "./prompts.js"
import { loadToolsForAgent } from "./tools/loader.js"
import { flowToScript, type FlowData } from "./flow.js"
import { executeFlow } from "./flow-executor.js"
import type { ParsedMessage } from "./evolution.js"
import type { AgentContext } from "./tools/types.js"

// -- Types --------------------------------------------------------------------

interface Agent {
  id: string
  name: string
  system_prompt: string | null
  model: string | null
  temperature: number | null
  instance_id: string | null
  auto_reply_all: boolean
  identify_as_agent: boolean | null
  agent_type: string | null
  flow_id: string | null
  history_reset_at: string | null
  instance_token: string | null
}

// -- Main export --------------------------------------------------------------

export async function processMessage(msg: ParsedMessage): Promise<void> {
  const TAG = `[processor][${msg.remoteJid.split("@")[0]}]`
  const phone = msg.remoteJid.split("@")[0]

  const mediaType = msg.audioBase64 ? "audio" : msg.imageBase64 ? "imagem" : "texto"
  console.log(`${TAG} iniciando — instancia: ${msg.instanceName}, tipo: ${mediaType}`)

  // 1. Find active agent + instance token
  const agent = await queryOne<Agent>(
    `SELECT a.id, a.name, a.system_prompt, a.model, a.temperature,
            a.instance_id, a.auto_reply_all, a.identify_as_agent, a.agent_type, a.flow_id, a.history_reset_at,
            i.instance_token
     FROM agents a
     JOIN instances i ON i.id = a.instance_id
     WHERE a.active = true AND i.evolution_instance_name = $1
     LIMIT 1`,
    [msg.instanceName]
  )

  if (!agent) {
    console.warn(`${TAG} no active agent for instance "${msg.instanceName}"`)
    await saveContactAndMessage(msg, null, phone)
    return
  }
  console.log(`${TAG} agent: "${agent.name}" (id: ${agent.id})`)

  // 2. Upsert whatsapp_contacts + check permission
  const autoReplyAll = agent.auto_reply_all ?? true
  const contact = await upsertContact(agent.instance_id!, msg.remoteJid, phone, msg.pushName, autoReplyAll)

  // Save incoming message
  await saveMessage(agent.instance_id!, msg, false)

  if (contact.status === "ignored") {
    console.log(`${TAG} contact ignored: ${phone}`)
    return
  }

  if (contact.status === "pending") {
    console.log(`${TAG} contact pending approval: ${phone}`)
    return
  }

  // 3. Resolve media (audio -> transcription)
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

  // 5. AgentContext for tools
  const instanceToken = agent.instance_token ?? env.EVOLUTION_API_KEY
  const agentContext: AgentContext = {
    agent_id:       agent.id,
    user_id:        env.USER_ID,
    instance_id:    agent.instance_id!,
    instance_name:  msg.instanceName,
    instance_token: instanceToken,
    remote_jid:     msg.remoteJid,
    telefone:       phone,
    api_url:        env.EVOLUTION_API_URL,
    api_key:        env.EVOLUTION_API_KEY,
  }

  // 6. Load tools + capabilities
  const { tools, capabilityIds } = await loadToolsForAgent(agent.id, agentContext, pool)
  console.log(`${TAG} tools: [${Object.keys(tools).join(", ")}]`)

  // 6b. Resolve OpenAI key
  const { openaiApiKey } = await getPlatformConfig()
  const resolvedKey = openaiApiKey ?? env.OPENAI_API_KEY ?? ""

  if (!resolvedKey) {
    console.warn(`${TAG} OPENAI_API_KEY not configured — aborting`)
    return
  }

  // 7. Pre-flight: pending intake questions
  let pendingCtx = ""
  if ("consultarQuestoesIniciais" in tools) {
    try {
      const questions = await query<{ question: string; field_name: string }>(
        `SELECT question, field_name FROM agent_intake_questions
         WHERE agent_id = $1 AND active = true ORDER BY order_index`,
        [agent.id]
      )

      if (questions.length > 0) {
        const leadRow = await queryOne<{ data: Record<string, unknown> }>(
          `SELECT data FROM leads WHERE agent_id = $1 AND remote_jid = $2`,
          [agent.id, msg.remoteJid]
        )

        const answered = new Set(Object.keys(leadRow?.data ?? {}))
        const pending = questions.filter((q) => !answered.has(q.field_name))

        if (pending.length > 0) {
          pendingCtx = `\n\nPERGUNTAS DE QUALIFICACAO PENDENTES (${pending.length} restantes — faca UMA por vez):\n` +
            pending.map((q, i) => `${i + 1}. "${q.question}" → ao receber resposta: chame salvarInformacaoCliente(chave="${q.field_name}", valor=<resposta do contato>)`).join("\n") +
            `\n\nREGRA OBRIGATORIA: Apos cada resposta recebida, SEMPRE chame salvarInformacaoCliente com o field_name indicado acima ANTES de fazer a proxima pergunta. Nunca pule esta etapa.`
          console.log(`${TAG} ${pending.length} pending questions injected`)
        }
      }
    } catch (e) {
      console.warn(`${TAG} intake questions error (non-fatal):`, e)
    }
  }

  // 7b. Flow executor (roteirizado mode)
  let flowScript = ""
  if (agent.agent_type === "roteirizado") {
    if (redis) {
      try {
        const handled = await executeFlow({
          agentId:           agent.id,
          instanceName:      msg.instanceName,
          remoteJid:         msg.remoteJid,
          userMessage:       finalText,
          redis,
          db:                pool,
          agentContext,
          tools,
          instanceToken,
          openaiApiKey:      resolvedKey,
          agentModel:        agent.model ?? "gpt-4o-mini",
          agentTemperature:  agent.temperature ?? 0.7,
          agentSystemPrompt: agent.system_prompt ?? "",
        })
        if (handled) {
          console.log(`${TAG} flow executor handled message — skipping LLM`)
          return
        }
      } catch (e) {
        console.warn(`${TAG} flow executor error (non-fatal, falling back to LLM):`, e)
      }
    } else {
      console.log(`${TAG} Redis unavailable — using legacy flowToScript injection`)
    }

    // Legacy / fallback: inject flow as natural-language script into system prompt
    try {
      if (agent.flow_id) {
        const flowRow = await queryOne<{ flow_data: Record<string, unknown> }>(
          `SELECT flow_data FROM flows WHERE id = $1`,
          [agent.flow_id]
        )

        if (flowRow?.flow_data) {
          const raw = flowRow.flow_data
          if (!raw.nodes && !raw.edges) {
            flowScript = flowToScript(raw as FlowData)
            console.log(`${TAG} legacy flow injected (${flowScript.length} chars)`)
          }
        }
      }
    } catch (e) {
      console.warn(`${TAG} legacy flow error (non-fatal):`, e)
    }
  }

  // 8. Build messages
  const systemPrompt = buildSystemPrompt(agent as any, Object.keys(tools), capabilityIds) + pendingCtx + flowScript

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

  // 9. Agentic loop
  const openai = createOpenAI({ apiKey: resolvedKey })

  console.log(`${TAG} calling LLM (${agent.model ?? "gpt-4o-mini"})...`)
  const result = await generateText({
    model: openai.chat(agent.model ?? "gpt-4o-mini"),
    temperature: agent.temperature ?? 0.7,
    maxOutputTokens: 1000,
    system: systemPrompt,
    messages,
    tools: Object.keys(tools).length > 0 ? tools : undefined,
    maxSteps: 5,
  })

  console.log(`${TAG} LLM responded — finishReason: ${result.finishReason}, steps: ${result.steps.length}`)

  // 10. Send response
  const reply = result.text?.trim()
  if (!reply) {
    console.warn(`${TAG} no text in response (finishReason: ${result.finishReason})`)
    return
  }

  const sent = await sendWithFragmentation(msg.instanceName, msg.remoteJid, reply, instanceToken)

  if (sent) {
    console.log(`${TAG} message sent`)
    await saveMessage(agent.instance_id!, {
      ...msg,
      text: reply,
      messageId: "",
      isFromMe: true,
      timestamp: Math.floor(Date.now() / 1000),
    }, true)
  } else {
    console.error(`${TAG} message send failed — not saved`)
  }

  // 11. Persist context in Redis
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

// -- Contact management -------------------------------------------------------

interface ContactRecord {
  id: string
  status: string
}

async function upsertContact(
  instanceId: string,
  remoteJid: string,
  phone: string,
  pushName: string,
  autoReplyAll: boolean
): Promise<ContactRecord> {
  const existing = await queryOne<ContactRecord>(
    `SELECT id, status FROM whatsapp_contacts WHERE instance_id = $1 AND phone = $2`,
    [instanceId, phone]
  )

  if (existing) {
    if (pushName) {
      await execute(
        `UPDATE whatsapp_contacts SET push_name = $1, updated_at = now() WHERE id = $2`,
        [pushName, existing.id]
      )
    }
    return existing
  }

  const status = autoReplyAll ? "active" : "pending"
  const rows = await query<ContactRecord>(
    `INSERT INTO whatsapp_contacts (instance_id, remote_jid, phone, push_name, status)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (instance_id, phone) DO UPDATE SET push_name = $4, updated_at = now()
     RETURNING id, status`,
    [instanceId, remoteJid, phone, pushName || null, status]
  )

  console.log(`[contacts] new contact: ${phone} → ${status}`)
  return rows[0] ?? { id: "", status }
}

// -- Message storage ----------------------------------------------------------

async function saveMessage(
  instanceId: string,
  msg: ParsedMessage,
  fromMe: boolean
): Promise<void> {
  try {
    const content = msg.text || (msg.audioBase64 ? "[audio]" : msg.imageBase64 ? "[imagem]" : null)
    const msgType = msg.audioBase64 ? "audio" : msg.imageBase64 ? "image" : "text"

    let ts = Math.floor(Date.now() / 1000)
    if (typeof msg.timestamp === "number" && msg.timestamp > 0) {
      ts = msg.timestamp
    } else if (msg.timestamp) {
      const parsed = new Date(String(msg.timestamp)).getTime()
      if (!isNaN(parsed)) ts = Math.floor(parsed / 1000)
    }

    await execute(
      `INSERT INTO conversation_messages (instance_id, remote_jid, message_id, from_me, content, message_type, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [instanceId, msg.remoteJid, msg.messageId || null, fromMe, content, msgType, ts]
    )
  } catch (e) {
    console.warn("[messages] save non-fatal:", e instanceof Error ? e.message : e)
  }
}

async function saveContactAndMessage(
  msg: ParsedMessage,
  instanceId: string | null,
  phone: string
): Promise<void> {
  if (!instanceId) {
    const inst = await queryOne<{ id: string }>(
      `SELECT id FROM instances WHERE evolution_instance_name = $1`,
      [msg.instanceName]
    )
    instanceId = inst?.id ?? null
  }
  if (!instanceId) return

  await upsertContact(instanceId, msg.remoteJid, phone, msg.pushName, true)
  await saveMessage(instanceId, msg, false)
}

// -- Helpers ------------------------------------------------------------------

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
