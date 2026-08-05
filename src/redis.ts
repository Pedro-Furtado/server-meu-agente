// src/redis.ts — Redis client for conversation context
import Redis from "ioredis"
import { env } from "./env.js"
import { log } from "./logger.js"

let redis: Redis | null = null

export function getRedis(): Redis | null {
  if (redis) return redis
  if (!env.REDIS_URL) return null
  try {
    redis = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
      retryStrategy: (times) => (times > 5 ? null : Math.min(times * 200, 2000)),
    })
    redis.connect().catch((e) => {
      log.warn("redis", "connection failed")
      redis = null
    })
    return redis
  } catch {
    return null
  }
}

// -- Conversation context -----------------------------------------------------

export interface ConversationMessage {
  role: "user" | "assistant"
  content: string
  ts: number
}

const CTX_TTL = 60 * 60 * 24 // 24h
const CTX_MAX = 40

export function contextKey(instanceName: string, jid: string): string {
  return `ctx:${instanceName}:${jid}`
}

export async function loadContext(
  r: Redis,
  key: string,
  resetAt: number | null = null
): Promise<ConversationMessage[]> {
  try {
    const raw = await r.get(key)
    if (!raw) return []
    const msgs: ConversationMessage[] = JSON.parse(raw)
    if (resetAt) return msgs.filter((m) => m.ts >= resetAt)
    return msgs
  } catch {
    return []
  }
}

export async function saveContext(
  r: Redis,
  key: string,
  msgs: ConversationMessage[]
): Promise<void> {
  const trimmed = msgs.slice(-CTX_MAX)
  await r.set(key, JSON.stringify(trimmed), "EX", CTX_TTL)
}
