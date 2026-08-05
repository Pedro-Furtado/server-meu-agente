import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"
import type pg from "pg"

async function getCatalogIds(db: pg.Pool, agentId: string): Promise<string[] | null> {
  try {
    const result = await db.query(
      `SELECT id FROM catalogs WHERE agent_ids @> $1::jsonb AND active = true`,
      [JSON.stringify([agentId])]
    )
    return result.rows.map((c: any) => c.id)
  } catch {
    return null
  }
}

export const consultarCatalogo = tool({
  description: `Busca produtos no catalogo cadastrado pelo vendedor.
Use quando o cliente perguntar sobre produtos disponiveis, precos, modelos ou variacoes.
Retorna lista de produtos com nome, descricao, preco e estoque.`,

  parameters: z.object({
    busca:     z.string().optional().describe("Texto livre para buscar por nome ou descricao"),
    categoria: z.string().optional().describe("Filtrar por categoria especifica"),
    max_preco: z.number().optional().describe("Filtrar produtos ate este preco"),
  }),

  execute: async ({ busca, categoria, max_preco }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const catalogIds = await getCatalogIds(db, agentContext.agent_id)

      if (catalogIds === null) {
        return { sucesso: true, dados: { produtos: [], total: 0, mensagem: "Catalogo ainda nao configurado." } }
      }
      if (catalogIds.length === 0) {
        return { sucesso: true, dados: { produtos: [], total: 0, mensagem: "Nenhum catalogo vinculado a este agente." } }
      }

      // Build dynamic query
      const conditions: string[] = [
        `catalog_id = ANY($1)`,
        `active = true`,
      ]
      const params: any[] = [catalogIds]
      let paramIdx = 2

      if (categoria) {
        conditions.push(`category = $${paramIdx}`)
        params.push(categoria)
        paramIdx++
      }
      if (max_preco !== undefined) {
        conditions.push(`price <= $${paramIdx}`)
        params.push(max_preco)
        paramIdx++
      }
      if (busca) {
        conditions.push(`(name ILIKE $${paramIdx} OR description ILIKE $${paramIdx})`)
        params.push(`%${busca}%`)
        paramIdx++
      }

      const result = await db.query(
        `SELECT id, name, description, price, stock, category
         FROM catalog_products
         WHERE ${conditions.join(" AND ")}
         ORDER BY name
         LIMIT 30`,
        params
      )

      return { sucesso: true, dados: { produtos: result.rows, total: result.rows.length } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar catalogo: ${String(e)}` }
    }
  },
})
