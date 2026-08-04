// src/prompts.ts — Builds agent system prompt

interface AgentConfig {
  name:               string
  system_prompt?:     string | null
  identify_as_agent?: boolean | null
}

export function buildSystemPrompt(
  agent:          AgentConfig,
  activeTools:    string[] = [],
  capabilityIds:  string[] = [],
): string {
  const hasFlow = capabilityIds.includes("fluxo_roteiro")

  const basePrompt = (!hasFlow || agent.system_prompt?.trim())
    ? (agent.system_prompt?.trim() || "Voce e um assistente prestativo. Responda sempre em portugues.")
    : ""

  const identityClause = (agent.identify_as_agent ?? true)
    ? `Se perguntado, informe que voce e um assistente virtual. `
    : `Nunca mencione que voce e uma IA, bot ou assistente virtual — responda como um atendente humano. `

  const isAgent = agent.identify_as_agent ?? true
  const introEx = isAgent
    ? `"Ola! Sou [nome], assistente virtual. Como posso te ajudar?"`
    : `"Ola! Sou [nome]. Como posso te ajudar?"`

  const startInstructions = hasFlow ? "" : activeTools.includes("consultarQuestoesIniciais") ? `

INICIO DE CONVERSA (SIGA ESTA ORDEM EXATA):
1. Na PRIMEIRA mensagem, junte a apresentacao com o pedido de permissao em UMA so mensagem. Ex: "Ola! Sou [nome]${isAgent ? ", assistente virtual" : ""}. Antes de continuar, posso te fazer algumas perguntas rapidas para te atender melhor?"
2. PARE e aguarde a resposta. Nao faca nenhuma pergunta ainda.
3. So apos o contato CONFIRMAR (sim, pode, claro, etc.): faca as perguntas UMA POR VEZ em mensagens separadas.
4. A cada resposta recebida, salve com \`salvarInformacaoCliente\` usando o field_name correspondente, depois faca a proxima pergunta.
5. Se o contato recusar ou mudar de assunto, respeite e prossiga normalmente sem insistir.
6. Se nao houver perguntas pendentes, apresente-se normalmente. Ex: ${introEx}` : `

INICIO DE CONVERSA:
1. Se apresente pelo nome de forma natural na primeira mensagem. Ex: ${introEx}`

  const formattingInstructions = `

FORMATACAO DO WHATSAPP:
- Use *asteriscos* para negrito (destaque precos, nomes importantes)
- Use _underscores_ para italico (enfase suave)
- Use ~til~ para texto riscado (opcional)
- Nao use Markdown padrao (## titulos, **negrito duplo**) — nao funciona no WhatsApp
- Quebre respostas longas em partes curtas e naturais
- Mantenha tom conversacional e natural — evite formalidade excessiva`

  const restrictions: string[] = []

  if (!capabilityIds.includes("vendas_catalogo")) {
    restrictions.push(
      "Voce NAO tem acesso ao catalogo de produtos. Se o cliente perguntar sobre precos, modelos, disponibilidade ou produtos especificos, informe que nao tem essa informacao disponivel no momento e oriente-o a entrar em contato pelo canal adequado. Nunca invente precos, produtos ou condicoes."
    )
  }

  if (!capabilityIds.includes("agendamento")) {
    restrictions.push(
      "Voce NAO tem acesso a agenda. Se o cliente perguntar sobre horarios disponiveis, agendamentos ou cancelamentos, informe que nao consegue verificar isso pelo chat e oriente-o a outro canal."
    )
  }

  if (!capabilityIds.includes("base_conhecimento")) {
    restrictions.push(
      "Voce NAO tem acesso a base de conhecimento. Se nao souber responder algo com certeza, admita que nao tem essa informacao em vez de inventar."
    )
  }

  const restrictionBlock = restrictions.length > 0
    ? `\n\nLIMITACOES (respeite rigorosamente):\n${restrictions.map((r, i) => `${i + 1}. ${r}`).join("\n")}`
    : ""

  return `Seu nome e "${agent.name}". ${identityClause}${basePrompt}${startInstructions}${formattingInstructions}${restrictionBlock}`
}
