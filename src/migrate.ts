// src/migrate.ts — Database migrations for client Postgres
// Creates the app database if needed, then creates all tables.
// Can be run standalone (node dist/migrate.js) or imported.
import pg from "pg"

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS instances (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    evolution_instance_name TEXT UNIQUE,
    instance_token TEXT,
    status TEXT DEFAULT 'disconnected',
    profile_name TEXT,
    owner_jid TEXT,
    auto_activate_contacts BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT now()
  )`,

  `ALTER TABLE instances ADD COLUMN IF NOT EXISTS auto_activate_contacts BOOLEAN DEFAULT true`,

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

  `CREATE TABLE IF NOT EXISTS chat_controls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(instance_id, remote_jid)
  )`,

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

  `CREATE TABLE IF NOT EXISTS leads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    data JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(agent_id, remote_jid)
  )`,

  `CREATE TABLE IF NOT EXISTS agent_intake_questions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    field_name TEXT NOT NULL,
    order_index INTEGER DEFAULT 0,
    active BOOLEAN DEFAULT true
  )`,

  `CREATE TABLE IF NOT EXISTS appointments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    customer_name TEXT,
    scheduled_at TIMESTAMPTZ NOT NULL,
    duration_minutes INTEGER DEFAULT 60,
    status TEXT DEFAULT 'scheduled',
    notes TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
  )`,

  `DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='appointments' AND column_name='date') THEN
      ALTER TABLE appointments ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
      ALTER TABLE appointments ADD COLUMN IF NOT EXISTS customer_name TEXT;
      UPDATE appointments SET scheduled_at = (date + time)::timestamptz WHERE scheduled_at IS NULL;
      ALTER TABLE appointments DROP COLUMN IF EXISTS date;
      ALTER TABLE appointments DROP COLUMN IF EXISTS time;
      ALTER TABLE appointments DROP COLUMN IF EXISTS title;
    END IF;
  END $$`,

  `CREATE TABLE IF NOT EXISTS agent_faq (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    question TEXT NOT NULL,
    answer TEXT NOT NULL,
    active BOOLEAN DEFAULT true
  )`,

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

  `CREATE TABLE IF NOT EXISTS flows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID REFERENCES agents(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    flow_data JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`,

  `CREATE INDEX IF NOT EXISTS idx_agents_instance ON agents(instance_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agents_active ON agents(active)`,
  `CREATE INDEX IF NOT EXISTS idx_chat_controls_lookup ON chat_controls(instance_id, remote_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_customer_data_lookup ON customer_data(agent_id, remote_jid)`,
  `CREATE TABLE IF NOT EXISTS whatsapp_contacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    phone TEXT NOT NULL,
    push_name TEXT,
    status TEXT DEFAULT 'pending',
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(instance_id, phone)
  )`,
  `CREATE TABLE IF NOT EXISTS agent_capabilities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    capability_id TEXT NOT NULL,
    enabled BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE(agent_id, capability_id)
  )`,

  `CREATE TABLE IF NOT EXISTS tool_executions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    remote_jid TEXT,
    tool_name TEXT NOT NULL,
    parameters JSONB,
    result JSONB,
    duration_ms INTEGER,
    error TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
  )`,

  `CREATE TABLE IF NOT EXISTS agent_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
    start_time TIME NOT NULL DEFAULT '08:00',
    end_time TIME NOT NULL DEFAULT '18:00',
    slot_duration_minutes INTEGER NOT NULL DEFAULT 60,
    active BOOLEAN DEFAULT true
  )`,

  `ALTER TABLE agent_schedules DROP CONSTRAINT IF EXISTS agent_schedules_agent_id_day_of_week_key`,

  `CREATE INDEX IF NOT EXISTS idx_agent_schedules_agent ON agent_schedules(agent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_capabilities_agent ON agent_capabilities(agent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_tool_executions_agent ON tool_executions(agent_id, created_at DESC)`,

  `CREATE TABLE IF NOT EXISTS conversation_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    instance_id UUID NOT NULL REFERENCES instances(id) ON DELETE CASCADE,
    remote_jid TEXT NOT NULL,
    message_id TEXT,
    from_me BOOLEAN DEFAULT false,
    content TEXT,
    message_type TEXT DEFAULT 'text',
    timestamp BIGINT,
    created_at TIMESTAMPTZ DEFAULT now()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_whatsapp_contacts_lookup ON whatsapp_contacts(instance_id, phone)`,
  `CREATE INDEX IF NOT EXISTS idx_whatsapp_contacts_status ON whatsapp_contacts(instance_id, status)`,
  `CREATE INDEX IF NOT EXISTS idx_conversation_messages_jid ON conversation_messages(instance_id, remote_jid, timestamp DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_lookup ON leads(agent_id, remote_jid)`,
  `CREATE INDEX IF NOT EXISTS idx_products_agent ON products(agent_id)`,
  `CREATE INDEX IF NOT EXISTS idx_appointments_agent ON appointments(agent_id)`,
]

// -- Ensure database exists ---------------------------------------------------

async function ensureDatabase(url: string): Promise<void> {
  // Parse the target database name from the URL
  const parsed = new URL(url)
  const targetDb = parsed.pathname.slice(1) // remove leading /

  if (!targetDb || targetDb === "postgres") return // nothing to create

  // Connect to default "postgres" db to create the target
  const adminUrl = new URL(url)
  adminUrl.pathname = "/postgres"

  const client = new pg.Client({
    connectionString: adminUrl.toString(),
    ssl: url.includes("localhost") ? false : { rejectUnauthorized: false },
  })

  try {
    await client.connect()
    const res = await client.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`, [targetDb]
    )
    if (res.rowCount === 0) {
      await client.query(`CREATE DATABASE "${targetDb}"`)
      console.log(`[migrate] ✔ database "${targetDb}" created`)
    }
  } catch (e) {
    // Might fail if user doesn't have CREATE DB permission — non-fatal
    console.warn(`[migrate] could not create database "${targetDb}":`, e instanceof Error ? e.message : e)
  } finally {
    await client.end()
  }
}

// -- Run migrations -----------------------------------------------------------

export async function runMigrations(databaseUrl: string): Promise<void> {
  // Step 1: ensure the database exists
  await ensureDatabase(databaseUrl)

  // Step 2: run table migrations
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: 3,
    ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false },
  })

  const client = await pool.connect()
  try {
    let ok = 0
    for (const sql of MIGRATIONS) {
      try {
        await client.query(sql)
        ok++
      } catch (e) {
        // Non-fatal — table/index might already exist in a different form
        const msg = e instanceof Error ? e.message : String(e)
        if (!msg.includes("already exists")) {
          console.warn("[migrate] non-fatal:", msg)
        }
      }
    }
    console.log(`[migrate] ✔ done — ${ok}/${MIGRATIONS.length} executed`)
  } finally {
    client.release()
    await pool.end()
  }
}

// -- Standalone entry point ---------------------------------------------------

if (process.argv[1]?.endsWith("migrate.js") || process.argv[1]?.endsWith("migrate.ts")) {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error("[migrate] DATABASE_URL not set")
    process.exit(1)
  }
  runMigrations(url)
    .then(() => { console.log("[migrate] done"); process.exit(0) })
    .catch((e) => { console.error("[migrate] failed:", e); process.exit(1) })
}
