import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const enviarImagem = tool({
  description: `Envia uma imagem para o contato via WhatsApp.
Use para enviar fotos de produtos, catalogos, cardapios ou qualquer imagem relevante.
A imagem deve ser uma URL publica acessivel.`,

  parameters: z.object({
    url:     z.string().url().describe("URL publica da imagem (jpg, png, webp, gif)"),
    legenda: z.string().max(1000).optional().describe("Texto de legenda opcional abaixo da imagem"),
  }),

  execute: async ({ url, legenda }, options: any) => {
    const { agentContext } = options as ToolExtras
    try {
      const res = await fetch(`${agentContext.api_url}/send/media`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
        body:    JSON.stringify({ number: agentContext.remote_jid, mediatype: "image", media: url, caption: legenda ?? "" }),
      })
      if (!res.ok) return { sucesso: false, erro: `Falha ao enviar imagem: ${await res.text()}` }
      return { sucesso: true, dados: { imagem_enviada: url } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao enviar imagem: ${String(e)}` }
    }
  },
})
