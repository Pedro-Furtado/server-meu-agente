// src/tools/capabilities.ts — Maps capability IDs to tool names
import type { ToolName } from "./index.js"

const CAPABILITY_MAP: Record<string, ToolName[]> = {
  comunicacao_rica:     ["enviarLocalizacao"],
  captar_leads:         ["consultarQuestoesIniciais", "salvarInformacaoCliente", "consultarDadosCliente", "usarTelefoneDoContato"],
  memoria_cliente:      ["salvarInformacaoCliente", "consultarDadosCliente", "usarTelefoneDoContato"],
  vendas_catalogo:      ["consultarCatalogo", "consultarEstoque", "buscarProdutoPorDescricao"],
  agendamento:          ["consultarHorariosDisponiveis", "agendarCompromisso", "cancelarCompromisso"],
  pagamentos:           ["gerarLinkPagamento", "consultarStatusPagamento"],
  base_conhecimento:    ["consultarFaq"],
  controle_atendimento: ["encerrarConversa", "marcarParaFollowUp"],
}

export function getToolsForCapabilities(capabilityIds: string[]): ToolName[] {
  const toolSet = new Set<ToolName>()
  for (const id of capabilityIds) {
    const tools = CAPABILITY_MAP[id]
    if (tools) tools.forEach((t) => toolSet.add(t))
  }
  return Array.from(toolSet)
}
