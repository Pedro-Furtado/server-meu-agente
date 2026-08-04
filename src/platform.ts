// src/platform.ts — Platform config + local DB for capabilities and tool-log
import { env } from "./env.js"
import { query, execute } from "./db.js"

const platformFetch = (path: string, opts?: RequestInit) =>
  fetch(`${env.PLATFORM_URL}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.PLATFORM_API_KEY}`,
      ...opts?.headers,
    },
  })

// -- Capabilities (read from local Postgres) ----------------------------------

export async function fetchCapabilities(agentId: string): Promise<string[]> {
  try {
    const rows = await query<{ capability_id: string }>(
      "SELECT capability_id FROM agent_capabilities WHERE agent_id = $1 AND enabled = true",
      [agentId]
    )
    return rows.map((r) => r.capability_id)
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

// -- Tool execution log (write to local Postgres) -----------------------------

export function logToolExecution(data: {
  agentId: string
  remoteJid?: string
  toolName: string
  parameters: unknown
  result: unknown
  durationMs: number
}): void {
  execute(
    `INSERT INTO tool_executions (agent_id, remote_jid, tool_name, parameters, result, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      data.agentId,
      data.remoteJid ?? null,
      data.toolName,
      data.parameters ? JSON.stringify(data.parameters) : null,
      data.result ? JSON.stringify(data.result) : null,
      data.durationMs,
    ]
  ).catch((e) => {
    console.warn("[tool-log] insert failed:", e instanceof Error ? e.message : e)
  })
}
