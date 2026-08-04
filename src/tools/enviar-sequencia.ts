import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"
import { calcularDelayDigitacao, sleep } from "./formatadores.js"

export const enviarSequenciaMensagens = tool({
  description: `Envia multiplas mensagens em sequencia com delay realista entre elas.
Use quando a resposta tem varias partes que ficam melhor separadas:
- cumprimento + resposta + follow-up
- listas longas divididas em blocos
- perguntas de acompanhamento apos a resposta principal
Limite: 4 mensagens por chamada. Nao use para mensagem unica — prefira enviarMensagem.`,

  parameters: z.object({
    mensagens:  z.array(z.string().min(1)).min(2).max(4).describe("Lista de mensagens para enviar em ordem"),
    velocidade: z.enum(["rapida", "normal", "lenta"]).default("normal")
      .describe("rapida=~1s, normal=~2s, lenta=~3s entre mensagens"),
  }),

  execute: async ({ mensagens, velocidade }, options: any) => {
    const { agentContext } = options as ToolExtras
    const enviadas: string[] = []

    for (const texto of mensagens) {
      try {
        await fetch(`${agentContext.api_url}/message/presence`, {
          method:  "POST",
          headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
          body:    JSON.stringify({ number: agentContext.remote_jid, options: { presence: "composing" } }),
        })
      } catch { /* nao-fatal */ }

      await sleep(calcularDelayDigitacao(texto, velocidade))

      const res = await fetch(`${agentContext.api_url}/send/text`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
        body:    JSON.stringify({ number: agentContext.remote_jid, text: texto }),
      })

      if (!res.ok) {
        return { sucesso: false, erro: `Falha ao enviar mensagem ${enviadas.length + 1}: ${await res.text()}`, parcial: enviadas }
      }

      enviadas.push(texto.slice(0, 30) + "...")
      await sleep(300)
    }

    return { sucesso: true, dados: { total: enviadas.length, enviadas } }
  },
})
