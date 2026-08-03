// src/env.ts — Typed environment variables

function required(name: string): string {
  const val = process.env[name]
  if (!val) throw new Error(`[env] Missing required env var: ${name}`)
  return val
}

function optional(name: string): string | null {
  return process.env[name] ?? null
}

export const env = {
  // Server
  PORT: parseInt(process.env.PORT ?? "3000", 10),

  // Identity — this server's owner on the platform
  USER_ID:          required("USER_ID"),
  PLATFORM_API_KEY: required("PLATFORM_API_KEY"),
  PLATFORM_URL:     required("PLATFORM_URL"),

  // Postgres (Railway internal)
  DATABASE_URL: required("DATABASE_URL"),

  // Evolution GO API
  EVOLUTION_API_URL: required("EVOLUTION_API_URL"),
  EVOLUTION_API_KEY: required("EVOLUTION_API_KEY"),

  // OpenAI (optional at startup — resolved at runtime via platform)
  OPENAI_API_KEY: optional("OPENAI_API_KEY"),

  // Redis (optional — falls back if unavailable)
  REDIS_URL: optional("REDIS_URL"),

  // Debounce window in ms
  DEBOUNCE_MS: parseInt(process.env.DEBOUNCE_MS ?? "8000", 10),
}
