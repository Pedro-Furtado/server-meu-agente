// src/logger.ts — Structured logging with timestamp, level, and context

type LogLevel = "INFO" | "WARN" | "ERROR" | "MSG_IN" | "MSG_OUT" | "TOOL" | "FLOW" | "DEBUG"

const COLORS: Record<LogLevel, string> = {
  INFO:    "\x1b[36m",   // cyan
  WARN:    "\x1b[33m",   // yellow
  ERROR:   "\x1b[31m",   // red
  MSG_IN:  "\x1b[32m",   // green
  MSG_OUT: "\x1b[35m",   // magenta
  TOOL:    "\x1b[34m",   // blue
  FLOW:    "\x1b[33m",   // yellow
  DEBUG:   "\x1b[90m",   // gray
}

const RESET = "\x1b[0m"
const BOLD  = "\x1b[1m"
const DIM   = "\x1b[2m"

function ts(): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmt(level: LogLevel, scope: string, message: string): string {
  const c = COLORS[level]
  return `${DIM}${ts()}${RESET} ${c}${BOLD}[${level}]${RESET} ${c}[${scope}]${RESET} ${message}`
}

function phone(jid: string): string {
  return jid.split("@")[0]
}

export const log = {
  info:  (scope: string, msg: string) => console.log(fmt("INFO", scope, msg)),
  warn:  (scope: string, msg: string) => console.warn(fmt("WARN", scope, msg)),
  error: (scope: string, msg: string, err?: unknown) => {
    const detail = err instanceof Error ? err.message : err ? String(err) : ""
    console.error(fmt("ERROR", scope, detail ? `${msg} — ${detail}` : msg))
  },
  debug: (scope: string, msg: string) => console.log(fmt("DEBUG", scope, msg)),
  tool:  (scope: string, msg: string) => console.log(fmt("TOOL", scope, msg)),
  flow:  (scope: string, msg: string) => console.log(fmt("FLOW", scope, msg)),

  msgIn(jid: string, text: string, type: "texto" | "audio" | "imagem" = "texto") {
    const p = phone(jid)
    const preview = text.length > 120 ? text.slice(0, 120) + "..." : text
    const tag = type !== "texto" ? ` (${type})` : ""
    console.log(fmt("MSG_IN", "msg", `${BOLD}${p}${RESET} ${COLORS.MSG_IN}>>>${RESET} "${preview}"${tag}`))
  },

  msgOut(jid: string, text: string) {
    const p = phone(jid)
    const preview = text.length > 120 ? text.slice(0, 120) + "..." : text
    console.log(fmt("MSG_OUT", "msg", `${BOLD}${p}${RESET} ${COLORS.MSG_OUT}<<<${RESET} "${preview}"`))
  },
}
