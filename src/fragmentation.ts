// src/fragmentation.ts — Message fragmentation for natural WhatsApp UX
import { sendText, sendPresence } from "./evolution.js"

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function fragmentarTexto(texto: string): string[] {
  const MAX = 800
  const paragraphs = texto.split(/\n\n+/)
  const frags: string[] = []
  let current = ""

  for (const p of paragraphs) {
    if (current && current.length + p.length + 2 > MAX) {
      frags.push(current.trim())
      current = p
    } else {
      current = current ? current + "\n\n" + p : p
    }
  }
  if (current.trim()) frags.push(current.trim())

  return frags.length > 0 ? frags : [texto]
}

export function calcularDelayDigitacao(texto: string, velocidade: "rapida" | "normal" | "lenta" = "normal"): number {
  const base = { rapida: 30, normal: 50, lenta: 70 }[velocidade]
  const delay = Math.min(texto.length * base, 4000)
  return Math.max(delay, 500)
}

export async function sendWithFragmentation(
  instanceName: string,
  remoteJid: string,
  texto: string,
  token?: string
): Promise<boolean> {
  const fragmentos = fragmentarTexto(texto)
  let allSent = true

  for (const frag of fragmentos) {
    if (!frag.trim()) continue

    if (fragmentos.length > 1) {
      await sendPresence(instanceName, remoteJid, "composing", token)
      await sleep(calcularDelayDigitacao(frag, "normal"))
    }

    const ok = await sendText(instanceName, remoteJid, frag, token)
    if (!ok) allSent = false

    if (fragmentos.length > 1) await sleep(300)
  }

  return allSent
}
