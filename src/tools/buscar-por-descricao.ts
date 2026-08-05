import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const buscarProdutoPorDescricao = tool({
  description: `Busca produtos por caracteristicas ou descricao em linguagem natural.
Use quando o cliente descrever o que quer sem saber o nome exato:
"quero algo azul", "tenis para corrida", "presente para mulher ate R$100".`,

  parameters: z.object({
    descricao: z.string().min(3).describe("Descricao do produto em linguagem natural"),
    max_preco: z.number().optional().describe("Preco maximo em reais"),
    limite:    z.number().int().min(1).max(10).default(5).describe("Numero maximo de resultados"),
  }),

  execute: async ({ descricao, max_preco, limite }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      // Get catalog IDs linked to this agent
      const catResult = await db.query(
        `SELECT id FROM catalogs WHERE agent_ids @> $1::jsonb AND active = true`,
        [JSON.stringify([agentContext.agent_id])]
      )
      const catalogIds = catResult.rows.map((c: any) => c.id)

      if (catalogIds.length === 0) return { sucesso: true, dados: { produtos: [], mensagem: "Nenhum catalogo vinculado." } }

      // Stopwords PT
      const STOPWORDS = new Set([
        "para","com","sem","uma","uns","umas","por","ate","que","nao","sim","como",
        "mais","mas","bem","foi","ser","ter","seu","sua","seus","suas","meu","minha",
        "ele","ela","eles","elas","voce","nos","aos","dos","das","nas",
        "num","numa","isso","esse","esta","este","aqui","ali","onde","quando",
        "algo","quer","quero","procuro","preciso","busco","tem","qual","quais",
      ])

      const palavras = descricao
        .toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
        .slice(0, 6)

      if (palavras.length === 0) return { sucesso: true, dados: { produtos: [], total: 0 } }

      // Build OR conditions for each keyword across name, description, category
      const conditions: string[] = [`catalog_id = ANY($1)`, `active = true`]
      const params: any[] = [catalogIds]
      let paramIdx = 2

      if (max_preco !== undefined) {
        conditions.push(`price <= $${paramIdx}`)
        params.push(max_preco)
        paramIdx++
      }

      const orParts: string[] = []
      for (const p of palavras) {
        orParts.push(`name ILIKE $${paramIdx}`)
        orParts.push(`description ILIKE $${paramIdx}`)
        orParts.push(`category ILIKE $${paramIdx}`)
        params.push(`%${p}%`)
        paramIdx++
      }

      conditions.push(`(${orParts.join(" OR ")})`)

      const result = await db.query(
        `SELECT id, name, description, price, stock, category
         FROM catalog_products
         WHERE ${conditions.join(" AND ")}
         LIMIT $${paramIdx}`,
        [...params, limite]
      )

      return { sucesso: true, dados: { produtos: result.rows, total: result.rows.length } }
    } catch (e) {
      return { sucesso: false, erro: `Erro na busca por descricao: ${String(e)}` }
    }
  },
})
