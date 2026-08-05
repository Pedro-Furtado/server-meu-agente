// src/evolution.ts — Evolution GO API helpers
import { env } from "./env.js"
import { log } from "./logger.js"

function makeHeaders(token?: string) {
  return {
    "Content-Type": "application/json",
    apikey: token ?? env.EVOLUTION_API_KEY,
  }
}

// -- Send text message --------------------------------------------------------

export async function sendText(
  instanceName: string,
  number: string,
  text: string,
  token?: string
): Promise<boolean> {
  const res = await fetch(`${env.EVOLUTION_API_URL}/send/text`, {
    method: "POST",
    headers: makeHeaders(token),
    body: JSON.stringify({ number, text }),
  })
  if (!res.ok) log.error("evolution", `sendText failed: ${await res.text()}`)
  return res.ok
}

// -- Send presence (composing/paused) -----------------------------------------

export async function sendPresence(
  instanceName: string,
  number: string,
  state: "composing" | "paused" = "composing",
  token?: string
): Promise<void> {
  try {
    await fetch(`${env.EVOLUTION_API_URL}/message/presence`, {
      method: "POST",
      headers: makeHeaders(token),
      body: JSON.stringify({ number, state, delay: 1200 }),
    })
  } catch { /* non-fatal */ }
}

// -- Send media (image/audio) -------------------------------------------------

export async function sendMedia(
  instanceName: string,
  number: string,
  mediatype: "image" | "audio" | "video" | "document",
  media: string,
  caption?: string,
  token?: string
): Promise<boolean> {
  const body: Record<string, unknown> = { number, mediatype, media }
  if (caption) body.caption = caption

  const res = await fetch(`${env.EVOLUTION_API_URL}/send/media`, {
    method: "POST",
    headers: makeHeaders(token),
    body: JSON.stringify(body),
  })
  if (!res.ok) log.error("evolution", `sendMedia failed: ${await res.text()}`)
  return res.ok
}

// -- Send location ------------------------------------------------------------

export async function sendLocation(
  instanceName: string,
  number: string,
  latitude: number,
  longitude: number,
  name?: string,
  address?: string,
  token?: string
): Promise<boolean> {
  const res = await fetch(`${env.EVOLUTION_API_URL}/send/location`, {
    method: "POST",
    headers: makeHeaders(token),
    body: JSON.stringify({ number, latitude, longitude, name: name ?? "", address: address ?? "" }),
  })
  if (!res.ok) log.error("evolution", `sendLocation failed: ${await res.text()}`)
  return res.ok
}

// -- Send button message ------------------------------------------------------

export async function sendButton(
  instanceName: string,
  number: string,
  title: string,
  description: string,
  footer: string,
  buttons: Array<{
    type: "reply" | "url" | "call" | "copy" | "pix"
    displayText: string
    id?: string
    url?: string
    phoneNumber?: string
    copyCode?: string
    key?: string
    keyType?: string
    name?: string
    currency?: string
  }>,
  token?: string
): Promise<boolean> {
  const res = await fetch(`${env.EVOLUTION_API_URL}/send/button`, {
    method: "POST",
    headers: makeHeaders(token),
    body: JSON.stringify({
      number,
      title,
      description,
      footer: footer || " ",
      buttons: buttons.map((b) => ({
        type: b.type,
        displayText: b.displayText,
        id: b.id,
        url: b.url,
        phoneNumber: b.phoneNumber,
        copyCode: b.copyCode,
        key: b.key,
        keyType: b.keyType,
        name: b.name,
        currency: b.currency ?? "BRL",
      })),
    }),
  })
  if (!res.ok) log.error("evolution", `sendButton failed: ${await res.text()}`)
  return res.ok
}

// -- Parse incoming webhook payload (Evolution GO format) ---------------------

export interface ParsedMessage {
  event: string
  instanceName: string
  remoteJid: string
  pushName: string
  messageId: string
  isFromMe: boolean
  isGroup: boolean
  timestamp: number | string
  text: string
  audioBase64: string | null
  audioMimetype: string | null
  imageBase64: string | null
  imageCaption: string | null
}

export function parseGoPayload(body: unknown, fallbackInstance?: string): ParsedMessage | null {
  const payload = body as Record<string, unknown>
  if (!payload) return null

  const event = (payload.event ?? payload.Event ?? "") as string
  if (event !== "Message") return null

  const instance = (payload.instance ?? payload.Instance ?? payload.instanceName ?? payload.InstanceName ?? fallbackInstance ?? "") as string
  const data = payload.data as Record<string, unknown>
  if (!data) return null

  const info = data.Info as Record<string, unknown>
  if (!info) return null

  const isFromMe = !!(info.IsFromMe ?? info.isFromMe)
  const isGroup = !!(info.IsGroup ?? info.isGroup)
  if (isFromMe || isGroup) return null

  const remoteJid = (info.Chat ?? info.chat ?? "") as string
  if (!remoteJid) return null

  const msg = data.Message as Record<string, unknown> ?? {}

  // Text — check both cases (GO can vary)
  // Button responses come as buttonsResponseMessage or templateButtonReplyMessage
  const btnResponse = (msg.buttonsResponseMessage ?? msg.ButtonsResponseMessage) as Record<string, unknown> | null
  const tplBtnReply = (msg.templateButtonReplyMessage ?? msg.TemplateButtonReplyMessage) as Record<string, unknown> | null

  // Button click response — Evolution GO nests inside Response.SelectedDisplayText
  const btnResponseInner = (btnResponse?.Response ?? btnResponse?.response) as Record<string, unknown> | null
  const tplBtnReplyInner = (tplBtnReply?.Response ?? tplBtnReply?.response) as Record<string, unknown> | null

  const text = (
    // Button click: Response.SelectedDisplayText (Evolution GO PascalCase)
    btnResponseInner?.SelectedDisplayText ??
    btnResponseInner?.selectedDisplayText ??
    // Fallback: flat fields (other implementations)
    btnResponse?.selectedDisplayText ??
    btnResponse?.SelectedDisplayText ??
    btnResponse?.selectedId ??
    btnResponse?.SelectedId ??
    // Template button reply
    tplBtnReplyInner?.SelectedDisplayText ??
    tplBtnReplyInner?.selectedDisplayText ??
    tplBtnReply?.selectedDisplayText ??
    tplBtnReply?.selectedId ??
    // Regular text
    (msg.conversation ?? msg.Conversation) as string ??
    (msg.extendedTextMessage as Record<string, unknown>)?.text ??
    (msg.ExtendedTextMessage as Record<string, unknown>)?.Text ??
    ""
  ) as string

  // Audio — base64 inline in GO
  const audioMsg = (msg.audioMessage ?? msg.AudioMessage ?? msg.pttMessage ?? msg.PttMessage) as Record<string, unknown> | null
  const audioBase64 = audioMsg ? ((data.base64 ?? audioMsg.base64 ?? null) as string | null) : null
  const audioMimetype = audioMsg ? ((audioMsg.mimetype ?? audioMsg.Mimetype ?? "audio/ogg") as string) : null

  // Image — base64 inline in GO
  const imageMsg = (msg.imageMessage ?? msg.ImageMessage) as Record<string, unknown> | null
  const imageBase64 = imageMsg ? ((data.base64 ?? imageMsg.base64 ?? null) as string | null) : null
  const imageCaption = imageMsg ? ((imageMsg.caption ?? imageMsg.Caption ?? null) as string | null) : null

  const hasContent = text.trim() || audioBase64 || imageBase64
  if (!hasContent) {
    // Log unrecognized message types for debugging
    const msgKeys = Object.keys(msg).filter((k) => k !== "messageContextInfo" && k !== "MessageContextInfo")
    if (msgKeys.length > 0) {
      log.debug("evolution", `unhandled message type — keys: [${msgKeys.join(", ")}]`)
    }
    return null
  }

  // Filter old messages (>90s) — only if we have a numeric epoch
  const rawTs = info.Timestamp ?? info.timestamp ?? 0
  let timestamp: number | string = 0
  if (typeof rawTs === "number") {
    timestamp = rawTs
  } else if (typeof rawTs === "string") {
    const parsed = new Date(rawTs).getTime()
    timestamp = !isNaN(parsed) ? rawTs : 0
  }

  if (typeof timestamp === "number" && timestamp > 0) {
    const now = Math.floor(Date.now() / 1000)
    if (now - timestamp > 90) return null
  }

  return {
    event,
    instanceName: instance,
    remoteJid,
    pushName: (info.PushName ?? info.pushName ?? "") as string,
    messageId: (info.ID ?? info.id ?? "") as string,
    isFromMe,
    isGroup,
    timestamp,
    text: text.trim(),
    audioBase64,
    audioMimetype,
    imageBase64,
    imageCaption,
  }
}
