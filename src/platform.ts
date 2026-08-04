// src/platform.ts — Calls to the platform API (capabilities, config, tool-log)
import { env } from "./env.js"

const platformFetch = (path: string, opts?: RequestInit) =>
  fetch(`${env.PLATFORM_URL}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.PLATFORM_API_KEY}`,
      ...opts?.headers,
    },
  })

// -- Capabilities -------------------------------------------------------------

export async function fetchCapabilities(agentId: string): Promise<string[]> {
  try {
    const res = await platformFetch(`/api/agent/capabilities?agent_id=${agentId}&user_id=${env.USER_ID}`)
    if (!res.ok) return []
    const data = await res.json()
    return (data.capabilities ?? []) as string[]
  } catch {
    return []
  }
}

// -- Platform config (OpenAI key) ---------------------------------------------

let configCache: { openaiApiKey: string | null; fetchedAt: number } | null = null
const CONFIG_TTL = 5 * 60 * 1000 // 5 min

export async function getPlatformConfig(): Promise<{ openaiApiKey: string | null }> {
  if (configCache && Date.now() - configCache.fetchedAt < CONFIG_TTL) {
    return { openaiApiKey: configCache.openaiApiKey }
  }
  try {
    const res = await platformFetch(`/api/platform-config?userId=${env.USER_ID}`)
    if (!res.ok) return { openaiApiKey: null }
    const data = await res.json()
    configCache = { openaiApiKey: data.openaiApiKey ?? null, fetchedAt: Date.now() }
    return { openaiApiKey: configCache.openaiApiKey }
  } catch {
    return { openaiApiKey: null }
  }
}

export function invalidatePlatformConfig(): void {
  configCache = null
}

// -- Tool execution log -------------------------------------------------------

export async function logToolExecution(data: {
  agentId: string
  toolName: string
  parameters: unknown
  result: unknown
  durationMs: number
}): Promise<void> {
  try {
    await platformFetch("/api/agent/tool-log", {
      method: "POST",
      body: JSON.stringify({ userId: env.USER_ID, ...data }),
    })
  } catch { /* non-fatal */ }
}
