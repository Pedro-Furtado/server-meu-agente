// src/flow.ts — Flow data types and script generation for system prompt injection (legacy)

export type StepType = "mensagem" | "pergunta_aberta" | "menu" | "encerrar"

export interface FlowMenuOption { id: string; label: string }

export interface FlowStep {
  id:       string
  type:     StepType
  text:     string
  options?: FlowMenuOption[]
}

export interface FlowBloco {
  id:    string
  label: string
  steps: FlowStep[]
}

export interface FlowOpcao {
  id:      string
  label:   string
  blockId: string
}

export interface FlowData {
  menuInicial: {
    text:    string
    options: FlowOpcao[]
  }
  blocos: FlowBloco[]
}

export function flowToScript(flow: FlowData): string {
  const hasMenu   = flow.menuInicial.options.length > 0
  const hasBlocos = flow.blocos.length > 0
  if (!hasMenu && !hasBlocos && !flow.menuInicial.text) return ""

  const lines: string[] = []

  lines.push("\n\n---")
  lines.push("## FLUXO DE ATENDIMENTO OBRIGATORIO")
  lines.push("Siga RIGOROSAMENTE este roteiro. Nao pule etapas. Nao invente respostas fora do script.\n")

  if (flow.menuInicial.text || hasMenu) {
    lines.push(`ABERTURA: ${flow.menuInicial.text || "Cumprimente e apresente as opcoes ao cliente."}`)
    if (hasMenu) {
      flow.menuInicial.options.forEach((opt) => lines.push(`- ${opt.label}`))
    }
    lines.push("")
  }

  for (const bloco of flow.blocos) {
    if (bloco.steps.length === 0) continue
    const linked = flow.menuInicial.options
      .filter((opt) => opt.blockId === bloco.id)
      .map((opt) => `"${opt.label}"`)

    if (linked.length > 0) {
      lines.push(`---\nSE O CLIENTE ESCOLHER ${linked.join(" ou ")}:`)
    } else {
      lines.push(`---\n${bloco.label}:`)
    }

    bloco.steps.forEach((step, i) => {
      const n = i + 1
      switch (step.type) {
        case "mensagem":
          lines.push(`${n}. Diga: "${step.text}"`)
          break
        case "pergunta_aberta":
          lines.push(`${n}. Pergunte ao cliente: "${step.text}"`)
          break
        case "menu":
          lines.push(`${n}. Pergunte: "${step.text}"`)
          step.options?.forEach((opt) => lines.push(`   - ${opt.label}`))
          break
        case "encerrar":
          lines.push(`${n}. Encerre o atendimento educadamente.`)
          break
      }
    })

    lines.push("")
  }

  lines.push("DICA: Use {nome} para personalizar mensagens quando souber o nome do cliente.")
  lines.push("---")

  return lines.join("\n")
}
