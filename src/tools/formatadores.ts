// src/tools/formatadores.ts

export function markdownParaWhatsApp(texto: string): string {
  return texto
    .replace(/\*\*(.*?)\*\*/g, "*$1*")
    .replace(/__(.*?)__/g, "_$1_")
    .replace(/^#+\s+(.*)$/gm, "*$1*")
    .replace(/`{3}([\s\S]*?)`{3}/g, "```$1```")
    .replace(/`(.*?)`/g, "```$1```")
}

export function fragmentarTexto(texto: string): string[] {
  const limpo = texto.trim()

  if (limpo.includes("\n\n")) {
    const partes = limpo.split(/\n\n+/).map((p) => p.trim()).filter(Boolean)
    if (partes.length > 1) return partes.slice(0, 4)
  }

  if (limpo.length > 300) {
    const sentencas = limpo.match(/[^.!?]+[.!?]+/g) ?? [limpo]
    const partes: string[] = []
    let bloco = ""
    for (const s of sentencas) {
      if ((bloco + s).length > 280 && bloco) {
        partes.push(bloco.trim())
        bloco = s
      } else {
        bloco += s
      }
    }
    if (bloco.trim()) partes.push(bloco.trim())
    if (partes.length > 1) return partes.slice(0, 4)
  }

  return [limpo]
}

export function calcularDelayDigitacao(texto: string, velocidade: "rapida" | "normal" | "lenta"): number {
  const base = { rapida: 800, normal: 1500, lenta: 2500 }
  const extra = Math.min(texto.length * 10, 1500)
  return base[velocidade] + extra
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
