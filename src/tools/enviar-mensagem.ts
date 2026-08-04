import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const enviarMensagem = tool({
  description: `Envia uma mensagem de texto para o contato atual no WhatsApp.
Use quando precisar responder com uma unica mensagem simples.
Para multiplas partes ou mensagens em sequencia com delay, prefira enviarSequenciaMensagens.
Suporta formatacao WhatsApp: *negrito*, _italico_, ~riscado~.`,

  parameters: z.object({
    texto: z.string().min(1).describe("Texto da mensagem a enviar"),
  }),

  execute: async ({ texto }, options: any) => {
    const { agentContext } = options as ToolExtras
    try {
      const res = await fetch(`${agentContext.api_url}/send/text`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
        body:    JSON.stringify({ number: agentContext.remote_jid, text: texto }),
      })
      if (!res.ok) return { sucesso: false, erro: `Falha ao enviar mensagem: ${await res.text()}` }
      return { sucesso: true, dados: { mensagem_enviada: texto.slice(0, 50) } }
    } catch (e) {
      return { sucesso: false, erro: `Erro de conexao com WhatsApp: ${String(e)}` }
    }
  },
})
