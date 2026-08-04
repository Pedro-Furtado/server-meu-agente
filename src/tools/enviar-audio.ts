import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const enviarAudio = tool({
  description: `Envia um audio para o contato via WhatsApp.
Use quando tiver uma URL de audio relevante para compartilhar (ex: instrucoes gravadas).
A URL deve ser um arquivo de audio publico (mp3, ogg, opus).`,

  parameters: z.object({
    url: z.string().url().describe("URL publica do arquivo de audio"),
  }),

  execute: async ({ url }, options: any) => {
    const { agentContext } = options as ToolExtras
    try {
      const res = await fetch(`${agentContext.api_url}/send/media`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
        body:    JSON.stringify({ number: agentContext.remote_jid, mediatype: "audio", media: url }),
      })
      if (!res.ok) return { sucesso: false, erro: `Falha ao enviar audio: ${await res.text()}` }
      return { sucesso: true, dados: { audio_enviado: url } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao enviar audio: ${String(e)}` }
    }
  },
})
