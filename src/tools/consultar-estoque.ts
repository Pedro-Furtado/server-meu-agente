import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const consultarEstoque = tool({
  description: `Verifica a disponibilidade em estoque de um produto especifico.
Use quando o cliente perguntar se um produto esta disponivel ou qual a quantidade em estoque.`,

  parameters: z.object({
    produto_id:   z.string().optional().describe("ID UUID do produto"),
    nome_produto: z.string().optional().describe("Nome do produto para buscar"),
  }),

  execute: async ({ produto_id, nome_produto }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      if (!produto_id && !nome_produto) return { sucesso: false, erro: "Informe o ID ou nome do produto." }

      // Get catalog IDs linked to this agent
      const catResult = await db.query(
        `SELECT id FROM catalogs WHERE agent_ids @> $1::jsonb AND active = true`,
        [JSON.stringify([agentContext.agent_id])]
      )
      const catalogIds = catResult.rows.map((c: any) => c.id)

      if (catalogIds.length === 0) return { sucesso: true, dados: { produtos: [], mensagem: "Nenhum catalogo vinculado." } }

      let result
      if (produto_id) {
        result = await db.query(
          `SELECT id, name, stock, price, active
           FROM catalog_products
           WHERE catalog_id = ANY($1) AND id = $2
           LIMIT 5`,
          [catalogIds, produto_id]
        )
      } else {
        result = await db.query(
          `SELECT id, name, stock, price, active
           FROM catalog_products
           WHERE catalog_id = ANY($1) AND name ILIKE $2
           LIMIT 5`,
          [catalogIds, `%${nome_produto}%`]
        )
      }

      return {
        sucesso: true,
        dados: {
          produtos: result.rows.map((p: any) => ({
            id: p.id, nome: p.name, estoque: p.stock ?? 0,
            disponivel: p.active && (p.stock === null || p.stock > 0), preco: p.price,
          })),
        },
      }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar estoque: ${String(e)}` }
    }
  },
})
