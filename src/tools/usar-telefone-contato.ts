import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const usarTelefoneDoContato = tool({
  description: `Salva o numero de telefone do WhatsApp do contato atual como informacao do cliente.
Use quando o cliente pedir para usar o numero com que esta conversando — exemplos:
"pode usar esse mesmo", "e esse aqui", "use o desse WhatsApp", "o meu numero e esse mesmo",
"usa esse numero aqui", "ja tem meu numero", "esse que estou usando".
O numero e extraido automaticamente do contexto da conversa — nao peca ao cliente para digita-lo.`,

  parameters: z.object({
    chave: z.string().min(1).max(50).default("telefone").describe("Chave para salvar o numero (padrao: 'telefone')"),
  }),

  execute: async ({ chave }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const telefone = agentContext.telefone

      // Fetch existing data
      const existing = await db.query(
        `SELECT data FROM leads WHERE agent_id = $1 AND remote_jid = $2`,
        [agentContext.agent_id, agentContext.remote_jid]
      )

      const oldData = existing.rows[0]?.data ?? {}
      const newData = { ...oldData, [chave]: telefone }

      await db.query(
        `INSERT INTO leads (agent_id, remote_jid, phone, data)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (agent_id, remote_jid)
         DO UPDATE SET phone = $3, data = $4`,
        [agentContext.agent_id, agentContext.remote_jid, telefone, JSON.stringify(newData)]
      )

      return { sucesso: true, dados: { chave, telefone, salvo: true } }
    } catch (e) {
      return { sucesso: false, erro: String(e) }
    }
  },
})
