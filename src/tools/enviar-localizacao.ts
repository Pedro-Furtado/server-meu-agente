import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const enviarLocalizacao = tool({
  description: `Envia uma localizacao/mapa para o contato via WhatsApp.
Use quando o cliente precisar do endereco fisico do estabelecimento.
Exige latitude e longitude — nao aceita texto de endereco.`,

  parameters: z.object({
    latitude:  z.number().min(-90).max(90).describe("Latitude da localizacao"),
    longitude: z.number().min(-180).max(180).describe("Longitude da localizacao"),
    nome:      z.string().optional().describe("Nome do local (ex: 'Nossa loja centro')"),
    endereco:  z.string().optional().describe("Endereco textual opcional"),
  }),

  execute: async ({ latitude, longitude, nome, endereco }, options: any) => {
    const { agentContext } = options as ToolExtras
    try {
      const res = await fetch(`${agentContext.api_url}/send/location`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
        body:    JSON.stringify({ number: agentContext.remote_jid, latitude, longitude, name: nome ?? "", address: endereco ?? "" }),
      })
      if (!res.ok) return { sucesso: false, erro: `Falha ao enviar localizacao: ${await res.text()}` }
      return { sucesso: true, dados: { latitude, longitude } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao enviar localizacao: ${String(e)}` }
    }
  },
})
