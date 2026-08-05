// src/flow-executor.ts — Hybrid flow executor: deterministic structure + LLM conversational voice
// Flow controls WHAT happens. LLM controls HOW it's said and validates user responses.
//
// Refactored for performance:
// - Deterministic date/value parsing before LLM fallback
// - "voltar"/"recomeçar" commands for user control
// - Reduced unnecessary LLM calls
// - Broken into focused functions

import type pg                   from "pg"
import type Redis                from "ioredis"
import { generateText }          from "ai"
import { createOpenAI }          from "@ai-sdk/openai"
import { sendWithFragmentation } from "./fragmentation.js"
import { sendButton } from "./evolution.js"
import type { AgentContext }     from "./tools/types.js"
import { env }                   from "./env.js"
import { log }                   from "./logger.js"

// ── Types ────────────────────────────────────────────────────────────────────

type FlowNodeType = "inicio" | "mensagem" | "pergunta_aberta" | "input_validado" | "menu" | "botao" | "condicao" | "switch_variavel" | "definir_variavel" | "acao" | "nota_interna" | "encerrar"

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
  validationType?: "email" | "telefone" | "numero" | "data"
  errorMessage?:   string
  maxAttempts?:    number
  setValue?: string
  cases?: FlowSwitchCase[]
  tag?:      string
  tagValue?: string
  deactivateContact?: boolean
  useRawText?: boolean
  onError?: boolean
  // botao
  buttonMode?: "reply" | "cta" | "pix"
  buttonTitle?: string
  buttonDescription?: string
  buttonFooter?: string
  buttons?: Array<{
    id: string
    type: "reply" | "url" | "call" | "copy" | "pix"
    displayText: string
    url?: string
    phoneNumber?: string
    copyCode?: string
    key?: string
    keyType?: string
    name?: string
    currency?: string
  }>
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

// ── Flow state ───────────────────────────────────────────────────────────────

interface FlowState {
  agentFlowId:         string
  flowVersion:         number
  currentNodeId:       string
  previousNodeId?:     string
  waitingFor:          "pergunta_aberta" | "menu" | "input_validado" | "botao" | null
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
  } catch { log.warn("flow", "save state failed") }
}

async function clearState(redis: Redis, agentId: string, jid: string): Promise<void> {
  try { await redis.del(stateKey(agentId, jid)) }
  catch { log.warn("flow", "clear state failed") }
}

// ── Graph helpers ────────────────────────────────────────────────────────────

function findNode(graph: FlowGraph, id: string): FlowNode | undefined {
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

// Find the node that leads TO a given node (for "voltar")
function prevNode(graph: FlowGraph, targetId: string): string | null {
  const edge = graph.edges.find((e) => e.target === targetId)
  return edge?.source ?? null
}

// ── Text helpers ─────────────────────────────────────────────────────────────

function interpolate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`)
}

// ── User commands (voltar, recomeçar) ────────────────────────────────────────

const RESTART_PATTERNS = /^(recomecar|recomeçar|reiniciar|comecar\s+de\s+novo|começar\s+de\s+novo|resetar|reset|\/start)$/i
const BACK_PATTERNS    = /^(voltar|volta|anterior|v)$/i

function isRestartCommand(msg: string): boolean {
  return RESTART_PATTERNS.test(msg.trim())
}

function isBackCommand(msg: string): boolean {
  return BACK_PATTERNS.test(msg.trim())
}

// ── Deterministic date parser (pt-BR, UTC-3) ────────────────────────────────
// Parse natural language dates WITHOUT LLM — only fallback to LLM for ambiguous cases

const BR_OFFSET_H = -3

function nowBR(): { year: number; month: number; day: number; dow: number; hours: number; minutes: number } {
  const utc = new Date()
  const br  = new Date(utc.getTime() + BR_OFFSET_H * 60 * 60 * 1000)
  return {
    year: br.getUTCFullYear(), month: br.getUTCMonth(), day: br.getUTCDate(),
    dow: br.getUTCDay(), hours: br.getUTCHours(), minutes: br.getUTCMinutes(),
  }
}

function pad(n: number): string { return String(n).padStart(2, "0") }

function nextWeekdayBR(dow: number): { year: number; month: number; day: number } {
  const br   = nowBR()
  const diff = ((dow - br.dow + 7) % 7) || 7
  const base = new Date(Date.UTC(br.year, br.month, br.day + diff))
  return { year: base.getUTCFullYear(), month: base.getUTCMonth(), day: base.getUTCDate() }
}

/**
 * Deterministic date parser. Returns YYYY-MM-DD or full ISO string.
 * Returns null if unparseable — caller should fallback to LLM.
 */
function parseDateBR(text: string): { date: string; time: string | null } | null {
  const t = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim()

  // Extract time component
  let hours: number | null = null
  let minutes = 0
  const timeMatch = t.match(/(?:as?\s+)?(\d{1,2})(?::(\d{2}))?(?:\s*h(?:oras?)?)?(?:\s|$)/i)
  if (timeMatch) {
    const h = parseInt(timeMatch[1], 10)
    if (h >= 0 && h <= 23) {
      hours = h
      minutes = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0
    }
  }

  const br = nowBR()
  let datePart: { year: number; month: number; day: number } | null = null

  if (t.includes("amanha")) {
    const base = new Date(Date.UTC(br.year, br.month, br.day + 1))
    datePart = { year: base.getUTCFullYear(), month: base.getUTCMonth(), day: base.getUTCDate() }
  } else if (t.includes("hoje")) {
    datePart = { year: br.year, month: br.month, day: br.day }
  } else if (/depois\s+de\s+amanha/.test(t)) {
    const base = new Date(Date.UTC(br.year, br.month, br.day + 2))
    datePart = { year: base.getUTCFullYear(), month: base.getUTCMonth(), day: base.getUTCDate() }
  } else if (/segunda/.test(t))  { datePart = nextWeekdayBR(1) }
  else if (/terca/.test(t))      { datePart = nextWeekdayBR(2) }
  else if (/quarta/.test(t))     { datePart = nextWeekdayBR(3) }
  else if (/quinta/.test(t))     { datePart = nextWeekdayBR(4) }
  else if (/sexta/.test(t))      { datePart = nextWeekdayBR(5) }
  else if (/sabado/.test(t))     { datePart = nextWeekdayBR(6) }
  else if (/domingo/.test(t))    { datePart = nextWeekdayBR(0) }
  else {
    // dd/mm or dd/mm/yyyy
    const dmMatch = t.match(/(\d{1,2})[\/\-\.](\d{1,2})(?:[\/\-\.](\d{2,4}))?/)
    if (dmMatch) {
      const day     = parseInt(dmMatch[1], 10)
      const month   = parseInt(dmMatch[2], 10) - 1
      const yearStr = dmMatch[3]
      const year    = yearStr
        ? (yearStr.length === 2 ? 2000 + parseInt(yearStr, 10) : parseInt(yearStr, 10))
        : br.year
      datePart = { year, month, day }
    }
  }

  // ISO date already
  if (/^\d{4}-\d{2}-\d{2}/.test(text.trim())) {
    return { date: text.trim().slice(0, 10), time: hours !== null ? `${pad(hours)}:${pad(minutes)}` : null }
  }

  if (!datePart) {
    // Only time, no date — return null for date part, caller can combine with context
    if (hours !== null) {
      return { date: `${br.year}-${pad(br.month + 1)}-${pad(br.day)}`, time: `${pad(hours)}:${pad(minutes)}` }
    }
    return null
  }

  const dateStr = `${datePart.year}-${pad(datePart.month + 1)}-${pad(datePart.day)}`
  const timeStr = hours !== null ? `${pad(hours)}:${pad(minutes)}` : null
  return { date: dateStr, time: timeStr }
}

/**
 * Convert natural date text to YYYY-MM-DD deterministically.
 * Returns original text if unparseable.
 */
function tryParseDateToISO(text: string): string {
  const result = parseDateBR(text)
  return result?.date ?? text
}

/**
 * Convert natural date+time text to ISO 8601 with -03:00.
 * Returns original text if unparseable.
 */
function tryParseDateTimeToISO(text: string, fallbackDate?: string): string {
  const result = parseDateBR(text)
  if (!result) return text

  const date = result.date
  const time = result.time ?? "09:00"
  return `${date}T${time}:00-03:00`
}

// ── Format tool results ─────────────────────────────────────────────────────

function formatToolResult(result: any, displayFields?: string[]): string {
  if (!result) return ""
  if (!result.sucesso) return result.erro ?? "Erro ao executar ação."
  const dados = result.dados
  if (!dados) return ""

  const show = (field: string) => !displayFields || displayFields.length === 0 || displayFields.includes(field)

  // Produtos (consultarCatalogo / buscarProdutoPorDescricao)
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

  // Horários disponíveis (consultarHorariosDisponiveis)
  if (Array.isArray(dados.horarios_disponiveis)) {
    const lines: string[] = []
    if (dados.data) {
      const d = parseDateBR(dados.data)
      const dateLabel = d ? dados.data : dados.data
      lines.push(`Data: ${dateLabel}`)
    }
    if (dados.horario_atendimento) lines.push(`Horário de atendimento: ${dados.horario_atendimento}`)
    if (dados.horarios_disponiveis.length === 0) {
      lines.push("Nenhum horário disponível nesta data.")
    } else {
      lines.push(`Horários disponíveis (${dados.total_disponiveis}):`)
      lines.push(dados.horarios_disponiveis.map((h: string) => `• ${h}`).join("\n"))
    }
    if (dados.horarios_ocupados?.length > 0) {
      lines.push(`\nHorários ocupados (${dados.total_ocupados}):`)
      lines.push(dados.horarios_ocupados.map((o: any) => `• ${o.inicio} — ${o.cliente}`).join("\n"))
    }
    return lines.join("\n")
  }

  // Agendamento confirmado (agendarCompromisso)
  if (dados.confirmado && dados.data_hora) {
    const dt = new Date(dados.data_hora)
    const formatted = dt.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "long", timeStyle: "short" })
    const lines: string[] = []
    if (dados.cliente) lines.push(`Cliente: ${dados.cliente}`)
    lines.push(`Data/hora: ${formatted}`)
    if (dados.duracao) lines.push(`Duração: ${dados.duracao} minutos`)
    return lines.join("\n")
  }

  // Legacy: dados.horarios (array simples)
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

  if (typeof dados === "string") return dados
  return JSON.stringify(dados)
}

function formatMenu(text: string, options: FlowMenuOption[], vars: Record<string, string>): string {
  const header = interpolate(text, vars)
  const list   = options.map((o, i) => `${i + 1}. ${o.label}`).join("\n")
  return `${header}\n\n${list}`
}

// ── Menu fuzzy matching ─────────────────────────────────────────────────────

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

// ── Condition evaluation ────────────────────────────────────────────────────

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

async function aiEvalCondition(cond: FlowCondition, vars: Record<string, string>, ctx: LLMCtx): Promise<boolean> {
  if (!ctx.apiKey) return evalCondition(cond, vars)
  const val = (vars[cond.variable] ?? "").trim()
  if (!val) return evalCondition(cond, vars)

  // Deterministic for simple operators
  if (cond.operator === "exists" || cond.operator === "not_exists") {
    return evalCondition(cond, vars)
  }

  const prompt = cond.operator === "equals"
    ? `A resposta do usuário foi: "${val}"\nO significado esperado é: "${cond.value}"\n\nA resposta expressa o mesmo significado? Considere variações como "pode ser", "claro", "ok", "sim", "não".\n\nResponda SOMENTE com "sim" ou "não".`
    : `A resposta do usuário foi: "${val}"\nVerifique se contém ou expressa o conceito de: "${cond.value}"\n\nResponda SOMENTE com "sim" ou "não".`

  const result = await callLLM(
    "Você é um avaliador objetivo. Analise apenas o significado semântico.",
    prompt,
    { ...ctx, temperature: 0 }
  )
  const answer = result.trim().toLowerCase()
  if (answer === "sim") return true
  if (answer === "não" || answer === "nao") return false
  return evalCondition(cond, vars)
}

// ── Input validation ────────────────────────────────────────────────────────

function validateInput(value: string, type: "email" | "telefone" | "numero" | "data"): boolean {
  const v = value.trim()
  switch (type) {
    case "email":    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)
    case "telefone": return v.replace(/\D/g, "").length >= 7
    case "numero":   return /^-?\d+([.,]\d+)?$/.test(v)
    case "data":     return /^\d{1,2}[\/\-\.]\d{1,2}([\/\-\.]\d{2,4})?$/.test(v) || !isNaN(Date.parse(v))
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

// ── "Usar telefone do contato" detection (regex-first, LLM fallback) ────────

const USAR_TELEFONE_REGEX = /(use\s+esse|usa\s+esse|pode\s+usar\s+esse|e\s+esse\s+mesmo|é\s+esse\s+mesmo|esse\s+aqui|desse\s+whatsapp|desse\s+zap|o\s+mesmo\s+numero|o\s+mesmo\s+número|ja\s+tem\s+meu|já\s+tem\s+meu|esse\s+que\s+estou|esse\s+que\s+to|esse\s+mesmo|o\s+desse|use\s+o\s+que|proprio\s+numero|próprio\s+número|numero\s+daqui|número\s+daqui)/i

async function detectUsarTelefoneContato(userMessage: string, ctx: LLMCtx): Promise<boolean> {
  if (USAR_TELEFONE_REGEX.test(userMessage.toLowerCase())) return true
  if (!ctx.apiKey) return false

  const result = await callLLM(
    "Responda apenas 'sim' ou 'não'.",
    `O usuário foi solicitado a informar seu telefone e respondeu: "${userMessage}"\nEle quer usar o número do WhatsApp atual sem digitá-lo?\nResponda SOMENTE "sim" ou "não".`,
    { ...ctx, temperature: 0 }
  )
  return result.trim().toLowerCase() === "sim"
}

// ── LLM layer ───────────────────────────────────────────────────────────────

interface LLMCtx {
  apiKey:      string
  model:       string
  temperature: number
  systemBase:  string
}

function buildFlowSystemPrompt(base: string): string {
  return `${base?.trim() || "Você é um assistente de atendimento."}

---
Você guia o usuário por um atendimento estruturado. Seja natural e conversacional como um atendente humano. Regras:
- Nunca mencione "fluxo", "roteiro" ou "script"
- Mantenha informações exatas: links, valores, telefones, nomes, horários
- Se o usuário enviar conversa casual, responda brevemente com simpatia e volte ao objetivo
- Fale como uma pessoa real, nunca robótico`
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
  } catch {
    log.warn("flow", "callLLM error (non-fatal)")
    return ""
  }
}

// ── Naturalize text (LLM call — skipped when useRawText) ─────────────────────

async function naturalizeText(rawText: string, instruction: string, ctx: LLMCtx): Promise<string> {
  if (!rawText.trim() || !ctx.apiKey) return rawText
  const result = await callLLM(
    buildFlowSystemPrompt(ctx.systemBase),
    `${instruction}:\n\n${rawText}`,
    ctx
  )
  return result || rawText
}

// ── Pergunta validation (is the user answering or off-topic?) ────────────────
// Preserves raw user message — normalization happens later at tool level.

async function validatePerguntaResponse(
  question: string,
  userMessage: string,
  ctx: LLMCtx
): Promise<{ isAnswer: boolean; value: string; naturalReply: string }> {
  // Fast path: if message has >2 non-trivial words, it's almost certainly an answer
  const words = userMessage.trim().split(/\s+/).filter((w) => w.length > 1)
  if (words.length >= 3) {
    return { isAnswer: true, value: userMessage.trim(), naturalReply: "" }
  }

  // Fast path: numbers, dates, emails — always valid answers
  if (/^\d/.test(userMessage.trim()) || /[@\/\-]/.test(userMessage.trim())) {
    return { isAnswer: true, value: userMessage.trim(), naturalReply: "" }
  }

  const sys = buildFlowSystemPrompt(ctx.systemBase)
  const classify = await callLLM(
    sys,
    `A pergunta era: "${question}"\nO usuário respondeu: "${userMessage}"\n\nÉ uma resposta à pergunta (mesmo vaga/curta) ou off-topic puro (saudação, pergunta não relacionada)?\n\nResponda SOMENTE "sim" ou "não". NÃO interprete ou reformate a resposta.`,
    ctx
  )

  const answer = classify.trim().toLowerCase().replace(/[^a-z]/g, "")
  if (answer.startsWith("sim")) {
    return { isAnswer: true, value: userMessage.trim(), naturalReply: "" }
  }

  const reply = await callLLM(
    sys,
    `O usuário enviou: "${userMessage}"\n\nResponda naturalmente e volte a fazer esta pergunta: "${question}"\n\nResponda APENAS com a mensagem — sem aspas.`,
    ctx
  )
  return { isAnswer: false, value: "", naturalReply: reply }
}

// ── Menu LLM matching (fallback when fuzzy fails) ───────────────────────────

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
    `O usuário escolhendo opção de menu: "${userMessage}"\n\nOpções:\n${optList}\n\nQual id? Responda SOMENTE com o id (ex: "opt_abc123") ou "nenhuma".`,
    ctx
  )

  if (classify && classify !== "nenhuma") {
    const matched = options.find((o) => o.id === classify.trim())
    if (matched) return { matched, naturalReply: "" }
  }

  const formattedMenu = formatMenu(menuText, options, vars)
  const reply = await callLLM(
    sys,
    `O usuário enviou: "${userMessage}" mas não escolheu uma opção do menu.\n\nResponda naturalmente e reapresente:\n\n${formattedMenu}\n\nResponda APENAS com a mensagem.`,
    ctx
  )
  return {
    matched:      null,
    naturalReply: reply || `Por favor, escolha uma das opções:\n\n${formattedMenu}`,
  }
}

// ── Tool param normalization (deterministic first, LLM fallback) ─────────────

const TOOLS_NEEDING_DATE_PARAM: Record<string, { dateParam: string; format: "date" | "datetime" }> = {
  consultarHorariosDisponiveis: { dateParam: "data",      format: "date" },
  agendarCompromisso:           { dateParam: "data_hora",  format: "datetime" },
}

const TOOLS_NEEDING_LLM_NORMALIZATION: Record<string, string> = {
  gerarLinkPagamento: "Converta 'valor' para numero decimal (ex: 'cinquenta reais' → '50.00', 'R$ 29,90' → '29.90'). Mantenha os outros iguais.",
  consultarCatalogo:  "Extraia filtros: 'busca' (palavras-chave), 'categoria' (se mencionada), 'max_preco' (se mencionado). Mantenha ja estruturados.",
}

function normalizeDateParams(
  toolName: string,
  params: Record<string, string>,
  flowVars: Record<string, string>
): Record<string, string> | null {
  const config = TOOLS_NEEDING_DATE_PARAM[toolName]
  if (!config) return null

  const normalized = { ...params }

  if (toolName === "consultarHorariosDisponiveis") {
    // Try to parse the 'data' param deterministically
    const dateText = params.data || ""
    if (!dateText) return null
    const parsed = parseDateBR(dateText)
    if (parsed) {
      normalized.data = parsed.date
      log.debug("flow", `date param parsed deterministically: "${dateText}" → ${parsed.date}`)
      return normalized
    }
  }

  if (toolName === "agendarCompromisso") {
    // Combine date context from flow variables + time from params
    const dataHora = params.data_hora || params.data || ""
    const dataPreferida = flowVars.data_preferida || flowVars.data_consulta || flowVars.data || ""

    // If we have a date from flow context, try to combine
    let dateStr: string | null = null
    let timeStr: string | null = null

    // Parse the explicit param first
    const paramParsed = parseDateBR(dataHora)
    if (paramParsed) {
      dateStr = paramParsed.date
      timeStr = paramParsed.time
    }

    // If param only had time (or was just a number), get date from flow vars
    if ((!dateStr || dateStr === `${nowBR().year}-${pad(nowBR().month + 1)}-${pad(nowBR().day)}`) && dataPreferida) {
      const ctxParsed = parseDateBR(dataPreferida)
      if (ctxParsed) {
        dateStr = ctxParsed.date
        // If context had time and param didn't, use context time
        if (!timeStr && ctxParsed.time) timeStr = ctxParsed.time
      }
    }

    // If we still just have a bare number like "14", treat as hour
    if (!paramParsed && /^\d{1,2}$/.test(dataHora.trim())) {
      const h = parseInt(dataHora.trim(), 10)
      if (h >= 0 && h <= 23) {
        timeStr = `${pad(h)}:00`
      }
    }

    if (dateStr && timeStr) {
      normalized.data_hora = `${dateStr}T${timeStr}:00-03:00`
      // Remove duplicate 'data' param if we're using data_hora
      if (normalized.data && normalized.data !== normalized.data_hora) {
        delete normalized.data
      }
      log.debug("flow", `datetime param built: "${dataHora}" + context → ${normalized.data_hora}`)
      return normalized
    }
  }

  return null // Couldn't parse deterministically — fallback to LLM
}

async function normalizeToolParams(
  toolName: string,
  params: Record<string, string>,
  ctx: LLMCtx,
  flowVariables?: Record<string, string>
): Promise<Record<string, string>> {
  // 1. Try deterministic date parsing first
  const dateNormalized = normalizeDateParams(toolName, params, flowVariables ?? {})
  if (dateNormalized) return dateNormalized

  // 2. Check if this tool needs LLM normalization
  const instruction = TOOLS_NEEDING_LLM_NORMALIZATION[toolName]
    ?? (TOOLS_NEEDING_DATE_PARAM[toolName]
      ? `Converta parametros de data/hora para formato ${TOOLS_NEEDING_DATE_PARAM[toolName].format === "datetime" ? "ISO 8601 com -03:00" : "YYYY-MM-DD"}. Se apenas horario sem data, combine com contexto das variaveis do fluxo.`
      : null)

  if (!instruction || !ctx.apiKey) return params

  const values = Object.values(params).join(" ")
  if (!values.trim()) return params

  const br = nowBR()
  const today = `${br.year}-${pad(br.month + 1)}-${pad(br.day)}`
  const dayOfWeek = ["domingo", "segunda-feira", "terca-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sabado"][br.dow]

  const varsContext = flowVariables && Object.keys(flowVariables).length > 0
    ? `\nVariaveis do fluxo (contexto): ${JSON.stringify(flowVariables)}`
    : ""

  const prompt = `Hoje e ${today} (${dayOfWeek}), ${pad(br.hours)}:${pad(br.minutes)} (Brasilia).

Tool: ${toolName}
Parametros: ${JSON.stringify(params)}${varsContext}

${instruction}

Responda APENAS com JSON puro dos parametros corrigidos. Sem explicacao, sem markdown.`

  try {
    const result = await callLLM(
      "Conversor de parametros. Responda SOMENTE com JSON valido.",
      prompt,
      { ...ctx, temperature: 0 }
    )

    const cleaned = result.replace(/```json?\s*/g, "").replace(/```/g, "").trim()
    const parsed = JSON.parse(cleaned)
    if (typeof parsed === "object" && parsed !== null) {
      const normalized = { ...params }
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" || typeof v === "number") {
          normalized[k] = String(v)
        }
      }
      log.debug("flow", `params normalized via LLM for ${toolName}: ${JSON.stringify(normalized)}`)
      return normalized
    }
  } catch {
    log.warn("flow", `param normalization failed for ${toolName} (using raw)`)
  }

  return params
}

// ── Node handlers ───────────────────────────────────────────────────────────
// Each handler returns the next nodeId or null (flow ended)

type SendFn = (text: string) => Promise<void>

async function handleMensagem(n: FlowNode, state: FlowState, graph: FlowGraph, send: SendFn, ctx: LLMCtx): Promise<string | null> {
  if (n.data.text) {
    const interpolated = interpolate(n.data.text, state.variables)
    const toSend = n.data.useRawText
      ? interpolated
      : await naturalizeText(interpolated, "Reescreva com tom natural e conversacional. Mantenha TODAS as informações exatas. Responda APENAS com a mensagem — sem aspas", ctx)
    await send(toSend)
  }
  return nextNode(graph, n.id)
}

async function handlePerguntaAberta(n: FlowNode, state: FlowState, send: SendFn, ctx: LLMCtx): Promise<void> {
  if (n.data.text) {
    const interpolated = interpolate(n.data.text, state.variables)
    const toSend = n.data.useRawText
      ? interpolated
      : await naturalizeText(interpolated, "Reescreva esta pergunta de forma natural e amigável. Responda APENAS com a pergunta — sem aspas", ctx)
    await send(toSend)
  }
  state.waitingFor = "pergunta_aberta"
}

async function handleMenu(n: FlowNode, state: FlowState, send: SendFn, ctx: LLMCtx): Promise<void> {
  if (n.data.text && n.data.options?.length) {
    const menuFormatted = formatMenu(n.data.text, n.data.options, state.variables)
    const toSend = n.data.useRawText
      ? menuFormatted
      : await naturalizeText(menuFormatted, "Reescreva o texto de abertura com tom natural. A lista numerada deve ser EXATAMENTE a mesma. Responda APENAS com o menu — sem aspas", ctx)
    await send(toSend)
  }
  state.waitingFor = "menu"
}

async function handleInputValidado(n: FlowNode, state: FlowState, send: SendFn, ctx: LLMCtx): Promise<void> {
  if (n.data.text) {
    const interpolated = interpolate(n.data.text, state.variables)
    const toSend = n.data.useRawText
      ? interpolated
      : await naturalizeText(interpolated, "Reescreva esta pergunta de forma natural e amigável. Responda APENAS com a pergunta — sem aspas", ctx)
    await send(toSend)
  }
  state.waitingFor         = "input_validado"
  state.validationAttempts = 0
}

async function handleBotao(
  n: FlowNode, state: FlowState, send: SendFn, ctx: LLMCtx,
  instanceName: string, remoteJid: string, instanceToken: string | undefined
): Promise<void> {
  const title = interpolate(n.data.buttonTitle ?? "Escolha uma opção", state.variables)
  const description = interpolate(n.data.buttonDescription ?? "", state.variables)
  const footer = interpolate(n.data.buttonFooter ?? "", state.variables)
  const buttons = (n.data.buttons ?? []).map((b) => ({
    ...b,
    displayText: interpolate(b.displayText, state.variables),
    url: b.url ? interpolate(b.url, state.variables) : undefined,
    copyCode: b.copyCode ? interpolate(b.copyCode, state.variables) : undefined,
    phoneNumber: b.phoneNumber ? interpolate(b.phoneNumber, state.variables) : undefined,
  }))

  const phone = remoteJid.split("@")[0]
  const ok = await sendButton(instanceName, phone, title, description, footer, buttons, instanceToken)

  if (!ok) {
    // Fallback to text menu if button API fails
    const fallback = `*${title}*\n${description}\n\n` +
      buttons.filter((b) => b.type === "reply").map((b, i) => `${i + 1}. ${b.displayText}`).join("\n") +
      (footer ? `\n\n_${footer}_` : "")
    await send(fallback)
  }

  const mode = n.data.buttonMode ?? "reply"
  if (mode === "reply") {
    state.waitingFor = "botao"
  }
  // cta and pix modes don't wait — flow continues
}

// ── Main export ─────────────────────────────────────────────────────────────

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
  openaiApiKey:      string
  agentModel:        string
  agentTemperature:  number
  agentSystemPrompt: string
}

export async function executeFlow(opts: ExecuteFlowOpts): Promise<string[] | null> {
  const { agentId, instanceName, instanceToken, remoteJid, userMessage, redis, db, agentContext } = opts
  const p = remoteJid.split("@")[0]

  // ── Load active flow graph ─────────────────────────────────────────────

  const agentRow = (await db.query("SELECT flow_id FROM agents WHERE id = $1", [agentId])).rows[0]
  if (!agentRow?.flow_id) {
    log.flow("flow", `[${p}] no flow_id set on agent`)
    return null
  }

  const flowRow = (await db.query("SELECT id, flow_data FROM flows WHERE id = $1", [agentRow.flow_id])).rows[0]
  if (!flowRow?.flow_data) {
    log.flow("flow", `[${p}] no active flow`)
    return null
  }

  const raw = flowRow.flow_data as Record<string, unknown>
  if (!raw.nodes || !raw.edges || !raw.startNodeId) {
    log.flow("flow", `[${p}] legacy flow format → LLM path`)
    return null
  }

  const graph  = raw as unknown as FlowGraph
  const flowId = flowRow.id as string

  // ── Context ────────────────────────────────────────────────────────────

  const llmCtx: LLMCtx = {
    apiKey: opts.openaiApiKey, model: opts.agentModel,
    temperature: opts.agentTemperature, systemBase: opts.agentSystemPrompt,
  }

  const sentMessages: string[] = []
  const send: SendFn = async (text) => {
    await sendWithFragmentation(instanceName, remoteJid, text, instanceToken)
    sentMessages.push(text)
  }

  // ── Load or init state ─────────────────────────────────────────────────

  let state = await loadState(redis, agentId, remoteJid)

  if (state && (state.agentFlowId !== flowId || state.flowVersion !== graph.version)) {
    log.flow("flow", `[${p}] state stale (version changed), restarting`)
    await clearState(redis, agentId, remoteJid)
    state = null
  }

  // ── Handle user commands: recomeçar / voltar ───────────────────────────

  if (state && isRestartCommand(userMessage)) {
    log.flow("flow", `[${p}] user requested restart`)
    await clearState(redis, agentId, remoteJid)
    state = null
    await send("Certo! Vamos recomeçar.")
  }

  if (state && isBackCommand(userMessage) && state.previousNodeId) {
    const prevN = findNode(graph, state.previousNodeId)
    if (prevN && (prevN.type === "pergunta_aberta" || prevN.type === "menu" || prevN.type === "input_validado")) {
      log.flow("flow", `[${p}] user going back to "${state.previousNodeId}"`)
      state.currentNodeId = state.previousNodeId
      state.waitingFor    = null
      state.validationAttempts = 0
      // Re-execute from previous node — will send the question again
    } else {
      await send("Não é possível voltar neste ponto.")
      state.updatedAt = Date.now()
      await saveState(redis, agentId, remoteJid, state)
      return sentMessages
    }
  }

  if (!state) {
    state = {
      agentFlowId: flowId, flowVersion: graph.version,
      currentNodeId: graph.startNodeId, waitingFor: null,
      variables: {}, stepCount: 0, updatedAt: Date.now(),
    }
    log.flow("flow", `[${p}] new flow state, starting at "${graph.startNodeId}"`)
  }

  // ── Process response to previous waiting node ─────────────────────────

  if (state.waitingFor === "pergunta_aberta" && !isBackCommand(userMessage)) {
    const n = findNode(graph, state.currentNodeId)
    if (n?.type === "pergunta_aberta") {
      if (n.data.variable && n.data.text) {
        const questionText = interpolate(n.data.text, state.variables)
        const result = await validatePerguntaResponse(questionText, userMessage, llmCtx)

        if (!result.isAnswer) {
          log.flow("flow", `[${p}] pergunta_aberta: off-topic, re-asking`)
          if (result.naturalReply) await send(result.naturalReply)
          state.updatedAt = Date.now()
          await saveState(redis, agentId, remoteJid, state)
          return sentMessages
        }

        let capturedValue = result.value
        const isPhoneQ = /telefone|celular|whatsapp|número|numero|fone|contato/i.test(questionText)
        if (isPhoneQ && await detectUsarTelefoneContato(capturedValue, llmCtx)) {
          capturedValue = agentContext.telefone
          log.flow("flow", `[${p}] "usar contato" → ${capturedValue}`)
        }

        state.variables[n.data.variable] = capturedValue
        log.flow("flow", `[${p}] captured "${n.data.variable}" = "${capturedValue.slice(0, 60)}"`)
      } else if (n.data.variable) {
        state.variables[n.data.variable] = userMessage.trim()
        log.flow("flow", `[${p}] captured "${n.data.variable}" = "${userMessage.trim().slice(0, 60)}"`)
      }
    }
    state.previousNodeId = state.currentNodeId
    const nxt = nextNode(graph, state.currentNodeId)
    if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
    state.currentNodeId = nxt
    state.waitingFor    = null

  } else if (state.waitingFor === "input_validado" && !isBackCommand(userMessage)) {
    const n = findNode(graph, state.currentNodeId)
    if (n?.type === "input_validado") {
      const vType = n.data.validationType

      let captureValue = userMessage.trim()
      if (vType === "telefone" && await detectUsarTelefoneContato(userMessage, llmCtx)) {
        captureValue = agentContext.telefone
        log.flow("flow", `[${p}] input_validado: "usar contato" → ${captureValue}`)
      }

      const isValid = !vType || validateInput(captureValue, vType)

      if (isValid) {
        if (n.data.variable) {
          state.variables[n.data.variable] = captureValue
          log.flow("flow", `[${p}] input_validado captured "${n.data.variable}" = "${captureValue.slice(0, 60)}"`)
        }
        state.previousNodeId = state.currentNodeId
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
          log.flow("flow", `[${p}] input_validado max attempts → max_attempts`)
          state.previousNodeId = state.currentNodeId
          const nxt = nextNode(graph, state.currentNodeId, "max_attempts") ?? nextNode(graph, state.currentNodeId)
          if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
          state.currentNodeId       = nxt
          state.waitingFor          = null
          state.validationAttempts  = 0
        } else {
          log.flow("flow", `[${p}] input_validado invalid (${attempts}/${maxAttempts})`)
          const errMsg   = n.data.errorMessage || defaultErrorMessage(vType)
          const question = n.data.text ? interpolate(n.data.text, state.variables) : ""
          const reply = await callLLM(
            buildFlowSystemPrompt(llmCtx.systemBase),
            `O usuário enviou "${userMessage}" mas o formato está incorreto. Informe: "${errMsg}"${question ? ` e refaça: "${question}"` : ""}. Responda APENAS com a mensagem.`,
            llmCtx
          )
          await send(reply || `${errMsg}${question ? `\n\n${question}` : ""}`)
          state.updatedAt = Date.now()
          await saveState(redis, agentId, remoteJid, state)
          return sentMessages
        }
      }
    }

  } else if (state.waitingFor === "menu" && !isBackCommand(userMessage)) {
    const n = findNode(graph, state.currentNodeId)
    if (n?.type === "menu" && n.data.options?.length) {
      let matched = matchOption(userMessage, n.data.options)

      if (!matched) {
        const result = await llmMatchMenuOption(n.data.text ?? "", n.data.options, userMessage, state.variables, llmCtx)
        if (!result.matched) {
          log.flow("flow", `[${p}] menu: no match, re-presenting`)
          if (result.naturalReply) await send(result.naturalReply)
          state.updatedAt = Date.now()
          await saveState(redis, agentId, remoteJid, state)
          return sentMessages
        }
        matched = result.matched
      }

      log.flow("flow", `[${p}] menu matched "${matched.label}" (${matched.id})`)
      state.previousNodeId = state.currentNodeId
      const nxt = nextNode(graph, state.currentNodeId, matched.id)
      if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
      state.currentNodeId = nxt
      state.waitingFor    = null
    }

  } else if (state.waitingFor === "botao" && !isBackCommand(userMessage)) {
    const n = findNode(graph, state.currentNodeId)
    if (n?.type === "botao" && n.data.buttons?.length) {
      const replyButtons = n.data.buttons.filter((b) => b.type === "reply")

      // Try matching by button id, displayText, or number
      let matched: typeof replyButtons[0] | null = null
      const input = userMessage.trim().toLowerCase()

      // Match by number
      const num = parseInt(input, 10)
      if (!isNaN(num) && num >= 1 && num <= replyButtons.length) {
        matched = replyButtons[num - 1]
      }

      // Match by displayText
      if (!matched) {
        matched = replyButtons.find((b) => b.displayText.toLowerCase() === input) ?? null
      }

      // Match by substring
      if (!matched) {
        matched = replyButtons.find((b) =>
          input.includes(b.displayText.toLowerCase()) || b.displayText.toLowerCase().includes(input)
        ) ?? null
      }

      // Match by id (WhatsApp sends button id when clicked)
      if (!matched) {
        matched = replyButtons.find((b) => b.id === userMessage.trim()) ?? null
      }

      if (!matched) {
        log.flow("flow", `[${p}] botao: no match, re-sending`)
        await send("Por favor, escolha uma das opções acima.")
        state.updatedAt = Date.now()
        await saveState(redis, agentId, remoteJid, state)
        return sentMessages
      }

      log.flow("flow", `[${p}] botao matched "${matched.displayText}" (${matched.id})`)
      state.previousNodeId = state.currentNodeId
      const nxt = nextNode(graph, state.currentNodeId, matched.id)
      if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
      state.currentNodeId = nxt
      state.waitingFor = null
    }
  }

  // ── Execute chain of nodes ─────────────────────────────────────────────

  let chainSteps = 0
  while (state.waitingFor === null) {
    if (++chainSteps > MAX_CHAIN_STEPS) {
      log.warn("flow", `[${p}] chain exceeded ${MAX_CHAIN_STEPS} steps — aborting`)
      await clearState(redis, agentId, remoteJid)
      return sentMessages
    }

    const n = findNode(graph, state.currentNodeId)
    if (!n) {
      log.warn("flow", `[${p}] node "${state.currentNodeId}" not found`)
      await clearState(redis, agentId, remoteJid)
      return sentMessages
    }

    state.stepCount++
    log.flow("flow", `[${p}] step ${state.stepCount}: node "${n.id}" (${n.type})`)

    switch (n.type) {

      case "inicio": {
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
        state.currentNodeId = nxt
        break
      }

      case "mensagem": {
        const nxt = await handleMensagem(n, state, graph, send, llmCtx)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
        state.currentNodeId = nxt
        break
      }

      case "pergunta_aberta": {
        await handlePerguntaAberta(n, state, send, llmCtx)
        break
      }

      case "menu": {
        await handleMenu(n, state, send, llmCtx)
        break
      }

      case "input_validado": {
        await handleInputValidado(n, state, send, llmCtx)
        break
      }

      case "definir_variavel": {
        if (n.data.variable && n.data.setValue !== undefined) {
          const val = interpolate(n.data.setValue, state.variables)
          state.variables[n.data.variable] = val
          log.flow("flow", `[${p}] definir_variavel "${n.data.variable}" = "${val}"`)
        }
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
        state.currentNodeId = nxt
        break
      }

      case "switch_variavel": {
        let handle = "default"
        if (n.data.variable && n.data.cases?.length) {
          const val   = (state.variables[n.data.variable] ?? "").trim().toLowerCase()
          const match = n.data.cases.find((c) =>
            c.value.trim().toLowerCase() === val || val.includes(c.value.trim().toLowerCase())
          )
          if (match) {
            handle = match.id
            log.flow("flow", `[${p}] switch "${n.data.variable}" → "${match.value}"`)
          } else {
            log.flow("flow", `[${p}] switch "${n.data.variable}" = "${val}" → default`)
          }
        }
        const nxt = nextNode(graph, n.id, handle) ?? nextNode(graph, n.id, "default") ?? nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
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
               ON CONFLICT (agent_id, remote_jid, chave) DO UPDATE SET valor = $4`,
              [agentId, remoteJid, n.data.tag, tagVal]
            )
            log.flow("flow", `[${p}] nota_interna "${n.data.tag}" = "${tagVal}"`)
          } catch {
            log.warn("flow", `[${p}] nota_interna save failed`)
          }
        }
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
        state.currentNodeId = nxt
        break
      }

      case "condicao": {
        let result = false
        if (n.data.condition) {
          result = n.data.condition.useAiEval
            ? await aiEvalCondition(n.data.condition, state.variables, llmCtx)
            : evalCondition(n.data.condition, state.variables)
          log.flow("flow", `[${p}] condition {${n.data.condition.variable}} ${n.data.condition.operator} "${n.data.condition.value}" → ${result}`)
        }
        const handle = result ? "true" : "false"
        const nxt    = nextNode(graph, n.id, handle) ?? nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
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
            const params = await normalizeToolParams(n.data.tool, interpolated, llmCtx, state.variables)
            log.debug("flow", `[${p}] acao "${n.data.tool}" params: ${JSON.stringify(params)}`)
            const result = await opts.tools[n.data.tool].execute(params)
            acaoIsError = result?.sucesso === false
            if (acaoIsError) {
              log.warn("flow", `[${p}] acao "${n.data.tool}" error: ${result.erro ?? JSON.stringify(result)}`)
              if (n.data.resultVariable && result?.erro) {
                state.variables[n.data.resultVariable] = result.erro
              }
            } else {
              log.flow("flow", `[${p}] acao "${n.data.tool}" OK`)
              if (n.data.resultVariable && result) {
                state.variables[n.data.resultVariable] = formatToolResult(result, n.data.displayFields)
              }
            }
          } catch (e) {
            log.warn("flow", `[${p}] acao "${n.data.tool}" threw exception`)
            acaoIsError = true
          }
        } else if (n.data.tool) {
          log.warn("flow", `[${p}] acao tool "${n.data.tool}" not loaded`)
        }
        const acaoHandle = n.data.onError ? (acaoIsError ? "error" : "success") : undefined
        const nxt = acaoHandle
          ? (nextNode(graph, n.id, acaoHandle) ?? nextNode(graph, n.id))
          : nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
        state.currentNodeId = nxt
        break
      }

      case "botao": {
        await handleBotao(n, state, send, llmCtx, instanceName, remoteJid, instanceToken)
        if (state.waitingFor === "botao") break // waiting for reply
        // cta/pix mode: advance
        const nxt = nextNode(graph, n.id)
        if (!nxt) { await clearState(redis, agentId, remoteJid); return sentMessages }
        state.previousNodeId = state.currentNodeId
        state.currentNodeId = nxt
        break
      }

      case "encerrar": {
        if (n.data.text) {
          const interpolated = interpolate(n.data.text, state.variables)
          const toSend = n.data.useRawText
            ? interpolated
            : await naturalizeText(interpolated, "Reescreva esta mensagem de encerramento de forma natural e calorosa. Responda APENAS com a mensagem — sem aspas", llmCtx)
          await send(toSend)
        }

        if (n.data.deactivateContact) {
          try {
            await db.query(
              `UPDATE whatsapp_contacts SET status = 'ignored', updated_at = now()
               WHERE instance_id = $1 AND phone = $2`,
              [agentContext.instance_id, p]
            )
            log.flow("flow", `[${p}] contact deactivated`)
          } catch {
            log.warn("flow", `[${p}] deactivate contact failed`)
          }
        }

        await clearState(redis, agentId, remoteJid)
        log.flow("flow", `[${p}] flow ended`)
        return sentMessages
      }

      default: {
        log.warn("flow", `[${p}] unknown node type "${(n as FlowNode).type}" — stopping`)
        await clearState(redis, agentId, remoteJid)
        return sentMessages
      }
    }
  }

  state.updatedAt = Date.now()
  await saveState(redis, agentId, remoteJid, state)
  log.flow("flow", `[${p}] state saved (waiting: ${state.waitingFor}, node: ${state.currentNodeId})`)

  return sentMessages
}
