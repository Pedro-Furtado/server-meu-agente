// src/tools/types.ts
import type pg from "pg"

export type AgentContext = {
  agent_id:       string
  user_id:        string
  instance_id:    string
  instance_name:  string
  instance_token: string  // Evolution GO instance token
  remote_jid:     string
  telefone:       string
  api_url:        string
  api_key:        string  // Global API key (fallback)
}

export type ToolExtras = {
  agentContext: AgentContext
  db:           pg.Pool
}

export type ToolResult<T = unknown> =
  | { sucesso: true;  dados: T }
  | { sucesso: false; erro: string }
