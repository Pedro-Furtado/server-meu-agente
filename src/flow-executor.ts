// src/flow-executor.ts — Hybrid flow executor: deterministic structure + LLM conversational voice
// Flow controls WHAT happens. LLM controls HOW it's said and validates user responses.

import type pg                   from "pg"
import type Redis                from "ioredis"
import { generateText }          from "ai"
import { createOpenAI }          from "@ai-sdk/openai"
import { sendWithFragmentation } from "./fragmentation.js"
import type { AgentContext }     from "./tools/types.js"
import { env }                   from "./env.js"

// ── Types (mirrored from lib/flow-types.ts) ──────────────────────────────────

type FlowNodeType = "inicio" | "mensagem" | "pergunta_aberta" | "input_validado" | "menu" | "condicao" | "switch_variavel" | "definir_variavel" | "acao" | "nota_interna" | "encerrar"

interface FlowMenuOption  { id: string; label: string }
interface FlowSwitchCase  { id: string; value: string; label?: string }

interface FlowCondition {
  variable:   string
  operator:   "equals" | "contains" | "exists" | "not_exists"
  value:      string
  useAiEval?: boolean
}

interface FlowNodeData {
  label?:      string
  text?:       string
  variable?:   string
  options?:    FlowMenuOption[]
  condition?:  FlowCondition
  tool?:           string
  toolParams?:     Record<string, string>
  resultVariable?: string
  displayFields?:  string[]
  // input_validado
  validationType?: "email" | "telefone" | "numero" | "data"
  errorMessage?:   string
  maxAttempts?:    number
  // definir_variavel
  setValue?: string
  // switch_variavel
  cases?: FlowSwitchCase[]
  // nota_interna
  tag?:      string
  tagValue?: string
  // encerrar
  deactivateContact?: boolean
  // mensagem / pergunta_aberta / menu / input_validado / encerrar
  useRawText?: boolean
  // acao
  onError?: boolean
}

interface FlowNode {
  id:       string
  type:     FlowNodeType
  position: { x: number; y: number }
  data:     FlowNodeData
}

interface FlowEdge {
  id:            string
  source:        string
  target:        string
  sourceHandle?: string
  label?:        string
}

interface FlowGraph {
  version:     number
  startNodeId: string
  nodes:       FlowNode[]
  edges:       FlowEdge[]
}

// ── Per-contact flow state ────────────────────────────────────────────────────

interface FlowState {
  agentFlowId:         string
  flowVersion:         number
  currentNodeId:       string
  waitingFor:          "pergunta_aberta" | "menu" | "input_validado" | null
  variables:           Record<string, string>
  stepCount:           number
  validationAttempts?: number
  updatedAt:           number
}

const FLOW_STATE_TTL = 60 * 60 * 24 * 7  // 7 days
const MAX_CHAIN_STEPS = 20

function stateKey(agentId: string, jid: string): string {
  return `flow_state:${agentId}:${jid}`
}

async function loadState(redis: Redis, agentId: string, jid: string): Promise<FlowState | null> {
  try {
    const raw = await redis.get(stateKey(agentId, jid))
    return raw ? (JSON.parse(raw) as FlowState) : null
  } catch { return null }
}

async function saveState(redis: Redis, agentId: string, jid: string, s: FlowState): Promise<void> {
  try {
    await redis.set(stateKey(agentId, jid), JSON.stringify(s), "EX", FLOW_STATE_TTL)
  } catch (e) { console.warn("[flow-executor] save state failed:", e) }
}

async function clearState(redis: Redis, agentId: string, jid: string): Promise<void> {
  try { await redis.del(stateKey(agentId, jid)) }
  catch (e) { console.warn("[flow-executor] clear state failed:", e) }
}

// ── Graph helpers ─────────────────────────────────────────────────────────────

function node(graph: FlowGraph, id: string): FlowNode | undefined {
  return graph.nodes.find((n) => n.id === id)
}

function nextNode(graph: FlowGraph, sourceId: string, handle?: string): string | null {
  const edges = graph.edges.filter((e) => e.source === sourceId)
  if (!edges.length) return null
  if (handle) {
    const specific = edges.find((e) => e.sourceHandle === handle)
    if (specific) return specific.target
  }
  const def = edges.find((e) => e.sourceHandle === "default" || !e.sourceHandle)
  return def?.target ?? edges[0]?.target ?? null
}

// ── Text helpers ──────────────────────────────────────────────────────────────

function interpolate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`)
}

// Formata resultado de tool em texto legível para WhatsApp
// displayFields: undefined = todos os campos; array vazio = só nome; lista = campos incluídos
function formatToolResult(result: any, displayFields?: string[]): string {
  if (!result) return ""
  if (!result.sucesso) return result.erro ?? "Erro ao executar ação."
  const dados = result.dados
  if (!dados) return ""

  // Helpers para controle de campos
  const show = (field: string) => !displayFields || displayFields.length === 0 || displayFields.includes(field)

  // Lista de produtos (consultarCatalogo / buscarProdutoPorDescricao)
  if (Array.isArray(dados.produtos)) {
    if (dados.produtos.length === 0) return dados.mensagem ?? "Nenhum produto encontrado."
    return dados.produtos.map((p: any) => {
      const lines: string[] = [`*${p.name}*`]
      if (show("description") && p.description) lines.push(p.description)
      if (show("price")       && p.price  != null) lines.push(`Preço: R$ ${Number(p.price).toFixed(2)}`)
      if (show("stock")       && p.stock  != null) lines.push(`Estoque: ${p.stock} unidades`)
      if (show("category")    && p.category)       lines.push(`Categoria: ${p.category}`)
      return lines.join("\n")
    }).join("\n\n")
  }

  // Agendamentos (consultarHorariosDisponiveis)
  if (Array.isArray(dados.horarios)) {
    if (dados.horarios.length === 0) return "Nenhum horário disponível."
    return dados.horarios.map((h: string) => `• ${h}`).join("\n")
  }

  // Dados do cliente
  if (dados.dados && typeof dados.dados === "object") {
    return Object.entries(dados.dados)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n")
  }

  // Fallback
  if (typeof dados === "string") return dados
  return JSON.stringify(dados)
}

function formatMenu(text: string, options: FlowMenuOption[], vars: Record<string, string>): string {
  const header = interpolate(text, vars)
  const list   = options.map((o, i) => `${i + 1}. ${o.label}`).join("\n")
  return `${header}\n\n${list}`
}

// ── Menu fuzzy matching ───────────────────────────────────────────────────────

function matchOption(input: string, options: FlowMenuOption[]): FlowMenuOption | null {
  const t = input.trim().toLowerCase()

  const n = parseInt(t, 10)
  if (!isNaN(n) && n >= 1 && n <= options.length) return options[n - 1]

  const exact = options.find((o) => o.label.toLowerCase() === t)
  if (exact) return exact

  const sub = options.find((o) => t.includes(o.label.toLowerCase()) || o.label.toLowerCase().includes(t))
  if (sub) return sub

  const tWords = t.split(/\s+/).filter((w) => w.length > 2)
  const overlap = options.find((o) => {
    const oWords = o.label.toLowerCase().split(/\s+/)
    const matches = tWords.filter((w) => oWords.some((ow) => ow.startsWith(w) || w.startsWith(ow)))
    return matches.length >= Math.max(1, Math.ceil(tWords.length * 0.5))
  })
  if (overlap) return overlap

  const levMatch = options.find((o) => {
    const oLabel = o.label.toLowerCase()
    return levenshtein(t, oLabel) <= Math.max(2, Math.floor(oLabel.length * 0.2))
  })
  return levMatch ?? null
}

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  )
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = a[i-1] === b[j-1] ? dp[i-1][j-1] : 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1])
  return dp[m][n]
}

// ── Condition evaluation ─────────────────────────────────────────────────────

function evalCondition(cond: FlowCondition, vars: Record<string, string>): boolean {
  const val = (vars[cond.variable] ?? "").trim()
  switch (cond.operator) {
    case "equals":     return val.toLowerCase() === (cond.value ?? "").toLowerCase()
    case "contains":   return val.toLowerCase().includes((cond.value ?? "").toLowerCase())
    case "exists":     return val.length > 0
    case "not_exists": return val.length === 0
    default:           return false
  }
}

/**
 * Uses LLM to semantically evaluate a condition.
 * Handles natural language like "pode ser", "claro", "com certeza" matching "sim".
 * Falls back to evalCondition() if LLM fails or no key.
 */
async function aiEvalCondition(cond: FlowCondition, vars: Record<string, string>, ctx: LLMCtx): Promise<boolean> {
  if (!ctx.apiKey) return evalCondition(cond, vars)
  const val = (vars[cond.variable] ?? "").trim()
  if (!val) return evalCondition(cond, vars)

  let prompt: string
  switch (cond.operator) {
    case "exists":
    case "not_exists":
      return evalCondition(cond, vars)
    case "equals":
      prompt = `A resposta do usuário foi: "${val}"\nO significado esperado é: "${cond.value}"\n\nA resposta do usuário expressa o mesmo significado que o esperado? Considere variações como "pode ser", "claro", "com certeza", "tá bom", "ok", "sim", "não" e equivalentes.\n\nResponda SOMENTE com "sim" ou "não".`
      break
    case "contains":
      prompt = `A resposta do usuário foi: "${val}"\nVerifique se essa resposta contém ou expressa o conceito de: "${cond.value}"\n\nResponda SOMENTE com "sim" ou "não".`
      break
    default:
      return evalCondition(cond, vars)
  }

  const result = await callLLM(
    "Você é um avaliador objetivo. Analise apenas o significado semântico das mensagens.",
    prompt,
    { ...ctx, temperature: 0 }
  )
  const answer = result.trim().toLowerCase()
  if (answer === "sim") return true
  if (answer === "não" || answer === "nao") return false
  // LLM returned unexpected output — fall back to exact match
  return evalCondition(cond, vars)
}

// ── Input validation ──────────────────────────────────────────────────────────

function validateInput(value: string, type: "email" | "telefone" | "numero" | "data"): boolean {
  const v = value.trim()
  switch (type) {
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)
    case "telefone":
      return v.replace(/\D/g, "").length >= 7
    case "numero":
      return /^-?\d+([.,]\d+)?$/.test(v)
    case "data":
      return /^\d{1,2}[\/\-\.]\d{1,2}([\/\-\.]\d{2,4})?$/.test(v) || !isNaN(Date.parse(v))
  }
}

function defaultErrorMessage(type?: string): string {
  switch (type) {
    case "email":    return "Por favor, informe um e-mail válido. Ex: nome@dominio.com"
    case "telefone": return "Por favor, informe um telefone válido. Ex: (11) 98765-4321"
    case "numero":   return "Por favor, informe apenas números. Ex: 42"
    case "data":     return "Por favor, informe uma data válida. Ex: 15/03/2025"
    default:         return "Formato inválido. Por favor, tente novamente."
  }
}

/**
 * Detects whether the user is expressing intent to use their current WhatsApp number
 * instead of typing it. Uses fast regex first, then LLM fallback.
 * Examples: "pode usar esse mesmo", "é esse aqui", "use o desse WhatsApp".
 */
async function detectUsarTelefoneContato(userMessage: string, ctx: LLMCtx): Promise<boolean> {
  // Fast path: common Portuguese phrases indicating "use this number"
  const lower = userMessage.toLowerCase()
  const quickMatch = /(use\s+esse|usa\s+esse|pode\s+usar\s+esse|e\s+esse\s+mesmo|é\s+esse\s+mesmo|esse\s+aqui|desse\s+whatsapp|desse\s+zap|o\s+mesmo\s+numero|o\s+mesmo\s+número|ja\s+tem\s+meu|já\s+tem\s+meu|esse\s+que\s+estou|esse\s+que\s+to|esse\s+mesmo|o\s+desse|use\s+o\s+que\s+estou|use\s+o\s+que\s+to|proprio\s+numero|próprio\s+número|numero\s+daqui|número\s+daqui)/i.test(lower)
  if (quickMatch) return true

  if (!ctx.apiKey) return false

  const result = await callLLM(
    "Você é um classificador objetivo. Responda apenas com 'sim' ou 'não'.",
    `O usuário foi solicitado a informar seu número de telefone e respondeu: "${userMessage}"\n\nO usuário está dizendo que quer usar o próprio número do WhatsApp com que está conversando agora, sem precisar digitá-lo?\n\nResponda SOMENTE com "sim" ou "não".`,
    { ...ctx, temperature: 0 }
  )

  return result.trim().toLowerCase() === "sim"
}

// ── LLM conversational layer ──────────────────────────────────────────────────

interface LLMCtx {
  apiKey:      string
  model:       string
  temperature: number
  systemBase:  string
}

function buildFlowSystemPrompt(base: string): string {
  const baseClean = base?.trim() || "Você é um assistente de atendimento."
  return `${baseClean}

---
Você guia o usuário por um atendimento estruturado. Seja natural e conversacional como um atendente humano. Regras obrigatórias:
- Nunca mencione "fluxo", "roteiro" ou "script"
- Mantenha informações exatas: links, valores, telefones, nomes, horários
- Se o usuário enviar conversa casual ou pergunta fora do tema, responda brevemente e com simpatia, depois volte ao objetivo atual
- Nunca seja mecânico ou robótico — fale como uma pessoa real`
}

async function callLLM(system: string, userPrompt: string, ctx: LLMCtx): Promise<string> {
  if (!ctx.apiKey) return ""
  try {
    const openai = createOpenAI({ apiKey: ctx.apiKey })
    const result = await generateText({
      model:           openai.chat(ctx.model),
      temperature:     ctx.temperature,
      maxOutputTokens: 400,
      system,
      messages: [{ role: "user", content: userPrompt }],
    })
    return result.text?.trim() ?? ""
  } catch (e) {
    console.warn("[flow-executor] callLLM error (non-fatal):", e)
    return ""
  }
}

// -- LLM param normalization for tool calls in flow mode ----------------------

// Tools that need LLM to normalize params before execution
const TOOLS_NEEDING_NORMALIZATION: Record<string, string> = {
  consultarHorariosDisponiveis: "Converta o parametro 'data' para formato YYYY-MM-DD. Se o usuario escreveu por extenso (ex: 'amanha', 'segunda', '15/06'), converta para a data ISO correta.",
  agendarCompromisso:           "Converta o parametro 'data' ou 'data_hora' para formato ISO 8601 com timezone -03:00 (ex: 2026-08-05T14:00:00-03:00). Se o usuario escreveu por extenso (ex: 'amanha as 14h'), converta. Mantenha os outros parametros iguais.",
  gerarLinkPagamento:           "Converta o parametro 'valor' para numero decimal (ex: 'cinquenta reais' → '50.00', 'R$ 29,90' → '29.90'). Mantenha os outros parametros iguais.",
  consultarCatalogo:            "Se houver texto em linguagem natural nos parametros, extraia filtros estruturados: 'busca' (palavras-chave do produto), 'categoria' (se mencionada), 'max_preco' (se mencionado limite de preco, como numero). Mantenha parametros ja estruturados iguais.",
}

async function normalizeToolParams(
  toolName: string,
  params: Record<string, string>,
  ctx: LLMCtx
): Promise<Record<string, string>> {
  const instruction = TOOLS_NEEDING_NORMALIZATION[toolName]
  if (!instruction || !ctx.apiKey) return params

  // Skip if params look already normalized (YYYY-MM-DD date, numeric values, etc.)
  const values = Object.values(params).join(" ")
  if (!values.trim()) return params

  const now = new Date()
  const brNow = new Date(now.getTime() - 3 * 60 * 60 * 1000)
  const today = brNow.toISOString().slice(0, 10)
  const dayOfWeek = ["domingo", "segunda-feira", "terca-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sabado"][brNow.getUTCDay()]

  const prompt = `Hoje e ${today} (${dayOfWeek}). Horario atual: ${brNow.toISOString().slice(11, 16)} (Brasilia).

Tool: ${toolName}
Parametros recebidos: ${JSON.stringify(params)}

${instruction}

Responda APENAS com o JSON dos parametros corrigidos. Sem explicacao, sem markdown, sem crases. Apenas o JSON puro.`

  try {
    const result = await callLLM(
      "Voce e um conversor de parametros. Converta valores em linguagem natural para formatos estruturados. Responda SOMENTE com JSON valido.",
      prompt,
      { ...ctx, temperature: 0 }
    )

    const cleaned = result.replace(/```json?\s*/g, "").replace(/```/g, "").trim()
    const parsed = JSON.parse(cleaned)
    if (typeof parsed === "object" && parsed !== null) {
      // Merge: keep original keys, override with normalized values
      const normalized = { ...params }
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" || typeof v === "number") {
          normalized[k] = String(v)
        }
      }
      console.log(`[flow-executor] params normalized for ${toolName}:`, JSON.stringify(params), "→", JSON.stringify(normalized))
      return normalized
    }
  } catch (e) {
    console.warn(`[flow-executor] param normalization failed for ${toolName} (using raw):`, e instanceof Error ? e.message : e)
  }

  return params
}

/**
 * Returns the text with a natural, human conversational tone.
 * Falls back to original text if LLM fails or no key.
 */
async function naturalizeText(rawText: string, instruction: string, ctx: LLMCtx): Promise<string> {
  if (!rawText.trim() || !ctx.apiKey) return rawText
  const result = await callLLM(
    buildFlowSystemPrompt(ctx.systemBase),
    `${instruction}:\n\n${rawText}`,
    ctx
  )
  return result || rawText
}

/**
 * Validates whether the user's message is a real answer to the pergunta_aberta.
 * If off-topic: generates a natural reply + re-asks.
 */
async function validatePerguntaResponse(
  question: string,
  userMessage: string,
  ctx: LLMCtx
): Promise<{ isAnswer: boolean; value: string; naturalReply: string }> {
  const sys = buildFlowSystemPrompt(ctx.systemBase)

  const classify = await callLLM(
    sys,
    `A pergunta era: "${question}"\nO usuário respondeu: "${userMessage}"\n\nAnalise: a mensagem é uma resposta à pergunta (mesmo que vaga, curta, negativa ou parcial) — ou é completamente off-topic (saudação pura, pergunta não relacionada)?\n\nResponda SOMENTE com:\n- "sim:<valor a capturar>" se for qualquer tipo de resposta\n- "não" se for totalmente off-topic`,
    ctx
  )

  if (classify.startsWith("sim:")) {
    const value = classify.slice(4).trim()
    return { isAnswer: true, value: value || userMessage, naturalReply: "" }
  }

  // Off-topic: generate natural reply + re-ask
  const reply = await callLLM(
    sys,
    `O usuário enviou: "${userMessage}"\n\nResponda naturalmente a essa mensagem e depois, com gentileza e simpatia, volte a fazer esta pergunta: "${question}"\n\nResponda APENAS com a mensagem — sem introduções, prefácios nem aspas`,
    ctx
  )
  return { isAnswer: false, value: "", naturalReply: reply }
}

/**
 * Tries to match a menu option via LLM when fuzzy matching fails.
 * If still no match: generates natural reply + re-shows menu.
 */
async function llmMatchMenuOption(
  menuText: string,
  options: FlowMenuOption[],
  userMessage: string,
  vars: Record<string, string>,
  ctx: LLMCtx
): Promise<{ matched: FlowMenuOption | null; naturalReply: string }> {
  const sys     = buildFlowSystemPrompt(ctx.systemBase)
  const optList = options.map((o, i) => `${i + 1}. ${o.label} [id:${o.id}]`).join("\n")

  const classify = await callLLM(
    sys,
    `O usuário está escolhendo uma opção de menu com a mensagem: "${userMessage}"\n\nOpções disponíveis:\n${optList}\n\nQual opção o usuário quis escolher? Responda SOMENTE com o id exato da opção (ex: "opt_abc123") ou a palavra "nenhuma" se não for possível identificar.`,
    ctx
  )

  if (classify && classify !== "nenhuma") {
    const matched = options.find((o) => o.id === classify.trim())
    if (matched) return { matched, naturalReply: "" }
  }

  // Still no match: natural reply + re-show menu
  const formattedMenu = formatMenu(menuText, options, vars)
  const reply = await callLLM(
    sys,
    `O usuário enviou: "${userMessage}" mas não escolheu uma opção clara do menu.\n\nResponda naturalmente a essa mensagem e, com simpatia, reapresente este menu:\n\n${formattedMenu}\n\nResponda APENAS com a mensagem — sem introduções, prefácios nem aspas`,
    ctx
  )
  return {
    matched:      null,
    naturalReply: reply || `Por favor, escolha uma das opções:\n\n${formattedMenu}`,
  }
}

// ── Main export ───────────────────────────────────────────────────────────────

export interface ExecuteFlowOpts {
  agentId:           string
  instanceName:      string
  instanceToken?:    string
  remoteJid:         string
  userMessage:       string
  redis:             Redis
  db:                pg.Pool
  agentContext:      AgentContext
  tools:             Record<string, any>
  // LLM config for conversational voice
  openaiApiKey:      string
  agentModel:        string
  agentTemperature:  number
  agentSystemPrompt: string
}

/**
 * Try to handle the incoming message using the hybrid flow executor.
 *
 * Returns `string[]` → flow handled it, array contains all messages sent to user.
 * Returns `null`     → flow not applicable (no FlowGraph / legacy format), use LLM.
 */
export async function executeFlow(opts: ExecuteFlowOpts): Promise<string[] | null> {
  const { agentId, instanceName, instanceToken, remoteJid, userMessage, redis, db, agentContext } = opts
  const TAG = `[flow][${remoteJid.split("@")[0]}]`

  // ── Load active flow graph ─────────────────────────────────────────────────

  // Load flow via agents.flow_id → flows table
  const agentResult = await db.query(
    "SELECT flow_id FROM agents WHERE id = $1",
    [agentId]
  )
  const agentRow = agentResult.rows[0] ?? null

  if (!agentRow?.flow_id) {
    console.log(`${TAG} no flow_id set on agent`)
    return null
  }

  const flowResult = await db.query(
    "SELECT id, flow_data FROM flows WHERE id = $1",
    [agentRow.flow_id]
  )
  const flowRow = flowResult.rows[0] ?? null

  if (!flowRow?.flow_data) {
    console.log(`${TAG} no active flow`)
    return null
  }

  const raw = flowRow.flow_data as Record<string, unknown>

  if (!raw.nodes || !raw.edges || !raw.startNodeId) {
    console.log(`${TAG} legacy flow format → LLM path`)
    return null
  }

  const graph  = raw as unknown as FlowGraph
  const flowId = flowRow.id as string

  // ── LLM context ───────────────────────────────────────────────────────────

  const llmCtx: LLMCtx = {
    apiKey:      opts.openaiApiKey,
    model:       opts.agentModel,
    temperature: opts.agentTemperature,
    systemBase:  opts.agentSystemPrompt,
  }

  // ── Send helpers ──────────────────────────────────────────────────────────

  const sentMessages: string[] = []

  async function sendRaw(text: string): Promise<void> {
    await sendWithFragmentation(instanceName, remoteJid, text, instanceToken)
    sentMessages.push(text)
  }

  // ── Load or init state ────────────────────────────────────────────────────

  let state = await loadState(redis, agentId, remoteJid)

  if (state && (state.agentFlowId !== flowId || state.flowVersion !== graph.version)) {
    console.log(`${TAG} state stale (version changed), restarting flow`)
    await clearState(redis, agentId, remoteJid)
    state = null
  }

  if (!state) {
    state = {
      agentFlowId:   flowId,
      flowVersion:   graph.version,
      currentNodeId: graph.startNodeId,
      waitingFor:    null,
      variables:     {},
      stepCount:     0,
      updatedAt:     Date.now(),
    }
    console.log(`${TAG} new flow state, starting at "${graph.startNodeId}"`)
  }

  // ── Process response to previous waiting node ─────────────────────────────

  if (state.waitingFor === "pergunta_aberta") {
    const n = node(graph, state.currentNodeId)
    if (n?.type === "pergunta_aberta") {
      if (n.data.variable && n.data.text) {
        // LLM validates: is user actually answering?
        const questionText = interpolate(n.data.text, state.variables)
        const result = await validatePerguntaResponse(questionText, userMessage, llmCtx)

        if (!result.isAnswer) {
          console.log(`${TAG} pergunta_aberta: off-topic response, re-asking`)
          if (result.naturalReply) await sendRaw(result.naturalReply)
          state.updatedAt = Date.now()
          await saveState(redis, agentId, remoteJid, state)
          return sentMessages
        }

        // If question is about phone and user says "use this number" → substitute JID phone
        let capturedValue = result.value
        const questionLower = questionText.toLowerCase()
        const isPhoneQuestion = /telefone|celular|whatsapp|número|numero|fone|contato/.test(questionLower)
        if (isPhoneQuestion && await detectUsarTelefoneContato(result.value, llmCtx)) {
          capturedValue = agentContext.telefone
          console.log(`${TAG} pergunta_aberta: "usar contato" detected → capturing phone from JID: ${capturedValue}`)
        }

        state.variables[n.data.variable] = capturedValue
        console.log(`${TAG} captured "${n.data.variable}" = "${capturedValue.slice(0, 60)}"`)

      } else if (n.data.variable) {
        // No question text to validate against — capture raw
        state.variables[n.data.variable] = userMessage.trim()
        console.log(`${TAG} captured "${n.data.variable}" = "${userMessage.trim().slice(0, 60)}"`)
      }
    }
    const nxt = nextNode(graph, state.currentNodeId)
    if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
    state.currentNodeId = nxt
    state.waitingFor    = null

  } else if (state.waitingFor === "input_validado") {
    const n = node(graph, state.currentNodeId)
    if (n?.type === "input_validado") {
      const vType = n.data.validationType

      // If asking for phone and user says "use this number" → capture JID phone directly
      let captureValue = userMessage.trim()
      if (vType === "telefone" && await detectUsarTelefoneContato(userMessage, llmCtx)) {
        captureValue = agentContext.telefone
        console.log(`${TAG} input_validado: "usar contato" detected → capturing phone from JID: ${captureValue}`)
      }

      const isValid = !vType || validateInput(captureValue, vType)

      if (isValid) {
        if (n.data.variable) {
          state.variables[n.data.variable] = captureValue
          console.log(`${TAG} input_validado captured "${n.data.variable}" = "${captureValue.slice(0, 60)}"`)
        }
        const nxt = nextNode(graph, state.currentNodeId, "valido") ?? nextNode(graph, state.currentNodeId)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId       = nxt
        state.waitingFor          = null
        state.validationAttempts  = 0
      } else {
        const attempts    = (state.validationAttempts ?? 0) + 1
        const maxAttempts = n.data.maxAttempts ?? 3
        state.validationAttempts  = attempts

        if (attempts >= maxAttempts) {
          console.log(`${TAG} input_validado max attempts reached → max_attempts handle`)
          const nxt = nextNode(graph, state.currentNodeId, "max_attempts") ?? nextNode(graph, state.currentNodeId)
          if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
          state.currentNodeId       = nxt
          state.waitingFor          = null
          state.validationAttempts  = 0
        } else {
          console.log(`${TAG} input_validado invalid (attempt ${attempts}/${maxAttempts}), re-asking`)
          const errMsg  = n.data.errorMessage || defaultErrorMessage(vType)
          const question = n.data.text ? interpolate(n.data.text, state.variables) : ""
          const reply   = await callLLM(
            buildFlowSystemPrompt(llmCtx.systemBase),
            `O usuário enviou "${userMessage}" como resposta, mas o formato está incorreto. Informe o erro: "${errMsg}"${question ? ` e refaça a pergunta: "${question}"` : ""}. Responda APENAS com a mensagem — sem introduções, prefácios nem aspas`,
            llmCtx
          )
          await sendRaw(reply || `${errMsg}${question ? `\n\n${question}` : ""}`)
          state.updatedAt = Date.now()
          await saveState(redis, agentId, remoteJid, state)
          return sentMessages
        }
      }
    }

  } else if (state.waitingFor === "menu") {
    const n = node(graph, state.currentNodeId)
    if (n?.type === "menu" && n.data.options?.length) {
      // 1. Fast fuzzy match
      let matched = matchOption(userMessage, n.data.options)

      if (!matched) {
        // 2. LLM match attempt
        const result = await llmMatchMenuOption(
          n.data.text ?? "",
          n.data.options,
          userMessage,
          state.variables,
          llmCtx
        )

        if (!result.matched) {
          console.log(`${TAG} menu: no match found, re-presenting options`)
          if (result.naturalReply) await sendRaw(result.naturalReply)
          state.updatedAt = Date.now()
          await saveState(redis, agentId, remoteJid, state)
          return sentMessages
        }

        matched = result.matched
      }

      console.log(`${TAG} menu matched option "${matched.label}" (${matched.id})`)
      const nxt = nextNode(graph, state.currentNodeId, matched.id)
      if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
      state.currentNodeId = nxt
      state.waitingFor    = null
    }
  }
  // else: waitingFor === null → first message or freshly advanced state

  // ── Execute chain of nodes until we need user input ───────────────────────

  let chainSteps = 0
  while (state.waitingFor === null) {
    if (++chainSteps > MAX_CHAIN_STEPS) {
      console.warn(`${TAG} chain exceeded ${MAX_CHAIN_STEPS} steps — aborting`)
      await clearState(redis, agentId, remoteJid)
      return sentMessages
    }

    const n = node(graph, state.currentNodeId)
    if (!n) {
      console.warn(`${TAG} node "${state.currentNodeId}" not found`)
      await clearState(redis, agentId, remoteJid)
      return sentMessages
    }

    state.stepCount++
    console.log(`${TAG} step ${state.stepCount}: node "${n.id}" (${n.type})`)

    switch (n.type) {

      case "inicio": {
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId = nxt
        break
      }

      case "mensagem": {
        if (n.data.text) {
          const interpolated = interpolate(n.data.text, state.variables)
          const toSend = n.data.useRawText
            ? interpolated
            : await naturalizeText(
                interpolated,
                "Reescreva esta mensagem com tom natural e conversacional, como um atendente humano escreveria. Mantenha TODAS as informações exatas (links, valores, telefones, nomes). Responda APENAS com a mensagem — sem introduções, prefácios nem aspas",
                llmCtx
              )
          await sendRaw(toSend)
        }
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId = nxt
        break
      }

      case "pergunta_aberta": {
        if (n.data.text) {
          const interpolated = interpolate(n.data.text, state.variables)
          const toSend = n.data.useRawText
            ? interpolated
            : await naturalizeText(
                interpolated,
                "Reescreva esta pergunta de forma natural e amigável, como um atendente humano faria. Responda APENAS com a pergunta — sem introduções, prefácios nem aspas",
                llmCtx
              )
          await sendRaw(toSend)
        }
        state.waitingFor = "pergunta_aberta"
        break
      }

      case "menu": {
        if (n.data.text && n.data.options?.length) {
          const menuFormatted = formatMenu(n.data.text, n.data.options, state.variables)
          const toSend = n.data.useRawText
            ? menuFormatted
            : await naturalizeText(
                menuFormatted,
                "Reescreva o texto de abertura deste menu com tom natural e amigável. A lista numerada de opções deve ser mantida EXATAMENTE como está (mesmos números e textos). Responda APENAS com o menu completo — sem introduções nem aspas",
                llmCtx
              )
          await sendRaw(toSend)
        }
        state.waitingFor = "menu"
        break
      }

      case "input_validado": {
        if (n.data.text) {
          const interpolated = interpolate(n.data.text, state.variables)
          const toSend = n.data.useRawText
            ? interpolated
            : await naturalizeText(
                interpolated,
                "Reescreva esta pergunta de forma natural e amigável, como um atendente humano faria. Responda APENAS com a pergunta — sem introduções, prefácios nem aspas",
                llmCtx
              )
          await sendRaw(toSend)
        }
        state.waitingFor         = "input_validado"
        state.validationAttempts = 0
        break
      }

      case "definir_variavel": {
        if (n.data.variable && n.data.setValue !== undefined) {
          const val = interpolate(n.data.setValue, state.variables)
          state.variables[n.data.variable] = val
          console.log(`${TAG} definir_variavel "${n.data.variable}" = "${val}"`)
        }
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId = nxt
        break
      }

      case "switch_variavel": {
        let handle = "default"
        if (n.data.variable && n.data.cases?.length) {
          const val   = (state.variables[n.data.variable] ?? "").trim().toLowerCase()
          const match = n.data.cases.find((c) =>
            c.value.trim().toLowerCase() === val ||
            val.includes(c.value.trim().toLowerCase())
          )
          if (match) {
            handle = match.id
            console.log(`${TAG} switch "${n.data.variable}" matched case "${match.value}"`)
          } else {
            console.log(`${TAG} switch "${n.data.variable}" = "${val}" → default`)
          }
        }
        const nxt = nextNode(graph, n.id, handle) ?? nextNode(graph, n.id, "default") ?? nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId = nxt
        break
      }

      case "nota_interna": {
        if (n.data.tag) {
          const tagVal = n.data.tagValue ? interpolate(n.data.tagValue, state.variables) : "true"
          state.variables[n.data.tag] = tagVal
          try {
            await db.query(
              `INSERT INTO customer_data (agent_id, remote_jid, chave, valor)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (agent_id, remote_jid, chave)
               DO UPDATE SET valor = $4`,
              [agentId, remoteJid, n.data.tag, tagVal]
            )
            console.log(`${TAG} nota_interna saved "${n.data.tag}" = "${tagVal}"`)
          } catch (e) {
            console.warn(`${TAG} nota_interna save failed (non-fatal):`, e)
          }
        }
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId = nxt
        break
      }

      case "condicao": {
        let result = false
        if (n.data.condition) {
          result = n.data.condition.useAiEval
            ? await aiEvalCondition(n.data.condition, state.variables, llmCtx)
            : evalCondition(n.data.condition, state.variables)
          console.log(`${TAG} condition {${n.data.condition.variable}} ${n.data.condition.operator} "${n.data.condition.value}" [ai:${!!n.data.condition.useAiEval}] → ${result}`)
        }
        const handle = result ? "true" : "false"
        const nxt    = nextNode(graph, n.id, handle) ?? nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId = nxt
        break
      }

      case "acao": {
        let acaoIsError = false
        if (n.data.tool && opts.tools[n.data.tool]) {
          try {
            const rawParams: Record<string, string> = n.data.toolParams ?? {}
            const interpolated: Record<string, string> = {}
            for (const [k, v] of Object.entries(rawParams)) {
              interpolated[k] = interpolate(v, state.variables)
            }
            const params = await normalizeToolParams(n.data.tool, interpolated, llmCtx)
            const result = await opts.tools[n.data.tool].execute(params)
            acaoIsError = result?.sucesso === false
            if (acaoIsError) {
              console.warn(`${TAG} acao "${n.data.tool}" returned error: ${result.erro ?? JSON.stringify(result)}`)
              // Salva mensagem de erro na variável para uso nos nós seguintes
              if (n.data.resultVariable && result?.erro) {
                state.variables[n.data.resultVariable] = result.erro
              }
            } else {
              console.log(`${TAG} acao "${n.data.tool}" executed successfully`)
              if (n.data.resultVariable && result) {
                state.variables[n.data.resultVariable] = formatToolResult(result, n.data.displayFields)
              }
            }
          } catch (e) {
            console.warn(`${TAG} acao "${n.data.tool}" threw exception (non-fatal):`, e)
            acaoIsError = true
          }
        } else if (n.data.tool) {
          console.warn(`${TAG} acao tool "${n.data.tool}" not loaded`)
        }
        // Roteia por handle success/error se onError ativo, caso contrário saída padrão
        const acaoHandle = n.data.onError ? (acaoIsError ? "error" : "success") : undefined
        const nxt = acaoHandle
          ? (nextNode(graph, n.id, acaoHandle) ?? nextNode(graph, n.id))
          : nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.currentNodeId = nxt
        break
      }

      case "encerrar": {
        if (n.data.text) {
          const interpolated = interpolate(n.data.text, state.variables)
          const toSend = n.data.useRawText
            ? interpolated
            : await naturalizeText(
                interpolated,
                "Reescreva esta mensagem de encerramento de forma natural e calorosa, como um atendente humano escreveria. Responda APENAS com a mensagem — sem introduções, prefácios nem aspas",
                llmCtx
              )
          await sendRaw(toSend)
        }

        if (n.data.deactivateContact) {
          try {
            const phone = remoteJid.split("@")[0]
            await db.query(
              `UPDATE whatsapp_contacts SET status = 'ignored', updated_at = now()
               WHERE instance_id = $1 AND phone = $2`,
              [opts.agentContext.instance_id, phone]
            )
            console.log(`${TAG} contact deactivated (ignored)`)
          } catch (e) {
            console.warn(`${TAG} failed to deactivate contact (non-fatal):`, e)
          }
        }

        await clearState(redis, agentId, remoteJid)
        console.log(`${TAG} flow ended at encerrar`)
        return sentMessages
      }

      default: {
        console.warn(`${TAG} unknown node type "${(n as FlowNode).type}" — stopping`)
        await clearState(redis, agentId, remoteJid)
        return sentMessages
      }
    }
  }

  // Save updated state
  state.updatedAt = Date.now()
  await saveState(redis, agentId, remoteJid, state)
  console.log(`${TAG} state saved (waiting: ${state.waitingFor}, node: ${state.currentNodeId})`)

  return sentMessages
}
