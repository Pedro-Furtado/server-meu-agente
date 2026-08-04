import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const cancelarCompromisso = tool({
  description: `Cancela um agendamento existente do cliente atual.
Use quando o cliente quiser cancelar ou remarcar.
So cancela agendamentos deste cliente (verifica remote_jid e agent_id).`,

  parameters: z.object({
    appointment_id: z.string().uuid().optional().describe("ID do agendamento a cancelar (UUID)"),
    data_hora:      z.string().optional().describe("Data/hora do agendamento (alternativo ao ID)"),
    motivo:         z.string().optional().describe("Motivo do cancelamento"),
  }),

  execute: async ({ appointment_id, data_hora, motivo }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      if (!appointment_id && !data_hora) return { sucesso: false, erro: "Informe o ID ou data/hora do agendamento." }

      const notaCancelamento = motivo ? `Cancelado: ${motivo}` : "Cancelado pelo cliente"

      let result
      if (appointment_id) {
        result = await db.query(
          `UPDATE appointments
           SET status = 'cancelled', notes = $1
           WHERE agent_id = $2 AND remote_jid = $3 AND id = $4 AND status != 'cancelled'
           RETURNING id, scheduled_at, customer_name`,
          [notaCancelamento, agentContext.agent_id, agentContext.remote_jid, appointment_id]
        )
      } else {
        result = await db.query(
          `UPDATE appointments
           SET status = 'cancelled', notes = $1
           WHERE agent_id = $2 AND remote_jid = $3 AND scheduled_at = $4 AND status != 'cancelled'
           RETURNING id, scheduled_at, customer_name`,
          [notaCancelamento, agentContext.agent_id, agentContext.remote_jid, data_hora]
        )
      }

      if (!result.rows || result.rows.length === 0) {
        return { sucesso: false, erro: "Nenhum agendamento encontrado para cancelar." }
      }

      return { sucesso: true, dados: { cancelados: result.rows.length, agendamento: result.rows[0] } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao cancelar: ${String(e)}` }
    }
  },
})
