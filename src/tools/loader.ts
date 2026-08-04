// src/tools/loader.ts — Loads tools for an agent with context injection and logging
import type pg from "pg"
import { TOOL_REGISTRY, TOOLS_COMUNS, type ToolName } from "./index.js"
import { getToolsForCapabilities } from "./capabilities.js"
import type { AgentContext, ToolExtras } from "./types.js"
import { fetchCapabilities, logToolExecution } from "../platform.js"

export async function loadToolsForAgent(
  agentId: string,
  ctx:     AgentContext,
  db:      pg.Pool
): Promise<{ tools: Record<string, any>; capabilityIds: string[] }> {
  // 1. Fetch active capabilities from platform API
  const capabilityIds         = await fetchCapabilities(agentId)
  const toolsFromCapabilities = getToolsForCapabilities(capabilityIds)

  // 2. Merge with always-on tools
  const nomes = new Set<ToolName>([...TOOLS_COMUNS, ...toolsFromCapabilities])

  // 3. Wrap each tool with context injection + logging
  const tools: Record<string, any> = {}
  for (const nome of nomes) {
    const baseTool = TOOL_REGISTRY[nome]
    if (!baseTool) continue
    tools[nome] = wrapWithContext(baseTool, nome, ctx, agentId, db)
  }

  return { tools, capabilityIds }
}

function wrapWithContext(
  baseTool: any,
  nome:     string,
  ctx:      AgentContext,
  agentId:  string,
  db:       pg.Pool
): any {
  return {
    ...baseTool,
    execute: async (params: any, _extras?: any) => {
      const inicio = Date.now()
      let resultado: any
      let erroMsg: string | null = null

      try {
        resultado = await baseTool.execute(params, { agentContext: ctx, db } as ToolExtras)
      } catch (e) {
        erroMsg   = String(e)
        resultado = { sucesso: false, erro: "Erro interno na execucao da tool." }
      }

      logToolExecution({
        agentId,
        remoteJid:  ctx.remote_jid,
        toolName:   nome,
        parameters: params,
        result:     resultado,
        durationMs: Date.now() - inicio,
      })

      return resultado
    },
  }
}
