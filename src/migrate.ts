// src/migrate.ts — Database migrations for client Postgres
// Run with: node dist/migrate.js
import pg from "pg"

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) {
  console.error("[migrate] DATABASE_URL not set")
  process.exit(1)
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false },
})

const MIGRATIONS = [
  // instances
  `CREATE TABLE IF NOT EXISTS instances (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    evolution_instance_name TEXT UNIQUE,
    status TEXT DEFAULT 'disconnected',
    created_at TIMESTAMPTZ DEFAULT now()
  )`,

  // agents
  `CREATE TABLE IF NOT EXISTS agents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    system_prompt TEXT,
    model TEXT DEFAULT 'gpt-4o-mini',
    temperature REAL DEFAULT 0.7,
    instance_id UUID REFERENCES instances(id) ON DELETE SET NULL,
    active BOOLEAN DEFAULT true,
    auto_reply_all BOOLEAN DEFAULT true,
    identify_as_agent BOOLEAN DEFAULT true,
    agent_type TEXT DEFAULT 'autonomo',
    flow_id UUID,
    history_reset_at TIMESTAMPTZ,
    color TEXT,
    description TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`,

  // chat_controls
  `CREATE TABLE IF NOT EXISTS chat_controls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(instance_id, remote_jid)
  )`,

  // customer_data
  `CREATE TABLE IF NOT EXISTS customer_data (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    chave TEXT NOT NULL,
    valor TEXT,
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(agent_id, remote_jid, chave)
  )`,

  // leads
  `CREATE TABLE IF NOT EXISTS leads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    data JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(agent_id, remote_jid)
  )`,

  // agent_intake_questions
  `CREATE TABLE IF NOT EXISTS agent_intake_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    field_name TEXT NOT NULL,
    order_index INTEGER DEFAULT 0,
    active BOOLEAN DEFAULT true
  )`,

  // appointments
  `CREATE TABLE IF NOT EXISTS appointments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    title TEXT,
    date DATE NOT NULL,
    time TIME NOT NULL,
    duration_minutes INTEGER DEFAULT 60,
    status TEXT DEFAULT 'confirmed',
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
  )`,

  // agent_faq
  `CREATE TABLE IF NOT EXISTS agent_faq (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    active BOOLEAN DEFAULT true
  )`,

  // products
  `CREATE TABLE IF NOT EXISTS products (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT,
    price NUMERIC(10,2),
    stock INTEGER,
    category TEXT,
    active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT now()
  )`,

  // flows
  `CREATE TABLE IF NOT EXISTS flows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID REFERENCES agents(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    flow_data JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`,

  // indexes
  `CREATE INDEX IF NOT EXISTS idx_agents_instance ON agents(instance_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agents_active ON agents(active)`,
  `CREATE INDEX IF NOT EXISTS idx_chat_controls_lookup ON chat_controls(instance_id, remote_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_customer_data_lookup ON customer_data(agent_id, remote_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_lookup ON leads(agent_id, remote_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_products_agent ON products(agent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_appointments_agent ON appointments(agent_id)`,
]

async function run() {
  console.log("[migrate] running migrations...")
  const client = await pool.connect()
  try {
    for (const sql of MIGRATIONS) {
      await client.query(sql)
    }
    console.log("[migrate] done - all tables created/verified")
  } finally {
    client.release()
    await pool.end()
  }
}

run().catch((e) => {
  console.error("[migrate] failed:", e)
  process.exit(1)
})
