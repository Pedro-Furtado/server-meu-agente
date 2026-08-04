import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const consultarFaq = tool({
  description: `Consulta a base de conhecimento (FAQ) cadastrada pelo dono do agente.
Use quando o cliente fizer uma pergunta que pode ter resposta pre-definida:
- "Qual o horario de funcionamento?"
- "Voces entregam em qual regiao?"
- "Como funciona a garantia?"`,

  parameters: z.object({
    pergunta: z.string().min(5).describe("A pergunta do cliente para buscar no FAQ"),
  }),

  execute: async ({ pergunta }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const palavras = pergunta.toLowerCase().replace(/[?!.,;]/g, "").split(/\s+/).filter((w) => w.length > 3).slice(0, 5)

      if (palavras.length === 0) return { sucesso: true, dados: { resultados: [], total: 0 } }

      // Build OR conditions for keyword matching
      const conditions = palavras.flatMap((p, i) => [
        `question ILIKE $${i * 2 + 2}`,
        `answer ILIKE $${i * 2 + 3}`,
      ])
      const params = palavras.flatMap((p) => [`%${p}%`, `%${p}%`])

      const result = await db.query(
        `SELECT id, question, answer, keywords
         FROM agent_faq
         WHERE agent_id = $1 AND (${conditions.join(" OR ")})
         LIMIT 3`,
        [agentContext.agent_id, ...params]
      )

      const resultados = result.rows.map((r: any) => ({ pergunta: r.question, resposta: r.answer }))
      return { sucesso: true, dados: { resultados, total: resultados.length } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar FAQ: ${String(e)}` }
    }
  },
})
