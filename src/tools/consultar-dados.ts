import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const consultarDadosCliente = tool({
  description: `Consulta informacoes salvas anteriormente sobre o cliente atual.
Use antes de perguntar algo que o cliente ja respondeu antes (nome, cidade, preferencias, etc).
Se nao tiver a informacao, retorna objeto vazio — entao pergunte normalmente ao cliente.`,

  parameters: z.object({
    chaves: z.array(z.string()).optional()
      .describe("Lista de chaves especificas para buscar. Se omitido, retorna todos os dados."),
  }),

  execute: async ({ chaves }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const result = await db.query(
        `SELECT data FROM leads WHERE agent_id = $1 AND remote_jid = $2`,
        [agentContext.agent_id, agentContext.remote_jid]
      )

      const allData: Record<string, string> = result.rows[0]?.data ?? {}
      const resultado = chaves && chaves.length > 0
        ? Object.fromEntries(chaves.filter((k) => k in allData).map((k) => [k, allData[k]]))
        : allData

      return { sucesso: true, dados: resultado, total: Object.keys(resultado).length }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar: ${String(e)}` }
    }
  },
})
