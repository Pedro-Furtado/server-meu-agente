// src/tools/index.ts — Tool registry

export { enviarMensagem }           from "./enviar-mensagem.js"
export { enviarSequenciaMensagens } from "./enviar-sequencia.js"
export { enviarImagem }             from "./enviar-imagem.js"
export { enviarAudio }              from "./enviar-audio.js"
export { enviarLocalizacao }        from "./enviar-localizacao.js"
export { transferirParaHumano }     from "./transferir-humano.js"
export { encerrarConversa }         from "./encerrar-conversa.js"
export { marcarParaFollowUp }       from "./marcar-followup.js"
export { buscarHistoricoCliente }   from "./buscar-historico.js"
export { salvarInformacaoCliente }  from "./salvar-informacao.js"
export { consultarDadosCliente }    from "./consultar-dados.js"
export { consultarQuestoesIniciais } from "./consultar-questoes-iniciais.js"
export { consultarHorariosDisponiveis } from "./consultar-horarios.js"
export { agendarCompromisso }       from "./agendar.js"
export { cancelarCompromisso }      from "./cancelar-compromisso.js"
export { consultarCatalogo }        from "./consultar-catalogo.js"
export { consultarEstoque }         from "./consultar-estoque.js"
export { buscarProdutoPorDescricao } from "./buscar-por-descricao.js"
export { gerarLinkPagamento }       from "./gerar-link-pagamento.js"
export { consultarStatusPagamento } from "./consultar-status-pagamento.js"
export { consultarFaq }             from "./consultar-faq.js"
export { usarTelefoneDoContato }    from "./usar-telefone-contato.js"

import { enviarMensagem }           from "./enviar-mensagem.js"
import { enviarSequenciaMensagens } from "./enviar-sequencia.js"
import { enviarImagem }             from "./enviar-imagem.js"
import { enviarAudio }              from "./enviar-audio.js"
import { enviarLocalizacao }        from "./enviar-localizacao.js"
import { transferirParaHumano }     from "./transferir-humano.js"
import { encerrarConversa }         from "./encerrar-conversa.js"
import { marcarParaFollowUp }       from "./marcar-followup.js"
import { buscarHistoricoCliente }   from "./buscar-historico.js"
import { salvarInformacaoCliente }  from "./salvar-informacao.js"
import { consultarDadosCliente }    from "./consultar-dados.js"
import { consultarQuestoesIniciais } from "./consultar-questoes-iniciais.js"
import { consultarHorariosDisponiveis } from "./consultar-horarios.js"
import { agendarCompromisso }       from "./agendar.js"
import { cancelarCompromisso }      from "./cancelar-compromisso.js"
import { consultarCatalogo }        from "./consultar-catalogo.js"
import { consultarEstoque }         from "./consultar-estoque.js"
import { buscarProdutoPorDescricao } from "./buscar-por-descricao.js"
import { gerarLinkPagamento }       from "./gerar-link-pagamento.js"
import { consultarStatusPagamento } from "./consultar-status-pagamento.js"
import { consultarFaq }             from "./consultar-faq.js"
import { usarTelefoneDoContato }    from "./usar-telefone-contato.js"

export const TOOL_REGISTRY = {
  enviarMensagem,
  enviarSequenciaMensagens,
  enviarImagem,
  enviarAudio,
  enviarLocalizacao,
  transferirParaHumano,
  encerrarConversa,
  marcarParaFollowUp,
  buscarHistoricoCliente,
  salvarInformacaoCliente,
  consultarDadosCliente,
  consultarQuestoesIniciais,
  consultarHorariosDisponiveis,
  agendarCompromisso,
  cancelarCompromisso,
  consultarCatalogo,
  consultarEstoque,
  buscarProdutoPorDescricao,
  gerarLinkPagamento,
  consultarStatusPagamento,
  consultarFaq,
  usarTelefoneDoContato,
} as const

export type ToolName = keyof typeof TOOL_REGISTRY

export const TOOLS_COMUNS: ToolName[] = [
  "enviarMensagem",
  "enviarSequenciaMensagens",
  "transferirParaHumano",
  "buscarHistoricoCliente",
]
