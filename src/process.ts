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
import { log } from "./logger.js"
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
  const phone = msg.remoteJid.split("@")[0]
  const S = "processor" // scope

  const mediaType = msg.audioBase64 ? "audio" : msg.imageBase64 ? "imagem" : "texto"

  // Log incoming message
  log.msgIn(msg.remoteJid, msg.text || `[${mediaType}]`, mediaType as "texto" | "audio" | "imagem")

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
    log.warn(S, `no active agent for instance "${msg.instanceName}"`)
    await saveContactAndMessage(msg, null, phone)
    return
  }
  log.info(S, `agent: "${agent.name}" | model: ${agent.model ?? "gpt-4o-mini"} | type: ${agent.agent_type ?? "autonomo"}`)

  // 2. Upsert whatsapp_contacts + check permission
  const contact = await upsertContact(agent.instance_id!, msg.remoteJid, phone, msg.pushName, agent.auto_reply_all)

  if (contact.status === "ignored") {
    log.debug(S, `contact ${phone} ignored — dropping message`)
    return
  }

  if (contact.status === "pending") {
    log.debug(S, `contact ${phone} pending approval`)
    // Save message to Redis so it's available when contact is activated
    const redis = getRedis()
    if (redis && (msg.text || msg.audioBase64)) {
      let text = msg.text
      if (msg.audioBase64) {
        const { openaiApiKey: audioKey } = await getPlatformConfig()
        const key = audioKey ?? env.OPENAI_API_KEY ?? ""
        if (key) text = await transcribeAudio(msg.audioBase64, key) ?? text
      }
      if (text) {
        const redisKey = contextKey(msg.instanceName, msg.remoteJid)
        const existing = await loadContext(redis, redisKey)
        const updated = [...existing, { role: "user" as const, content: text, ts: Date.now() }]
        await saveContext(redis, redisKey, updated).catch(() => {})
      }
    }
    return
  }

  // 3. Resolve media (audio -> transcription)
  let finalText = msg.text
  let imageBase64: string | null = msg.imageBase64

  if (msg.audioBase64) {
    const { openaiApiKey: audioKey } = await getPlatformConfig()
    const key = audioKey ?? env.OPENAI_API_KEY ?? ""
    if (!key) { log.warn(S, "no OpenAI key for transcription"); return }
    const transcription = await transcribeAudio(msg.audioBase64, key)
    if (!transcription) { log.warn(S, "audio transcription failed"); return }
    finalText = transcription
    log.info(S, `audio transcribed: "${transcription.slice(0, 80)}"`)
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
    log.debug(S, `Redis history: ${history.length} msgs`)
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
  log.info(S, `tools loaded: ${Object.keys(tools).length} — [${Object.keys(tools).join(", ")}]`)

  // 6b. Resolve OpenAI key
  const { openaiApiKey } = await getPlatformConfig()
  const resolvedKey = openaiApiKey ?? env.OPENAI_API_KEY ?? ""

  if (!resolvedKey) {
    log.error(S, "OPENAI_API_KEY not configured — aborting")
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
          log.info(S, `${pending.length} pending intake questions injected`)
        }
      }
    } catch (e) {
      log.warn(S, "intake questions error (non-fatal)")
    }
  }

  // 7b. Flow executor (roteirizado mode)
  let flowScript = ""
  if (agent.agent_type === "roteirizado") {
    if (redis) {
      try {
        const flowMessages = await executeFlow({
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
        if (flowMessages) {
          log.flow(S, "flow executor handled message — skipping LLM")
          // Save conversation context to Redis
          const ts = Date.now()
          const msgs = Array.isArray(flowMessages) ? flowMessages : []
          const updated = [
            ...ctxMsgs,
            { role: "user" as const, content: finalText, ts },
            ...msgs.map((text) => ({ role: "assistant" as const, content: text, ts })),
          ]
          await saveContext(redis, redisKey, updated).catch((e) =>
            log.warn(S, "Redis save failed (non-fatal)")
          )
          return
        }
      } catch (e) {
        log.warn(S, "flow executor error (falling back to LLM)")
      }
    } else {
      log.warn(S, "Redis unavailable — using legacy flowToScript injection")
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
            log.info(S, `legacy flow injected (${flowScript.length} chars)`)
          }
        }
      }
    } catch (e) {
      log.warn(S, "legacy flow error (non-fatal)")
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

  log.info(S, `calling LLM (${agent.model ?? "gpt-4o-mini"}) with ${messages.length} messages...`)
  const result = await generateText({
    model: openai.chat(agent.model ?? "gpt-4o-mini"),
    temperature: agent.temperature ?? 0.7,
    maxOutputTokens: 1000,
    system: systemPrompt,
    messages,
    tools: Object.keys(tools).length > 0 ? tools : undefined,
    maxSteps: 5,
  })

  log.info(S, `LLM responded — finish: ${result.finishReason} | steps: ${result.steps.length}`)

  // 10. Send response
  const reply = result.text?.trim()
  if (!reply) {
    log.warn(S, `no text in response (finishReason: ${result.finishReason})`)
    return
  }

  // Log outgoing message
  log.msgOut(msg.remoteJid, reply)

  const sent = await sendWithFragmentation(msg.instanceName, msg.remoteJid, reply, instanceToken)

  if (!sent) {
    log.error(S, "message send failed via Evolution")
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
      log.warn(S, "Redis save failed (non-fatal)")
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

  log.info("contacts", `new contact: ${phone} → ${status}`)
  return rows[0] ?? { id: "", status }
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
  if (!instanceId) {
    log.warn("contacts", `instance "${msg.instanceName}" not found in DB — cannot save contact`)
    return
  }

  // No agent = always pending
  await upsertContact(instanceId, msg.remoteJid, phone, msg.pushName, false)
  log.info("contacts", `contact ${phone} saved as pending (no agent)`)

  // Save message to Redis so it's available when contact is activated
  const redis = getRedis()
  if (redis && msg.text) {
    const redisKey = contextKey(msg.instanceName, msg.remoteJid)
    const existing = await loadContext(redis, redisKey)
    const updated = [...existing, { role: "user" as const, content: msg.text, ts: Date.now() }]
    await saveContext(redis, redisKey, updated).catch(() => {})
  }
}

// -- Activate contact & process pending messages -----------------------------

export async function activateContact(
  instanceName: string,
  remoteJid: string
): Promise<{ ok: boolean; error?: string }> {
  const S = "activate"
  const phone = remoteJid.split("@")[0]

  // Find agent for this instance
  const agent = await queryOne<Agent>(
    `SELECT a.id, a.name, a.system_prompt, a.model, a.temperature,
            a.instance_id, a.auto_reply_all, a.identify_as_agent, a.agent_type, a.flow_id, a.history_reset_at,
            i.instance_token
     FROM agents a
     JOIN instances i ON i.id = a.instance_id
     WHERE a.active = true AND i.evolution_instance_name = $1
     LIMIT 1`,
    [instanceName]
  )

  if (!agent) {
    log.warn(S, `no active agent for instance "${instanceName}"`)
    return { ok: false, error: "no_agent" }
  }

  // Load conversation history from Redis
  const redis = getRedis()
  if (!redis) {
    log.warn(S, "Redis unavailable — cannot load pending messages")
    return { ok: false, error: "no_redis" }
  }

  const redisKey = contextKey(instanceName, remoteJid)
  const resetAt = agent.history_reset_at ? new Date(agent.history_reset_at).getTime() : null
  const ctxMsgs = await loadContext(redis, redisKey, resetAt)

  // Find last user message to use as trigger
  const lastUserMsg = [...ctxMsgs].reverse().find((m) => m.role === "user")

  if (!lastUserMsg) {
    log.info(S, `no pending user messages for ${phone} — nothing to process`)
    return { ok: true }
  }

  log.info(S, `activating ${phone} — processing with last message: "${lastUserMsg.content.slice(0, 80)}"`)

  // Use existing history (already in Redis), build messages for LLM
  const history = ctxMsgs.map(({ role, content }) => ({ role, content }))

  const instanceToken = agent.instance_token ?? env.EVOLUTION_API_KEY
  const agentContext: AgentContext = {
    agent_id:       agent.id,
    user_id:        env.USER_ID,
    instance_id:    agent.instance_id!,
    instance_name:  instanceName,
    instance_token: instanceToken,
    remote_jid:     remoteJid,
    telefone:       phone,
    api_url:        env.EVOLUTION_API_URL,
    api_key:        env.EVOLUTION_API_KEY,
  }

  const { tools, capabilityIds } = await loadToolsForAgent(agent.id, agentContext, pool)
  const { openaiApiKey } = await getPlatformConfig()
  const resolvedKey = openaiApiKey ?? env.OPENAI_API_KEY ?? ""

  if (!resolvedKey) {
    log.error(S, "OPENAI_API_KEY not configured")
    return { ok: false, error: "no_openai_key" }
  }

  // Flow executor for roteirizado agents
  if (agent.agent_type === "roteirizado") {
    try {
      const flowMessages = await executeFlow({
        agentId:           agent.id,
        instanceName,
        remoteJid,
        userMessage:       lastUserMsg.content,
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
      if (flowMessages) {
        const ts = Date.now()
        const msgs = Array.isArray(flowMessages) ? flowMessages : []
        const updated = [
          ...ctxMsgs,
          ...msgs.map((text) => ({ role: "assistant" as const, content: text, ts })),
        ]
        await saveContext(redis, redisKey, updated).catch(() => {})
        return { ok: true }
      }
    } catch (e) {
      log.warn(S, "flow executor error (falling back to LLM)")
    }
  }

  const systemPrompt = buildSystemPrompt(agent as any, Object.keys(tools), capabilityIds)

  const openai = createOpenAI({ apiKey: resolvedKey })
  const result = await generateText({
    model: openai.chat(agent.model ?? "gpt-4o-mini"),
    temperature: agent.temperature ?? 0.7,
    maxOutputTokens: 1000,
    system: systemPrompt,
    messages: history.map((m) => ({ role: m.role, content: m.content })),
    tools: Object.keys(tools).length > 0 ? tools : undefined,
    maxSteps: 5,
  })

  const reply = result.text?.trim()
  if (!reply) {
    log.warn(S, "no text in LLM response")
    return { ok: true }
  }

  log.msgOut(remoteJid, reply)
  await sendWithFragmentation(instanceName, remoteJid, reply, instanceToken)

  // Save assistant reply to Redis (don't duplicate user msg — it's already there)
  const ts = Date.now()
  const updated = [
    ...ctxMsgs,
    { role: "assistant" as const, content: reply, ts },
  ]
  await saveContext(redis, redisKey, updated).catch(() => {})

  return { ok: true }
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
