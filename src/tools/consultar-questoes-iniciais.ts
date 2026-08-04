import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const consultarQuestoesIniciais = tool({
  description: `Verifica quais perguntas de qualificacao o contato ainda nao respondeu.
Use no INICIO da conversa, antes de qualquer outra coisa, para saber se ha perguntas pendentes.

Se retornar perguntas pendentes:
1. Primeiro peca permissao de forma natural antes de fazer qualquer pergunta.
2. So prossiga se o contato concordar.
3. Faca uma pergunta por vez, de forma conversacional.
4. Salve cada resposta com salvarInformacaoCliente usando o field_name como chave.

Se nao houver perguntas pendentes, prossiga normalmente.`,

  parameters: z.object({}),

  execute: async (_params: any, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      // Fetch active intake questions for this agent
      let questions: any[]
      try {
        const qResult = await db.query(
          `SELECT id, question, field_name, order_index
           FROM agent_intake_questions
           WHERE agent_id = $1 AND active = true
           ORDER BY order_index`,
          [agentContext.agent_id]
        )
        questions = qResult.rows
      } catch (e: any) {
        // Table may not exist yet (42P01 = undefined_table)
        if (e.code === "42P01") return { sucesso: true, dados: { pendentes: [] } }
        return { sucesso: false, erro: `Erro ao buscar perguntas: ${String(e)}` }
      }

      if (!questions || questions.length === 0) return { sucesso: true, dados: { pendentes: [] } }

      // Fetch existing lead data
      const leadResult = await db.query(
        `SELECT data FROM leads WHERE agent_id = $1 AND remote_jid = $2`,
        [agentContext.agent_id, agentContext.remote_jid]
      )

      const respondidas = new Set(Object.keys(leadResult.rows[0]?.data ?? {}))
      const pendentes = questions
        .filter((q: any) => !respondidas.has(q.field_name))
        .map((q: any) => ({ pergunta: q.question, field_name: q.field_name }))

      return { sucesso: true, dados: { pendentes, total_pendentes: pendentes.length, total_perguntas: questions.length } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar perguntas: ${String(e)}` }
    }
  },
})
