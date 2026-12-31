/**
 * App Saúde do Pai — servidor (Apps Script ligado à planilha).
 *
 * Como publicar: Implantar → Nova implantação → App da Web
 *   Executar como: eu   ·   Quem pode acessar: qualquer pessoa
 * Depois de mudar este código: Implantar → Gerenciar implantações → editar → Nova versão.
 *
 * Todo pedido chega por POST com corpo JSON: { acao, dados, sessao }.
 * A resposta é sempre JSON: { ok: true, ... } ou { ok: false, erro, sair? }.
 */

const VERSAO = '0.27.1';
const ABA_ACESSO = 'acesso';
const COLUNAS_ACESSO = ['usuario', 'nome', 'perfil', 'ativo', 'senha_hash', 'sal'];
// email e data_nascimento: para refazer a senha sozinho; equipe_id: a pessoa da equipe (1:1). Criadas se faltarem.
const COLUNAS_ACESSO_EXTRAS = ['email', 'data_nascimento', 'equipe_id'];
const SENHA_MIN = 6;
const PERFIS = ['admin', 'enfermagem', 'leitura'];
const PODE_REGISTRAR = ['admin', 'enfermagem'];
const SESSAO_DIAS = 30;
const MAX_TENTATIVAS = 5;
const BLOQUEIO_MIN = 15;

// Regras da medicação (modelo v3, decisões D2–D4)
const STATUS_DOSE = ['Pendente', 'Administrado', 'Recusado', 'Não administrado', 'Cancelado'];
const TOLERANCIA_MIN = 30;      // D2: Pendente passa a "atrasada" 30 min depois do previsto
const RETROATIVO_HORAS = 48;    // D3: enfermagem lança até 48 h para trás; mais que isso, só admin
// D19: lançado em outro plantão (não no mesmo em que aconteceu) exige o motivo do atraso na observação
const FUNCOES_FORA_DA_DOSE = ['Médico(a)', 'Terapeuta'];

// Histórico e correção (P11, telas.md T5)
const HISTORICO_DIAS = 5;         // padrão do Histórico; com período escolhido, até HISTORICO_MAX_DIAS
const HISTORICO_MAX_DIAS = 93;
// D19: enfermagem corrige o que aconteceu nos seus 3 plantões mais recentes (o atual conta; dobra = 1), só dos últimos
// 7 dias; admin, sempre; leitura, nunca
const CORRIGE_PLANTOES = 3;
const CORRIGE_DIAS = 7;
const DESTAQUES_SINAIS = {      // T5: valores que aparecem em destaque no histórico
  pa_sistolica: function (n) { return n >= 130; },
  pa_diastolica: function (n) { return n <= 70; },
  temperatura: function (n) { return n >= 37; },
  spo2: function (n) { return n < 92; },
};

// Velocidade: cada leitura de aba custa ~0,5 s. As abas de cadastro ficam guardadas no cache do Apps Script e são
// relidas quando alguém as edita na planilha (onEdit) ou quando o app grava nelas; no máximo a cada CACHE_MIN.
// A aba administracao é sempre lida da planilha.
const ABAS_EM_CACHE = ['acesso', 'paciente', 'equipe', 'medicamento', 'prescricao', 'prescricao_horario', 'escala',
  'especialidade', 'agenda_recorrente', 'unidade_concentracao', 'unidade_apresentacao', 'forma_farmaceutica',
  'via_administracao', 'tipo_hidrico', 'local_evacuacao', 'cor_fezes', 'funcao_medicamento', 'corpo_parte', 'corpo_problema'];
const CACHE_MIN = 30;
let MEMO_ = {};       // tabelas já lidas nesta execução
let PLANILHA_ = null;

// ---------------------------------------------------------------- Corpo (0.26.0): filtros fixos
//
// O registro do corpo (Corpo.gs) serve para qualquer lugar e qualquer problema. Só estes dois níveis são fixos, porque
// são os filtros; as partes e os problemas são listas de Cadastros → Auxiliares (sementes em SEMENTES_).

const CORPO_REGIOES = ['Cabeça e rosto', 'Pescoço', 'Peito e barriga', 'Costas', 'Quadril e íntimas', 'Braço e mão', 'Perna e pé',
  'Corpo todo'];
/** Tipo do acontecimento: o que ele é, não a doença. `detalhes`: o que o formulário pergunta (CORPO_DETALHES, no Corpo.gs). */
const CORPO_TIPOS = {
  'Pele': { icone: '🔴', ajuda: 'Mancha, vermelhidão, bolinhas, coceira', detalhes: ['cor', 'tamanho_cm', 'junto'],
    cores: ['Rosada', 'Vermelha', 'Roxa', 'Escura', 'Amarelada', 'Esbranquiçada'] },
  'Ferida ou batida': { icone: '🩹', ajuda: 'Corte, escara, roxo, queimadura', detalhes: ['cor', 'tamanho_cm', 'junto'],
    cores: ['Rosada', 'Vermelha', 'Roxa', 'Escura', 'Amarelada', 'Esbranquiçada'] },
  'Inchaço ou caroço': { icone: '🎈', ajuda: 'Inchou, apareceu um volume', detalhes: ['tamanho_cm', 'intensidade', 'junto'] },
  'Saiu algo': { icone: '💦', ajuda: 'Secreção, catarro, sangue, pus, suor', detalhes: ['cor', 'aspecto', 'quantidade'],
    cores: ['Transparente', 'Esbranquiçada', 'Amarelada', 'Esverdeada', 'Rosada ou com sangue', 'Marrom'] },
  'Dor ou sensação': { icone: '⚡', ajuda: 'Dor, queimação, dormência, tontura', detalhes: ['intensidade'] },
  'Movimento e força': { icone: '🦵', ajuda: 'Tremor, fraqueza, rigidez, queda', detalhes: ['intensidade'] },
  'Funcionamento': { icone: '🫁', ajuda: 'Tosse, engasgo, falta de ar, enxergar, ouvir', detalhes: ['intensidade'] },
  'Estado geral': { icone: '🙂', ajuda: 'Sono, confusão, agitação, apetite', detalhes: ['intensidade'] },
};

// ---------------------------------------------------------------- entrada HTTP

function doGet() {
  return json_({ ok: true, app: 'app-pai', versao: VERSAO });
}

function doPost(e) {
  MEMO_ = {};
  let pedido;
  try {
    pedido = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, erro: 'Pedido inválido.' });
  }
  try {
    if (pedido.acao === 'entrar') return json_(entrar_(pedido.dados || {}));
    if (pedido.acao === 'refazer_senha') return json_(refazerSenha_(pedido.dados || {}));

    const usuario = usuarioDaSessao_(pedido.sessao);
    if (!usuario) return json_({ ok: false, erro: 'Sessão expirada. Entre de novo.', sair: true });

    const acao = ACOES_[pedido.acao];
    if (!acao) return json_({ ok: false, erro: 'Ação desconhecida.' });
    return json_(executarUmaVez_(acao, usuario, pedido.dados || {}, pedido.sessao, pedido.acao));
  } catch (err) {
    console.error(err);
    // tente: falha passageira (planilha ocupada, por exemplo); o aparelho guarda o registro e manda de novo
    return json_({ ok: false, tente: true, erro: 'Erro no servidor: ' + (err.message || err) });
  }
}

/** Ações disponíveis depois do login. Cada uma recebe (usuario, dados, sessao). */
const ACOES_ = {
  eu: function (u) {
    return { ok: true, usuario: publico_(u) };
  },
  sair: function (u, dados, sessao) {
    PropertiesService.getScriptProperties().deleteProperty('sess_' + sessao);
    return { ok: true };
  },
  hoje: function (u) {
    const cache = CacheService.getScriptCache();
    const chaveHoje = Utilities.formatDate(new Date(), fuso_(), 'yyyyMMdd');
    if (cache.get('doses_geradas') !== chaveHoje) {   // gera uma vez por dia (ou de novo se a prescrição mudar)
      gerarDosesDoDia_(u);
      cache.put('doses_geradas', chaveHoje, 6 * 3600);
    }
    garantirListas_();
    return montarHoje_(u);
  },
  lote: lote_,
  registrar_dose: registrarDose_,
  dose_esporadica: doseEsporadica_,
  registrar_sinais: registrarSinais_,
  registrar_hidrico: registrarHidrico_,
  registrar_evacuacao: registrarEvacuacao_,
  registrar_baixa: registrarBaixa_,
  historico: historico_,
  corrigir: corrigir_,
  apagar: apagar_,
  relatorio_evacuacao: relatorioEvacuacao_,
  relatorio_hidrico: relatorioHidrico_,
  relatorio_medicamentos: relatorioMedicamentos_,
  estoque: estoque_,
  estoque_lancar: estoqueLancar_,
  escala: escala_,
  escala_novo: escalaNovo_,
  escala_trocar: escalaTrocar_,
  escala_cancelar: escalaCancelar_,
  escala_alterar: escalaAlterar_,
  cadastros: cadastros_,
  cadastro_salvar: cadastroSalvar_,
  cadastro_ativo: cadastroAtivo_,
  // orientações médicas e documentos: no arquivo Cuidados.gs (chamadas por dentro de uma função, para não depender
  // da ordem em que o Apps Script carrega os arquivos)
  cuidados: function (u, d) { return cuidados_(u, d); },
  cuidado_salvar: function (u, d) { return cuidadoSalvar_(u, d); },
  cuidado_ativo: function (u, d) { return cuidadoAtivo_(u, d); },
  // registro do corpo (0.26.0): no arquivo Corpo.gs
  corpo: function (u, d) { return corpo_(u, d); },
  corpo_registrar: function (u, d) { return corpoRegistrar_(u, d); },
  corpo_evoluir: function (u, d) { return corpoEvoluir_(u, d); },
  corpo_apagar: function (u, d) { return corpoApagar_(u, d); },
  corpo_reabrir: function (u, d) { return corpoReabrir_(u, d); },
  // eventos de saúde (0.27.0): no arquivo Eventos.gs
  eventos: function (u, d) { return eventos_(u, d); },
  evento_abrir: function (u, d) { return eventoAbrir_(u, d); },
  evento_ligar: function (u, d) { return eventoLigar_(u, d); },
  evento_desligar: function (u, d) { return eventoDesligar_(u, d); },
  evento_editar: function (u, d) { return eventoEditar_(u, d); },
  evento_piora: function (u, d) { return eventoPiora_(u, d); },
  evento_desfazer_fase: function (u, d) { return eventoDesfazerFase_(u, d); },
  evento_encerrar: function (u, d) { return eventoEncerrar_(u, d); },
  evento_reabrir: function (u, d) { return eventoReabrir_(u, d); },
  evento_apagar: function (u, d) { return eventoApagar_(u, d); },
  corpo_remedio: function (u, d) { return corpoRemedio_(u, d); },
};

/** Ações que gravam: rodam uma de cada vez (trava) e no máximo uma vez por `uid`. */
const ACOES_QUE_GRAVAM = ['registrar_dose', 'dose_esporadica', 'registrar_sinais', 'registrar_hidrico', 'registrar_evacuacao',
  'registrar_baixa',
  'corrigir', 'apagar', 'escala_novo', 'escala_trocar', 'escala_cancelar',
  'escala_alterar', 'cadastro_salvar', 'cadastro_ativo',
  'cuidado_salvar', 'cuidado_ativo', 'estoque_lancar',
  'corpo_registrar', 'corpo_evoluir', 'corpo_apagar', 'corpo_reabrir', 'corpo_remedio',
  'evento_abrir', 'evento_ligar', 'evento_desligar', 'evento_editar', 'evento_piora', 'evento_desfazer_fase', 'evento_encerrar',
  'evento_reabrir', 'evento_apagar'];

/** Ações que o aparelho pode mandar juntas, num pedido só (0.27.1). */
const ACOES_DO_LOTE = ['registrar_dose', 'dose_esporadica', 'registrar_sinais', 'registrar_hidrico', 'registrar_evacuacao',
  'registrar_baixa'];
const LOTE_MAX = 8;
const LOTE_TEMPO_MS = 20000;     // passou disso, o resto do lote volta para a fila do aparelho
const ENVIO_ATRASO_DIAS = 7;     // até quantos dias vale a hora em que a pessoa salvou no aparelho

function executarUmaVez_(acao, usuario, dados, sessao, nomeAcao) {
  if (ACOES_QUE_GRAVAM.indexOf(nomeAcao) < 0) return acao(usuario, dados, sessao);
  const r = comTrava_(function () { return gravarUmaVez_(acao, usuario, dados, sessao, nomeAcao); });
  return r && r.ok && r.recarregar ? montarHoje_(usuario) : r;
}

/** Roda uma gravação de cada vez. O flush antes de soltar a trava garante que a próxima já veja estas linhas. */
function comTrava_(gravar) {
  const trava = LockService.getScriptLock();
  trava.waitLock(20000);
  try {
    const r = gravar();
    SpreadsheetApp.flush();
    return r;
  } finally {
    trava.releaseLock();
  }
}

/**
 * Envio repetido (o aparelho reenvia quando a conexão cai antes da resposta): se o mesmo `uid` já foi gravado, não
 * grava de novo e responde { ok: true, repetido: true }. O cache responde rápido por 6 h; depois disso, vale a aba
 * envio_recebido (0.27.1), consultada só quando o aparelho diz que já tinha tentado (dados.reenvio).
 */
function gravarUmaVez_(acao, usuario, dados, sessao, nomeAcao) {
  const uid = typeof dados.uid === 'string' && /^[\w-]{8,64}$/.test(dados.uid) ? dados.uid : null;
  const cache = CacheService.getScriptCache();
  if (uid && (cache.get('uid_' + uid) || (dados.reenvio && enviosGravados_()[uid]))) return { ok: true, repetido: true };
  const r = acao(usuario, dados, sessao);
  if (uid && r && r.ok) cache.put('uid_' + uid, '1', 6 * 3600);
  if (uid && r && (r.ok || dados.criado)) anotarEnvio_(usuario, uid, dados, nomeAcao, r);
  return r;
}

/** Registros que estavam na fila do aparelho, juntos: { itens: [{ acao, dados }] } → { resultados: [um por item], tela }. */
function lote_(u, dados, sessao) {
  const itens = Array.isArray(dados.itens) ? dados.itens.slice(0, LOTE_MAX) : [];
  const inicio = Date.now();
  const resultados = comTrava_(function () {
    return itens.map(function (i) {
      if (Date.now() - inicio > LOTE_TEMPO_MS) return { ok: false, adiado: true };
      if (!i || ACOES_DO_LOTE.indexOf(i.acao) < 0) return { ok: false, erro: 'Ação desconhecida.' };
      try {
        return gravarUmaVez_(ACOES_[i.acao], u, i.dados || {}, sessao, i.acao);
      } catch (err) {     // a falha de um não derruba os outros
        console.error(err);
        MEMO_ = {};
        return { ok: false, tente: true, erro: 'Erro no servidor: ' + (err.message || err) };
      }
    });
  });
  const mudouHoje = resultados.some(function (r) { return r.ok && r.recarregar; });
  return { ok: true, resultados: resultados, tela: mudouHoje ? montarHoje_(u) : null };
}

/** uids já gravados, da aba envio_recebido: { uid: true }. */
function enviosGravados_() {
  if (MEMO_._envios) return MEMO_._envios;
  const aba = planilha_().getSheetByName('envio_recebido');
  const saida = {};
  if (aba && aba.getLastRow() > 1) {
    const cab = abaAutomatica_('envio_recebido').cab;
    const cId = cab.indexOf('id'), cSit = cab.indexOf('situacao');
    aba.getRange(2, 1, aba.getLastRow() - 1, cab.length).getDisplayValues().forEach(function (l) {
      if (l[cSit] === 'Gravado') saida[l[cId]] = true;
    });
  }
  MEMO_._envios = saida;
  return saida;
}

/** Anota o que chegou do aparelho: gravado ou recusado (com o motivo). Falha aqui não desfaz o registro. */
function anotarEnvio_(u, uid, dados, nomeAcao, r) {
  try {
    const texto = function (d) { return "'" + Utilities.formatDate(d, fuso_(), 'dd/MM/yyyy HH:mm:ss'); };
    const agora = new Date();
    acrescentarLinha_('envio_recebido', {
      id: uid, recebido_em: texto(agora), feito_em: texto(momentoDoRegistro_(dados, agora)), usuario: u.usuario, acao: nomeAcao,
      situacao: r.ok ? 'Gravado' : 'Recusado', motivo: r.ok ? '' : textoLivre_(String(r.erro || '').slice(0, 300)),
    });
    if (r.ok && MEMO_._envios) MEMO_._envios[uid] = true;
  } catch (err) {
    console.error('envio_recebido: ' + err);
  }
}

/** Quando a pessoa salvou no aparelho (dados.criado, em ms); sem isso, ou se a hora não faz sentido, agora. */
function momentoDoRegistro_(dados, agora) {
  const n = Number(dados.criado);
  return n > 0 && n <= agora.getTime() && agora.getTime() - n <= ENVIO_ATRASO_DIAS * 864e5 ? new Date(n) : agora;
}

// ---------------------------------------------------------------- tela Hoje

/**
 * Cria as linhas Pendente de hoje que ainda não existem (id determinístico ADM-AAAAMMDD-PRH-NNN, então rodar
 * de novo não duplica) e cancela as Pendentes ainda futuras cuja prescrição ou horário deixou de valer.
 * Substitui o gatilho das 00h05: roda sempre que alguém abre a tela Hoje.
 */
function gerarDosesDoDia_(u) {
  const trava = LockService.getScriptLock();
  trava.waitLock(20000);
  try {
    const tz = fuso_();
    const agora = new Date();
    const dia = Utilities.formatDate(agora, tz, 'dd/MM/yyyy');
    const chaveHoje = chaveDia_(dia);
    const prescricoes = indexar_(tabela_('prescricao').linhas);
    const horarios = tabela_('prescricao_horario').linhas;
    const horariosIdx = indexar_(horarios);
    const adm = tabela_('administracao');
    const existentes = {};
    adm.linhas.forEach(function (a) { existentes[a.id] = true; });

    const valeHoje = function (h) {
      const p = h && prescricoes[h.prescricao_id];
      return !!(h && ativo_(h.ativo) && p && ativo_(p.ativo) && p.tipo === 'Regular' &&
        (!p.data_inicio || chaveDia_(p.data_inicio) <= chaveHoje) &&
        (!p.data_fim || chaveDia_(p.data_fim) >= chaveHoje));
    };

    // Prescrição que começa hoje (nova, ou nova versão de uma alterada) não gera os horários que já passaram:
    // eles eram da versão antiga ou de antes do cadastro, e apareceriam como atrasados.
    const agoraHm = Utilities.formatDate(agora, tz, 'HH:mm');
    const novas = [];
    horarios.forEach(function (h) {
      if (!valeHoje(h)) return;
      const hm = lerHorario_(h.horario);
      const id = 'ADM-' + chaveHoje + '-' + h.id;
      if (!hm || existentes[id]) return;
      const p = prescricoes[h.prescricao_id];
      if (chaveDia_(p.data_inicio) === chaveHoje && hm < agoraHm) return;
      novas.push({
        id: id, paciente_id: p.paciente_id, prescricao_id: p.id, horario_id: h.id, medicamento_id: p.medicamento_id,
        data_hora_prevista: dia + ' ' + hm, dose: p.dose, unidade: p.unidade, status: 'Pendente', origem: 'Script',
        registrado_por: u.usuario, registrado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm'),
      });
    });

    adm.linhas.forEach(function (a) {
      if (a.status !== 'Pendente' || a.origem !== 'Script') return;
      const prevista = lerData_(a.data_hora_prevista, tz);
      if (!prevista || prevista <= agora || valeHoje(horariosIdx[a.horario_id])) return;
      gravarCampos_(adm, a._linha, {
        status: 'Cancelado',
        observacao: 'Prescrição alterada em ' + dia,
        editado_por: u.usuario,
        editado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm'),
      });
    });

    if (novas.length) inserirLinhas_(adm, novas);
    SpreadsheetApp.flush();
  } finally {
    trava.releaseLock();
  }
}

/** Tudo o que a tela Hoje mostra, numa resposta só. */
function montarHoje_(u) {
  const tz = fuso_();
  const agora = new Date();
  const dia = Utilities.formatDate(agora, tz, 'dd/MM/yyyy');
  const chaveHoje = chaveDia_(dia);
  const meds = indexar_(tabela_('medicamento').linhas);
  const prescricoes = tabela_('prescricao').linhas;
  const prescIdx = indexar_(prescricoes);
  const equipe = tabela_('equipe').linhas;
  const equipeIdx = indexar_(equipe);
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const pacIdx = indexar_(pacientes);

  const nomeRemedio = nomeRemedio_;

  const doses = tabela_('administracao').linhas
    .filter(function (a) { return STATUS_DOSE.indexOf(a.status) >= 0; })
    .map(function (a) {
      const prevista = lerData_(a.data_hora_prevista, tz);
      const dada = lerData_(a.data_hora, tz);
      const p = prescIdx[a.prescricao_id] || {};
      const pac = pacIdx[a.paciente_id];
      const ref = prevista || dada;
      return {
        id: a.id,
        chave: ref ? Utilities.formatDate(ref, tz, 'yyyyMMdd') : '',
        ordem: ref ? ref.getTime() : 0,
        dados: {
          id: a.id,
          paciente: pac ? pac.nome : '',
          remedio: nomeRemedio(meds[a.medicamento_id]) || a.medicamento_id,
          dose: doseTexto_(a.dose, a.unidade),
          via: p.via || '',
          posologia: p.posologia || '',
          esporadica: !a.horario_id,
          prevista: prevista ? Utilities.formatDate(prevista, tz, 'HH:mm') : '',
          prevista_dia: prevista ? Utilities.formatDate(prevista, tz, 'dd/MM') : '',
          dada: dada ? Utilities.formatDate(dada, tz, chaveDiaDe_(dada, tz) === chaveHoje ? 'HH:mm' : 'dd/MM HH:mm') : '',
          status: a.status,
          atrasada: a.status === 'Pendente' && !!prevista && agora - prevista > TOLERANCIA_MIN * 60000,
          responsavel: (equipeIdx[a.responsavel_id] || {}).nome || '',
          observacao: a.observacao || '',
        },
      };
    });

  const porHorario = function (x, y) { return x.ordem - y.ordem; };
  const hoje = doses.filter(function (d) { return d.chave === chaveHoje && d.dados.status !== 'Cancelado'; });
  const atrasadas = doses.filter(function (d) {
    return d.dados.status === 'Pendente' && d.chave && d.chave < chaveHoje;
  });

  const esporadicas = prescricoes
    .filter(function (p) {
      return p.tipo === 'Esporádica' && ativo_(p.ativo) && pacIdx[p.paciente_id] &&
        (!p.data_fim || chaveDia_(p.data_fim) >= chaveHoje);
    })
    .map(function (p) {
      return {
        id: p.id,
        paciente: pacIdx[p.paciente_id].nome,
        texto: (nomeRemedio(meds[p.medicamento_id]) || p.medicamento_id) + ' — ' + doseTexto_(p.dose, p.unidade) +
          (p.via ? ' · ' + p.via : ''),
        posologia: p.posologia || '',
        // 0.23.0: a quantidade vem da prescrição e pode ser mudada na hora (ex.: 40 → 60 gotas)
        dose: String(p.dose || '').replace(',', '.'),
        unidade: p.unidade || '',
        unidades: unidadesDaEsporadica_(p, meds[p.medicamento_id]),
      };
    });

  return {
    ok: true,
    usuario: publico_(u),
    data: dia,
    pode_registrar: PODE_REGISTRAR.indexOf(u.perfil) >= 0,
    lote: LOTE_MAX,   // 0.27.1: aceita vários registros num pedido só
    varios_pacientes: pacientes.length > 1,
    pacientes: pacientes.map(function (p) { return { id: p.id, nome: p.nome }; }),
    plantao: plantaoAgora_(agora, tz, equipeIdx),
    proximo_plantao: proximoPlantao_(agora, tz, equipeIdx),
    atrasadas: atrasadas.sort(porHorario).map(function (d) { return d.dados; }),
    hoje: hoje.sort(porHorario).map(function (d) { return d.dados; }),
    equipe: equipe
      .filter(function (e) { return ativo_(e.ativo) && FUNCOES_FORA_DA_DOSE.indexOf(e.funcao) < 0; })
      .map(function (e) { return { id: e.id, nome: e.nome }; }),
    esporadicas: esporadicas,
    tipos_hidrico: tabela_('tipo_hidrico').linhas.filter(function (t) { return ativo_(t.ativo); })
      .map(function (t) { return { sentido: t.sentido, nome: t.nome }; }),
    locais_evacuacao: nomesAtivos_('local_evacuacao'),
    cores_fezes: nomesAtivos_('cor_fezes'),
    // 0.25.0: Registrar → Baixa de medicação (só os de estoque controlado, com a unidade em que é contado)
    medicamentos_estoque: tabela_('medicamento').linhas.filter(function (m) { return ativo_(m.ativo) && m.estoque_unidade; })
      .map(function (m) { return { id: m.id, nome: nomeRemedio_(m), unidade: m.estoque_unidade }; })
      .sort(function (a, b) { return a.nome.localeCompare(b.nome); }),
  };
}

/** Quem está de plantão agora (Diurno 07h–19h; Noturno 19h–07h, que pertence ao dia em que começou). */
function plantaoAgora_(agora, tz, equipeIdx) {
  const hora = Number(Utilities.formatDate(agora, tz, 'H'));
  const turno = hora >= 7 && hora < 19 ? 'Diurno' : 'Noturno';
  const inicio = hora < 7 ? new Date(agora.getTime() - 864e5) : agora;
  const chave = Utilities.formatDate(inicio, tz, 'yyyyMMdd');
  return { turno: turno, pessoas: pessoasDoTurno_(chave, turno, equipeIdx) };
}

/** Quem vem no próximo turno: de dia → o noturno de hoje (19h); de noite → o diurno de amanhã (7h). */
function proximoPlantao_(agora, tz, equipeIdx) {
  const hora = Number(Utilities.formatDate(agora, tz, 'H'));
  let turno, dia;
  if (hora >= 7 && hora < 19) { turno = 'Noturno'; dia = agora; }
  else { turno = 'Diurno'; dia = hora >= 19 ? new Date(agora.getTime() + 864e5) : agora; }
  return {
    turno: turno,
    data: Utilities.formatDate(dia, tz, 'dd/MM'),
    inicio: turno === 'Diurno' ? '07:00' : '19:00',
    pessoas: pessoasDoTurno_(Utilities.formatDate(dia, tz, 'yyyyMMdd'), turno, equipeIdx),
  };
}

/** Pessoas com linha Prevista na escala nesse dia (aaaaMMdd) e turno. */
function pessoasDoTurno_(chave, turno, equipeIdx) {
  return tabela_('escala').linhas
    .filter(function (e) { return e.situacao === 'Prevista' && e.turno === turno && chaveDia_(e.data) === chave; })
    .map(function (e) { return { id: e.profissional_id, nome: (equipeIdx[e.profissional_id] || {}).nome || e.profissional_id }; });
}

/** Dei / Não dei numa dose Pendente. dados: { id, status, responsavel_id, data_hora?, observacao? } */
function registrarDose_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  if (['Administrado', 'Recusado', 'Não administrado'].indexOf(dados.status) < 0) {
    return { ok: false, erro: 'Situação inválida.' };
  }
  const tz = fuso_();
  const agora = new Date();
  const adm = tabela_('administracao');
  const a = adm.linhas.filter(function (x) { return x.id === dados.id; })[0];
  if (!a) return { ok: false, erro: 'Dose não encontrada. Atualize a tela.' };
  if (a.status !== 'Pendente') {
    return { ok: false, erro: 'Esta dose já foi registrada (' + a.status + '). Atualize a tela.' };
  }
  const comum = validarRegistro_(u, dados, agora, tz);
  if (comum.erro) return { ok: false, erro: comum.erro };
  if (dados.status !== 'Administrado' && !comum.observacao) {
    return { ok: false, erro: 'Escreva o motivo (ex.: paciente recusou, vomitou).' };
  }
  gravarCampos_(adm, a._linha, {
    data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    status: dados.status,
    responsavel_id: comum.responsavel.id,
    observacao: textoLivre_(comum.observacao),
    editado_por: u.usuario,
    editado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm'),
  });
  logRegistro_(u, comum.responsavel, 'dose', a.id, 'registrou', [remedioDoLog_(a.medicamento_id),
    'situação: ' + dados.status, 'hora: ' + Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    comum.observacao ? 'obs: ' + textoLivre_(comum.observacao) : ''].filter(Boolean).join('; '));
  estoqueDaDose_(u, a, dados.status);
  return { ok: true, recarregar: true };
}

/**
 * Dose esporádica (se necessário): cria a linha já Administrado.
 * dados: { prescricao_id, responsavel_id, data_hora?, observacao, dose?, unidade? } — dose/unidade (0.23.0): a quantidade
 * dada de fato; vazias = a da prescrição. A unidade só pode ser a da prescrição ou uma do próprio medicamento.
 */
function doseEsporadica_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  const tz = fuso_();
  const agora = new Date();
  const p = indexar_(tabela_('prescricao').linhas)[dados.prescricao_id];
  if (!p || p.tipo !== 'Esporádica' || !ativo_(p.ativo)) {
    return { ok: false, erro: 'Escolha um medicamento da lista.' };
  }
  const comum = validarRegistro_(u, dados, agora, tz);
  if (comum.erro) return { ok: false, erro: comum.erro };
  if (!comum.observacao) return { ok: false, erro: 'Escreva o motivo da dose (ex.: febre 38 °C, dor 6/10).' };
  const q = quantidadeEsporadica_(p, dados);
  if (q.erro) return { ok: false, erro: q.erro };
  const agoraTxt = Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm');
  const id = 'ADM-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  const linha = {
    id: id,
    paciente_id: p.paciente_id, prescricao_id: p.id, horario_id: '', medicamento_id: p.medicamento_id,
    data_hora_prevista: '', data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    dose: q.dose, unidade: q.unidade, status: 'Administrado', responsavel_id: comum.responsavel.id,
    observacao: textoLivre_(comum.observacao), origem: 'Manual',
    registrado_por: u.usuario, registrado_em: agoraTxt, editado_por: u.usuario, editado_em: agoraTxt,
  };
  inserirLinhas_(tabela_('administracao'), [linha]);
  const prescrita = doseTexto_(p.dose, p.unidade);
  const dada = doseTexto_(q.dose, q.unidade);
  logRegistro_(u, comum.responsavel, 'dose', id, 'lançou (se necessário)', [remedioDoLog_(p.medicamento_id),
    'dose: ' + dada + (dada !== prescrita ? ' (prescrição: ' + prescrita + ')' : ''),
    'hora: ' + Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'), 'obs: ' + textoLivre_(comum.observacao)].join('; '));
  estoqueDaDose_(u, linha, 'Administrado');
  return { ok: true, recarregar: true };
}

/** Unidades que a dose esporádica aceita: a da prescrição e as do medicamento (apresentação e concentração). */
function unidadesDaEsporadica_(p, m) {
  const lista = [];
  [p.unidade, m && m.por_unidade, m && m.concentracao_unidade].forEach(function (x) {
    if (x && lista.indexOf(x) < 0) lista.push(x);
  });
  return lista;
}

/** Quantidade de uma dose esporádica: { dose, unidade } (a da prescrição se vier vazia) ou { erro }. */
function quantidadeEsporadica_(p, dados) {
  const unidades = unidadesDaEsporadica_(p, indexar_(tabela_('medicamento').linhas)[p.medicamento_id]);
  const unidade = String(dados.unidade || '').trim() || p.unidade;
  if (unidades.indexOf(unidade) < 0) return { erro: 'Unidade inválida para este medicamento.' };
  if (dados.dose === undefined || dados.dose === null || String(dados.dose).trim() === '') {
    return { dose: p.dose, unidade: unidade };
  }
  const n = numero_(dados.dose);
  if (!(n > 0) || n > DOSE_MAX) return { erro: 'Quantidade inválida (maior que zero, até ' + DOSE_MAX + ').' };
  return { dose: n, unidade: unidade };
}
const DOSE_MAX = 10000;

/** Regras comuns a todo registro de dose: responsável válido, hora não futura, limite retroativo, atraso com motivo. */
function validarRegistro_(u, dados, agora, tz, exigirMotivoAtraso, semLimiteRetroativo, responsavelOriginal) {
  const responsavel = indexar_(tabela_('equipe').linhas)[dados.responsavel_id];
  if (!responsavel || !ativo_(responsavel.ativo)) return { erro: 'Escolha quem foi o responsável.' };
  const proprio = responsavelPermitido_(u, dados.responsavel_id, responsavelOriginal);
  if (proprio) return { erro: proprio };

  // Prazo e troca de plantão contam da hora em que a pessoa salvou, não da hora em que o envio chegou (0.27.1).
  const feito = momentoDoRegistro_(dados, agora);
  let quando = feito;
  if (dados.data_hora) {
    const m = String(dados.data_hora).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
    if (!m) return { erro: 'Hora inválida.' };
    quando = Utilities.parseDate(m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5], tz, 'yyyy-MM-dd HH:mm');
  }
  if (quando - agora > 5 * 60000) return { erro: 'A hora não pode estar no futuro.' };
  if (!semLimiteRetroativo && feito - quando > RETROATIVO_HORAS * 3600000 && u.perfil !== 'admin') {
    return { erro: 'Mais de ' + RETROATIVO_HORAS + ' h atrás: só um admin pode lançar.' };
  }
  const observacao = String(dados.observacao || '').trim().slice(0, 500);
  if (exigirMotivoAtraso !== false && turnoDe_(quando, tz).indice < turnoDe_(feito, tz).indice && !observacao) {
    return { erro: 'Lançado depois da troca de plantão: escreva o motivo do atraso na observação.' };
  }
  return { responsavel: responsavel, quando: quando, observacao: observacao };
}

/**
 * Quem pode ser o responsável. Admin: qualquer pessoa. Enfermagem: no registro novo, só ela mesma (a pessoa da equipe
 * ligada ao usuário); na correção (original definido), o responsável não muda. Devolve a mensagem de erro ou ''.
 */
function responsavelPermitido_(u, id, original) {
  if (u.perfil === 'admin') return '';
  if (original !== undefined) return id === original ? '' : 'Só o admin troca o responsável de um registro.';
  if (!u.equipe_id) return 'Seu usuário não está ligado a uma pessoa da equipe. Fale com o admin.';
  return id === u.equipe_id ? '' : 'Você só registra em seu nome. Se foi outra pessoa, fale com o admin.';
}

// ---------------------------------------------------------------- Registrar: sinais vitais, hídrico, evacuação

/** Faixas aceitas (fora disso é quase certamente erro de digitação). */
const FAIXAS_SINAIS = {
  pa_sistolica: ['PA sistólica', 50, 260], pa_diastolica: ['PA diastólica', 20, 160], fc: ['Freq. cardíaca', 20, 250],
  fr: ['Freq. respiratória', 4, 60], temperatura: ['Temperatura', 30, 43], spo2: ['Saturação', 50, 100],
  glicemia: ['Glicemia', 10, 700], dor: ['Dor', 0, 10],
};
const LISTAS_REGISTRO = {
  sentido: ['Entrada', 'Saída'],
  gases: ['Pouco', 'Médio', 'Muito'],   // escala fixa: mudar quebraria a comparação entre dias
};

function numero_(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(String(v).trim().replace(',', '.'));
  return isNaN(n) ? NaN : n;
}

/**
 * Conferem os valores próprios de cada registro. Devolvem { valores } ou { erro }.
 * Usadas ao registrar e ao corrigir. Nos sinais, medida não preenchida vem como '' (na correção, apaga a célula).
 */
const CONFERIR_VALORES_ = {
  sinais: function (dados) {
    const valores = {};
    let algum = false;
    for (const c in FAIXAS_SINAIS) {
      const n = numero_(dados[c]);
      valores[c] = '';
      if (n === null) continue;
      const f = FAIXAS_SINAIS[c];
      if (isNaN(n) || n < f[1] || n > f[2]) return { erro: f[0] + ': valor fora da faixa (' + f[1] + ' a ' + f[2] + ').' };
      valores[c] = c === 'temperatura' ? Math.round(n * 10) / 10 : Math.round(n);
      algum = true;
    }
    if (!algum) return { erro: 'Preencha pelo menos uma medida.' };
    if ((valores.pa_sistolica === '') !== (valores.pa_diastolica === '')) {
      return { erro: 'Pressão: preencha a sistólica e a diastólica.' };
    }
    if (valores.pa_sistolica !== '' && valores.pa_sistolica <= valores.pa_diastolica) {
      return { erro: 'Pressão: a sistólica deve ser maior que a diastólica.' };
    }
    return { valores: valores };
  },
  // antigo: a linha que está sendo corrigida (tipo desativado depois continua valendo se não mudou)
  hidrico: function (dados, antigo) {
    if (LISTAS_REGISTRO.sentido.indexOf(dados.sentido) < 0) return { erro: 'Marque Entrada ou Saída.' };
    garantirListas_();
    const tipo = String(dados.tipo || '').trim();
    const naLista = tabela_('tipo_hidrico').linhas.some(function (t) {
      return ativo_(t.ativo) && t.sentido === dados.sentido && t.nome === tipo;
    });
    const igualAntes = !!antigo && antigo.tipo === tipo && antigo.sentido === dados.sentido;
    if (!tipo || !(naLista || igualAntes)) return { erro: 'Escolha o tipo de ' + dados.sentido.toLowerCase() + '.' };
    const volume = numero_(dados.volume_ml);
    if (volume === null || isNaN(volume) || volume <= 0 || volume > 5000) return { erro: 'Volume: informe em ml (1 a 5000).' };
    return { valores: { sentido: dados.sentido, tipo: tipo, volume_ml: Math.round(volume) } };
  },
  // Episódio intestinal (0.17.0): onde + o que houve (massagem, gases, fezes), em qualquer combinação; uma linha só.
  // Pedido sem "fezes" é do app antigo (só fezes, sem local): continua valendo.
  evacuacao: function (dados, antigo) {
    garantirListas_();
    const ant = antigo || {};
    const antigoApp = dados.fezes === undefined;
    const local = String(dados.local || '').trim();
    if (!(antigoApp && !local) && !(local && (naLista_('local_evacuacao', local) || local === ant.local))) {
      return { erro: 'Marque onde foi (ex.: aparelho sanitário ou cama).' };
    }
    const massagem = dados.massagem === 'Sim' ? 'Sim' : 'Não';
    const temGases = dados.tem_gases === 'Sim';
    const temFezes = antigoApp || dados.fezes === 'Sim';
    if (massagem === 'Não' && !temGases && !temFezes) return { erro: 'Marque o que houve: massagem, gases ou fezes.' };
    if (temGases && LISTAS_REGISTRO.gases.indexOf(dados.gases) < 0) return { erro: 'Gases: marque pouco, médio ou muito.' };
    const valores = { local: local, massagem: massagem, gases: temGases ? dados.gases : '', bristol: '', quantidade: '', cor: '' };
    if (!temFezes) return { valores: valores };
    const bristol = numero_(dados.bristol);
    if (bristol === null || isNaN(bristol) || bristol < 1 || bristol > 7 || bristol % 1) {
      return { erro: 'Marque a escala de Bristol (1 a 7).' };
    }
    const gramas = numero_(dados.quantidade);   // estimada no olho, em gramas
    if (gramas === null || isNaN(gramas) || gramas <= 0 || gramas > 2000) {
      return { erro: 'Quantidade: informe em gramas (1 a 2000).' };
    }
    const cor = String(dados.cor || '').trim();
    if (cor && !naLista_('cor_fezes', cor) && cor !== ant.cor) return { erro: 'Cor inválida.' };
    valores.bristol = bristol; valores.quantidade = Math.round(gramas); valores.cor = cor;
    return { valores: valores };
  },
  // Baixa de medicação (0.25.0): quanto foi dado, na unidade em que o estoque do medicamento é contado (comprimido,
  // sachê, frasco…). Só medicamento ativo com estoque controlado; na correção, o mesmo de antes continua valendo.
  baixa: function (dados, antigo) {
    garantirListas_();
    const m = indexar_(tabela_('medicamento').linhas)[String(dados.medicamento_id || '')];
    const igualAntes = !!antigo && !!m && antigo.medicamento_id === m.id;
    if (!m || !((ativo_(m.ativo) && m.estoque_unidade) || igualAntes)) {
      return { erro: 'Escolha um medicamento com estoque controlado.' };
    }
    const n = numero_(dados.quantidade);
    if (n === null || isNaN(n) || n <= 0 || n > DOSE_MAX) return { erro: 'Quantidade inválida (maior que zero, até ' + DOSE_MAX + ').' };
    const unidade = m.estoque_unidade || (igualAntes ? antigo.unidade : '');
    return { valores: { medicamento_id: m.id, quantidade: arredonda_(n), unidade: unidade } };
  },
};

/** Está ativo na lista auxiliar (pelo nome)? */
function naLista_(aba, nome) {
  return tabela_(aba).linhas.some(function (t) { return ativo_(t.ativo) && t.nome === nome; });
}
function nomesAtivos_(aba) {
  return tabela_(aba).linhas.filter(function (t) { return ativo_(t.ativo); }).map(function (t) { return t.nome; });
}

function registrarSinais_(u, dados) { return registrarTipo_(u, dados, 'sinais'); }
function registrarHidrico_(u, dados) { return registrarTipo_(u, dados, 'hidrico'); }
function registrarEvacuacao_(u, dados) { return registrarTipo_(u, dados, 'evacuacao'); }

/** Baixa de medicação (0.25.0): grava a linha em baixa_medicacao e tira do estoque (movimento ligado pelo baixa_id). */
function registrarBaixa_(u, dados) {
  const r = registrarTipo_(u, dados, 'baixa');
  if (!r.ok) return r;
  const b = tabela_('baixa_medicacao').linhas.filter(function (l) { return l.id === r.id; })[0];
  if (b) estoqueDaBaixa_(u, b, '');
  return r;
}

const ABA_DO_TIPO = { dose: 'administracao', sinais: 'sinais_vitais', hidrico: 'hidrico', evacuacao: 'evacuacao',
  baixa: 'baixa_medicacao' };
const PREFIXO_DO_TIPO = { sinais: 'SV', hidrico: 'HID', evacuacao: 'EVA', baixa: 'BXM' };

function registrarTipo_(u, dados, tipo) {
  if (semPermissao_(u)) return semPermissao_(u);
  if (tipo === 'baixa') abaAutomatica_('baixa_medicacao');   // a aba nasce no primeiro uso (e ganha as colunas que faltarem)
  const c = CONFERIR_VALORES_[tipo](dados);
  if (c.erro) return { ok: false, erro: c.erro };
  return gravarRegistro_(u, dados, ABA_DO_TIPO[tipo], PREFIXO_DO_TIPO[tipo], c.valores);
}

/** Parte comum: permissão, paciente, responsável, hora e log. Correção vem depois (Histórico); só o admin apaga (D21). */
function gravarRegistro_(u, dados, aba, prefixo, valores) {
  if (semPermissao_(u)) return semPermissao_(u);
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  let paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0];
  if (!paciente && !dados.paciente_id && pacientes.length === 1) paciente = pacientes[0];
  if (!paciente) return { ok: false, erro: 'Escolha o paciente.' };

  const tz = fuso_();
  const agora = new Date();
  const comum = validarRegistro_(u, dados, agora, tz, false);
  if (comum.erro) return { ok: false, erro: comum.erro };

  const id = prefixo + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  const agoraTxt = Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm');
  const linha = {
    id: id, paciente_id: paciente.id, data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    responsavel_id: comum.responsavel.id, observacao: textoLivre_(comum.observacao),
    registrado_por: u.usuario, registrado_em: agoraTxt, editado_por: u.usuario, editado_em: agoraTxt,
  };
  Object.keys(valores).forEach(function (k) { linha[k] = valores[k]; });
  inserirLinhas_(tabela_(aba), [linha]);
  const tipo = Object.keys(ABA_DO_TIPO).filter(function (k) { return ABA_DO_TIPO[k] === aba; })[0];
  logRegistro_(u, comum.responsavel, tipo, id, 'lançou', (valores.medicamento_id ? [remedioDoLog_(valores.medicamento_id)] : [])
    .concat(['hora: ' + linha.data_hora],
    Object.keys(valores).filter(function (k) { return valores[k] !== '' && valores[k] !== null && valores[k] !== undefined; })
      .map(function (k) { return k + ': ' + valores[k]; }),
    linha.observacao ? ['obs: ' + linha.observacao] : []).join('; '));
  return { ok: true, id: id };
}

function semPermissao_(u) {
  return PODE_REGISTRAR.indexOf(u.perfil) < 0 ? { ok: false, erro: 'Seu perfil só pode ver, não registrar.' } : null;
}

/** Princípio ativo com a concentração: "carmelose sódica 5 mg/ml" · "Losartana 50 mg" (comprimido/cápsula) · "40 mg/0,4 ml". */
function principioRemedio_(m) {
  return (m.principio_ativo || m.nome) + concentracaoRemedio_(m);
}
function concentracaoRemedio_(m) {
  let conc = m.concentracao_valor ? ' ' + m.concentracao_valor + ' ' + m.concentracao_unidade : '';
  if (conc && m.por_unidade && UNIDADES_POR_PECA_.indexOf(m.por_unidade) < 0) {
    conc += '/' + (m.por_quantidade && String(m.por_quantidade) !== '1' ? m.por_quantidade + ' ' : '') + m.por_unidade;
  }
  return conc;
}

/** "Acu Fresh (carmelose sódica 5 mg/ml)"; quando o nome é o próprio princípio ativo, só "Simeticona 75 mg/ml". */
function nomeRemedio_(m) {
  if (!m) return '';
  const igual = String(m.principio_ativo || m.nome).toLowerCase() === String(m.nome).toLowerCase();
  return igual ? m.nome + concentracaoRemedio_(m) : m.nome + ' (' + principioRemedio_(m) + ')';
}
const UNIDADES_POR_PECA_ = ['comprimido', 'cápsula'];

/** "2 gotas", "1 gota", "1,5 comprimido", "10 ml": o plural é só na tela; a planilha guarda a unidade como está na lista. */
function doseTexto_(dose, unidade) {
  const n = parseFloat(String(dose).replace(',', '.'));
  let u = String(unidade || '');
  if (n >= 2 && u.length > 2 && /^[a-zà-ú]+$/.test(u)) {
    u = /ão$/.test(u) ? u.replace(/ão$/, 'ões') : /[aeioêé]$/.test(u) ? u + 's' : u;
  }
  return (String(dose == null ? '' : dose) + ' ' + u).trim();
}   // "50 mg" já diz "por comprimido"

// ---------------------------------------------------------------- Histórico e correção

/**
 * Registros de um paciente por dia em que aconteceram (data_hora, não a data do lançamento): os últimos HISTORICO_DIAS
 * dias ou, com dados.de/dados.ate (aaaa-MM-dd), esse período (até HISTORICO_MAX_DIAS dias).
 * Do dia mais recente para o mais antigo; dentro do dia, por hora.
 * Doses entram no dia em que estavam previstas (esporádicas: no dia em que foram dadas). O saldo hídrico é do dia
 * do calendário (00h–24h). dados: { paciente_id? } — sem ele, o primeiro paciente ativo.
 */
function historico_(u, dados) {
  const tz = fuso_();
  const agora = new Date();
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0] || pacientes[0];
  const periodo = periodoHistorico_(dados, agora, tz);
  if (periodo.erro) return { ok: false, erro: periodo.erro };
  const desde = periodo.de;
  const ate = periodo.ate;
  const resposta = { ok: true, paciente_id: paciente ? paciente.id : '', dias_mostrados: periodo.dias,
    de: periodo.de, ate: periodo.ate, escolhido: periodo.escolhido, dias: [] };
  if (!paciente) return resposta;

  const equipe = indexar_(tabela_('equipe').linhas);
  const meds = indexar_(tabela_('medicamento').linhas);
  const dias = {};
  const noDia = function (quando) {
    const chave = chaveDiaDe_(quando, tz);
    if (chave < desde || chave > ate) return null;
    if (!dias[chave]) {
      dias[chave] = { chave: chave, data: Utilities.formatDate(quando, tz, 'dd/MM/yyyy'),
        doses: [], sinais: [], hidrico: [], evacuacao: [], baixas: [], corpo: [], entrada_ml: 0, saida_ml: 0, saldo_ml: 0 };
    }
    return dias[chave];
  };
  // Parte comum a todo item. `lancadoEm` = quando foi lançado (base dos 3 plantões); null = não se corrige por aqui.
  const item = function (l, quando, tipo, lancadoEm) {
    return {
      registro: tipo, id: l.id, ordem: quando.getTime(),
      hora: Utilities.formatDate(quando, tz, 'HH:mm'),
      data_hora: Utilities.formatDate(quando, tz, "yyyy-MM-dd'T'HH:mm"),
      responsavel_id: l.responsavel_id || '',
      responsavel: (equipe[l.responsavel_id] || {}).nome || '',
      observacao: l.observacao || '',
      registrado_por: l.registrado_por || '', registrado_em: l.registrado_em || '', editado_por: l.editado_por || '',
      pode_corrigir: lancadoEm !== null && !motivoNaoCorrige_(u, l, lancadoEm, agora, tz),
    };
  };
  const ponto = function (v) { return String(v || '').replace(',', '.'); };   // "36,5" → "36.5" (campo numérico)

  tabela_('administracao').linhas.forEach(function (a) {
    if (a.paciente_id !== paciente.id || a.status === 'Cancelado' || STATUS_DOSE.indexOf(a.status) < 0) return;
    const prevista = lerData_(a.data_hora_prevista, tz);
    const dada = lerData_(a.data_hora, tz);
    const pendente = a.status === 'Pendente';
    if (pendente && (!prevista || agora - prevista <= TOLERANCIA_MIN * 60000)) return;   // ainda no prazo: está na Hoje
    const quando = pendente ? prevista : dada || prevista;
    if (!quando) return;
    const dia = noDia(prevista || dada);
    if (!dia) return;
    const x = item(a, quando, 'dose', pendente ? null : a.editado_em || a.registrado_em);
    x.remedio = nomeRemedio_(meds[a.medicamento_id]) || a.medicamento_id;
    x.dose = doseTexto_(a.dose, a.unidade);
    x.status = a.status;
    x.esporadica = !a.horario_id;
    x.prevista = prevista ? Utilities.formatDate(prevista, tz, 'HH:mm') : '';
    x.valores = { status: pendente ? '' : a.status };
    if (x.esporadica) { x.valores.dose = ponto(a.dose); x.unidade = a.unidade || ''; }   // 0.23.0: corrige a quantidade
    dia.doses.push(x);
  });

  tabela_('sinais_vitais').linhas.forEach(function (s) {
    const quando = s.paciente_id === paciente.id && lerData_(s.data_hora, tz);
    const dia = quando && noDia(quando);
    if (!dia) return;
    const x = item(s, quando, 'sinais', s.registrado_em);
    x.valores = {};
    x.destaques = [];
    Object.keys(FAIXAS_SINAIS).forEach(function (c) {
      x.valores[c] = ponto(s[c]);
      const n = numero_(s[c]);
      if (n !== null && !isNaN(n) && DESTAQUES_SINAIS[c] && DESTAQUES_SINAIS[c](n)) x.destaques.push(c);
    });
    dia.sinais.push(x);
  });

  tabela_('hidrico').linhas.forEach(function (h) {
    const quando = h.paciente_id === paciente.id && lerData_(h.data_hora, tz);
    const dia = quando && noDia(quando);
    if (!dia) return;
    const x = item(h, quando, 'hidrico', h.registrado_em);
    x.valores = { sentido: h.sentido, tipo: h.tipo, volume_ml: ponto(h.volume_ml) };
    const ml = numero_(h.volume_ml) || 0;
    if (h.sentido === 'Entrada') dia.entrada_ml += ml;
    else if (h.sentido === 'Saída') dia.saida_ml += ml;
    dia.hidrico.push(x);
  });

  tabela_('evacuacao').linhas.forEach(function (e) {
    const quando = e.paciente_id === paciente.id && lerData_(e.data_hora, tz);
    const dia = quando && noDia(quando);
    if (!dia) return;
    const x = item(e, quando, 'evacuacao', e.registrado_em);
    x.valores = { local: e.local || '', massagem: e.massagem === 'Sim' ? 'Sim' : 'Não', tem_gases: e.gases ? 'Sim' : 'Não',
      gases: e.gases || '', fezes: e.bristol !== '' && e.bristol != null ? 'Sim' : 'Não',
      bristol: e.bristol, quantidade: e.quantidade, cor: e.cor || '' };
    dia.evacuacao.push(x);
  });

  // Baixas de medicação (0.25.0): todos veem; só o admin corrige e apaga
  const temBaixas = !!planilha_().getSheetByName('baixa_medicacao');
  (temBaixas ? tabela_('baixa_medicacao').linhas : []).forEach(function (b) {
    const quando = b.paciente_id === paciente.id && lerData_(b.data_hora, tz);
    const dia = quando && noDia(quando);
    if (!dia) return;
    const x = item(b, quando, 'baixa', u.perfil === 'admin' ? b.registrado_em : null);
    x.remedio = nomeRemedio_(meds[b.medicamento_id]) || b.medicamento_id;
    x.dose = doseTexto_(b.quantidade, b.unidade);
    x.unidade = b.unidade || '';
    x.valores = { medicamento_id: b.medicamento_id, quantidade: ponto(b.quantidade) };
    dia.baixas.push(x);
  });

  // Corpo (0.26.0, Corpo.gs): só mostra; as atualizações são feitas na tela Corpo
  if (typeof corpoNoHistorico_ === 'function') corpoNoHistorico_(paciente.id, tz, noDia, item);

  const porHora = function (a, b) { return a.ordem - b.ordem; };
  resposta.dias = Object.keys(dias).sort().reverse().map(function (k) {
    const d = dias[k];
    ['doses', 'sinais', 'hidrico', 'evacuacao', 'baixas', 'corpo'].forEach(function (lista) { d[lista].sort(porHora); });
    d.saldo_ml = d.entrada_ml - d.saida_ml;
    return d;
  });
  return resposta;
}

/** Período do Histórico em chaves aaaaMMdd: { de, ate, dias, escolhido } ou { erro }. */
function periodoHistorico_(dados, agora, tz) {
  const hoje = chaveDiaDe_(agora, tz);
  const chave = function (v) { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? m[1] + m[2] + m[3] : ''; };
  const de = chave(dados.de), ate = chave(dados.ate);
  if (!dados.de && !dados.ate) {
    return { de: chaveDiaDe_(new Date(agora.getTime() - (HISTORICO_DIAS - 1) * 864e5), tz), ate: hoje, dias: HISTORICO_DIAS, escolhido: false };
  }
  if (!de || !ate) return { erro: 'Escolha a data de início e a de fim.' };
  if (de > ate) return { erro: 'A data de início é depois da data de fim.' };
  const dias = diaNumero_(ate) - diaNumero_(de) + 1;
  if (dias > HISTORICO_MAX_DIAS) return { erro: 'Escolha um período de até ' + HISTORICO_MAX_DIAS + ' dias.' };
  return { de: de, ate: ate, dias: dias, escolhido: true };
}

/**
 * Quem pode corrigir a linha l: admin sempre; leitura nunca; enfermagem só o que aconteceu (data_hora) num dos seus
 * plantões corrigíveis (plantoesCorrigiveis_). `lancadoEm` vazio = não se corrige por aqui. Devolve o motivo ou ''.
 */
function motivoNaoCorrige_(u, l, lancadoEm, agora, tz) {
  if (PODE_REGISTRAR.indexOf(u.perfil) < 0) return 'Seu perfil só pode ver.';
  if (u.perfil === 'admin') return '';
  const quando = lerData_(l.data_hora || l.data_hora_prevista, tz);
  const meus = u.equipe_id ? plantoesCorrigiveis_(u.equipe_id, agora, tz) : {};
  return quando && meus[turnoDe_(quando, tz).indice] ? ''
    : 'Você corrige só o que aconteceu nos seus ' + CORRIGE_PLANTOES + ' últimos plantões (até ' + CORRIGE_DIAS
      + ' dias). Fale com o admin.';
}

/**
 * Plantões (índices de turnoDe_) em que a pessoa pode corrigir: os seus plantões já começados (Escala, Prevista),
 * do mais recente para trás, juntando turnos seguidos dela (dobra = 1 plantão); os CORRIGE_PLANTOES primeiros,
 * e só os turnos que começaram nos últimos CORRIGE_DIAS dias. Devolve { indice: true }.
 */
function plantoesCorrigiveis_(equipeId, agora, tz) {
  const chaveMemo = 'corrige_' + equipeId;
  if (MEMO_[chaveMemo]) return MEMO_[chaveMemo];
  const atual = turnoDe_(agora, tz).indice;
  const indices = tabela_('escala').linhas
    .filter(function (e) { return e.situacao === 'Prevista' && e.profissional_id === equipeId && (e.turno === 'Diurno' || e.turno === 'Noturno'); })
    .map(function (e) { return diaNumero_(chaveDia_(e.data)) * 2 + (e.turno === 'Noturno' ? 1 : 0); })
    .filter(function (i) { return i <= atual; })
    .sort(function (a, b) { return b - a; });
  const saida = {};
  let blocos = 0;
  let anterior = null;
  for (const i of indices) {
    if (i === anterior) continue;                             // linha repetida
    if (anterior === null || i !== anterior - 1) blocos++;    // turno seguido do anterior = mesma dobra
    if (blocos > CORRIGE_PLANTOES) break;
    if (Math.floor(i / 2) >= Math.floor(atual / 2) - CORRIGE_DIAS) saida[i] = true;   // dia do turno: até 7 dias atrás
    anterior = i;
  }
  MEMO_[chaveMemo] = saida;
  return saida;
}

/**
 * Plantão que contém o momento: Diurno 07h–19h; Noturno 19h–07h, que pertence ao dia em que começou.
 * `indice` conta plantões seguidos (dois por dia): a diferença entre dois índices = quantos plantões se passaram.
 */
function turnoDe_(quando, tz) {
  const hora = Number(Utilities.formatDate(quando, tz, 'H'));
  const turno = hora >= 7 && hora < 19 ? 'Diurno' : 'Noturno';
  const inicio = hora < 7 ? new Date(quando.getTime() - 864e5) : quando;
  const chave = Utilities.formatDate(inicio, tz, 'yyyyMMdd');
  return { turno: turno, chave: chave, indice: diaNumero_(chave) * 2 + (turno === 'Noturno' ? 1 : 0) };
}

/**
 * Corrige um registro: a mesma linha é atualizada (nada é apagado) e editado_por/editado_em guardam quem corrigiu.
 * O paciente não muda. dados: { registro: dose|sinais|hidrico|evacuacao|baixa, id, data_hora, responsavel_id, observacao,
 *   ...valores } — "registro" e não "tipo", porque o hídrico já tem um campo tipo (Água, Urina…).
 * A baixa de medicação (0.25.0) só o admin corrige; o estoque acompanha (estoqueDaBaixa_).
 */
function corrigir_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  const aba = ABA_DO_TIPO[dados.registro];
  if (!aba) return { ok: false, erro: 'Tipo de registro inválido.' };
  if (dados.registro === 'baixa' && u.perfil !== 'admin') return { ok: false, erro: 'Só o admin corrige uma baixa de medicação.' };
  if (!dados.data_hora) return { ok: false, erro: 'Informe a hora.' };
  const tz = fuso_();
  const agora = new Date();
  garantirListas_();   // colunas novas antes de ler a aba (senão a correção não as grava)
  const t = tabela_(aba);
  const l = t.linhas.filter(function (x) { return x.id === dados.id; })[0];
  if (!l) return { ok: false, erro: 'Registro não encontrado.' };

  const ehDose = dados.registro === 'dose';
  const situacoes = ['Administrado', 'Recusado', 'Não administrado'];
  if (ehDose && situacoes.indexOf(l.status) < 0) {
    return { ok: false, erro: 'Esta dose não se corrige por aqui (' + l.status + ').' };
  }
  const naoCorrige = motivoNaoCorrige_(u, l, ehDose ? l.editado_em || l.registrado_em : l.registrado_em, agora, tz);
  if (naoCorrige) return { ok: false, erro: naoCorrige };

  let valores;
  if (ehDose) {
    if (situacoes.indexOf(dados.status) < 0) return { ok: false, erro: 'Situação inválida.' };
    valores = { status: dados.status };
    // esporádica (0.23.0): a quantidade dada também se corrige
    if (!l.horario_id && dados.dose !== undefined && String(dados.dose).trim() !== '') {
      const n = numero_(dados.dose);
      if (!(n > 0) || n > DOSE_MAX) return { ok: false, erro: 'Quantidade inválida (maior que zero, até ' + DOSE_MAX + ').' };
      valores.dose = n;
    }
  } else {
    const c = CONFERIR_VALORES_[dados.registro](dados, l);
    if (c.erro) return { ok: false, erro: c.erro };
    valores = c.valores;
  }

  // Manter a hora que já estava não esbarra no limite de 48 h (só mudar para uma hora antiga esbarra).
  const antes = lerData_(l.data_hora, tz);
  const mesmaHora = !!antes && Utilities.formatDate(antes, tz, "yyyy-MM-dd'T'HH:mm") === String(dados.data_hora).slice(0, 16);
  const comum = validarRegistro_(u, dados, agora, tz, false, mesmaHora, l.responsavel_id || '');
  if (comum.erro) return { ok: false, erro: comum.erro };
  if (u.perfil !== 'admin' && !mesmaHora
    && !(u.equipe_id && plantoesCorrigiveis_(u.equipe_id, agora, tz)[turnoDe_(comum.quando, tz).indice])) {
    return { ok: false, erro: 'A nova hora precisa cair num dos seus plantões. Fale com o admin.' };
  }
  if (ehDose && (dados.status !== 'Administrado' || !l.horario_id) && !comum.observacao) {
    return { ok: false, erro: 'Escreva o motivo na observação.' };
  }

  const campos = Object.assign(valores, {
    data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    responsavel_id: comum.responsavel.id,
    observacao: textoLivre_(comum.observacao),
    editado_por: u.usuario,
    editado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm'),
  });
  Object.keys(campos).forEach(function (c) { if (t.cab.indexOf(c) < 0) delete campos[c]; });   // ex.: sem editado_em
  const mudancas = mudancasRegistro_(l, campos, tz);
  const remedioAntes = l.medicamento_id;
  gravarCampos_(t, l._linha, campos);
  logRegistro_(u, comum.responsavel, dados.registro, l.id, 'corrigiu',
    (ehDose || dados.registro === 'baixa' ? remedioDoLog_(remedioAntes) + '; ' : '') + (mudancas.length ? mudancas.join('; ') : 'sem mudança nos valores'));
  if (ehDose) estoqueDaDose_(u, l, 'correção');   // l já tem os valores novos (gravarCampos_ atualiza a linha lida)
  if (dados.registro === 'baixa') estoqueDaBaixa_(u, l, 'correção');
  return ehDose ? { ok: true, recarregar: true } : { ok: true, id: l.id };
}

/**
 * Apaga um registro (D21, 0.21.0): só o admin, pelo Histórico. Vale para sinais, hídrico, evacuação, dose
 * esporádica e baixa de medicação (0.25.0: o estoque recebe de volta); a dose do horário não se apaga (o app a recriaria) — corrige-se a situação. Antes de tirar a linha,
 * o log_registros guarda a linha inteira ("apagou"), para dar para refazer à mão.
 * dados: { registro: dose|sinais|hidrico|evacuacao|baixa, id }
 */
function apagar_(u, dados) {
  if (u.perfil !== 'admin') return { ok: false, erro: 'Só o admin apaga registros.' };
  const nomeAba = ABA_DO_TIPO[dados.registro];
  if (!nomeAba) return { ok: false, erro: 'Tipo de registro inválido.' };
  const t = tabela_(nomeAba);
  const l = t.linhas.filter(function (x) { return x.id === dados.id; })[0];
  if (!l) return { ok: false, erro: 'Registro não encontrado (já foi apagado?).' };
  const ehDose = dados.registro === 'dose';
  if (ehDose && (l.horario_id || l.status === 'Pendente')) {
    return { ok: false, erro: 'Dose do horário não se apaga: corrija a situação dela.' };
  }
  // A linha ainda é a mesma? (alguém pode ter mexido na planilha à mão desde a leitura)
  const colId = t.cab.indexOf('id') + 1;
  if (String(t.aba.getRange(l._linha, colId).getValue()).trim() !== l.id) {
    return { ok: false, erro: 'A planilha mudou durante o pedido. Atualize e tente de novo.' };
  }
  const tz = fuso_();
  const quando = lerData_(l.data_hora, tz);
  const copia = t.cab.filter(function (c) { return c && c !== 'id' && l[c] !== undefined && l[c] !== ''; })
    .map(function (c) { return c + ': ' + l[c]; }).join('; ');
  const responsavel = indexar_(tabela_('equipe').linhas)[l.responsavel_id];
  // Primeiro o log (se a exclusão falhar, sobra um log a mais; nunca uma linha sumida sem cópia).
  logRegistro_(u, responsavel, dados.registro, l.id, 'apagou',
    (ehDose || dados.registro === 'baixa' ? remedioDoLog_(l.medicamento_id) + '; ' : '') + copia);
  t.aba.deleteRow(l._linha);
  esquecerAba_(nomeAba);
  if (dados.registro === 'sinais' && typeof tirarLigacoesDe_ === 'function') tirarLigacoesDe_('sinais', l.id);   // 0.27.0
  if (ehDose) estoqueDaDose_(u, Object.assign({}, l, { status: 'Apagado' }), 'dose apagada');
  if (dados.registro === 'baixa') estoqueDaBaixa_(u, Object.assign({}, l, { apagada: true }), 'baixa apagada');
  return ehDose ? { ok: true, recarregar: true }
    : { ok: true, id: l.id, quando: quando ? Utilities.formatDate(quando, tz, 'dd/MM/yyyy HH:mm') : '' };
}

// ---------------------------------------------------------------- Relatórios (0.21.0)

const RELATORIO_DIAS = [14, 30, 90];
const MEDIAS_MOVEIS = [3, 5, 7, 10];

/**
 * Evacuações de um paciente para a tela Relatórios: o período pedido (dados.dias: 14, 30 ou 90) e mais 9 dias antes,
 * para a média móvel de 10 dias do primeiro dia. As contas (fezes por dia, médias, gases) são feitas no aparelho.
 * Todos os perfis veem. Devolve { hoje, inicio (1º registro do paciente), eventos: [{ data_hora, bristol, quantidade, gases }],
 * ultima_fezes, ultimos_gases } — os dois últimos: o episódio mais recente ANTES de hoje (cards "dias sem…", 0.22.0),
 * procurado em todo o histórico, não só no período.
 */
function relatorioEvacuacao_(u, dados) {
  const tz = fuso_();
  const agora = new Date();
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0] || pacientes[0];
  const dias = RELATORIO_DIAS.indexOf(Number(dados.dias)) >= 0 ? Number(dados.dias) : 30;
  const hoje = chaveDiaDe_(agora, tz);
  const desde = chaveDiaDe_(new Date(agora.getTime() - (dias - 1 + Math.max.apply(null, MEDIAS_MOVEIS) - 1) * 864e5), tz);
  const resposta = { ok: true, paciente_id: paciente ? paciente.id : '', dias: dias,
    hoje: Utilities.formatDate(agora, tz, 'yyyy-MM-dd'), inicio: '', eventos: [], ultima_fezes: '', ultimos_gases: '' };
  if (!paciente) return resposta;
  let primeiro = null, ultFezes = null, ultGases = null;
  tabela_('evacuacao').linhas.forEach(function (e) {
    const quando = e.paciente_id === paciente.id && lerData_(e.data_hora, tz);
    if (!quando) return;
    if (!primeiro || quando < primeiro) primeiro = quando;
    const chave = chaveDiaDe_(quando, tz);
    if (chave < hoje) {   // hoje ainda está acontecendo: não entra nos cards
      if ((numero_(e.bristol) || numero_(e.quantidade)) && (!ultFezes || quando > ultFezes)) ultFezes = quando;
      if (String(e.gases || '').trim() && (!ultGases || quando > ultGases)) ultGases = quando;
    }
    if (chave < desde || chave > hoje) return;
    resposta.eventos.push({
      data_hora: Utilities.formatDate(quando, tz, "yyyy-MM-dd'T'HH:mm"),
      bristol: numero_(e.bristol), quantidade: numero_(e.quantidade), gases: e.gases || '',
    });
  });
  if (primeiro) resposta.inicio = Utilities.formatDate(primeiro, tz, 'yyyy-MM-dd');
  if (ultFezes) resposta.ultima_fezes = Utilities.formatDate(ultFezes, tz, "yyyy-MM-dd'T'HH:mm");
  if (ultGases) resposta.ultimos_gases = Utilities.formatDate(ultGases, tz, "yyyy-MM-dd'T'HH:mm");
  resposta.eventos.sort(function (a, b) { return a.data_hora < b.data_hora ? -1 : a.data_hora > b.data_hora ? 1 : 0; });
  return resposta;
}

/**
 * Balanço hídrico de um paciente para a tela Relatório (aba Hídrico): só o período pedido (dados.dias: 14, 30 ou 90),
 * sem dias extras (não há média móvel). As contas (por dia, por turno, por tipo, saldo) são feitas no aparelho.
 * Todos os perfis veem. Devolve { hoje, inicio (1º registro hídrico do paciente),
 * eventos: [{ data_hora, sentido, tipo, volume_ml }] } em ordem de hora.
 */
function relatorioHidrico_(u, dados) {
  const tz = fuso_();
  const agora = new Date();
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0] || pacientes[0];
  const dias = RELATORIO_DIAS.indexOf(Number(dados.dias)) >= 0 ? Number(dados.dias) : 30;
  const hoje = chaveDiaDe_(agora, tz);
  const desde = chaveDiaDe_(new Date(agora.getTime() - (dias - 1) * 864e5), tz);
  const resposta = { ok: true, paciente_id: paciente ? paciente.id : '', dias: dias,
    hoje: Utilities.formatDate(agora, tz, 'yyyy-MM-dd'), inicio: '', eventos: [] };
  if (!paciente) return resposta;
  let primeiro = null;
  tabela_('hidrico').linhas.forEach(function (h) {
    const quando = h.paciente_id === paciente.id && lerData_(h.data_hora, tz);
    if (!quando || (h.sentido !== 'Entrada' && h.sentido !== 'Saída')) return;
    if (!primeiro || quando < primeiro) primeiro = quando;
    const chave = chaveDiaDe_(quando, tz);
    if (chave < desde || chave > hoje) return;
    resposta.eventos.push({ data_hora: Utilities.formatDate(quando, tz, "yyyy-MM-dd'T'HH:mm"),
      sentido: h.sentido, tipo: String(h.tipo || '').trim() || 'Sem tipo', volume_ml: numero_(h.volume_ml) || 0 });
  });
  if (primeiro) resposta.inicio = Utilities.formatDate(primeiro, tz, 'yyyy-MM-dd');
  resposta.eventos.sort(function (a, b) { return a.data_hora < b.data_hora ? -1 : a.data_hora > b.data_hora ? 1 : 0; });
  return resposta;
}

// ---------------------------------------------------------------- Medicamentos: função e estoque (0.23.0)

/**
 * Estrutura nova dos medicamentos: abas funcao_medicamento, estoque_movimento e baixa_medicacao (0.25.0), colunas novas do medicamento e a
 * unidade "frasco" (estoque de líquido conta frascos). Confere a cada 6 h (a marca fica no cache).
 */
function garantirMedicamentos_() {
  const cache = CacheService.getScriptCache();
  if (cache.get('estrutura_med_0.25')) return;
  abaAutomatica_('funcao_medicamento');
  abaAutomatica_('estoque_movimento');   // 0.25.0: ganha a coluna baixa_id
  abaAutomatica_('baixa_medicacao');     // 0.25.0
  abaAutomatica_('unidade_apresentacao');
  ['funcao', 'estoque_unidade', 'estoque_minimo'].forEach(function (c) { garantirColuna_('medicamento', c); });
  // "frasco" uma vez só: se já existe (mesmo desativada pelo admin), não mexe
  const ua = tabela_('unidade_apresentacao');
  if (!ua.linhas.some(function (l) { return String(l.nome).toLowerCase() === 'frasco'; })) {
    const id = idCad_('UAP', proximoNumero_(ua, 'UAP'));
    inserirLinhas_(ua, [{ id: id, nome: 'frasco', ativo: true }]);
    logCadastro_('sistema', 'unidade_apresentacao', id, 'Novo', 'Nome: frasco (para o estoque de líquidos)');
  }
  cache.put('estrutura_med_0.25', '1', 6 * 3600);
}

const mesmaUnidade_ = function (a, b) { return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase(); };
const arredonda_ = function (n) { return Math.round(n * 1000) / 1000; };

/** Saldo atual de um medicamento (soma das quantidades). */
function saldoEstoque_(t, medicamentoId) {
  return arredonda_(t.linhas.reduce(function (s, l) {
    return l.medicamento_id === medicamentoId ? s + (numero_(l.quantidade) || 0) : s;
  }, 0));
}

function novoMovimento_(t, u, m, tipo, quantidade, motivo, administracaoId, baixaId) {
  const tz = fuso_();
  const agora = Utilities.formatDate(new Date(), tz, 'dd/MM/yyyy HH:mm');
  const saldo = arredonda_(saldoEstoque_(t, m.id) + quantidade);
  inserirLinhas_(t, [{
    id: 'EST-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10), medicamento_id: m.id, data_hora: "'" + agora,
    tipo: tipo, quantidade: arredonda_(quantidade), unidade: m.estoque_unidade || '', saldo: saldo,
    motivo: textoLivre_(String(motivo || '').slice(0, 500)), administracao_id: administracaoId || '', baixa_id: baixaId || '',
    usuario: u.usuario, registrado_em: "'" + agora,
  }]);
  return saldo;
}

/**
 * Baixa automática: deixa o estoque coerente com a dose `a` (linha da administracao, já com os valores novos).
 * Administrado e na mesma unidade do estoque (ex.: comprimido) → tira a dose; qualquer outra situação → devolve o que
 * já tinha tirado. Compara com o que os movimentos dessa dose já somam, então corrigir duas vezes não tira duas vezes.
 * Dose em gotas/ml com estoque em frasco não baixa sozinha (lança-se "acabou um frasco" na tela Estoque).
 * Falha aqui nunca desfaz o registro da dose (só aparece no registro de execuções).
 */
function estoqueDaDose_(u, a, motivo) {
  try {
    const m = indexar_(tabela_('medicamento').linhas)[a.medicamento_id];
    if (!m || !m.estoque_unidade) return;   // estoque não controlado: nada a fazer
    const deve = a.status === 'Administrado' && mesmaUnidade_(a.unidade, m.estoque_unidade) ? -(numero_(a.dose) || 0) : 0;
    abaAutomatica_('estoque_movimento');
    const t = tabela_('estoque_movimento');
    const ja = arredonda_(t.linhas.reduce(function (s, l) {
      return l.administracao_id === a.id ? s + (numero_(l.quantidade) || 0) : s;
    }, 0));
    const dif = arredonda_(deve - ja);
    if (!dif) return;
    novoMovimento_(t, u, m, 'Dose', dif,
      (dif < 0 ? 'Dose administrada' : 'Devolvido: ' + motivo) + ' · ' + doseTexto_(a.dose, a.unidade), a.id);
  } catch (err) {
    console.error('estoque: ' + err);
  }
}

/**
 * Estoque da baixa de medicação `b` (linha de baixa_medicacao, já com os valores novos; b.apagada = foi apagada).
 * Como na dose: compara com o que os movimentos dessa baixa (coluna baixa_id) já somam e lança só a diferença, por
 * medicamento — trocar o medicamento na correção devolve ao antigo e tira do novo. Unidade diferente da do estoque
 * (o admin mudou "Estoque contado em" depois) não tira. Falha aqui nunca desfaz a baixa (só vai ao registro de execuções).
 */
function estoqueDaBaixa_(u, b, motivo) {
  try {
    abaAutomatica_('estoque_movimento');
    let t = tabela_('estoque_movimento');
    if (t.cab.indexOf('baixa_id') < 0) { esquecerAba_('estoque_movimento'); t = tabela_('estoque_movimento'); }
    const meds = indexar_(tabela_('medicamento').linhas);
    const ja = {};
    t.linhas.forEach(function (l) {
      if (l.baixa_id === b.id) ja[l.medicamento_id] = (ja[l.medicamento_id] || 0) + (numero_(l.quantidade) || 0);
    });
    if (b.medicamento_id && ja[b.medicamento_id] === undefined) ja[b.medicamento_id] = 0;
    Object.keys(ja).forEach(function (id) {
      const m = meds[id];
      if (!m || !m.estoque_unidade) return;
      const conta = !b.apagada && id === b.medicamento_id && mesmaUnidade_(b.unidade, m.estoque_unidade);
      const dif = arredonda_((conta ? -(numero_(b.quantidade) || 0) : 0) - arredonda_(ja[id]));
      if (!dif) return;
      novoMovimento_(t, u, m, 'Baixa', dif,
        (dif < 0 ? 'Baixa de medicação' : 'Devolvido: ' + motivo) + ' · ' + doseTexto_(b.quantidade, b.unidade), '', b.id);
    });
  } catch (err) {
    console.error('estoque (baixa): ' + err);
  }
}

const TIPOS_ESTOQUE = ['Entrada', 'Saída', 'Contagem'];
const ESTOQUE_SO_ADMIN = ['Entrada', 'Contagem'];   // enfermagem lança só a saída (acabou um frasco, caiu, estragou)
const ESTOQUE_CONSUMO_DIAS = 14;
const ESTOQUE_MOVIMENTOS = 20;

/**
 * Tela Estoque: cada medicamento ativo com estoque controlado (campo "Estoque contado em" no cadastro), o saldo,
 * o consumo médio dos últimos 14 dias (doses, baixas e saídas) e os últimos movimentos. Todos os perfis veem.
 */
function estoque_(u) {
  garantirListas_();
  const tz = fuso_();
  const agora = new Date();
  const t = tabela_('estoque_movimento');
  const prescricoes = tabela_('prescricao').linhas.filter(function (p) { return ativo_(p.ativo); });
  const desde = agora.getTime() - ESTOQUE_CONSUMO_DIAS * 864e5;
  const meds = tabela_('medicamento').linhas.filter(function (m) { return ativo_(m.ativo); });
  const itens = meds.filter(function (m) { return m.estoque_unidade; }).map(function (m) {
    const movs = t.linhas.filter(function (l) { return l.medicamento_id === m.id; });
    let consumo = 0;
    let primeiro = null;
    movs.forEach(function (l) {
      const q = numero_(l.quantidade) || 0;
      const quando = lerData_(String(l.data_hora).replace(/^'/, ''), tz);   // a linha recém-gravada ainda tem o '
      if (quando && (!primeiro || quando < primeiro)) primeiro = quando;
      if ((l.tipo === 'Dose' || l.tipo === 'Saída' || l.tipo === 'Baixa') && quando && quando.getTime() >= desde) consumo -= q;   // devolução desconta
    });
    // consumo por dia: divide pelos dias com controle (até 14), para não subestimar quem começou há pouco
    const diasBase = primeiro ? Math.min(ESTOQUE_CONSUMO_DIAS, Math.max(1, (agora - primeiro) / 864e5)) : 0;
    const porDia = diasBase && consumo > 0 ? arredonda_(consumo / diasBase) : 0;
    const saldo = saldoEstoque_(t, m.id);
    const minimo = numero_(m.estoque_minimo) || 0;
    return {
      medicamento_id: m.id, nome: nomeRemedio_(m), unidade: m.estoque_unidade, saldo: saldo, minimo: minimo,
      consumo_dia: porDia, dias_restantes: porDia > 0 && saldo > 0 ? Math.floor(saldo / porDia) : null,
      situacao: saldo <= 0 ? 'Zerado' : minimo && saldo <= minimo ? 'Baixo' : 'OK',
      baixa_automatica: prescricoes.some(function (p) { return p.medicamento_id === m.id && mesmaUnidade_(p.unidade, m.estoque_unidade); }),
      funcao: m.funcao || '',
      movimentos: movs.slice(-ESTOQUE_MOVIMENTOS).reverse().map(function (l) {
        return { data_hora: String(l.data_hora).replace(/^'/, ''), tipo: l.tipo, quantidade: numero_(l.quantidade) || 0, saldo: l.saldo,
          motivo: l.motivo || '', usuario: l.usuario || '' };
      }),
    };
  }).sort(function (a, b) { return a.nome.localeCompare(b.nome); });
  return {
    ok: true, itens: itens,
    sem_controle: meds.filter(function (m) { return !m.estoque_unidade; }).map(function (m) { return nomeRemedio_(m); }).sort(),
    pode_lancar: PODE_REGISTRAR.indexOf(u.perfil) >= 0,
    tipos: u.perfil === 'admin' ? TIPOS_ESTOQUE : PODE_REGISTRAR.indexOf(u.perfil) >= 0 ? ['Saída'] : [],
  };
}

/**
 * Lançamento manual. dados: { medicamento_id, tipo: Entrada|Saída|Contagem, quantidade, motivo }.
 * Contagem = "contei e tem N": grava a diferença para o saldo ficar N. Saída e contagem pedem o motivo.
 */
function estoqueLancar_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  garantirListas_();
  const tipo = String(dados.tipo || '');
  if (TIPOS_ESTOQUE.indexOf(tipo) < 0) return { ok: false, erro: 'Escolha entrada, saída ou contagem.' };
  if (ESTOQUE_SO_ADMIN.indexOf(tipo) >= 0 && u.perfil !== 'admin') return { ok: false, erro: 'Só o admin lança ' + tipo.toLowerCase() + '.' };
  const m = indexar_(tabela_('medicamento').linhas)[dados.medicamento_id];
  if (!m || !ativo_(m.ativo)) return { ok: false, erro: 'Medicamento não encontrado.' };
  if (!m.estoque_unidade) return { ok: false, erro: 'Este medicamento não tem estoque controlado (veja o cadastro).' };
  const n = numero_(dados.quantidade);
  if (n === null || isNaN(n) || n < 0 || (tipo !== 'Contagem' && n === 0) || n > 100000) {
    return { ok: false, erro: 'Quantidade inválida.' };
  }
  const motivo = String(dados.motivo || '').trim();
  if (tipo !== 'Entrada' && !motivo) return { ok: false, erro: 'Escreva o motivo (ex.: acabou um frasco, caiu no chão, contagem do mês).' };
  const t = tabela_('estoque_movimento');
  const quantidade = tipo === 'Entrada' ? n : tipo === 'Saída' ? -n : arredonda_(n - saldoEstoque_(t, m.id));
  if (tipo === 'Contagem' && !quantidade) return Object.assign(estoque_(u), { mensagem: 'O saldo já era esse. Nada mudou.' });
  const saldo = novoMovimento_(t, u, m, tipo, quantidade, motivo);
  return Object.assign(estoque_(u), { mensagem: tipo + ' lançada. Saldo: ' + doseTexto_(String(saldo).replace('.', ','), m.estoque_unidade) + '.' });
}

/**
 * Doses administradas no período (mesmos 14/30/90 dias do Relatório), com as funções de cada medicamento, para os
 * blocos "Medicamentos ligados" do Relatório. As contas são feitas no aparelho. Todos os perfis veem.
 */
function relatorioMedicamentos_(u, dados) {
  garantirListas_();
  const tz = fuso_();
  const agora = new Date();
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0] || pacientes[0];
  const dias = RELATORIO_DIAS.indexOf(Number(dados.dias)) >= 0 ? Number(dados.dias) : 30;
  const hoje = chaveDiaDe_(agora, tz);
  const desde = chaveDiaDe_(new Date(agora.getTime() - (dias - 1) * 864e5), tz);
  const meds = indexar_(tabela_('medicamento').linhas);
  const resposta = { ok: true, dias: dias, hoje: Utilities.formatDate(agora, tz, 'yyyy-MM-dd'),
    funcoes: tabela_('funcao_medicamento').linhas.filter(function (f) { return ativo_(f.ativo); })
      .map(function (f) { return { nome: f.nome, relatorio: f.relatorio || '' }; }),
    medicamentos: {}, doses: [] };
  if (!paciente) return resposta;
  tabela_('administracao').linhas.forEach(function (a) {
    if (a.paciente_id !== paciente.id || a.status !== 'Administrado') return;
    const quando = lerData_(a.data_hora, tz);
    const chave = quando && chaveDiaDe_(quando, tz);
    if (!chave || chave < desde || chave > hoje) return;
    const m = meds[a.medicamento_id];
    if (!resposta.medicamentos[a.medicamento_id]) {
      resposta.medicamentos[a.medicamento_id] = { nome: nomeRemedio_(m) || a.medicamento_id, funcoes: listaNomes_(m && m.funcao) };
    }
    resposta.doses.push({ d: Utilities.formatDate(quando, tz, "yyyy-MM-dd'T'HH:mm"), m: a.medicamento_id,
      q: numero_(a.dose) || 0, u: a.unidade || '', e: !a.horario_id });
  });
  resposta.doses.sort(function (x, y) { return x.d < y.d ? -1 : x.d > y.d ? 1 : 0; });
  return resposta;
}

// ---------------------------------------------------------------- Escala (modelo v3, D7–D10)

const ESCALA_DIAS = 14;          // a tela mostra hoje + 13 dias
const AGENDA_DIAS = 30;          // atendimentos fixos gerados com 30 dias de antecedência (D7)
const TURNOS = ['Diurno', 'Noturno', 'Atendimento'];
const FUNCOES_PLANTAO = ['Técnico(a) de enfermagem', 'Enfermeiro(a)', 'Cuidador(a)'];   // D8
const FUNCOES_ATENDIMENTO = ['Médico(a)', 'Terapeuta'];
const LOCAIS = ['Em casa', 'Fora de casa'];
const DIAS_SEMANA = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

/** "aaaaMMdd" → dias desde 01/01/1970 (conta inteira, sem fuso). */
function diaNumero_(chave) {
  return Date.UTC(Number(chave.slice(0, 4)), Number(chave.slice(4, 6)) - 1, Number(chave.slice(6, 8))) / 864e5;
}

/** De quantas em quantas semanas a agenda repete (0.19.0: além de semanal e quinzenal, a cada 3 ou 4). */
const SEMANAS_DA_FREQUENCIA = { 'Semanal': 1, 'Quinzenal': 2, 'A cada 3 semanas': 3, 'A cada 4 semanas': 4 };

/**
 * A regra da agenda vale nesse dia? Ativa, um dos dias marcados ("Terça, Quinta"), dentro do período e na semana certa:
 * as semanas são de calendário (domingo a sábado), contadas a partir da semana do início, como no Google Agenda.
 */
function regraValeNoDia_(r, chave) {
  if (!r || !ativo_(r.ativo)) return false;
  const n = diaNumero_(chave);
  const dias = String(r.dia_semana || '').split(',').map(function (d) { return d.trim(); });
  if (dias.indexOf(DIAS_SEMANA[(n + 4) % 7]) < 0) return false;   // 01/01/1970 foi quinta-feira
  const ini = chaveDia_(r.data_inicio);
  if (!ini || chave < ini) return false;
  if (r.data_fim && chave > chaveDia_(r.data_fim)) return false;
  const cada = SEMANAS_DA_FREQUENCIA[r.frequencia] || 1;
  const semana = function (x) { return Math.floor((x + 4) / 7); };   // semana que começa no domingo
  return (semana(n) - semana(diaNumero_(ini))) % cada === 0;
}

/**
 * Cria na escala os atendimentos dos próximos AGENDA_DIAS dias a partir da agenda_recorrente (id determinístico
 * ESC-AAAAMMDD-AGR-NNN: rodar de novo não duplica) e cancela os futuros cuja regra deixou de valer.
 */
function gerarAgenda_(u) {
  const tz = fuso_();
  const agora = new Date();
  const hoje = chaveDiaDe_(agora, tz);
  const agoraTxt = Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm');
  const regras = tabela_('agenda_recorrente').linhas;
  const regrasIdx = indexar_(regras);
  const esc = tabela_('escala');
  const existentes = {};
  esc.linhas.forEach(function (e) { existentes[e.id] = true; });

  const novas = [];
  for (let i = 0; i < AGENDA_DIAS; i++) {
    const dia = new Date(agora.getTime() + i * 864e5);
    const chave = chaveDiaDe_(dia, tz);
    regras.forEach(function (r) {
      const id = 'ESC-' + chave + '-' + r.id;
      if (existentes[id] || !regraValeNoDia_(r, chave)) return;
      novas.push({
        id: id, data: Utilities.formatDate(dia, tz, 'dd/MM/yyyy'), turno: 'Atendimento', profissional_id: r.profissional_id,
        local: r.local, hora_inicio: lerHorario_(r.hora_inicio) || '', hora_fim: lerHorario_(r.hora_fim) || '',
        situacao: 'Prevista', agenda_id: r.id, registrado_por: u.usuario, registrado_em: agoraTxt, editado_por: u.usuario,
      });
    });
  }
  // atendimentos que a regra não cobre mais, de hoje em diante (0.19.2: hoje também — corrigir uma regra errada
  // tira o atendimento de hoje da Escala; passado não muda)
  esc.linhas.forEach(function (e) {
    const chave = chaveDia_(e.data);
    if (!e.agenda_id || e.situacao !== 'Prevista' || chave < hoje || regraValeNoDia_(regrasIdx[e.agenda_id], chave)) return;
    gravarCampos_(esc, e._linha, {
      situacao: 'Cancelada', motivo: 'Agenda alterada em ' + agoraTxt.slice(0, 10), editado_por: u.usuario,
    });
  });
  if (novas.length) inserirLinhas_(esc, novas);
}

/**
 * Hoje + ESCALA_DIAS-1 dias (ou o mês pedido em dados.mes = "aaaa-MM", passado ou futuro): plantões Diurno/Noturno e
 * atendimentos Previstos, mais as listas para o admin.
 */
function escala_(u, dados) {
  const mes = String((dados && dados.mes) || '').match(/^(\d{4})-(\d{2})$/);
  if (mes && (Number(mes[2]) < 1 || Number(mes[2]) > 12)) return { ok: false, erro: 'Mês inválido.' };
  const cache = CacheService.getScriptCache();
  const tz = fuso_();
  const agora = new Date();
  const hoje = chaveDiaDe_(agora, tz);
  if (cache.get('agenda_gerada') !== hoje + '|' + VERSAO) {   // versão nova refaz a agenda do dia
    const trava = LockService.getScriptLock();
    trava.waitLock(20000);
    try { gerarAgenda_(u); } finally { trava.releaseLock(); }
    cache.put('agenda_gerada', hoje + '|' + VERSAO, 6 * 3600);
  }

  const equipe = tabela_('equipe').linhas;
  const equipeIdx = indexar_(equipe);
  const espIdx = indexar_(tabela_('especialidade').linhas);
  const linhas = tabela_('escala').linhas;
  const linhasIdx = indexar_(linhas);
  const nome = function (id) { return (equipeIdx[id] || {}).nome || id; };

  const dias = {};
  const ordem = [];
  // mês: do dia 1 ao último, ao meio-dia (longe da virada do dia em qualquer fuso)
  // sem mês: começa no dia do plantão de agora (antes das 07h, o noturno de ontem ainda está em andamento)
  const inicio = mes ? new Date(Number(mes[1]), Number(mes[2]) - 1, 1, 12)
    : Number(Utilities.formatDate(agora, tz, 'H')) < 7 ? new Date(agora.getTime() - 864e5) : agora;
  const quantos = mes ? new Date(Number(mes[1]), Number(mes[2]), 0, 12).getDate() : ESCALA_DIAS;
  for (let i = 0; i < quantos; i++) {
    const d = new Date(inicio.getTime() + i * 864e5);
    const chave = chaveDiaDe_(d, tz);
    dias[chave] = { chave: chave, data: Utilities.formatDate(d, tz, 'dd/MM/yyyy'),
      dia_semana: DIAS_SEMANA[(diaNumero_(chave) + 4) % 7], Diurno: [], Noturno: [], Atendimento: [] };
    ordem.push(chave);
  }
  linhas.forEach(function (e) {
    const dia = e.situacao === 'Prevista' && dias[chaveDia_(e.data)];
    if (!dia || TURNOS.indexOf(e.turno) < 0) return;
    const p = equipeIdx[e.profissional_id] || {};
    const original = e.substitui_id && linhasIdx[e.substitui_id];
    const remarcado = original && (chaveDia_(original.data) !== chaveDia_(e.data)
      || lerHorario_(original.hora_inicio) !== lerHorario_(e.hora_inicio) || lerHorario_(original.hora_fim) !== lerHorario_(e.hora_fim));
    dia[e.turno].push({
      id: e.id, turno: e.turno, profissional_id: e.profissional_id, nome: nome(e.profissional_id),
      especialidade: (espIdx[p.especialidade_id] || {}).nome || '',
      local: e.local || '', hora_inicio: lerHorario_(e.hora_inicio) || '', hora_fim: lerHorario_(e.hora_fim) || '',
      local_descricao: e.local_descricao || '',
      no_lugar_de: original && original.profissional_id !== e.profissional_id ? nome(original.profissional_id) : '',
      remarcado_de: remarcado ? String(original.data).slice(0, 5) + ' ' + (lerHorario_(original.hora_inicio) || '') + '–'
        + (lerHorario_(original.hora_fim) || '') : '',
      motivo: e.motivo || '', fixo: !!e.agenda_id,
    });
  });
  ordem.forEach(function (k) {
    dias[k].Atendimento.sort(function (a, b) { return a.hora_inicio < b.hora_inicio ? -1 : a.hora_inicio > b.hora_inicio ? 1 : 0; });
  });

  const lista = function (funcoes) {
    return equipe
      .filter(function (e) { return ativo_(e.ativo) && funcoes.indexOf(e.funcao) >= 0; })
      .map(function (e) {
        return { id: e.id, nome: e.nome, funcao: e.funcao, especialidade: (espIdx[e.especialidade_id] || {}).nome || '' };
      });
  };
  return {
    ok: true,
    pode_editar: u.perfil === 'admin',
    agora: plantaoAgora_(agora, tz, equipeIdx),
    mes: mes ? mes[0] : '',
    dias: ordem.map(function (k) { return dias[k]; }),
    equipe_plantao: lista(FUNCOES_PLANTAO),
    equipe_atendimento: lista(FUNCOES_ATENDIMENTO),
  };
}

function soAdmin_(u) {
  return u.perfil !== 'admin' ? { ok: false, erro: 'Só um admin mexe na escala.' } : null;
}

/** Profissional ativo e da função certa para o turno (D8). Devolve { p } ou { erro }. */
function profissionalDoTurno_(turno, id) {
  const p = indexar_(tabela_('equipe').linhas)[id];
  if (!p || !ativo_(p.ativo)) return { erro: 'Escolha o profissional.' };
  const funcoes = turno === 'Atendimento' ? FUNCOES_ATENDIMENTO : FUNCOES_PLANTAO;
  if (funcoes.indexOf(p.funcao) < 0) {
    return { erro: turno === 'Atendimento' ? 'Atendimento é de médico(a) ou terapeuta.'
      : 'Plantão é de técnico(a) de enfermagem, enfermeiro(a) ou cuidador(a).' };
  }
  return { p: p };
}

/** A pessoa já tem linha Prevista nesse dia e turno? */
function jaEscalado_(esc, data, turno, profissionalId) {
  const chave = chaveDia_(data);
  return esc.linhas.some(function (e) {
    return e.situacao === 'Prevista' && e.turno === turno && e.profissional_id === profissionalId && chaveDia_(e.data) === chave;
  });
}

/** Novo plantão ou atendimento (só admin). dados: { data: aaaa-MM-dd, turno, profissional_id, local?, hora_inicio?, hora_fim?, motivo? } */
function escalaNovo_(u, dados) {
  if (soAdmin_(u)) return soAdmin_(u);
  const m = String(dados.data || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { ok: false, erro: 'Escolha a data.' };
  const data = m[3] + '/' + m[2] + '/' + m[1];
  if (TURNOS.indexOf(dados.turno) < 0) return { ok: false, erro: 'Marque o turno.' };
  const prof = profissionalDoTurno_(dados.turno, dados.profissional_id);
  if (prof.erro) return { ok: false, erro: prof.erro };

  const linha = { data: data, turno: dados.turno, profissional_id: prof.p.id, local: '', hora_inicio: '', hora_fim: '' };
  if (dados.turno === 'Atendimento') {
    const at = conferirAtendimento_(dados);
    if (at.erro) return { ok: false, erro: at.erro };
    Object.assign(linha, at.campos);
  }
  const esc = tabelaEscala_();
  if (jaEscalado_(esc, data, dados.turno, prof.p.id)) return { ok: false, erro: prof.p.nome + ' já está nesse dia e turno.' };
  return inserirEscala_(u, esc, linha, '', String(dados.motivo || '').trim());
}

/** Local, descrição do local (fora de casa), início e fim de um atendimento. Devolve { campos } ou { erro }. */
function conferirAtendimento_(dados) {
  if (LOCAIS.indexOf(dados.local) < 0) return { erro: 'Marque o local (em casa ou fora).' };
  const descricao = dados.local === 'Fora de casa' ? String(dados.local_descricao || '').trim().slice(0, 200) : '';
  if (dados.local === 'Fora de casa' && !descricao) return { erro: 'Fora de casa: escreva onde (laboratório, clínica…).' };
  const ini = lerHorario_(dados.hora_inicio);
  const fim = lerHorario_(dados.hora_fim);
  if (!ini || !fim || fim <= ini) return { erro: 'Atendimento: informe o início e o fim (fim depois do início).' };
  return { campos: { local: dados.local, local_descricao: textoLivre_(descricao), hora_inicio: ini, hora_fim: fim } };
}

/** Aba escala com a coluna local_descricao (0.23: onde é o atendimento fora de casa); cria a coluna se faltar. */
function tabelaEscala_() {
  if (tabela_('escala').cab.indexOf('local_descricao') < 0) garantirColuna_('escala', 'local_descricao');
  return tabela_('escala');
}

/** Troca (D9): linha nova com substitui_id + a original vira Substituída, juntas. dados: { id, profissional_id, motivo } */
function escalaTrocar_(u, dados) {
  if (soAdmin_(u)) return soAdmin_(u);
  const esc = tabela_('escala');
  const o = esc.linhas.filter(function (e) { return e.id === dados.id; })[0];
  if (!o || o.situacao !== 'Prevista') return { ok: false, erro: 'Essa linha não está mais Prevista. Atualize a tela.' };
  const motivo = String(dados.motivo || '').trim().slice(0, 500);
  if (!motivo) return { ok: false, erro: 'Escreva o motivo da troca.' };
  const prof = profissionalDoTurno_(o.turno, dados.profissional_id);
  if (prof.erro) return { ok: false, erro: prof.erro };
  if (prof.p.id === o.profissional_id) return { ok: false, erro: 'Escolha outra pessoa.' };
  if (jaEscalado_(esc, o.data, o.turno, prof.p.id)) return { ok: false, erro: prof.p.nome + ' já está nesse dia e turno.' };

  const r = inserirEscala_(u, esc, {
    data: o.data, turno: o.turno, profissional_id: prof.p.id, local: o.local, local_descricao: o.local_descricao || '',
    hora_inicio: o.hora_inicio, hora_fim: o.hora_fim,
  }, o.id, motivo);
  gravarCampos_(esc, o._linha, { situacao: 'Substituída', motivo: textoLivre_(motivo), editado_por: u.usuario });
  return r;
}

/** Cancela (ninguém veio / desmarcado). dados: { id, motivo } */
function escalaCancelar_(u, dados) {
  if (soAdmin_(u)) return soAdmin_(u);
  const esc = tabela_('escala');
  const o = esc.linhas.filter(function (e) { return e.id === dados.id; })[0];
  if (!o || o.situacao !== 'Prevista') return { ok: false, erro: 'Essa linha não está mais Prevista. Atualize a tela.' };
  const motivo = String(dados.motivo || '').trim().slice(0, 500);
  if (!motivo) return { ok: false, erro: 'Escreva o motivo do cancelamento.' };
  gravarCampos_(esc, o._linha, { situacao: 'Cancelada', motivo: textoLivre_(motivo), editado_por: u.usuario });
  return { ok: true, id: o.id };
}

/**
 * Atendimento (médico ou terapeuta) com liberdade total (0.23): muda dia, início, fim, profissional e local de uma vez.
 * Como a troca: linha nova com substitui_id + a original vira Remarcada (nada é apagado).
 * dados: { id, data: aaaa-MM-dd, hora_inicio, hora_fim, profissional_id, local, local_descricao?, motivo }
 */
function escalaAlterar_(u, dados) {
  if (soAdmin_(u)) return soAdmin_(u);
  const esc = tabelaEscala_();
  const o = esc.linhas.filter(function (e) { return e.id === dados.id; })[0];
  if (!o || o.situacao !== 'Prevista') return { ok: false, erro: 'Essa linha não está mais Prevista. Atualize a tela.' };
  if (o.turno !== 'Atendimento') return { ok: false, erro: 'Plantão de enfermagem: use Trocar ou Cancelar.' };
  const m = String(dados.data || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { ok: false, erro: 'Escolha o dia.' };
  const data = m[3] + '/' + m[2] + '/' + m[1];
  const prof = profissionalDoTurno_('Atendimento', dados.profissional_id);
  if (prof.erro) return { ok: false, erro: prof.erro };
  const at = conferirAtendimento_(dados);
  if (at.erro) return { ok: false, erro: at.erro };
  const motivo = String(dados.motivo || '').trim().slice(0, 500);
  if (!motivo) return { ok: false, erro: 'Escreva o motivo da mudança.' };
  const c = at.campos;
  if (prof.p.id === o.profissional_id && chaveDia_(data) === chaveDia_(o.data) && c.local === o.local
    && c.local_descricao === (o.local_descricao || '') && c.hora_inicio === lerHorario_(o.hora_inicio)
    && c.hora_fim === lerHorario_(o.hora_fim)) return { ok: false, erro: 'Nada mudou.' };
  const outro = esc.linhas.some(function (e) {
    return e.id !== o.id && e.situacao === 'Prevista' && e.turno === 'Atendimento' && e.profissional_id === prof.p.id
      && chaveDia_(e.data) === chaveDia_(data);
  });
  if (outro) return { ok: false, erro: prof.p.nome + ' já tem atendimento nesse dia.' };

  const r = inserirEscala_(u, esc, Object.assign({ data: data, turno: 'Atendimento', profissional_id: prof.p.id }, c), o.id, motivo);
  gravarCampos_(esc, o._linha, { situacao: 'Remarcada', motivo: textoLivre_(motivo), editado_por: u.usuario });
  return r;
}

function inserirEscala_(u, esc, linha, substituiId, motivo) {
  const agoraTxt = Utilities.formatDate(new Date(), fuso_(), 'dd/MM/yyyy HH:mm');
  linha.id = 'ESC-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  linha.situacao = 'Prevista';
  linha.substitui_id = substituiId;
  linha.agenda_id = '';
  linha.motivo = textoLivre_(String(motivo || '').slice(0, 500));
  linha.registrado_por = u.usuario;
  linha.registrado_em = agoraTxt;
  linha.editado_por = u.usuario;
  inserirLinhas_(esc, [linha]);
  return { ok: true, id: linha.id };
}

// ---------------------------------------------------------------- Cadastros (só admin)
//
// Nada é apagado: "remover" = ativo FALSE, e dá para reativar. Prescrição e atendimento fixo não são editados nos
// campos que viram dose ou atendimento (`versao`): mudou um deles, a linha antiga é desativada e nasce outra com id
// novo, que aponta a antiga na observação (regra do projeto: nunca editar dose/horário de prescrição).
// Tipos dos campos: texto, data (dd/MM/aaaa), hora (HH:mm), numero (> 0), email, lista:<nome>, id:<aba>, horarios.
// Campo terminado em ! é obrigatório.

const CADASTROS_ = {
  paciente: { prefixo: 'PAC', unico: 'nome', campos: { nome: 'texto!', data_nascimento: 'data', observacao: 'texto' } },
  especialidade: { prefixo: 'ESP', unico: 'nome', campos: { nome: 'texto!' } },
  // listas que o admin mantém (D18); o remédio e a prescrição guardam o NOME escolhido (texto legível na planilha)
  unidade_concentracao: { prefixo: 'UCO', unico: 'nome', porNome: true, campos: { nome: 'texto!' } },
  unidade_apresentacao: { prefixo: 'UAP', unico: 'nome', porNome: true, campos: { nome: 'texto!' } },
  forma_farmaceutica: { prefixo: 'FRM', unico: 'nome', porNome: true, campos: { nome: 'texto!' } },
  via_administracao: { prefixo: 'VIA', unico: 'nome', porNome: true, campos: { nome: 'texto!' } },
  // tipo do balanço hídrico: o registro guarda sentido + nome; o mesmo nome pode existir na entrada e na saída
  tipo_hidrico: { prefixo: 'THI', unico: 'nome', unicoCom: 'sentido', porNome: true,
    campos: { sentido: 'lista:sentido_hidrico!', nome: 'texto!' } },
  // evacuação (0.17.0): onde foi o episódio e a cor das fezes; o registro guarda o nome
  local_evacuacao: { prefixo: 'LEV', unico: 'nome', porNome: true, campos: { nome: 'texto!' } },
  cor_fezes: { prefixo: 'COR', unico: 'nome', porNome: true, campos: { nome: 'texto!' } },
  // função do medicamento (0.23.0): para que serve (pressão, intestino…) e a que relatório se liga
  funcao_medicamento: { prefixo: 'FME', unico: 'nome', porNome: true,
    campos: { nome: 'texto!', relatorio: 'lista:relatorio_funcao' } },
  // registro do corpo (0.26.0): partes e problemas. `onde` = em que regiões ou partes o problema aparece (vazio = todas)
  corpo_parte: { prefixo: 'CPA', unico: 'nome', porNome: true,
    campos: { regiao: 'lista:regiao_corpo!', nome: 'texto!', lado: 'lista:sim_nao' } },
  corpo_problema: { prefixo: 'CPR', unico: 'nome', unicoCom: 'tipo', porNome: true,
    campos: { tipo: 'lista:tipo_corpo!', nome: 'texto!', nome_tecnico: 'texto', onde: 'lugares', alerta: 'lista:sim_nao' } },
  equipe: { prefixo: 'EQP', unico: 'nome',
    campos: { nome: 'texto!', funcao: 'lista:funcao!', especialidade_id: 'id:especialidade', email: 'email' } },
  medicamento: { prefixo: 'MED', campos: { nome: 'texto!', principio_ativo: 'texto', concentracao_valor: 'numero',
    concentracao_unidade: 'nome:unidade_concentracao', por_quantidade: 'numero', por_unidade: 'nome:unidade_apresentacao',
    forma: 'nome:forma_farmaceutica', observacao: 'texto',
    // 0.23.0: funções (várias, "Pressão arterial, Dor") e estoque (vazio = não controla)
    funcao: 'nomes:funcao_medicamento', estoque_unidade: 'nome:unidade_apresentacao', estoque_minimo: 'numero' } },
  prescricao: { prefixo: 'PRE', campos: { paciente_id: 'id:paciente!', medicamento_id: 'id:medicamento!',
    tipo: 'lista:tipo_prescricao!', dose: 'numero!', unidade: 'nome:unidade_concentracao|unidade_apresentacao!', via: 'nome:via_administracao!', posologia: 'texto',
    horarios: 'horarios', data_inicio: 'data!', data_fim: 'data', observacao: 'texto' },
    versao: ['paciente_id', 'medicamento_id', 'tipo', 'dose', 'unidade', 'via', 'horarios'] },
  agenda_recorrente: { prefixo: 'AGR', campos: { profissional_id: 'id:equipe!', dia_semana: 'dias!',
    frequencia: 'lista:frequencia!', local: 'lista:local!', hora_inicio: 'hora!', hora_fim: 'hora!', data_inicio: 'data!',
    data_fim: 'data', observacao: 'texto' },
    versao: ['profissional_id', 'local', 'hora_inicio', 'hora_fim'] },
};

const LISTAS_CAD_ = {
  funcao: FUNCOES_PLANTAO.concat(['Familiar'], FUNCOES_ATENDIMENTO),
  tipo_prescricao: ['Regular', 'Esporádica'],
  sentido_hidrico: ['Entrada', 'Saída'],
  dia_semana: DIAS_SEMANA,
  frequencia: Object.keys(SEMANAS_DA_FREQUENCIA),
  local: LOCAIS,
  relatorio_funcao: ['Evacuação', 'Hídrico', 'Sinais vitais'],
  regiao_corpo: CORPO_REGIOES,
  tipo_corpo: Object.keys(CORPO_TIPOS),
  sim_nao: ['Sim', 'Não'],
};

const ROTULOS_CAD_ = {
  nome: 'Nome', data_nascimento: 'Data de nascimento', observacao: 'Observação', funcao: 'Função',
  especialidade_id: 'Especialidade', email: 'E-mail', principio_ativo: 'Princípio ativo', concentracao_valor: 'Concentração',
  concentracao_unidade: 'Unidade de concentração', por_quantidade: 'Por', por_unidade: 'Unidade de apresentação', forma: 'Forma',
  paciente_id: 'Paciente', medicamento_id: 'Medicamento', tipo: 'Tipo', dose: 'Dose', unidade: 'Unidade', via: 'Via',
  posologia: 'Orientação', horarios: 'Horários', data_inicio: 'Início', data_fim: 'Fim', profissional_id: 'Profissional',
  dia_semana: 'Dias da semana', frequencia: 'Repetir', sentido: 'Entrada ou saída', local: 'Local', hora_inicio: 'Início', hora_fim: 'Fim',
  relatorio: 'Relatório ligado', estoque_unidade: 'Estoque contado em', estoque_minimo: 'Estoque mínimo',
  regiao: 'Região', lado: 'Tem lado direito e esquerdo', nome_tecnico: 'Nome técnico', onde: 'Onde pode aparecer', alerta: 'Pode ser urgência',
};

/** Quem usa quem: não deixa desativar o que ainda é usado por um cadastro ativo. */
const DEPENDENTES_ = {
  paciente: [['prescricao', 'paciente_id', 'prescrição(ões) ativa(s)']],
  medicamento: [['prescricao', 'medicamento_id', 'prescrição(ões) ativa(s)']],
  especialidade: [['equipe', 'especialidade_id', 'pessoa(s) ativa(s) da equipe']],
  equipe: [['agenda_recorrente', 'profissional_id', 'atendimento(s) fixo(s) ativo(s)']],
  // listas: o uso é pelo nome (4º item)
  unidade_concentracao: [['medicamento', 'concentracao_unidade', 'medicamento(s) ativo(s)', 'nome'],
    ['prescricao', 'unidade', 'prescrição(ões) ativa(s)', 'nome']],
  unidade_apresentacao: [['medicamento', 'por_unidade', 'medicamento(s) ativo(s)', 'nome'],
    ['medicamento', 'estoque_unidade', 'medicamento(s) ativo(s)', 'nome'],
    ['prescricao', 'unidade', 'prescrição(ões) ativa(s)', 'nome']],
  funcao_medicamento: [['medicamento', 'funcao', 'medicamento(s) ativo(s)', 'nomes']],   // vários nomes na célula
  forma_farmaceutica: [['medicamento', 'forma', 'medicamento(s) ativo(s)', 'nome']],
  via_administracao: [['prescricao', 'via', 'prescrição(ões) ativa(s)', 'nome']],
  corpo_parte: [['corpo_problema', 'onde', 'problema(s) do corpo ativo(s)', 'nomes']],
};

/** Algum cadastro ativo ainda usa esta linha? Devolve a mensagem, ou '' se ninguém usa. */
function emUso_(nome, linha) {
  for (const d of DEPENDENTES_[nome] || []) {
    const alvo = d[3] === 'nome' || d[3] === 'nomes' ? linha.nome : linha.id;
    const n = tabela_(d[0]).linhas.filter(function (x) {
      return ativo_(x.ativo) && (d[3] === 'nomes' ? listaNomes_(x[d[1]]).indexOf(alvo) >= 0 : x[d[1]] === alvo);
    }).length;
    if (n) return 'Em uso por ' + n + ' ' + d[2] + '.';
  }
  return '';
}

/** "Pressão arterial, Dor" → ['Pressão arterial', 'Dor']. */
function listaNomes_(texto) {
  return String(texto || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
}

function soAdminCad_(u) {
  return u.perfil !== 'admin' ? { ok: false, erro: 'Só um admin mexe nos cadastros.' } : null;
}

/** Todas as linhas (ativas e inativas) de todos os cadastros; prescrição vem com os horários ("08:00, 20:00"). */
function cadastros_(u) {
  if (soAdminCad_(u)) return soAdminCad_(u);
  garantirListas_();
  const horarios = {};
  tabela_('prescricao_horario').linhas.forEach(function (h) {
    const hm = lerHorario_(h.horario);
    if (ativo_(h.ativo) && hm) (horarios[h.prescricao_id] = horarios[h.prescricao_id] || []).push(hm);
  });
  const acessoPorEquipe = {};
  lerAcesso_().linhas.forEach(function (a) { if (a.equipe_id) acessoPorEquipe[a.equipe_id] = a; });
  const tabelas = {};
  Object.keys(CADASTROS_).forEach(function (nome) {
    tabelas[nome] = tabela_(nome).linhas.map(function (l) {
      const o = {};
      Object.keys(l).forEach(function (k) { if (k !== '_linha') o[k] = l[k]; });
      o.ativo = ativo_(l.ativo);
      if (nome === 'prescricao') o.horarios = (horarios[l.id] || []).sort().join(', ');
      const a = nome === 'equipe' && acessoPorEquipe[l.id];
      if (a) { o.usuario = a.usuario; o.perfil = a.perfil; o.data_nascimento = a.data_nascimento; o.acesso_ativo = a.ativo; }
      return o;
    });
  });
  return { ok: true, tabelas: tabelas };
}

/** "aaaa-MM-dd" ou "dd/MM/aaaa" → "dd/MM/aaaa" (ou null). */
function dataBr_(s) {
  let m = String(s || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return m[3] + '/' + m[2] + '/' + m[1];
  m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const d = Number(m[1]), mes = Number(m[2]);
  return d >= 1 && d <= 31 && mes >= 1 && mes <= 12 ? ('0' + d).slice(-2) + '/' + ('0' + mes).slice(-2) + '/' + m[3] : null;
}

/** Um valor digitado → { valor } (já no formato da planilha) ou { erro }. Vazio → { valor: '' }. */
function lerCampoCad_(tipo, bruto) {
  const s = String(bruto == null ? '' : bruto).trim();
  if (!s) return { valor: '' };
  if (tipo === 'texto') return { valor: s.slice(0, 500) };
  if (tipo === 'data') { const d = dataBr_(s); return d ? { valor: d } : { erro: 'data inválida' }; }
  if (tipo === 'hora') {
    const h = lerHorario_(s);
    return h && Number(h.slice(0, 2)) < 24 && Number(h.slice(3)) < 60 ? { valor: h } : { erro: 'hora inválida (use HH:mm)' };
  }
  if (tipo === 'numero') { const n = numero_(s); return n > 0 ? { valor: n } : { erro: 'precisa ser um número maior que zero' }; }
  if (tipo === 'email') {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? { valor: s.toLowerCase() } : { erro: 'e-mail inválido' };
  }
  if (tipo === 'horarios') {
    const lista = [];
    for (const parte of s.split(/[,;\s]+/)) {
      if (!parte) continue;
      const h = lerCampoCad_('hora', parte);
      if (h.erro) return { erro: '"' + parte + '" não é um horário (use 08:00, 20:00)' };
      if (lista.indexOf(h.valor) < 0) lista.push(h.valor);
    }
    return { valor: lista.sort().join(', ') };
  }
  if (tipo.indexOf('lista:') === 0) return LISTAS_CAD_[tipo.slice(6)].indexOf(s) >= 0 ? { valor: s } : { erro: 'opção inválida' };
  if (tipo === 'dias') {   // "Quinta, Terça" → "Terça, Quinta" (na ordem da semana, sem repetir)
    const marcados = s.split(',').map(function (d) { return d.trim(); }).filter(Boolean);
    if (marcados.some(function (d) { return DIAS_SEMANA.indexOf(d) < 0; })) return { erro: 'dia da semana inválido' };
    return { valor: DIAS_SEMANA.filter(function (d) { return marcados.indexOf(d) >= 0; }).join(', ') };
  }
  if (tipo.indexOf('nomes:') === 0) {   // vários nomes da lista, na ordem da aba: "Pressão arterial, Dor"
    const marcados = listaNomes_(s);
    const ativos = tabela_(tipo.slice(6)).linhas.filter(function (l) { return ativo_(l.ativo); })
      .map(function (l) { return l.nome; });
    const fora = marcados.filter(function (n) { return ativos.indexOf(n) < 0; })[0];
    if (fora) return { erro: '"' + fora + '" não está na lista (cadastre em Cadastros)' };
    return { valor: ativos.filter(function (n) { return marcados.indexOf(n) >= 0; }).join(', ') };
  }
  if (tipo === 'lugares') {   // regiões e partes do corpo, na ordem das listas: "Pescoço, Nariz"
    const lugares = CORPO_REGIOES.concat(nomesAtivos_('corpo_parte'));
    const marcados = listaNomes_(s);
    const fora = marcados.filter(function (n) { return lugares.indexOf(n) < 0; })[0];
    if (fora) return { erro: '"' + fora + '" não está na lista (cadastre em Partes do corpo)' };
    return { valor: lugares.filter(function (n) { return marcados.indexOf(n) >= 0; }).join(', ') };
  }
  if (tipo.indexOf('nome:') === 0) {
    const existe = tipo.slice(5).split('|').some(function (aba) {
      return tabela_(aba).linhas.some(function (l) { return ativo_(l.ativo) && l.nome === s; });
    });
    return existe ? { valor: s } : { erro: '"' + s + '" não está na lista (cadastre em Cadastros)' };
  }
  if (tipo.indexOf('id:') === 0) {
    const l = indexar_(tabela_(tipo.slice(3)).linhas)[s];
    return l && ativo_(l.ativo) ? { valor: s } : { erro: 'escolha um item ativo da lista' };
  }
  return { erro: 'tipo desconhecido' };
}

/** Confere os campos de um cadastro. Devolve { valores } ou { erro }. `antigo`: a linha que está sendo editada. */
function conferirCadastro_(nome, campos, antigo) {
  const def = CADASTROS_[nome];
  const v = {};
  for (const k of Object.keys(def.campos)) {
    const tipo = def.campos[k].replace('!', '');
    const obrigatorio = /!$/.test(def.campos[k]);
    // referência a item que ficou inativo depois: mantida se não mudou
    const ref = tipo.indexOf('id:') === 0 || tipo.indexOf('nome:') === 0 || tipo.indexOf('nomes:') === 0 || tipo === 'lugares';
    const r = antigo && ref && String(campos[k] || '').trim() === antigo[k]
      ? { valor: antigo[k] } : lerCampoCad_(tipo, campos[k]);
    if (r.erro) return { erro: ROTULOS_CAD_[k] + ': ' + r.erro + '.' };
    if (obrigatorio && r.valor === '') return { erro: 'Preencha: ' + ROTULOS_CAD_[k] + '.' };
    v[k] = r.valor;
  }
  // regras entre campos
  if (v.data_inicio && v.data_fim && chaveDia_(v.data_fim) < chaveDia_(v.data_inicio)) return { erro: 'O fim vem antes do início.' };
  if (nome === 'equipe') {
    if (FUNCOES_ATENDIMENTO.indexOf(v.funcao) >= 0 && !v.especialidade_id) return { erro: 'Médico(a) e terapeuta: escolha a especialidade.' };
    if (FUNCOES_ATENDIMENTO.indexOf(v.funcao) < 0) v.especialidade_id = '';
  }
  if (nome === 'medicamento' && !v.principio_ativo) v.principio_ativo = v.nome;   // vazio = o nome já é o princípio ativo
  if (nome === 'medicamento' && v.concentracao_valor && !v.concentracao_unidade) return { erro: 'Escolha a unidade de concentração.' };
  if (nome === 'medicamento' && v.estoque_minimo && !v.estoque_unidade) return { erro: 'Estoque mínimo: escolha antes em que o estoque é contado.' };
  if (nome === 'funcao_medicamento' && /,/.test(v.nome)) return { erro: 'Nome: sem vírgula (o medicamento guarda as funções separadas por vírgula).' };
  if (nome === 'corpo_parte' && /,/.test(v.nome)) return { erro: 'Nome: sem vírgula (as listas de lugares são separadas por vírgula).' };
  if (nome === 'corpo_parte' && CORPO_REGIOES.indexOf(v.nome) >= 0) return { erro: 'Nome: já é o nome de uma região.' };
  if (nome === 'prescricao') {
    if (v.tipo === 'Regular' && !v.horarios) return { erro: 'Prescrição regular: informe os horários (ex.: 08:00, 20:00).' };
    if (v.tipo === 'Esporádica') v.horarios = '';
  }
  if (nome === 'agenda_recorrente') {
    if (v.hora_fim <= v.hora_inicio) return { erro: 'O fim vem antes do início.' };
    const p = indexar_(tabela_('equipe').linhas)[v.profissional_id];
    if (!p || FUNCOES_ATENDIMENTO.indexOf(p.funcao) < 0) return { erro: 'Atendimento fixo é de médico(a) ou terapeuta.' };
  }
  return { valores: v };
}

/** Valor como fica guardado na planilha: data e hora como texto (não viram outra coisa), texto sem virar fórmula. */
function paraPlanilha_(tipo, valor) {
  if (valor === '') return '';
  tipo = tipo.replace('!', '');
  if (tipo === 'data' || tipo === 'hora') return "'" + valor;
  if (tipo === 'texto') return textoLivre_(valor);
  return valor;
}

/** Próximo id do cadastro: PREFIXO-NNN (maior número + 1). */
function proximoNumero_(t, prefixo) {
  let maior = 0;
  t.linhas.forEach(function (l) {
    const m = String(l.id).match(new RegExp('^' + prefixo + '-(\\d+)$'));
    if (m) maior = Math.max(maior, Number(m[1]));
  });
  return maior + 1;
}
const idCad_ = function (prefixo, n) { return prefixo + '-' + ('00' + n).slice(-Math.max(3, String(n).length)); };

/** Linha nova do cadastro (e os horários, na prescrição). Devolve o id. */
function inserirCadastro_(nome, v) {
  const def = CADASTROS_[nome];
  const t = tabela_(nome);
  const id = idCad_(def.prefixo, proximoNumero_(t, def.prefixo));
  const linha = { id: id, ativo: true };
  Object.keys(def.campos).forEach(function (k) { if (k !== 'horarios') linha[k] = paraPlanilha_(def.campos[k], v[k]); });
  inserirLinhas_(t, [linha]);
  if (nome === 'prescricao' && v.horarios) {
    const th = tabela_('prescricao_horario');
    const n = proximoNumero_(th, 'PRH');
    inserirLinhas_(th, v.horarios.split(', ').map(function (h, i) {
      return { id: idCad_('PRH', n + i), prescricao_id: id, horario: "'" + h, ativo: true, observacao: '' };
    }));
  }
  return id;
}

/**
 * Novo ou edição. dados: { tabela, id?, campos: { coluna: valor } } (datas aaaa-MM-dd ou dd/MM/aaaa).
 * Responde com todos os cadastros de novo, para a tela já mostrar o resultado.
 */
function cadastroSalvar_(u, dados) {
  if (soAdminCad_(u)) return soAdminCad_(u);
  garantirListas_();
  const nome = dados.tabela;
  const def = CADASTROS_[nome];
  if (!def) return { ok: false, erro: 'Cadastro desconhecido.' };
  const t = tabela_(nome);
  let antigo = null;
  if (dados.id) {
    antigo = t.linhas.filter(function (l) { return l.id === dados.id; })[0];
    if (!antigo) return { ok: false, erro: 'Não achei esse cadastro. Atualize a tela.' };
    if (!ativo_(antigo.ativo)) return { ok: false, erro: 'Está desativado: reative antes de editar.' };
    if (nome === 'prescricao') antigo.horarios = (cadastros_(u).tabelas.prescricao.filter(function (p) { return p.id === antigo.id; })[0] || {}).horarios || '';
  }
  const c = conferirCadastro_(nome, dados.campos || {}, antigo);
  if (c.erro) return { ok: false, erro: c.erro };
  const v = c.valores;
  const pa = nome === 'equipe' ? prepararAcesso_(u, dados.acesso || {}, antigo, v) : null;   // confere antes de gravar
  if (pa && pa.erro) return { ok: false, erro: pa.erro };
  if (def.unico) {
    const igual = function (a) { return String(a || '').trim().toLowerCase(); };
    const repetido = t.linhas.some(function (l) {
      return ativo_(l.ativo) && (!antigo || l.id !== antigo.id) && igual(l[def.unico]) === igual(v[def.unico])
        && (!def.unicoCom || igual(l[def.unicoCom]) === igual(v[def.unicoCom]));
    });
    if (repetido) return { ok: false, erro: 'Já existe um cadastro ativo com esse nome.' };
  }

  if (!antigo) {
    const id = inserirCadastro_(nome, v);
    logCadastro_(u.usuario, nome, id, 'Novo', resumoCad_(nome, v));
    if (pa) aplicarAcesso_(u, pa, id, v);
    return Object.assign(cadastros_(u), { id: id, mensagem: 'Cadastrado: ' + id + '.' + (pa && pa.acao ? ' ' + pa.mensagem : '') });
  }

  // o que mudou (comparando já no mesmo formato)
  const comoAntes = function (k) {
    const tipo = def.campos[k].replace('!', '');
    if (/^(id|lista|nome|nomes):|^lugares$/.test(tipo)) return antigo[k] || '';
    const r = lerCampoCad_(tipo, antigo[k]);
    return r.erro ? antigo[k] : r.valor;
  };
  const mudou = Object.keys(def.campos).filter(function (k) { return String(comoAntes(k)) !== String(v[k]); });
  if (!mudou.length && pa && pa.acao) {               // só o acesso mudou
    aplicarAcesso_(u, pa, antigo.id, v);
    return Object.assign(cadastros_(u), { id: antigo.id, mensagem: pa.mensagem });
  }
  if (!mudou.length) return { ok: false, erro: 'Nada foi alterado.' };
  if (def.porNome && mudou.indexOf('nome') >= 0 && emUso_(nome, antigo)) {
    return { ok: false, erro: emUso_(nome, antigo) + ' Para trocar o nome, cadastre o novo e desative este depois.' };
  }
  const vazio = function (x) { return x === '' || x === undefined ? '(vazio)' : x; };
  const mudancas = mudou.map(function (k) { return ROTULOS_CAD_[k] + ': ' + vazio(comoAntes(k)) + ' → ' + vazio(v[k]); }).join('; ');

  const tz = fuso_();
  const hoje = Utilities.formatDate(new Date(), tz, 'dd/MM/yyyy');
  if (def.versao && mudou.some(function (k) { return def.versao.indexOf(k) >= 0; })) {
    // nova versão: a nova começa hoje (ou na data escolhida, se for depois); a antiga é desativada
    if (nome === 'prescricao' && chaveDia_(v.data_inicio) < chaveDia_(hoje)) v.data_inicio = hoje;
    const id = inserirCadastro_(nome, v);
    gravarCampos_(t, antigo._linha, {
      ativo: false,
      observacao: textoLivre_(((antigo.observacao ? antigo.observacao + ' · ' : '') + 'Substituída por ' + id + ' em ' + hoje).slice(0, 500)),
    });
    logCadastro_(u.usuario, nome, id, 'Nova versão', 'Substitui ' + antigo.id + ' · ' + mudancas);
    logCadastro_(u.usuario, nome, antigo.id, 'Desativado', 'Substituída por ' + id);
    // 0.27.0 (Eventos.gs): o evento e o registro do corpo que ela trata acompanham a versão nova
    if (nome === 'prescricao' && typeof ligacoesDaPrescricaoNova_ === 'function') ligacoesDaPrescricaoNova_(u, antigo.id, id);
    return Object.assign(cadastros_(u), { id: id, nova_versao: true,
      mensagem: 'Nova versão ' + id + ' criada; ' + antigo.id + ' foi desativada (fica no histórico).' });
  }

  const campos = {};
  mudou.forEach(function (k) { campos[k] = paraPlanilha_(def.campos[k], v[k]); });
  gravarCampos_(t, antigo._linha, campos);
  logCadastro_(u.usuario, nome, antigo.id, 'Editado', mudancas);
  if (pa) aplicarAcesso_(u, pa, antigo.id, v);
  return Object.assign(cadastros_(u), { id: antigo.id, mensagem: 'Alterado.' + (pa && pa.acao ? ' ' + pa.mensagem : '') });
}

/** Desativar ("remover") ou reativar. dados: { tabela, id, ativo: true|false } */
function cadastroAtivo_(u, dados) {
  if (soAdminCad_(u)) return soAdminCad_(u);
  garantirListas_();
  const nome = dados.tabela;
  const def = CADASTROS_[nome];
  if (!def) return { ok: false, erro: 'Cadastro desconhecido.' };
  const t = tabela_(nome);
  const l = t.linhas.filter(function (x) { return x.id === dados.id; })[0];
  if (!l) return { ok: false, erro: 'Não achei esse cadastro. Atualize a tela.' };
  const ativar = dados.ativo === true;
  if (ativo_(l.ativo) === ativar) return Object.assign(cadastros_(u), { id: l.id });

  if (!ativar) {
    const uso = emUso_(nome, l);
    if (uso) return { ok: false, erro: uso + ' Desative antes.' };
  } else {
    for (const k of Object.keys(def.campos)) {
      const tipo = def.campos[k].replace('!', '');
      if (tipo.indexOf('id:') !== 0 || !l[k]) continue;
      const ref = indexar_(tabela_(tipo.slice(3)).linhas)[l[k]];
      if (!ref || !ativo_(ref.ativo)) return { ok: false, erro: ROTULOS_CAD_[k] + ' (' + l[k] + ') está desativado: reative antes.' };
    }
    if (def.unico && t.linhas.some(function (x) {
      const igual = function (k) { return String(x[k]).trim().toLowerCase() === String(l[k]).trim().toLowerCase(); };
      return ativo_(x.ativo) && x.id !== l.id && igual(def.unico) && (!def.unicoCom || igual(def.unicoCom));
    })) return { ok: false, erro: 'Já existe um cadastro ativo com esse nome.' };
  }
  const acessoDela = nome === 'equipe' ? lerAcesso_().linhas.filter(function (a) { return a.equipe_id === l.id; })[0] : null;
  if (acessoDela && !ativar && acessoDela.usuario === u.usuario) return { ok: false, erro: 'Você não pode desativar o seu próprio acesso.' };
  gravarCampos_(t, l._linha, { ativo: ativar });
  logCadastro_(u.usuario, nome, l.id, ativar ? 'Reativado' : 'Desativado', '');
  if (acessoDela && acessoDela.ativo !== ativar) {
    const da = lerAcesso_();
    da.aba.getRange(acessoDela.linha, da.idx.ativo + 1).setValue(ativar);
    esquecerAba_(ABA_ACESSO);
    logCadastro_(u.usuario, ABA_ACESSO, acessoDela.usuario, ativar ? 'Reativado' : 'Desativado', 'Junto com ' + l.id);
  }
  return Object.assign(cadastros_(u), { id: l.id, mensagem: ativar ? 'Reativado.' : 'Desativado (fica no histórico).' });
}

// ---------------------------------------------------------------- acesso ao app junto com a equipe (1:1)
//
// O formulário da Equipe tem a seção "Acesso ao app": usuário (login), perfil, data de nascimento e senha.
// Na planilha os dados se repartem: equipe (nome, função, e-mail) e acesso (login, perfil, senha, e-mail e nascimento
// copiados, equipe_id). Quem não entra no app (ex.: médico) fica sem usuário. O login compartilhado do tablet
// não é uma pessoa: continua pelo menu da planilha. A senha nunca vai para o log nem volta para a tela.

/** Confere o acesso digitado. Devolve { erro } ou o plano { acao: ''|'novo'|'vincular'|'editar', ... }. */
function prepararAcesso_(u, a, antigo, v) {
  const login = String(a.usuario || '').trim().toLowerCase();
  const perfil = String(a.perfil || '').trim().toLowerCase();
  const senha = String(a.senha || '');
  const nascBruto = String(a.data_nascimento || '').trim();
  const dados = lerAcesso_();
  const vinculado = antigo ? dados.linhas.filter(function (x) { return x.equipe_id === antigo.id; })[0] : null;

  if (!login) {
    if (vinculado) return { erro: 'Acesso: o usuário não pode ficar vazio. Para tirar o acesso, desative a pessoa.' };
    if (perfil || senha || nascBruto) return { erro: 'Acesso: preencha o usuário (ou deixe a seção toda vazia).' };
    return { acao: '' };
  }
  if (!/^[a-z0-9._-]{2,30}$/.test(login)) return { erro: 'Acesso: usuário inválido (letras minúsculas, números, ponto ou traço; 2 a 30).' };
  // trocar o login (só o admin chega aqui): o novo não pode ser de outra linha; as sessões abertas caem
  const trocaLogin = !!vinculado && vinculado.usuario !== login;
  if (trocaLogin && dados.linhas.some(function (x) { return x.usuario === login && x !== vinculado; })) {
    return { erro: 'Acesso: já existe o usuário "' + login + '".' };
  }
  if (PERFIS.indexOf(perfil) < 0) return { erro: 'Acesso: escolha o perfil.' };
  const nasc = nascBruto ? dataBr_(nascBruto) : '';
  if (nasc === null) return { erro: 'Acesso: data de nascimento inválida.' };
  if (senha && senha.length < SENHA_MIN) return { erro: 'Acesso: a senha precisa ter pelo menos ' + SENHA_MIN + ' caracteres.' };

  const linha = vinculado || dados.linhas.filter(function (x) { return x.usuario === login; })[0] || null;
  if (linha && linha.equipe_id && (!antigo || linha.equipe_id !== antigo.id)) {
    return { erro: 'Acesso: o usuário "' + login + '" já é de outra pessoa (' + linha.equipe_id + ').' };
  }
  if (!linha && !senha) return { erro: 'Acesso: defina uma senha para o usuário novo.' };
  if (linha && linha.usuario === u.usuario && perfil !== 'admin') return { erro: 'Acesso: você não pode tirar o seu próprio perfil de admin.' };

  const email = String(v.email || '').toLowerCase();
  if (!linha) {
    return { acao: 'novo', login: login, perfil: perfil, nasc: nasc, senha: senha, mensagem: 'Acesso criado: ' + login + '.' };
  }
  const mudancas = [];
  if (linha.perfil !== perfil) mudancas.push('Perfil: ' + linha.perfil + ' → ' + perfil);
  if (chaveDia_(linha.data_nascimento) !== chaveDia_(nasc)) mudancas.push('Data de nascimento alterada');
  if (trocaLogin) mudancas.push('Login: ' + vinculado.usuario + ' → ' + login);
  if (linha.nome !== v.nome) mudancas.push('Nome: ' + linha.nome + ' → ' + v.nome);
  if (linha.email !== email) mudancas.push('E-mail alterado');
  if (senha) mudancas.push('Senha trocada pelo admin');
  if (!vinculado) {
    return { acao: 'vincular', linha: linha, login: login, perfil: perfil, nasc: nasc, senha: senha, mudancas: mudancas,
      mensagem: 'Usuário ' + login + ' vinculado a esta pessoa.' };
  }
  if (!mudancas.length) return { acao: '' };
  return { acao: 'editar', linha: linha, login: login, perfil: perfil, nasc: nasc, senha: senha, mudancas: mudancas,
    mensagem: 'Acesso alterado.' + (trocaLogin ? ' A pessoa entra agora com o login "' + login + '".'
      + (vinculado.usuario === u.usuario ? ' Saia e entre de novo.' : '') : '') };
}

/** Grava o plano de prepararAcesso_ na aba acesso (cria as colunas que faltarem). */
function aplicarAcesso_(u, pa, equipeId, v) {
  if (!pa || !pa.acao) return;
  let dados = lerAcesso_();
  COLUNAS_ACESSO_EXTRAS.forEach(function (c) {
    if (dados.idx[c] >= 0) return;
    const col = dados.aba.getLastColumn() + 1;
    dados.aba.getRange(1, col).setValue(c);
    dados.idx[c] = col - 1;
  });
  const valores = {
    usuario: pa.login, nome: textoLivre_(v.nome), perfil: pa.perfil, email: String(v.email || '').toLowerCase(),
    data_nascimento: pa.nasc ? "'" + pa.nasc : '', equipe_id: equipeId,
  };
  if (pa.senha) {
    valores.sal = Utilities.getUuid();
    valores.senha_hash = hash_(valores.sal, pa.senha);
  }
  let numLinha;
  if (pa.acao === 'novo') {
    numLinha = dados.aba.getLastRow() + 1;
    valores.ativo = true;
  } else {
    numLinha = pa.linha.linha;
  }
  Object.keys(valores).forEach(function (c) { dados.aba.getRange(numLinha, dados.idx[c] + 1).setValue(valores[c]); });
  esquecerAba_(ABA_ACESSO);
  const acao = { novo: 'Novo', vincular: 'Vinculado', editar: 'Editado' }[pa.acao];
  const detalhe = pa.acao === 'novo'
    ? 'Pessoa ' + equipeId + '; perfil: ' + pa.perfil + (valores.email ? '; com e-mail' : '') + (pa.nasc ? '; com data de nascimento' : '')
    : (pa.acao === 'vincular' ? 'Pessoa ' + equipeId + (pa.mudancas.length ? ' · ' : '') : '') + pa.mudancas.join('; ');
  logCadastro_(u.usuario, ABA_ACESSO, pa.login, acao, detalhe);
}

// ---------------------------------------------------------------- abas criadas pelo servidor (D18)
//
// Logs e outras abas de apoio: o servidor cria a aba (com cabeçalho) na primeira vez e acrescenta no fim a coluna que
// faltar. Log só recebe linha nova (nunca é editado nem lido pelo app) e não guarda senha.

const ABAS_AUTOMATICAS_ = {
  log_cadastros: ['id', 'data_hora', 'usuario', 'tabela', 'registro_id', 'acao', 'detalhe'],
  log_registros: ['id', 'data_hora', 'usuario', 'responsavel', 'registro', 'registro_id', 'acao', 'detalhe'],
  // 0.27.1: o que chegou dos aparelhos (id = uid do envio): evita gravar duas vezes e guarda o motivo das recusas
  envio_recebido: ['id', 'recebido_em', 'feito_em', 'usuario', 'acao', 'situacao', 'motivo'],
  unidade_concentracao: ['id', 'nome', 'ativo'],
  unidade_apresentacao: ['id', 'nome', 'ativo'],
  forma_farmaceutica: ['id', 'nome', 'ativo'],
  via_administracao: ['id', 'nome', 'ativo'],
  tipo_hidrico: ['id', 'sentido', 'nome', 'ativo'],
  local_evacuacao: ['id', 'nome', 'ativo'],
  cor_fezes: ['id', 'nome', 'ativo'],
  funcao_medicamento: ['id', 'nome', 'relatorio', 'ativo'],
  corpo_parte: ['id', 'regiao', 'nome', 'lado', 'ativo'],
  corpo_problema: ['id', 'tipo', 'nome', 'nome_tecnico', 'onde', 'alerta', 'ativo'],
  // estoque (0.23.0): cada entrada/saída; o saldo é a soma. quantidade com sinal (+ entra, − sai); saldo = depois dela
  estoque_movimento: ['id', 'medicamento_id', 'data_hora', 'tipo', 'quantidade', 'unidade', 'saldo', 'motivo',
    'administracao_id', 'usuario', 'registrado_em', 'baixa_id'],
  // baixa de medicação (0.25.0): quanto foi dado, na unidade do estoque; cada linha tem o movimento ligado (baixa_id)
  baixa_medicacao: ['id', 'paciente_id', 'medicamento_id', 'data_hora', 'quantidade', 'unidade', 'responsavel_id',
    'observacao', 'registrado_por', 'registrado_em', 'editado_por', 'editado_em'],
};

/** Valores com que a aba nasce (os que eram fixos no app até a 0.7). Depois, o admin acrescenta pela tela Cadastros. */
const SEMENTES_ = {
  unidade_concentracao: ['mcg', 'mg', 'g', 'unidades internacionais', 'mEq', '%'],
  unidade_apresentacao: ['comprimido', 'cápsula', 'ml', 'gota', 'sachê', 'aplicação', 'jato'],
  forma_farmaceutica: ['Comprimido', 'Cápsula', 'Gotas', 'Xarope/Solução', 'Granulado/Pó', 'Injetável', 'Pomada/Creme',
    'Inalatório', 'Outro'],
  via_administracao: ['Oral', 'Sublingual', 'Ocular', 'Nasal', 'Otológica', 'Tópica', 'Inalatória', 'Subcutânea',
    'Intramuscular', 'Endovenosa', 'Sonda', 'Retal', 'Outra'],
  // os que eram fixos até a 0.12, separados por sentido
  tipo_hidrico: ['Água', 'Suco', 'Leite', 'Sopa/Alimento líquido', 'Soro/Hidratação EV', 'Dieta enteral', 'Outro']
    .map(function (n) { return { sentido: 'Entrada', nome: n }; })
    .concat(['Urina', 'Vômito', 'Drenagem', 'Outro'].map(function (n) { return { sentido: 'Saída', nome: n }; })),
  local_evacuacao: ['Aparelho sanitário', 'Cama'],
  cor_fezes: ['Marrom', 'Amarelada', 'Esverdeada', 'Escura/Preta', 'Clara/Esbranquiçada', 'Com sangue'],   // fixas até a 0.16
  funcao_medicamento: [
    { nome: 'Pressão arterial', relatorio: 'Sinais vitais' }, { nome: 'Febre', relatorio: 'Sinais vitais' },
    { nome: 'Dor', relatorio: '' }, { nome: 'Intestino (laxante)', relatorio: 'Evacuação' },
    { nome: 'Gases', relatorio: 'Evacuação' }, { nome: 'Diurético', relatorio: 'Hídrico' }],
  // corpo (0.26.0): 'nome*' = tem lado direito e esquerdo
  corpo_parte: [
    ['Cabeça e rosto', 'Couro cabeludo|Atrás da cabeça|Testa|Olho*|Orelha*|Nariz*|Bochecha*|Boca e lábios|Língua|Gengiva e dentes|Garganta|Queixo'],
    ['Pescoço', 'Frente do pescoço|Nuca'],
    ['Peito e barriga', 'Peito|Dobra abaixo da mama*|Barriga|Umbigo'],
    ['Costas', 'Parte alta das costas|Lombar|Sacro (fim das costas)'],
    ['Quadril e íntimas', 'Virilha*|Lateral do quadril*|Nádega*|Genitais|Região anal'],
    ['Braço e mão', 'Ombro*|Axila*|Braço*|Cotovelo*|Antebraço*|Punho*|Mão*|Dedos da mão*'],
    ['Perna e pé', 'Coxa*|Joelho*|Atrás do joelho*|Canela*|Panturrilha*|Tornozelo*|Calcanhar*|Pé*|Dedos do pé*'],
  ].reduce(function (todas, r) {
    return todas.concat(r[1].split('|').map(function (n) {
      return { regiao: r[0], nome: n.replace('*', ''), lado: /\*$/.test(n) ? 'Sim' : 'Não' };
    }));
  }, []),
  // 'nome|nome técnico|onde (vazio = qualquer lugar)|pode ser urgência'. Nome técnico: para aprender e para a busca
  corpo_problema: [
    ['Pele', [
      'Vermelhidão|Eritema',
      'Mancha|Mácula',
      'Bolinhas|Pápulas',
      'Brotoeja|Miliária',
      'Bolha|Vesícula ou bolha',
      'Bolinha com pus|Pústula',
      'Coceira|Prurido',
      'Pele seca ou descamando|Xerose ou descamação',
      'Casquinha|Crosta',
      'Assadura de dobra|Intertrigo|Axila, Dobra abaixo da mama, Barriga, Virilha, Nádega, Dedos do pé',
      'Assadura por urina ou fezes|Dermatite associada à incontinência|Quadril e íntimas, Coxa',
      'Pele amarelada|Icterícia',
      'Pele ou lábios azulados|Cianose||Sim',
      'Pele pálida|Palidez',
      'Olho vermelho|Hiperemia ocular|Olho',
      'Unha diferente|Alteração da unha|Dedos da mão, Dedos do pé',
      'Queda de cabelo|Alopecia|Couro cabeludo',
    ]],
    ['Ferida ou batida', [
      'Ferida por pressão (escara)|Lesão por pressão',
      'Pele rasgada|Lesão por fricção',
      'Corte|Laceração',
      'Arranhão ou ralado|Escoriação',
      'Roxo|Equimose ou hematoma',
      'Queimadura|Queimadura',
      'Rachadura|Fissura',
      'Picada de inseto|Picada de inseto',
      'Pele irritada por sonda, acesso ou curativo|Lesão por dispositivo ou adesivo',
      'Ferida na boca|Úlcera oral (afta)|Boca e lábios, Língua, Gengiva e dentes, Garganta',
      'Placas brancas na boca|Placas esbranquiçadas|Boca e lábios, Língua, Gengiva e dentes, Garganta',
      'Dente quebrado ou mole|Fratura ou mobilidade dentária|Gengiva e dentes',
    ]],
    ['Inchaço ou caroço', [
      'Inchaço|Edema',
      'Caroço|Nódulo',
      'Íngua|Linfonodo aumentado|Pescoço, Axila, Virilha',
      'Barriga estufada|Distensão abdominal|Barriga',
    ]],
    ['Saiu algo', [
      'Secreção|Secreção|Olho, Orelha, Nariz, Boca e lábios, Garganta, Umbigo, Genitais, Região anal',
      'Catarro|Expectoração|Boca e lábios, Garganta, Peito',
      'Sangramento|Hemorragia||Sim',
      'Pus|Secreção purulenta',
      'Líquido claro da pele|Exsudato seroso',
      'Suor em excesso|Sudorese',
      'Baba em excesso|Sialorreia|Boca e lábios',
      'Lacrimejamento|Epífora|Olho',
      'Cera em excesso|Cerume|Orelha',
    ]],
    ['Dor ou sensação', [
      'Dor|Dor',
      'Dor forte no peito|Dor torácica|Peito|Sim',
      'Queimação|Ardor',
      'Dormência|Hipoestesia',
      'Formigamento|Parestesia',
      'Sensível ao toque|Hipersensibilidade',
      'Frio no local|Extremidade fria',
      'Calor no local|Aumento da temperatura local',
      'Azia|Pirose|Peito, Barriga',
      'Enjoo|Náusea|Barriga, Corpo todo',
      'Tontura|Tontura ou vertigem|Cabeça e rosto, Corpo todo',
      'Zumbido|Acufeno|Orelha',
      'Calafrio|Calafrio|Corpo todo',
    ]],
    ['Movimento e força', [
      'Fraqueza|Fraqueza muscular',
      'Fraqueza de repente em um lado|Déficit motor súbito|Cabeça e rosto, Braço e mão, Perna e pé, Corpo todo|Sim',
      'Tremor|Tremor',
      'Rigidez|Rigidez ou espasticidade',
      'Cãibra ou espasmo|Espasmo muscular',
      'Dificuldade de dobrar ou esticar|Limitação do movimento',
      'Boca torta|Assimetria facial|Cabeça e rosto|Sim',
      'Convulsão|Crise convulsiva|Corpo todo|Sim',
      'Queda|Queda|Corpo todo|Sim',
      'Dificuldade de andar|Alteração da marcha|Perna e pé, Corpo todo',
    ]],
    ['Funcionamento', [
      'Tosse|Tosse|Garganta, Peito',
      'Falta de ar|Dispneia|Peito, Corpo todo|Sim',
      'Chiado ou ronco no peito|Sibilo ou ronco|Garganta, Peito',
      'Nariz entupido|Congestão nasal|Nariz',
      'Espirros|Espirros|Nariz',
      'Engasgo|Engasgo|Boca e lábios, Garganta|Sim',
      'Dificuldade de engolir|Disfagia|Boca e lábios, Garganta',
      'Dificuldade de mastigar|Dificuldade de mastigação|Boca e lábios, Gengiva e dentes',
      'Rouquidão|Disfonia|Garganta',
      'Fala enrolada|Disartria|Boca e lábios, Língua, Corpo todo|Sim',
      'Boca seca|Xerostomia|Boca e lábios, Língua',
      'Mau hálito|Halitose|Boca e lábios',
      'Enxerga pior|Baixa da visão|Olho',
      'Ouve pior|Perda auditiva|Orelha',
      'Coração acelerado|Palpitação|Peito',
      'Soluço|Soluço|Garganta, Peito',
      'Dificuldade de urinar|Dificuldade miccional|Genitais',
    ]],
    ['Estado geral', [
      'Diferente do normal|Mudança do estado habitual|Corpo todo',
      'Mais sonolento|Sonolência|Corpo todo',
      'Difícil de acordar ou desmaio|Rebaixamento da consciência|Corpo todo|Sim',
      'Confuso|Confusão mental|Corpo todo',
      'Agitado ou irritado|Agitação|Corpo todo',
      'Triste ou chorando|Humor deprimido|Corpo todo',
      'Vê ou ouve o que não existe|Alucinação|Corpo todo',
      'Cansado|Fadiga|Corpo todo',
      'Mal-estar|Mal-estar|Corpo todo',
      'Fala menos|Redução da comunicação|Corpo todo',
      'Come menos|Redução do apetite|Corpo todo',
      'Bebe menos|Redução da ingestão de líquidos|Corpo todo',
      'Dorme mal|Insônia|Corpo todo',
    ]],
  ].reduce(function (todos, t) {
    return todos.concat(t[1].map(function (linha) {
      const c = linha.split('|');
      return { tipo: t[0], nome: c[0], nome_tecnico: c[1], onde: c[2] || '', alerta: c[3] || 'Não' };
    }));
  }, []),
};

/** Cria as abas de listas que faltarem (confere a cada 6 h; a marca fica no cache). */
function garantirListas_() {
  garantirMedicamentos_();
  const cache = CacheService.getScriptCache();
  if (cache.get('estrutura_0.26')) return;
  Object.keys(SEMENTES_).forEach(function (nome) { abaAutomatica_(nome); });
  COLUNAS_NOVAS_.forEach(function (c) { garantirColuna_(c[0], c[1], c[2]); });
  cache.put('estrutura_0.26', '1', 6 * 3600);
}

/** Colunas que entraram depois em abas que já existiam: [aba, coluna nova, coluna de onde vem o valor inicial (ou nada)]. */
const COLUNAS_NOVAS_ = [['medicamento', 'principio_ativo', 'nome'],
  ['evacuacao', 'local'], ['evacuacao', 'massagem'], ['evacuacao', 'gases'],   // 0.17.0: linhas antigas ficam vazias
  ['sinais_vitais', 'editado_em'], ['hidrico', 'editado_em'], ['evacuacao', 'editado_em']];   // 0.20.0: quando corrigiu

/** Acrescenta a coluna no fim do cabeçalho, se faltar, e preenche as linhas que já existem com o valor da outra coluna. */
function garantirColuna_(nome, coluna, copiarDe) {
  const t = tabela_(nome);
  if (t.cab.indexOf(coluna) >= 0) return;
  let j = t.cab.length;
  while (j > 0 && !t.cab[j - 1]) j--;
  j += 1;
  const aba = t.aba;
  aba.getRange(1, j).setValue(coluna);
  const ultima = t.linhas.reduce(function (m, l) { return Math.max(m, l._linha); }, 1);
  if (ultima > 1 && copiarDe) {
    const porLinha = {};
    t.linhas.forEach(function (l) { porLinha[l._linha] = l[copiarDe] || ''; });
    const col = [];
    for (let i = 2; i <= ultima; i++) col.push([porLinha[i] ? textoLivre_(porLinha[i]) : '']);
    aba.getRange(2, j, col.length, 1).setValues(col);
  }
  delete MEMO_[nome];
  if (ABAS_EM_CACHE.indexOf(nome) >= 0) esquecerAba_(nome);
  logCadastro_('sistema', nome, coluna, 'Coluna nova',
    copiarDe ? 'Preenchida com ' + copiarDe + ' nas ' + t.linhas.length + ' linhas' : 'Linhas antigas ficam vazias');
}

/** { aba, cab } da aba automática, criando o que faltar. */
function abaAutomatica_(nome) {
  if (MEMO_['auto_' + nome]) return MEMO_['auto_' + nome];
  const colunas = ABAS_AUTOMATICAS_[nome];
  let aba = planilha_().getSheetByName(nome);
  const nova = !aba;
  if (nova) {
    aba = planilha_().insertSheet(nome);
    aba.setFrozenRows(1);
  }
  const largura = aba.getLastColumn();
  let cab = largura ? aba.getRange(1, 1, 1, largura).getValues()[0].map(function (c) { return String(c).trim(); }) : [];
  if (!cab.some(Boolean)) cab = [];
  const faltam = colunas.filter(function (c) { return cab.indexOf(c) < 0; });
  if (faltam.length) {
    aba.getRange(1, cab.length + 1, 1, faltam.length).setValues([faltam]).setFontWeight('bold');
    cab = cab.concat(faltam);
  }
  MEMO_['auto_' + nome] = { aba: aba, cab: cab };
  if (nova && SEMENTES_[nome]) {
    const prefixo = CADASTROS_[nome].prefixo;
    aba.getRange(2, 1, SEMENTES_[nome].length, cab.length).setValues(SEMENTES_[nome].map(function (valor, i) {
      const id = prefixo + '-' + ('00' + (i + 1)).slice(-3);
      const obj = typeof valor === 'string' ? { nome: valor } : valor;   // semente: só o nome, ou { coluna: valor }
      return cab.map(function (c) { return c === 'id' ? id : c === 'ativo' ? true : obj[c] !== undefined ? textoLivre_(obj[c]) : ''; });
    }));
    esquecerAba_(nome);
  }
  return MEMO_['auto_' + nome];
}

/** Acrescenta uma linha numa aba automática (cada valor na coluna do mesmo nome). */
function acrescentarLinha_(nome, obj) {
  const a = abaAutomatica_(nome);
  a.aba.appendRow(a.cab.map(function (c) { return obj[c] === undefined || obj[c] === null ? '' : obj[c]; }));
}

/**
 * Log de cadastro: quem fez o quê, quando, e o que mudou. Falha no log não desfaz o cadastro (já gravado): só
 * aparece no registro de execuções do Apps Script.
 */
function logCadastro_(quem, tabela, registroId, acao, detalhe) {
  try {
    acrescentarLinha_('log_cadastros', {
      id: 'LOG-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10),
      data_hora: "'" + Utilities.formatDate(new Date(), fuso_(), 'dd/MM/yyyy HH:mm:ss'),
      usuario: quem, tabela: tabela, registro_id: registroId, acao: acao,
      detalhe: textoLivre_(String(detalhe || '').slice(0, 2000)),
    });
  } catch (err) {
    console.error('log_cadastros: ' + err);
  }
}

/**
 * Log de registro (0.20.0, D18): cada lançamento e cada correção de sinais, hídrico, evacuação e doses — quem
 * (login e responsável), o quê e, na correção, o valor de antes → depois. A linha do registro só guarda o último
 * estado; o log guarda o caminho. Falha no log não desfaz o registro.
 */
const NOME_DO_REGISTRO_ = { dose: 'Dose', sinais: 'Sinais vitais', hidrico: 'Hídrico', evacuacao: 'Evacuação',
  baixa: 'Baixa de medicação', corpo: 'Corpo', evento: 'Evento' };

function logRegistro_(u, responsavel, tipo, registroId, acao, detalhe) {
  try {
    acrescentarLinha_('log_registros', {
      id: 'LOG-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10),
      data_hora: "'" + Utilities.formatDate(new Date(), fuso_(), 'dd/MM/yyyy HH:mm:ss'),
      usuario: u.usuario, responsavel: responsavel ? responsavel.nome : '', registro: NOME_DO_REGISTRO_[tipo] || tipo,
      registro_id: registroId, acao: acao, detalhe: textoLivre_(String(detalhe || '').slice(0, 2000)),
    });
  } catch (err) {
    console.error('log_registros: ' + err);
  }
}

/** Nome do remédio para o log ("Losartana 50 mg"; o id se não achar). */
function remedioDoLog_(medicamentoId) {
  const m = indexar_(tabela_('medicamento').linhas)[medicamentoId];
  return m ? nomeRemedio_(m) : medicamentoId || '';
}

/** "campo: antes → depois" do que a correção muda (hora comparada pelo minuto; número pelo valor; responsável pelo nome). */
function mudancasRegistro_(antigo, campos, tz) {
  const equipe = indexar_(tabela_('equipe').linhas);
  const texto = function (k, v) {
    v = v === undefined || v === null ? '' : String(v).trim();
    if (k === 'responsavel_id') return equipe[v] ? equipe[v].nome : v;
    if (k === 'medicamento_id') return remedioDoLog_(v);
    if (k === 'data_hora') { const d = lerData_(v, tz); return d ? Utilities.formatDate(d, tz, 'dd/MM/yyyy HH:mm') : v; }
    if (/^-?\d+([.,]\d+)?$/.test(v)) return String(Number(v.replace(',', '.'))).replace('.', ',');
    return v;
  };
  const rotulo = { data_hora: 'hora', responsavel_id: 'responsável', observacao: 'obs', status: 'situação', medicamento_id: 'medicamento' };
  return Object.keys(campos).filter(function (k) { return k !== 'editado_por' && k !== 'editado_em'; })
    .map(function (k) {
      const a = texto(k, antigo[k]);
      const b = texto(k, campos[k]);
      return a === b ? '' : (rotulo[k] || k) + ': ' + (a || '(vazio)') + ' → ' + (b || '(vazio)');
    }).filter(Boolean);
}

/** "Rótulo: valor; …" dos campos preenchidos (para o log de um cadastro novo). */
function resumoCad_(nome, v) {
  return Object.keys(CADASTROS_[nome].campos).filter(function (k) { return v[k] !== ''; })
    .map(function (k) { return ROTULOS_CAD_[k] + ': ' + v[k]; }).join('; ');
}

// ---------------------------------------------------------------- leitura e gravação das abas de dados

/** Lê uma aba como lista de objetos { coluna: texto }, usando o texto que aparece na célula. */
function tabela_(nome) {
  if (MEMO_[nome]) return MEMO_[nome];
  const valores = valoresAba_(nome);
  const cab = valores[0].map(function (c) { return String(c).trim(); });
  const linhas = [];
  valores.slice(1).forEach(function (v, i) {
    const o = { _linha: i + 2 };
    cab.forEach(function (c, j) { if (c) o[c] = String(v[j] == null ? '' : v[j]).trim(); });
    if (o.id) linhas.push(o);
  });
  const t = { nome: nome, cab: cab, linhas: linhas };
  Object.defineProperty(t, 'aba', { get: function () { return abaObrigatoria_(nome); } });
  MEMO_[nome] = t;
  return t;
}

/** Valores (como aparecem na tela) de uma aba; as abas de cadastro vêm do cache quando possível. */
function valoresAba_(nome) {
  const emCache = ABAS_EM_CACHE.indexOf(nome) >= 0;
  const cache = CacheService.getScriptCache();
  if (emCache) {
    if (!MEMO_._cache) MEMO_._cache = cache.getAll(ABAS_EM_CACHE.map(function (n) { return 'aba_' + n; }));
    const guardado = MEMO_._cache['aba_' + nome];
    if (guardado) return JSON.parse(guardado);
  }
  const valores = abaObrigatoria_(nome).getDataRange().getDisplayValues();
  if (emCache) {
    try { cache.put('aba_' + nome, JSON.stringify(valores), CACHE_MIN * 60); } catch (e) { /* aba grande demais: sem cache */ }
  }
  return valores;
}

function abaObrigatoria_(nome) {
  const aba = planilha_().getSheetByName(nome);
  if (!aba) throw new Error('Falta a aba "' + nome + '" na planilha.');
  return aba;
}

function planilha_() {
  if (!PLANILHA_) PLANILHA_ = SpreadsheetApp.getActiveSpreadsheet();
  return PLANILHA_;
}

/** Esquece o que está guardado de uma aba (nesta execução e no cache). */
function esquecerAba_(nome) {
  delete MEMO_[nome];
  if (MEMO_._cache) delete MEMO_._cache['aba_' + nome];
  if (ABAS_EM_CACHE.indexOf(nome) >= 0) CacheService.getScriptCache().remove('aba_' + nome);
  if (nome === 'prescricao' || nome === 'prescricao_horario') CacheService.getScriptCache().remove('doses_geradas');
  if (nome === 'agenda_recorrente') CacheService.getScriptCache().remove('agenda_gerada');
}

/** Gatilho simples: editar uma aba de cadastro na planilha faz o app reler essa aba. */
function onEdit(e) {
  try {
    if (e && e.range) esquecerAba_(e.range.getSheet().getName());
  } catch (err) { /* nunca atrapalhar quem está editando */ }
}

function indexar_(linhas) {
  const idx = {};
  linhas.forEach(function (l) { idx[l.id] = l; });
  return idx;
}

/** Grava as colunas indicadas numa linha existente (célula por célula; não mexe nas outras). */
function gravarCampos_(t, numLinha, campos) {
  Object.keys(campos).forEach(function (c) {
    const j = t.cab.indexOf(c);
    if (j < 0) throw new Error('A aba "' + t.aba.getName() + '" não tem a coluna ' + c);
    t.aba.getRange(numLinha, j + 1).setValue(campos[c]);
  });
  const o = t.linhas.filter(function (l) { return l._linha === numLinha; })[0];
  if (o) Object.keys(campos).forEach(function (c) { o[c] = String(campos[c]); });
  if (ABAS_EM_CACHE.indexOf(t.nome) >= 0) esquecerAba_(t.nome);
}

/** Acrescenta linhas no fim da aba, cada valor na coluna do mesmo nome. */
function inserirLinhas_(t, objetos) {
  const matriz = objetos.map(function (o) {
    return t.cab.map(function (c) { return o[c] === undefined || o[c] === null ? '' : o[c]; });
  });
  const aba = t.aba;
  const primeira = aba.getLastRow() + 1;
  aba.getRange(primeira, 1, matriz.length, t.cab.length).setValues(matriz);
  objetos.forEach(function (o, i) {
    const l = { _linha: primeira + i };
    t.cab.forEach(function (c) { if (c) l[c] = o[c] === undefined || o[c] === null ? '' : String(o[c]); });
    t.linhas.push(l);
  });
  if (ABAS_EM_CACHE.indexOf(t.nome) >= 0) esquecerAba_(t.nome);
}

function fuso_() {
  if (!MEMO_._fuso) MEMO_._fuso = planilha_().getSpreadsheetTimeZone();
  return MEMO_._fuso;
}

function ativo_(v) {
  return ['TRUE', 'VERDADEIRO', 'SIM', 'S', '1', 'Y'].indexOf(String(v).trim().toUpperCase()) >= 0;
}

/** "dd/MM/aaaa[ HH:mm[:ss]]" → "aaaaMMdd" (ou '' se não for data). */
function chaveDia_(texto) {
  const m = String(texto || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? m[3] + ('0' + m[2]).slice(-2) + ('0' + m[1]).slice(-2) : '';
}

function chaveDiaDe_(data, tz) {
  return Utilities.formatDate(data, tz, 'yyyyMMdd');
}

/** "dd/MM/aaaa HH:mm[:ss]" no fuso da planilha → Date (ou null). */
function lerData_(texto, tz) {
  const m = String(texto || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const doisDig = function (n) { return ('0' + (n || '0')).slice(-2); };
  return Utilities.parseDate(
    m[3] + '-' + doisDig(m[2]) + '-' + doisDig(m[1]) + ' ' + doisDig(m[4]) + ':' + doisDig(m[5]) + ':' + doisDig(m[6]),
    tz, 'yyyy-MM-dd HH:mm:ss');
}

/** "8:00" / "08:00" / "08:00:00" → "08:00" (ou null). */
function lerHorario_(texto) {
  const m = String(texto || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? ('0' + m[1]).slice(-2) + ':' + m[2] : null;
}

/** Texto digitado pela pessoa: impede que vire fórmula na planilha. */
function textoLivre_(s) {
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

// ---------------------------------------------------------------- login e sessão

function entrar_(dados) {
  const login = String(dados.usuario || '').trim().toLowerCase();
  const senha = String(dados.senha || '');
  if (!login || !senha) return { ok: false, erro: 'Informe usuário e senha.' };

  const cache = CacheService.getScriptCache();
  const chaveTent = 'tent_' + login;
  const tentativas = Number(cache.get(chaveTent) || 0);
  if (tentativas >= MAX_TENTATIVAS) {
    return { ok: false, erro: 'Muitas tentativas. Aguarde ' + BLOQUEIO_MIN + ' minutos.' };
  }

  const u = buscarUsuario_(login);
  if (!u || !u.ativo || !u.senha_hash || hash_(u.sal, senha) !== u.senha_hash) {
    cache.put(chaveTent, String(tentativas + 1), BLOQUEIO_MIN * 60);
    return { ok: false, erro: 'Usuário ou senha incorretos.' };
  }
  cache.remove(chaveTent);

  limparSessoesVencidas_();
  const sessao = Utilities.getUuid() + Utilities.getUuid().replace(/-/g, '');
  const registro = { u: u.usuario, h: u.senha_hash.slice(0, 12), exp: Date.now() + SESSAO_DIAS * 864e5 };
  PropertiesService.getScriptProperties().setProperty('sess_' + sessao, JSON.stringify(registro));
  return { ok: true, sessao: sessao, usuario: publico_(u) };
}

/** Devolve o usuário da sessão, ou null se a sessão venceu, o usuário saiu, foi desativado ou trocou a senha. */
function usuarioDaSessao_(sessao) {
  if (!sessao || typeof sessao !== 'string') return null;
  const props = PropertiesService.getScriptProperties();
  const bruto = props.getProperty('sess_' + sessao);
  if (!bruto) return null;
  const reg = JSON.parse(bruto);
  if (reg.exp < Date.now()) {
    props.deleteProperty('sess_' + sessao);
    return null;
  }
  const u = buscarUsuario_(reg.u);
  if (!u || !u.ativo || !u.senha_hash || u.senha_hash.slice(0, 12) !== reg.h) {
    props.deleteProperty('sess_' + sessao);
    return null;
  }
  return u;
}

function limparSessoesVencidas_() {
  const props = PropertiesService.getScriptProperties();
  const todas = props.getProperties();
  const agora = Date.now();
  Object.keys(todas).forEach(function (k) {
    if (k.indexOf('sess_') !== 0) return;
    try {
      if (JSON.parse(todas[k]).exp < agora) props.deleteProperty(k);
    } catch (e) {
      props.deleteProperty(k);
    }
  });
}

function hash_(sal, senha) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, sal + ':' + senha, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function publico_(u) {
  return { usuario: u.usuario, nome: u.nome, perfil: u.perfil, equipe_id: u.equipe_id || '' };
}

/**
 * Refazer a senha sem estar logado: e-mail + data de nascimento cadastrados na aba acesso, senha nova 2x (mín. 6).
 * Mesmo bloqueio do login (5 erros → 15 min). As sessões abertas com a senha antiga caem.
 * dados: { email, data_nascimento: aaaa-MM-dd, senha, senha2 }
 */
function refazerSenha_(dados) {
  const email = String(dados.email || '').trim().toLowerCase();
  const m = String(dados.data_nascimento || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const senha = String(dados.senha || '');
  if (!email || !m) return { ok: false, erro: 'Informe o e-mail e a data de nascimento.' };
  if (senha.length < SENHA_MIN) return { ok: false, erro: 'A senha precisa ter pelo menos ' + SENHA_MIN + ' caracteres.' };
  if (senha !== String(dados.senha2 || '')) return { ok: false, erro: 'As duas senhas não são iguais.' };

  const cache = CacheService.getScriptCache();
  const chaveTent = 'tentr_' + email.slice(0, 200);
  const tentativas = Number(cache.get(chaveTent) || 0);
  if (tentativas >= MAX_TENTATIVAS) return { ok: false, erro: 'Muitas tentativas. Aguarde ' + BLOQUEIO_MIN + ' minutos.' };

  const nascimento = m[1] + m[2] + m[3];
  const achados = lerAcesso_().linhas.filter(function (u) {
    return u.ativo && u.email && u.email === email && chaveDia_(u.data_nascimento) === nascimento;
  });
  if (!achados.length) {
    cache.put(chaveTent, String(tentativas + 1), BLOQUEIO_MIN * 60);
    return { ok: false, erro: 'E-mail ou data de nascimento não conferem com o cadastro.' };
  }
  if (achados.length > 1) return { ok: false, erro: 'Há mais de um usuário com esse e-mail. Peça ao admin para trocar a senha.' };
  cache.remove(chaveTent);

  const u = achados[0];
  const trava = LockService.getScriptLock();
  trava.waitLock(20000);
  try {
    const dadosAcesso = lerAcesso_();
    const sal = Utilities.getUuid();
    dadosAcesso.aba.getRange(u.linha, dadosAcesso.idx.senha_hash + 1).setValue(hash_(sal, senha));
    dadosAcesso.aba.getRange(u.linha, dadosAcesso.idx.sal + 1).setValue(sal);
    esquecerAba_(ABA_ACESSO);
    logCadastro_(u.usuario, ABA_ACESSO, u.usuario, 'Senha refeita', 'Pelo próprio usuário, com e-mail e data de nascimento');
  } finally {
    trava.releaseLock();
  }
  return { ok: true, usuario: u.usuario };
}

// ---------------------------------------------------------------- aba acesso

function abaAcesso_() {
  const ss = planilha_();
  let aba = ss.getSheetByName(ABA_ACESSO);
  if (!aba) {
    aba = ss.insertSheet(ABA_ACESSO);
    aba.getRange(1, 1, 1, COLUNAS_ACESSO.length).setValues([COLUNAS_ACESSO]).setFontWeight('bold');
    aba.setFrozenRows(1);
  }
  return aba;
}

function lerAcesso_() {
  let valores;
  try {
    valores = valoresAba_(ABA_ACESSO);
  } catch (e) {          // primeira vez: a aba ainda não existe
    abaAcesso_();
    valores = valoresAba_(ABA_ACESSO);
  }
  const cab = valores[0].map(String);
  const idx = {};
  COLUNAS_ACESSO.forEach(function (c) {
    idx[c] = cab.indexOf(c);
    if (idx[c] < 0) throw new Error('A aba "acesso" não tem a coluna ' + c);
  });
  COLUNAS_ACESSO_EXTRAS.forEach(function (c) { idx[c] = cab.indexOf(c); });   // -1 = coluna ainda não existe
  const extra = function (v, c) { return idx[c] >= 0 ? String(v[idx[c]] == null ? '' : v[idx[c]]).trim() : ''; };
  const linhas = valores.slice(1).map(function (v, i) {
    return {
      linha: i + 2,
      email: extra(v, 'email').toLowerCase(),
      data_nascimento: extra(v, 'data_nascimento'),
      equipe_id: extra(v, 'equipe_id'),
      usuario: String(v[idx.usuario]).trim().toLowerCase(),
      nome: String(v[idx.nome]).trim(),
      perfil: String(v[idx.perfil]).trim().toLowerCase(),
      ativo: ativo_(v[idx.ativo]),
      senha_hash: String(v[idx.senha_hash]),
      sal: String(v[idx.sal]),
    };
  });
  const r = { idx: idx, linhas: linhas };
  Object.defineProperty(r, 'aba', { get: abaAcesso_ });
  return r;
}

function buscarUsuario_(login) {
  return lerAcesso_().linhas.filter(function (u) { return u.usuario === login; })[0] || null;
}

// ---------------------------------------------------------------- menu na planilha (só quem abre a planilha)

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('App Saúde')
    .addItem('Cadastrar usuário ou trocar senha', 'menuCadastrarUsuario')
    .addItem('Desconectar todos os aparelhos', 'menuEncerrarSessoes')
    .addItem('Recarregar dados no app (depois de mudanças em massa)', 'menuRecarregarApp')
    .addToUi();
}

function menuCadastrarUsuario() {
  const ui = SpreadsheetApp.getUi();
  const perguntar = function (texto) {
    const r = ui.prompt('App Saúde', texto, ui.ButtonSet.OK_CANCEL);
    if (r.getSelectedButton() !== ui.Button.OK) throw new Error('cancelado');
    return r.getResponseText().trim();
  };
  try {
    const login = perguntar('Usuário (para entrar no app, sem espaços):').toLowerCase();
    if (!/^[a-z0-9._-]{2,30}$/.test(login)) return ui.alert('Usuário inválido: use letras, números, ponto, traço.');

    const dados = lerAcesso_();
    const existente = dados.linhas.filter(function (u) { return u.usuario === login; })[0];
    let nome = existente ? existente.nome : '';
    let perfil = existente ? existente.perfil : '';
    if (!existente) {
      nome = perguntar('Nome que aparece na tela:');
      perfil = perguntar('Perfil: admin, enfermagem ou leitura').toLowerCase();
      if (PERFIS.indexOf(perfil) < 0) return ui.alert('Perfil inválido. Use: ' + PERFIS.join(', '));
    }
    const atual = function (v) { return v ? ' (atual: ' + v + '; vazio = manter)' : ' (opcional; vazio = sem)'; };
    let email = perguntar('E-mail, para a pessoa refazer a senha sozinha' + atual(existente && existente.email) + ':').toLowerCase();
    if (!email && existente) email = existente.email;
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return ui.alert('E-mail inválido.');
    let nascimento = perguntar('Data de nascimento dd/mm/aaaa' + atual(existente && existente.data_nascimento) + ':');
    if (!nascimento && existente) nascimento = existente.data_nascimento;
    if (nascimento && !chaveDia_(nascimento)) return ui.alert('Data inválida: use dd/mm/aaaa.');
    const senha = perguntar((existente ? 'Nova senha' : 'Senha') + ' para "' + login + '" (mínimo ' + SENHA_MIN + ' caracteres):');
    if (senha.length < SENHA_MIN) return ui.alert('Senha curta demais (mínimo ' + SENHA_MIN + ').');

    COLUNAS_ACESSO_EXTRAS.forEach(function (c) {      // abas antigas: cria a coluna que faltar
      if (dados.idx[c] >= 0) return;
      const col = dados.aba.getLastColumn() + 1;
      dados.aba.getRange(1, col).setValue(c).setFontWeight('bold');
      dados.idx[c] = col - 1;
    });
    const sal = Utilities.getUuid();
    const linha = {
      usuario: login, nome: nome, perfil: perfil, ativo: true, senha_hash: hash_(sal, senha), sal: sal,
      email: email, data_nascimento: nascimento ? "'" + nascimento : '',   // ' = texto, sem virar data
      equipe_id: existente ? existente.equipe_id : '',
    };
    const numLinha = existente ? existente.linha : dados.aba.getLastRow() + 1;
    COLUNAS_ACESSO.concat(COLUNAS_ACESSO_EXTRAS).forEach(function (c) {
      dados.aba.getRange(numLinha, dados.idx[c] + 1).setValue(linha[c]);
    });
    esquecerAba_(ABA_ACESSO);
    logCadastro_('menu da planilha', ABA_ACESSO, login, existente ? 'Senha trocada' : 'Novo',
      'Perfil: ' + perfil + (email ? '; com e-mail' : '') + (nascimento ? '; com data de nascimento' : ''));
    ui.alert((existente ? 'Senha trocada' : 'Usuário criado') + ': ' + login + ' (' + perfil + ').' +
      (existente ? ' Os aparelhos com a senha antiga precisam entrar de novo.' : ''));
  } catch (err) {
    if (String(err.message) !== 'cancelado') ui.alert('Erro: ' + err.message);
  }
}

function menuEncerrarSessoes() {
  const props = PropertiesService.getScriptProperties();
  Object.keys(props.getProperties()).forEach(function (k) {
    if (k.indexOf('sess_') === 0) props.deleteProperty(k);
  });
  SpreadsheetApp.getUi().alert('Todos os aparelhos foram desconectados.');
}

/**
 * Esquece o que o app guardou no cache (cadastros, doses e agenda do dia). Usar depois de colar ou apagar muitas
 * linhas de uma vez, ou de mudar a planilha por fora (o gatilho onEdit não pega tudo).
 */
function menuRecarregarApp() {
  CacheService.getScriptCache().removeAll(
    ABAS_EM_CACHE.map(function (n) { return 'aba_' + n; }).concat(['doses_geradas', 'agenda_gerada']));
  SpreadsheetApp.getUi().alert('Pronto: o app vai reler a planilha na próxima abertura de tela.');
}

// ---------------------------------------------------------------- utilidades

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
