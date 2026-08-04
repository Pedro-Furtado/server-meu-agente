import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const consultarStatusPagamento = tool({
  description: `Verifica o status de um pagamento gerado anteriormente.
Use quando o cliente disser que ja pagou e voce precisar confirmar.`,

  parameters: z.object({
    payment_id: z.string().optional().describe("ID do pagamento no MercadoPago"),
    referencia: z.string().optional().describe("Referencia externa usada ao criar o link"),
  }),

  execute: async ({ payment_id, referencia }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      if (!payment_id && !referencia) return { sucesso: false, erro: "Informe o ID do pagamento ou a referencia." }

      const configResult = await db.query(
        `SELECT access_token FROM payment_config WHERE agent_id = $1`,
        [agentContext.agent_id]
      )
      const config = configResult.rows[0]

      if (!config?.access_token) return { sucesso: false, erro: "Integracao de pagamento nao configurada." }

      const url = payment_id
        ? `https://api.mercadopago.com/v1/payments/${payment_id}`
        : `https://api.mercadopago.com/v1/payments/search?external_reference=${encodeURIComponent(referencia!)}&sort=date_created&criteria=desc&range=date_created`

      const res = await fetch(url, { headers: { "Authorization": `Bearer ${config.access_token}` } })
      if (!res.ok) return { sucesso: false, erro: "Nao foi possivel consultar o pagamento." }

      const dados = await res.json()
      const pagamento = dados.results ? dados.results[0] : dados

      if (!pagamento) return { sucesso: true, dados: { status: "nao_encontrado", pago: false } }

      const STATUS_LABELS: Record<string, string> = {
        approved: "aprovado", pending: "pendente", in_process: "em_processamento",
        rejected: "rejeitado", cancelled: "cancelado", refunded: "reembolsado",
      }

      return { sucesso: true, dados: { id: pagamento.id, status: STATUS_LABELS[pagamento.status] ?? pagamento.status, pago: pagamento.status === "approved", valor: pagamento.transaction_amount, descricao: pagamento.description, data_criacao: pagamento.date_created, data_aprovacao: pagamento.date_approved } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao consultar pagamento: ${String(e)}` }
    }
  },
})
