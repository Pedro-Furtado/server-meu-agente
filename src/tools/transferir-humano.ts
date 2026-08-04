import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const transferirParaHumano = tool({
  description: `Transfere o atendimento para um humano e desativa o agente para este contato.
Use quando:
- o cliente pedir explicitamente para falar com uma pessoa
- a situacao for muito complexa ou sensivel para o agente resolver
- houver reclamacao grave, emergencia ou ameaca
Apos transferir, o agente NAO responde mais a este contato ate ser reativado manualmente.`,

  parameters: z.object({
    motivo:   z.string().describe("Motivo da transferencia — apenas para log interno, nunca enviado ao cliente"),
    mensagem: z.string().describe(
      "Mensagem de despedida enviada ao cliente. Deve ser natural, em 1a ou 2a pessoa. " +
      "Informe que um atendente ira continuar. Ex: 'Ja anotei tudo! Um atendente vai entrar em contato em breve.'"
    ),
  }),

  execute: async ({ motivo, mensagem }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      await db.query(
        `INSERT INTO chat_controls (instance_id, remote_jid, is_active, contact_name)
         VALUES ($1, $2, false, NULL)
         ON CONFLICT (instance_id, remote_jid)
         DO UPDATE SET is_active = false`,
        [agentContext.instance_id, agentContext.remote_jid]
      )

      await fetch(`${agentContext.api_url}/send/text`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
        body:    JSON.stringify({ number: agentContext.remote_jid, text: mensagem }),
      })

      return { sucesso: true, dados: { transferido: true, motivo, contato: agentContext.telefone } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao transferir: ${String(e)}` }
    }
  },
})
