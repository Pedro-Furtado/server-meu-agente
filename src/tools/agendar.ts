import { tool } from "ai"
import { z } from "zod"
import type { AgentContext, ToolExtras } from "./types.js"

// -- Natural language date parser (pt-BR / UTC-3) -----------------------------

const BR_OFFSET_H = -3

function pad(n: number): string { return String(n).padStart(2, "0") }

function nowBR(): { year: number; month: number; day: number; dow: number } {
  const utc = new Date()
  const br  = new Date(utc.getTime() + BR_OFFSET_H * 60 * 60 * 1000)
  return {
    year:  br.getUTCFullYear(),
    month: br.getUTCMonth(),
    day:   br.getUTCDate(),
    dow:   br.getUTCDay(),
  }
}

function nextWeekdayBR(dow: number): { year: number; month: number; day: number } {
  const br   = nowBR()
  const diff = ((dow - br.dow + 7) % 7) || 7
  const base = new Date(Date.UTC(br.year, br.month, br.day + diff))
  return { year: base.getUTCFullYear(), month: base.getUTCMonth(), day: base.getUTCDate() }
}

function makeBRDate(
  { year, month, day }: { year: number; month: number; day: number },
  hours: number,
  minutes: number
): Date {
  const iso = `${year}-${pad(month + 1)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:00-03:00`
  return new Date(iso)
}

function parseDateBR(text: string): Date | null {
  const t = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim()

  if (/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    const d = new Date(text)
    return isNaN(d.getTime()) ? null : d
  }

  let hours   = 9
  let minutes = 0
  const timeMatch = t.match(/(?:as\s+)?(\d{1,2})(?::(\d{2}))?h?(?:\s|$)/)
  if (timeMatch) {
    hours   = parseInt(timeMatch[1], 10)
    minutes = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0
  }

  const br = nowBR()
  let datePart: { year: number; month: number; day: number } | null = null

  if (t.includes("amanha")) {
    const base = new Date(Date.UTC(br.year, br.month, br.day + 1))
    datePart = { year: base.getUTCFullYear(), month: base.getUTCMonth(), day: base.getUTCDate() }
  } else if (t.includes("hoje")) {
    datePart = { year: br.year, month: br.month, day: br.day }
  } else if (/segunda/.test(t))  { datePart = nextWeekdayBR(1) }
  else if (/terca/.test(t))      { datePart = nextWeekdayBR(2) }
  else if (/quarta/.test(t))     { datePart = nextWeekdayBR(3) }
  else if (/quinta/.test(t))     { datePart = nextWeekdayBR(4) }
  else if (/sexta/.test(t))      { datePart = nextWeekdayBR(5) }
  else if (/sabado/.test(t))     { datePart = nextWeekdayBR(6) }
  else if (/domingo/.test(t))    { datePart = nextWeekdayBR(0) }
  else {
    const dmMatch = t.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/)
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

  if (!datePart) return null
  return makeBRDate(datePart, hours, minutes)
}

// -- Tool ---------------------------------------------------------------------

export const agendarCompromisso = tool({
  description: `Cria um agendamento para o cliente atual.
Aceita data por extenso em portugues (ex: "amanha as 14h", "segunda as 10h", "15/06 as 9h") ou ISO 8601.
Parametros aceitos:
  - data_hora OU data: data/hora do agendamento
  - nome_cliente OU nome: nome do cliente
  - duracao_minutos: duracao (padrao 60 min)
  - telefone: telefone de contato (opcional)
  - notas: observacoes adicionais (opcional)`,

  parameters: z.object({
    data_hora:        z.string().optional().describe("Data/hora ISO 8601 (ex: 2025-06-15T14:00:00-03:00)"),
    data:             z.string().optional().describe("Data/hora por extenso em pt-BR (ex: amanha as 14h)"),
    nome_cliente:     z.string().optional().describe("Nome completo do cliente"),
    nome:             z.string().optional().describe("Nome do cliente — alias de nome_cliente"),
    duracao_minutos:  z.number().int().min(15).max(480).default(60).optional(),
    telefone:         z.string().optional().describe("Telefone do cliente — salvo nas notas"),
    notas:            z.string().max(500).optional().describe("Observacoes adicionais"),
  }),

  execute: async (
    { data_hora, data, nome_cliente, nome, duracao_minutos, telefone, notas },
    options: any
  ) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const nomeResolvido = nome_cliente || nome
      if (!nomeResolvido) return { sucesso: false, erro: "Nome do cliente e obrigatorio." }

      const dataTexto = data_hora || data
      if (!dataTexto) return { sucesso: false, erro: "Data e hora sao obrigatorias." }

      let scheduledAt: string
      const parsed = parseDateBR(dataTexto)
      if (parsed && !isNaN(parsed.getTime())) {
        scheduledAt = parsed.toISOString()
      } else {
        const direct = new Date(dataTexto)
        if (!isNaN(direct.getTime())) {
          scheduledAt = direct.toISOString()
        } else {
          return { sucesso: false, erro: `Nao foi possivel interpretar a data: "${dataTexto}". Use o formato dd/mm/yyyy as HH:h ou ISO 8601.` }
        }
      }

      // Check for conflicts
      const inicioNovo = new Date(scheduledAt)
      const fimNovo    = new Date(inicioNovo.getTime() + (duracao_minutos ?? 60) * 60 * 1000)

      const janelaInicio = new Date(inicioNovo.getTime() - 12 * 60 * 60 * 1000).toISOString()
      const janelaFim    = new Date(fimNovo.getTime()    + 12 * 60 * 60 * 1000).toISOString()

      const existentes = await db.query(
        `SELECT scheduled_at, duration_minutes, customer_name
         FROM appointments
         WHERE agent_id = $1
           AND status != 'cancelled'
           AND scheduled_at >= $2
           AND scheduled_at <= $3`,
        [agentContext.agent_id, janelaInicio, janelaFim]
      )

      const conflito = existentes.rows.find((a: any) => {
        const aInicio = new Date(a.scheduled_at)
        const aFim    = new Date(aInicio.getTime() + (a.duration_minutes ?? 60) * 60 * 1000)
        return inicioNovo < aFim && aInicio < fimNovo
      })

      if (conflito) {
        const dt = new Date(conflito.scheduled_at).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })
        return {
          sucesso:  false,
          erro:     `Conflito de horario: ja existe agendamento de ${conflito.customer_name ?? "outro cliente"} as ${dt}. Escolha outro horario.`,
          conflito: { scheduled_at: conflito.scheduled_at, customer_name: conflito.customer_name },
        }
      }

      const notasFinais = [
        notas,
        telefone ? `Tel: ${telefone}` : null,
      ].filter(Boolean).join(" | ") || null

      const insertResult = await db.query(
        `INSERT INTO appointments (agent_id, remote_jid, customer_name, scheduled_at, duration_minutes, status, notes)
         VALUES ($1, $2, $3, $4, $5, 'scheduled', $6)
         RETURNING id, scheduled_at, customer_name`,
        [agentContext.agent_id, agentContext.remote_jid, nomeResolvido, scheduledAt, duracao_minutos ?? 60, notasFinais]
      )

      const agendamento = insertResult.rows[0]

      return {
        sucesso: true,
        dados: {
          id:          agendamento.id,
          cliente:     agendamento.customer_name,
          data_hora:   agendamento.scheduled_at,
          duracao:     duracao_minutos ?? 60,
          confirmado:  true,
        },
      }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao agendar: ${String(e)}` }
    }
  },
})
