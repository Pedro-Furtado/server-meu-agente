import { tool } from "ai"
import { z } from "zod"

export const encerrarConversa = tool({
  description: `Sinaliza que a conversa foi concluida com sucesso.
Use no final de um atendimento resolvido para indicar ao sistema que o fluxo terminou.
Nao bloqueia futuras mensagens do contato — apenas registra o encerramento.
NAO use se o cliente provavelmente vai responder novamente em breve.`,

  parameters: z.object({
    resumo: z.string().optional().describe("Resumo opcional do que foi resolvido"),
  }),

  execute: async ({ resumo }) => {
    return { sucesso: true, dados: { encerrado: true, resumo: resumo ?? "Atendimento concluido" } }
  },
})
