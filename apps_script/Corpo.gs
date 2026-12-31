/**
 * App Saúde do Pai — registro do corpo (0.26.0).
 *
 * Arquivo à parte do Codigo.gs (no editor do Apps Script: + → Script → "Corpo"). Usa tabela_, inserirLinhas_,
 * validarRegistro_ etc. do Codigo.gs; as ações daqui estão no ACOES_ de lá. Nada roda ao carregar o arquivo.
 *
 * Um jeito só de registrar qualquer coisa que aconteça em qualquer parte do corpo:
 *   ONDE (região → parte → lado)  +  O QUE É (tipo → problema)  +  COMO ESTÁ (detalhes do tipo)  +  EVOLUÇÃO.
 * - corpo_evento: o acontecimento (onde, o quê, quando começou, se acabou).
 * - corpo_evolucao: cada vez que alguém olhou (igual, melhor, pior, acabou) e como estava. A 1ª nasce com o evento.
 * As partes (corpo_parte) e os problemas (corpo_problema) são listas de Cadastros → Auxiliares: o admin acrescenta sem
 * mexer no código. O que não está na lista entra como "Outro", com texto. Regiões e tipos são fixos (CORPO_REGIOES e
 * CORPO_TIPOS, no Codigo.gs): são os filtros.
 *
 * Vômito, urina e fezes continuam em Hídrico e Evacuação.
 */

const CORPO_LADOS = ['Direito', 'Esquerdo', 'Os dois lados'];
const CORPO_ESTADOS = ['Igual', 'Melhor', 'Pior', 'Acabou'];
const CORPO_ENCERRADOS_DIAS = 365;   // os encerrados aparecem por 1 ano (os abertos, sempre)

/** Detalhes que um tipo pode pedir (todos opcionais). `CORPO_TIPOS[tipo].detalhes` diz quais. */
const CORPO_DETALHES = {
  cor: { rotulo: 'Cor', tipo: 'botoes' },          // as opções dependem do tipo (CORPO_TIPOS.cores)
  aspecto: { rotulo: 'Aspecto', tipo: 'botoes', opcoes: ['Aguada', 'Grossa', 'Com pus'] },
  quantidade: { rotulo: 'Quantidade', tipo: 'botoes', opcoes: ['Só vestígio', 'Molhou 1 lenço ou gaze', 'Molhou 2 ou mais'] },
  tamanho_cm: { rotulo: 'Tamanho', tipo: 'numero', unidade: 'cm', ajuda: 'A maior medida, de ponta a ponta.' },
  intensidade: { rotulo: 'Intensidade', tipo: 'botoes', opcoes: ['Leve', 'Moderada', 'Forte'],
    ajuda: 'Leve: não atrapalha. Moderada: atrapalha. Forte: impede de fazer as coisas ou de descansar.' },
  junto: { rotulo: 'O que mais tem junto', tipo: 'multi', opcoes: ['Coça', 'Dói', 'Está quente', 'Solta líquido', 'Tem cheiro'] },
};

const ABAS_CORPO_ = {
  corpo_evento: ['id', 'paciente_id', 'regiao', 'parte', 'lado', 'tipo', 'problema', 'data_hora', 'comecou_em', 'situacao',
    'fim', 'responsavel_id', 'registrado_por', 'registrado_em', 'editado_por', 'editado_em'],
  corpo_evolucao: ['id', 'evento_id', 'paciente_id', 'data_hora', 'estado', 'cor', 'aspecto', 'quantidade', 'tamanho_cm',
    'intensidade', 'junto', 'responsavel_id', 'observacao', 'registrado_por', 'registrado_em', 'editado_por', 'editado_em'],
};

function garantirAbasCorpo_() {
  garantirListas_();
  Object.keys(ABAS_CORPO_).forEach(function (nome) {
    ABAS_AUTOMATICAS_[nome] = ABAS_CORPO_[nome];
    abaAutomatica_(nome);
  });
}

/** O problema existe nesse lugar? `onde` = regiões ou partes separadas por vírgula; vazio = qualquer lugar. */
function corpoAplica_(problema, regiao, parte, partes) {
  const onde = listaNomes_(problema.onde);
  if (!onde.length || onde.indexOf(regiao) >= 0) return true;
  if (parte) return onde.indexOf(parte) >= 0;
  return partes.some(function (p) { return p.regiao === regiao && onde.indexOf(p.nome) >= 0; });
}

function corpoLugar_(e) {
  return [e.regiao, e.parte, e.lado].filter(Boolean).join(' › ');
}

/** Listas e eventos do paciente. Qualquer perfil vê. dados: { paciente_id? } */
function corpo_(u, dados) {
  garantirAbasCorpo_();
  const tz = fuso_();
  const agora = new Date();
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0] || pacientes[0];
  const equipe = indexar_(tabela_('equipe').linhas);
  const iso = function (texto) { const d = lerData_(texto, tz); return d ? Utilities.formatDate(d, tz, "yyyy-MM-dd'T'HH:mm") : ''; };

  const porEvento = {};
  tabela_('corpo_evolucao').linhas.forEach(function (o) {
    (porEvento[o.evento_id] = porEvento[o.evento_id] || []).push({
      id: o.id, estado: o.estado, data_hora: iso(o.data_hora), responsavel: (equipe[o.responsavel_id] || {}).nome || '',
      detalhes: corpoDetalhes_(o), observacao: o.observacao || '', registrado_por: o.registrado_por || '',
    });
  });
  const desde = agora.getTime() - CORPO_ENCERRADOS_DIAS * 864e5;
  const eventos = !paciente ? [] : tabela_('corpo_evento').linhas.filter(function (e) {
    if (e.paciente_id !== paciente.id) return false;
    const fim = e.situacao === 'Encerrado' && lerData_(e.fim, tz);
    return !fim || fim.getTime() >= desde;
  }).map(function (e) {
    return {
      id: e.id, regiao: e.regiao, parte: e.parte, lado: e.lado, tipo: e.tipo, problema: e.problema, aberto: e.situacao !== 'Encerrado',
      data_hora: iso(e.data_hora), comecou_em: iso(e.comecou_em), fim: iso(e.fim),
      // da mais nova para a mais antiga; no mesmo minuto, a lançada por último primeiro (a ordem da aba, invertida)
      evolucao: (porEvento[e.id] || []).reverse().sort(function (a, b) { return a.data_hora < b.data_hora ? 1 : a.data_hora > b.data_hora ? -1 : 0; }),
    };
  });
  return {
    ok: true, paciente_id: paciente ? paciente.id : '', eventos: eventos,
    // 0.27.0 (Eventos.gs): de que evento de saúde faz parte e que remédio trata; null = ainda sem esse arquivo
    ligacoes: paciente && typeof ligacoesDoCorpo_ === 'function' ? ligacoesDoCorpo_(u, paciente.id) : null,
    listas: {
      regioes: CORPO_REGIOES, lados: CORPO_LADOS, detalhes: CORPO_DETALHES, tipos: CORPO_TIPOS,
      partes: tabela_('corpo_parte').linhas.filter(function (p) { return ativo_(p.ativo); })
        .map(function (p) { return { regiao: p.regiao, nome: p.nome, lado: p.lado === 'Sim' }; }),
      problemas: tabela_('corpo_problema').linhas.filter(function (p) { return ativo_(p.ativo); })
        .map(function (p) { return { tipo: p.tipo, nome: p.nome, tecnico: p.nome_tecnico || '', onde: listaNomes_(p.onde), alerta: p.alerta === 'Sim' }; }),
    },
  };
}

function corpoDetalhes_(o) {
  const d = {};
  Object.keys(CORPO_DETALHES).forEach(function (k) { if (o[k]) d[k] = k === 'tamanho_cm' ? String(o[k]).replace(',', '.') : o[k]; });
  return d;
}

/** Confere os detalhes do tipo (os que o tipo não pede são ignorados). Devolve { valores } ou { erro }. */
function corpoLerDetalhes_(tipo, dados) {
  const valores = {};
  for (const k of CORPO_TIPOS[tipo].detalhes) {
    const def = CORPO_DETALHES[k];
    const s = String(dados[k] == null ? '' : dados[k]).trim();
    if (!s) continue;
    if (k === 'tamanho_cm') {
      const n = numero_(s);
      if (!(n > 0) || n > 200) return { erro: 'Tamanho: informe em cm (até 200).' };
      valores[k] = arredonda_(n);
      continue;
    }
    const opcoes = k === 'cor' ? CORPO_TIPOS[tipo].cores : def.opcoes;
    const marcados = def.tipo === 'multi' ? listaNomes_(s) : [s];
    if (marcados.some(function (m) { return opcoes.indexOf(m) < 0; })) return { erro: def.rotulo + ': opção inválida.' };
    valores[k] = marcados.join(', ');
  }
  return { valores: valores };
}

function corpoLinhaEvolucao_(u, evento, estado, comum, valores, tz, agora) {
  const agoraTxt = Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm');
  return Object.assign({
    id: 'CEV-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10), evento_id: evento.id, paciente_id: evento.paciente_id,
    data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'), estado: estado,
    responsavel_id: comum.responsavel.id, observacao: textoLivre_(comum.observacao),
    registrado_por: u.usuario, registrado_em: agoraTxt, editado_por: u.usuario, editado_em: agoraTxt,
  }, valores);
}

function corpoLog_(u, responsavel, evento, acao, quandoTxt, valores, obs) {
  logRegistro_(u, responsavel, 'corpo', evento.id, acao, [evento.problema + ' (' + evento.tipo + ')', corpoLugar_(evento), 'hora: ' + quandoTxt]
    .concat(Object.keys(valores).map(function (k) { return k + ': ' + valores[k]; }), obs ? ['obs: ' + obs] : []).join('; '));
}

/**
 * Evento novo. dados: { paciente_id?, regiao, parte?, lado?, tipo, problema | outro, comecou_em? (aaaa-MM-dd), data_hora,
 * responsavel_id, observacao, ...detalhes }
 */
function corpoRegistrar_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  garantirAbasCorpo_();
  const texto = function (k) { return String(dados[k] == null ? '' : dados[k]).trim(); };
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  let paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0];
  if (!paciente && !dados.paciente_id && pacientes.length === 1) paciente = pacientes[0];
  if (!paciente) return { ok: false, erro: 'Escolha o paciente.' };

  // onde
  const partes = tabela_('corpo_parte').linhas.filter(function (p) { return ativo_(p.ativo); });
  const regiao = texto('regiao');
  if (CORPO_REGIOES.indexOf(regiao) < 0) return { ok: false, erro: 'Escolha a região do corpo.' };
  const nomeParte = texto('parte');
  const parte = partes.filter(function (p) { return p.regiao === regiao && p.nome === nomeParte; })[0];
  if (nomeParte && !parte) return { ok: false, erro: 'Escolha a parte do corpo na lista.' };
  const lado = parte && parte.lado === 'Sim' ? texto('lado') : '';
  if (parte && parte.lado === 'Sim' && CORPO_LADOS.indexOf(lado) < 0) return { ok: false, erro: 'Escolha o lado.' };

  // o quê: um problema da lista ou, em "Outro", o texto
  const tipo = texto('tipo');
  if (!CORPO_TIPOS[tipo]) return { ok: false, erro: 'Escolha o tipo.' };
  let problema = texto('problema');
  if (problema) {
    const p = tabela_('corpo_problema').linhas.filter(function (x) { return ativo_(x.ativo) && x.tipo === tipo && x.nome === problema; })[0];
    if (!p || !corpoAplica_(p, regiao, nomeParte, partes)) return { ok: false, erro: 'Escolha o que é na lista (ou use Outro).' };
  } else {
    problema = texto('outro').slice(0, 80);
    if (!problema) return { ok: false, erro: 'Escolha o que é, ou escreva em Outro.' };
  }
  const det = corpoLerDetalhes_(tipo, dados);
  if (det.erro) return { ok: false, erro: det.erro };

  // quando
  const tz = fuso_();
  const agora = new Date();
  const comum = validarRegistro_(u, dados, agora, tz, false);
  if (comum.erro) return { ok: false, erro: comum.erro };
  let comecou = '';
  if (texto('comecou_em')) {
    comecou = dataBr_(texto('comecou_em'));
    if (!comecou) return { ok: false, erro: 'Data de começo inválida.' };
    if (chaveDia_(comecou) > chaveDiaDe_(comum.quando, tz)) return { ok: false, erro: 'O começo não pode ser depois de quando foi visto.' };
  }

  const agoraTxt = Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm');
  const quandoTxt = Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm');
  const evento = {
    id: 'CRP-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10), paciente_id: paciente.id, regiao: regiao, parte: nomeParte,
    lado: lado, tipo: tipo, problema: textoLivre_(problema), data_hora: quandoTxt, comecou_em: comecou, situacao: 'Aberto', fim: '',
    responsavel_id: comum.responsavel.id, registrado_por: u.usuario, registrado_em: agoraTxt, editado_por: u.usuario, editado_em: agoraTxt,
  };
  inserirLinhas_(tabela_('corpo_evento'), [evento]);
  inserirLinhas_(tabela_('corpo_evolucao'), [corpoLinhaEvolucao_(u, evento, 'Início', comum, det.valores, tz, agora)]);
  corpoLog_(u, comum.responsavel, evento, 'lançou', quandoTxt, det.valores, comum.observacao);
  return { ok: true, id: evento.id };
}

/** Como está agora. dados: { evento_id, estado: Igual|Melhor|Pior|Acabou, data_hora, responsavel_id, observacao, ...detalhes } */
function corpoEvoluir_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  garantirAbasCorpo_();
  const t = tabela_('corpo_evento');
  const e = t.linhas.filter(function (l) { return l.id === dados.evento_id; })[0];
  if (!e) return { ok: false, erro: 'Não achei esse registro. Atualize a tela.' };
  if (e.situacao === 'Encerrado') return { ok: false, erro: 'Já estava encerrado. Se voltou, registre de novo.' };
  if (CORPO_ESTADOS.indexOf(dados.estado) < 0) return { ok: false, erro: 'Marque como está: igual, melhor, pior ou acabou.' };
  const acabou = dados.estado === 'Acabou';
  const det = acabou ? { valores: {} } : corpoLerDetalhes_(e.tipo, dados);
  if (det.erro) return { ok: false, erro: det.erro };
  const tz = fuso_();
  const agora = new Date();
  const comum = validarRegistro_(u, dados, agora, tz, false);
  if (comum.erro) return { ok: false, erro: comum.erro };
  const ultima = tabela_('corpo_evolucao').linhas.filter(function (o) { return o.evento_id === e.id; })
    .reduce(function (maior, o) { const d = lerData_(o.data_hora, tz); return d && d > maior ? d : maior; }, lerData_(e.data_hora, tz));
  if (acabou ? comum.quando < ultima : comum.quando < lerData_(e.data_hora, tz)) {
    return { ok: false, erro: acabou ? 'A hora vem antes da última atualização.' : 'A hora vem antes do começo do registro.' };
  }
  const quandoTxt = Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm');
  inserirLinhas_(tabela_('corpo_evolucao'), [corpoLinhaEvolucao_(u, e, dados.estado, comum, det.valores, tz, agora)]);
  if (acabou) {
    gravarCampos_(t, e._linha, { situacao: 'Encerrado', fim: quandoTxt, editado_por: u.usuario,
      editado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm') });
  }
  corpoLog_(u, comum.responsavel, e, acabou ? 'encerrou' : 'atualizou (' + dados.estado.toLowerCase() + ')', quandoTxt, det.valores, comum.observacao);
  return { ok: true, id: e.id };
}

/** Só o admin: apaga o evento com todas as atualizações. Antes, o log guarda a cópia de cada linha. dados: { evento_id } */
function corpoApagar_(u, dados) {
  if (u.perfil !== 'admin') return { ok: false, erro: 'Só o admin apaga registros.' };
  garantirAbasCorpo_();
  const evento = tabela_('corpo_evento').linhas.filter(function (l) { return l.id === dados.evento_id; })[0];
  if (!evento) return { ok: false, erro: 'Registro não encontrado (já foi apagado?).' };
  const alvos = [];
  // de baixo para cima, para as linhas que faltam não mudarem de lugar; as atualizações antes do evento
  tabela_('corpo_evolucao').linhas.filter(function (o) { return o.evento_id === evento.id; }).reverse()
    .forEach(function (o) { alvos.push(['corpo_evolucao', o]); });
  alvos.push(['corpo_evento', evento]);
  // as linhas ainda são as mesmas? (alguém pode ter mexido na planilha à mão desde a leitura)
  const mudou = alvos.some(function (a) {
    const t = tabela_(a[0]);
    return String(t.aba.getRange(a[1]._linha, t.cab.indexOf('id') + 1).getValue()).trim() !== a[1].id;
  });
  if (mudou) return { ok: false, erro: 'A planilha mudou durante o pedido. Atualize e tente de novo.' };
  const equipe = indexar_(tabela_('equipe').linhas);
  alvos.forEach(function (a) {   // primeiro o log
    const l = a[1];
    logRegistro_(u, equipe[l.responsavel_id], 'corpo', l.id, 'apagou', tabela_(a[0]).cab
      .filter(function (c) { return c && c !== 'id' && l[c]; }).map(function (c) { return c + ': ' + l[c]; }).join('; '));
  });
  alvos.forEach(function (a) { tabela_(a[0]).aba.deleteRow(a[1]._linha); });
  Object.keys(ABAS_CORPO_).forEach(esquecerAba_);
  if (typeof tirarLigacoesDe_ === 'function') tirarLigacoesDe_('corpo', evento.id);   // 0.27.0: evento e remédio ligados
  return { ok: true, id: evento.id };
}

/** Só o admin: encerrou por engano. Volta a Aberto e tira a atualização "Acabou". dados: { evento_id } */
function corpoReabrir_(u, dados) {
  if (u.perfil !== 'admin') return { ok: false, erro: 'Só o admin reabre um registro.' };
  garantirAbasCorpo_();
  const t = tabela_('corpo_evento');
  const e = t.linhas.filter(function (l) { return l.id === dados.evento_id; })[0];
  if (!e) return { ok: false, erro: 'Registro não encontrado.' };
  if (e.situacao !== 'Encerrado') return { ok: false, erro: 'Esse registro já está aberto.' };
  const tz = fuso_();
  const fim = tabela_('corpo_evolucao').linhas.filter(function (o) { return o.evento_id === e.id && o.estado === 'Acabou'; })[0];
  corpoLog_(u, null, e, 'reabriu', e.fim, {}, fim ? fim.observacao : '');
  gravarCampos_(t, e._linha, { situacao: 'Aberto', fim: '', editado_por: u.usuario,
    editado_em: Utilities.formatDate(new Date(), tz, 'dd/MM/yyyy HH:mm') });
  if (fim) {
    const to = tabela_('corpo_evolucao');
    if (String(to.aba.getRange(fim._linha, to.cab.indexOf('id') + 1).getValue()).trim() === fim.id) to.aba.deleteRow(fim._linha);
    esquecerAba_('corpo_evolucao');
  }
  return { ok: true, id: e.id };
}

/** Para o Histórico (Codigo.gs): cada atualização é um item do dia. `noDia` e `item` são os de historico_. */
function corpoNoHistorico_(pacienteId, tz, noDia, item) {
  if (!planilha_().getSheetByName('corpo_evolucao')) return;   // ninguém usou ainda
  const eventos = indexar_(tabela_('corpo_evento').linhas);
  tabela_('corpo_evolucao').linhas.forEach(function (o) {
    const e = eventos[o.evento_id];
    const quando = e && o.paciente_id === pacienteId && lerData_(o.data_hora, tz);
    const dia = quando && noDia(quando);
    if (!dia) return;
    const x = item(o, quando, 'corpo', null);   // null: não se corrige pelo Histórico (é na tela Corpo)
    x.problema = e.problema;
    x.lugar = corpoLugar_(e);
    x.estado = o.estado;
    x.valores = corpoDetalhes_(o);
    dia.corpo.push(x);
  });
}
