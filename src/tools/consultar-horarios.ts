import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const consultarHorariosDisponiveis = tool({
  description: `Verifica quais horarios estao disponiveis para agendamento em uma data especifica.
Use antes de agendar — sempre consulte antes para nao criar conflitos.
Retorna os horarios ja ocupados e os slots disponiveis.`,

  parameters: z.object({
    data:            z.string().describe("Data no formato YYYY-MM-DD (ex: 2025-06-15)"),
    duracao_minutos: z.number().int().min(15).max(480).default(60).describe("Duracao do compromisso em minutos"),
  }),

  execute: async ({ data, duracao_minutos }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const result = await db.query(
        `SELECT scheduled_at, duration_minutes, customer_name, status
         FROM appointments
         WHERE agent_id = $1
           AND scheduled_at >= $2
           AND scheduled_at <= $3
           AND status != 'cancelled'
         ORDER BY scheduled_at`,
        [agentContext.agent_id, `${data}T00:00:00.000Z`, `${data}T23:59:59.999Z`]
      )

      const ocupados = result.rows.map((a: any) => ({
        inicio:  a.scheduled_at,
        duracao: a.duration_minutes,
        cliente: a.customer_name ?? "Reservado",
      }))

      return { sucesso: true, dados: { data, duracao_solicitada: duracao_minutos, compromissos: ocupados, total_agendamentos: ocupados.length } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar horarios: ${String(e)}` }
    }
  },
})
