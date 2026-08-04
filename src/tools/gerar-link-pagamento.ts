import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const gerarLinkPagamento = tool({
  description: `Gera um link de pagamento para cobrar o cliente.
Use quando o cliente confirmar um pedido e estiver pronto para pagar.
Requer valor e descricao do que esta sendo cobrado.`,

  parameters: z.object({
    valor:      z.number().positive().describe("Valor em reais (ex: 49.90)"),
    descricao:  z.string().min(3).max(200).describe("Descricao do que esta sendo cobrado"),
    referencia: z.string().optional().describe("Codigo de referencia interno opcional"),
  }),

  execute: async ({ valor, descricao, referencia }, options: any) => {
    const { agentContext, db } = options as ToolExtras
    try {
      const configResult = await db.query(
        `SELECT provider, access_token, pix_key FROM payment_config WHERE agent_id = $1`,
        [agentContext.agent_id]
      )
      const config = configResult.rows[0]

      if (!config?.access_token) {
        const pixKey = config?.pix_key
        if (!pixKey) return { sucesso: false, erro: "Pagamento nao configurado. Configure uma chave PIX ou integre o MercadoPago nas configuracoes." }
        return {
          sucesso: true,
          dados: { tipo: "pix_manual", chave_pix: pixKey, valor: valor.toFixed(2), descricao, instrucao: `Realize o PIX de R$ ${valor.toFixed(2)} para a chave: ${pixKey}. Descricao: ${descricao}` },
        }
      }

      const mpRes = await fetch("https://api.mercadopago.com/checkout/preferences", {
        method:  "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${config.access_token}` },
        body:    JSON.stringify({
          items: [{ title: descricao, quantity: 1, unit_price: valor, currency_id: "BRL" }],
          external_reference: referencia ?? agentContext.remote_jid,
          metadata: { agent_id: agentContext.agent_id, remote_jid: agentContext.remote_jid },
        }),
      })

      if (!mpRes.ok) return { sucesso: false, erro: "Erro ao gerar link de pagamento. Tente novamente." }

      const mp = await mpRes.json()
      return { sucesso: true, dados: { tipo: "mercadopago", link: mp.init_point, link_mobile: mp.sandbox_init_point, valor: valor.toFixed(2), descricao, expira_em: mp.date_of_expiration } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao gerar pagamento: ${String(e)}` }
    }
  },
})
