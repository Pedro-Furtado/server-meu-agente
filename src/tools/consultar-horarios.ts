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

      // 2. Load schedule blocks for this day
      const scheduleResult = await db.query(
        `SELECT start_time, end_time, slot_duration_minutes, active
         FROM agent_schedules
         WHERE agent_id = $1 AND day_of_week = $2
         ORDER BY start_time`,
        [agentContext.agent_id, dayOfWeek]
      )

      const blocks = scheduleResult.rows

      // No schedule configured
      if (!blocks.length) {
        return {
          sucesso: false,
          erro: "Agenda nao configurada para este agente. Configure os horarios de atendimento primeiro.",
        }
      }

      // Day inactive
      if (!blocks.some((b: any) => b.active)) {
        const dayNames = ["domingo", "segunda-feira", "terca-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sabado"]
        return {
          sucesso: false,
          erro: `Nao ha atendimento em ${dayNames[dayOfWeek]}. Sugira outro dia.`,
        }
      }

      // 3. Generate slots from all active blocks
      const allSlots: string[] = []
      const activeBlocks = blocks.filter((b: any) => b.active)

      for (const block of activeBlocks) {
        const startTime = typeof block.start_time === "string" ? block.start_time.slice(0, 5) : "08:00"
        const endTime   = typeof block.end_time === "string"   ? block.end_time.slice(0, 5)   : "18:00"
        const slotDur   = duracao_minutos ?? block.slot_duration_minutes ?? 60

        const startMin = timeToMinutes(startTime)
        const endMin   = timeToMinutes(endTime)

        for (let m = startMin; m + slotDur <= endMin; m += slotDur) {
          allSlots.push(minutesToTime(m))
        }
      }

      const slotDuration = duracao_minutos ?? activeBlocks[0]?.slot_duration_minutes ?? 60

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
          horario_atendimento: activeBlocks.map((b: any) => `${(b.start_time as string).slice(0,5)} - ${(b.end_time as string).slice(0,5)}`).join(", "),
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
