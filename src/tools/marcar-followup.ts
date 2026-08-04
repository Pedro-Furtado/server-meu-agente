import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const marcarParaFollowUp = tool({
  description: `Salva uma nota de follow-up para este contato para ser revisada depois.
Use quando o cliente quiser resposta em outro momento ou quando precisar retomar
o assunto futuramente (ex: "avisa quando tiver em estoque", "liga amanha as 10h").
Nao agenda automaticamente — apenas salva o lembrete.`,

  parameters: z.object({
    nota:          z.string().describe("Descricao do que precisa de follow-up"),
    data_prevista: z.string().optional().describe("Data/hora prevista em texto livre (ex: 'amanha de manha', '15/06')"),
  }),

  execute: async ({ nota, data_prevista }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const metadata = JSON.stringify({ data_prevista: data_prevista ?? null, criado_em: new Date().toISOString() })

      await db.query(
        `INSERT INTO customer_data (agent_id, remote_jid, key, value, metadata)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (agent_id, remote_jid, key)
         DO UPDATE SET value = $4, metadata = $5`,
        [agentContext.agent_id, agentContext.remote_jid, "followup_pendente", nota, metadata]
      )

      return { sucesso: true, dados: { followup_salvo: true, nota } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao marcar follow-up: ${String(e)}` }
    }
  },
})
