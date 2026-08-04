import { tool } from "ai"
import { z } from "zod"
import type { ToolExtras } from "./types.js"

export const buscarHistoricoCliente = tool({
  description: `Busca mensagens anteriores da conversa com este cliente na Evolution API.
Use quando precisar de contexto de conversas passadas que nao estao no historico atual.
Retorna as mensagens mais recentes em ordem cronologica.`,

  parameters: z.object({
    limite: z.number().int().min(5).max(30).default(15).describe("Quantidade de mensagens a buscar (5-30)"),
  }),

  execute: async ({ limite }, options: any) => {
    const { agentContext } = options as ToolExtras
    try {
      const res = await fetch(`${agentContext.api_url}/chat/findMessages/${agentContext.instance_name}`, {
        method:  "POST",
        headers: { "Content-Type": "application/json", apikey: agentContext.instance_token },
        body:    JSON.stringify({
          where: { key: { path: ["remoteJid"], string_contains: agentContext.telefone } },
          limit: limite + 5,
          order: [["messageTimestamp", "DESC"]],
        }),
      })

      if (!res.ok) return { sucesso: false, erro: "Nao foi possivel buscar historico" }

      const raw  = await res.json()
      const msgs: any[] = raw?.messages?.records ?? (Array.isArray(raw) ? raw : [])

      const historico = msgs
        .sort((a: any, b: any) => (a.messageTimestamp ?? 0) - (b.messageTimestamp ?? 0))
        .slice(-limite)
        .map((m: any) => ({
          de:      m.key?.fromMe ? "agente" : "cliente",
          texto:   (m.message?.conversation || m.message?.extendedTextMessage?.text || "").trim(),
          horario: m.messageTimestamp,
        }))
        .filter((m: any) => m.texto)

      return { sucesso: true, dados: { mensagens: historico, total: historico.length } }
    } catch (e) {
      return { sucesso: false, erro: `Erro ao buscar historico: ${String(e)}` }
    }
  },
})
