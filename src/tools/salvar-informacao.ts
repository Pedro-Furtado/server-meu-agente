import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const salvarInformacaoCliente = tool({
  description: `Salva uma informacao sobre o cliente atual para uso futuro.
Use quando o cliente mencionar dados importantes: nome, email, CPF, endereco, preferencias, etc.
Exemplos: salvarInformacaoCliente("nome", "Joao Silva"), salvarInformacaoCliente("tamanho_camisa", "M").
Nao salve informacoes triviais — apenas dados que serao uteis no futuro.`,

  parameters: z.object({
    chave: z.string().min(1).max(50).describe("Identificador da informacao em snake_case (ex: nome, email, cidade)"),
    valor: z.string().min(1).max(500).describe("Valor da informacao"),
  }),

  execute: async ({ chave, valor }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      // Fetch existing data
      const existing = await db.query(
        `SELECT data FROM leads WHERE agent_id = $1 AND remote_jid = $2`,
        [agentContext.agent_id, agentContext.remote_jid]
      )

      const oldData = existing.rows[0]?.data ?? {}
      const newData = { ...oldData, [chave]: valor }

      await db.query(
        `INSERT INTO leads (agent_id, remote_jid, phone, data)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (agent_id, remote_jid)
         DO UPDATE SET data = $4`,
        [agentContext.agent_id, agentContext.remote_jid, agentContext.telefone, JSON.stringify(newData)]
      )

      return { sucesso: true, dados: { chave, salvo: true } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao salvar: ${String(e)}` }
    }
  },
})
