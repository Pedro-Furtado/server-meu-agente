import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

// -- Helpers ------------------------------------------------------------------

function timeToMinutes(t: string): number {
  const [h, m] = t.split(":").map(Number)
  return h * 60 + (m || 0)
}

function minutesToTime(m: number): string {
  const h = Math.floor(m / 60)
  const min = m % 60
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`
}

// -- Tool ---------------------------------------------------------------------

export const consultarHorariosDisponiveis = tool({
  description: `Verifica quais horarios estao disponiveis para agendamento em uma data especifica.
Use antes de agendar — sempre consulte antes para nao criar conflitos.
Retorna os horarios ja ocupados e os slots disponiveis baseado na agenda configurada.`,

  parameters: z.object({
    data:            z.string().describe("Data no formato YYYY-MM-DD (ex: 2025-06-15)"),
    duracao_minutos: z.number().int().min(15).max(480).default(60).optional().describe("Duracao do compromisso em minutos"),
  }),

  execute: async ({ data, duracao_minutos }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      // 1. Get day of week for requested date
      const requestedDate = new Date(data + "T12:00:00Z")
      if (isNaN(requestedDate.getTime())) {
        return { sucesso: false, erro: `Data invalida: "${data}". Use formato YYYY-MM-DD.` }
      }
      const dayOfWeek = requestedDate.getUTCDay()

      // 2. Load schedule config for this day
      const scheduleResult = await db.query(
        `SELECT start_time, end_time, slot_duration_minutes, active
         FROM agent_schedules
         WHERE agent_id = $1 AND day_of_week = $2`,
        [agentContext.agent_id, dayOfWeek]
      )

      const scheduleRow = scheduleResult.rows[0]

      // No schedule configured or day inactive
      if (!scheduleRow) {
        return {
          sucesso: false,
          erro: "Agenda nao configurada para este agente. Configure os horarios de atendimento primeiro.",
        }
      }

      if (!scheduleRow.active) {
        const dayNames = ["domingo", "segunda-feira", "terca-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sabado"]
        return {
          sucesso: false,
          erro: `Nao ha atendimento em ${dayNames[dayOfWeek]}. Sugira outro dia.`,
        }
      }

      const startTime = typeof scheduleRow.start_time === "string" ? scheduleRow.start_time.slice(0, 5) : "08:00"
      const endTime   = typeof scheduleRow.end_time === "string"   ? scheduleRow.end_time.slice(0, 5)   : "18:00"
      const slotDuration = duracao_minutos ?? scheduleRow.slot_duration_minutes ?? 60

      const startMin = timeToMinutes(startTime)
      const endMin   = timeToMinutes(endTime)

      // 3. Generate all possible slots
      const allSlots: string[] = []
      for (let m = startMin; m + slotDuration <= endMin; m += slotDuration) {
        allSlots.push(minutesToTime(m))
      }

      // 4. Load existing appointments for the day
      const appointmentsResult = await db.query(
        `SELECT scheduled_at, duration_minutes, customer_name
         FROM appointments
         WHERE agent_id = $1
           AND scheduled_at >= $2
           AND scheduled_at < $3
           AND status != 'cancelled'
         ORDER BY scheduled_at`,
        [agentContext.agent_id, `${data}T00:00:00-03:00`, `${data}T23:59:59-03:00`]
      )

      const ocupados = appointmentsResult.rows.map((a: any) => {
        const dt = new Date(a.scheduled_at)
        const h = dt.getUTCHours() - 3 // BR offset
        const m = dt.getUTCMinutes()
        return {
          inicio: minutesToTime((h < 0 ? h + 24 : h) * 60 + m),
          duracao: a.duration_minutes ?? slotDuration,
          cliente: a.customer_name ?? "Reservado",
        }
      })

      // 5. Filter available slots (remove occupied)
      const disponiveis = allSlots.filter((slot) => {
        const slotStart = timeToMinutes(slot)
        const slotEnd   = slotStart + slotDuration

        return !ocupados.some((o) => {
          const occStart = timeToMinutes(o.inicio)
          const occEnd   = occStart + o.duracao
          return slotStart < occEnd && occStart < slotEnd
        })
      })

      return {
        sucesso: true,
        dados: {
          data,
          horario_atendimento: `${startTime} - ${endTime}`,
          duracao_slot: slotDuration,
          horarios_disponiveis: disponiveis,
          horarios_ocupados: ocupados,
          total_disponiveis: disponiveis.length,
          total_ocupados: ocupados.length,
        },
      }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar horarios: ${String(e)}` }
    }
  },
})
