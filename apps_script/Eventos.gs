/**
 * App Saúde do Pai — eventos de saúde (0.27.0).
 *
 * Arquivo à parte do Codigo.gs (no editor do Apps Script: + → Script → "Eventos"). Usa tabela_, inserirLinhas_ etc. do
 * Codigo.gs, atendimentosParaLigar_ do Cuidados.gs e o registro do corpo do Corpo.gs; as ações daqui estão no ACOES_ de
 * lá. Nada roda ao carregar o arquivo.
 *
 * Um evento junta o que é da mesma história: gripe, herpes zoster. Tem começo e fim. Doença crônica não é evento.
 * - evento_saude: a história (quando começou, se acabou).
 * - evento_fase: o que ela era em cada momento. Piorar e virar outra coisa abre uma fase nova, no dia em que a anterior
 *   acaba (gripe → pneumonia). Descobrir o diagnóstico só troca o nome da fase, e os nomes antigos ficam guardados.
 * - ligacao: "isto faz parte daquilo", sempre escolhido por uma pessoa; o app não sugere nem conclui causa. Também liga
 *   um remédio (prescrição) direto a um registro do corpo, sem evento (assadura e a pomada dela).
 *
 * Nada é copiado nem muda de lugar: o registro continua na aba dele, e a mesma coisa pode estar em dois eventos.
 * O evento começa no primeiro registro do corpo ligado a ele; sem nenhum, a pessoa põe a data (que continua valendo se
 * depois forem ligados registros mais novos).
 * Quem abre, liga, muda e encerra é a família (admin). A enfermagem e a leitura veem.
 */

const EVENTO_CERTEZAS = ['Sem diagnóstico', 'Suspeita', 'Médico confirmou', 'Descartado'];
const LIGAR_SINAIS_DIAS = 120;      // medições alteradas que aparecem para ligar: as dos últimos 4 meses…
const LIGAR_PASSADOS_DIAS = 400;    // …e o resto, ~13 meses (o que ainda está aberto ou em uso, sempre)

const ABAS_EVENTOS_ = {
  // comecou_em: só a data que a pessoa pôs; vazio = o começo vem dos registros do corpo ligados
  evento_saude: ['id', 'paciente_id', 'comecou_em', 'situacao', 'fim', 'observacao', 'registrado_por', 'registrado_em',
    'editado_por', 'editado_em'],
  // inicio da 1ª fase: o começo no dia em que o evento foi aberto (só vale se os registros do corpo forem desligados).
  // O fim não é guardado: é o começo da fase seguinte (ou o fim do evento)
  evento_fase: ['id', 'evento_id', 'nome', 'nomes_antigos', 'certeza', 'inicio', 'registrado_por', 'registrado_em',
    'editado_por', 'editado_em'],
  ligacao: ['id', 'de_tipo', 'de_id', 'para_tipo', 'para_id', 'registrado_por', 'registrado_em'],
};

/** O que dá para ligar a um evento: tipo → [aba, como aparece no log]. */
const LIGAVEIS_ = {
  corpo: ['corpo_evento', 'corpo'], prescricao: ['prescricao', 'remédio'], atendimento: ['escala', 'atendimento'],
  orientacao: ['orientacao_medica', 'orientação'], documento: ['documento', 'documento'], sinais: ['sinais_vitais', 'medição'],
};

function garantirAbasEventos_() {
  garantirAbasCuidados_();
  garantirAbasCorpo_();
  Object.keys(ABAS_EVENTOS_).forEach(function (nome) {
    ABAS_AUTOMATICAS_[nome] = ABAS_EVENTOS_[nome];
    abaAutomatica_(nome);
  });
}

// ---------------------------------------------------------------- datas: tudo em aaaa-MM-dd[THH:mm], que se compara como texto

/** "dd/MM/aaaa[ HH:mm]" → "aaaa-MM-dd[THH:mm]" ('' se não for data). */
function isoEvento_(texto) {
  const m = String(texto || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return '';
  const dois = function (n) { return ('0' + n).slice(-2); };
  return m[3] + '-' + dois(m[2]) + '-' + dois(m[1]) + (m[4] ? 'T' + dois(m[4]) + ':' + m[5] : '');
}
function brEvento_(iso) {
  return iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : '';
}
function hojeEvento_(tz) {
  return Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
}
/** Data digitada (aaaa-MM-dd), que exista no calendário e não seja futura → { iso } ou { erro }. */
function lerDiaEvento_(bruto, rotulo, tz) {
  const s = String(bruto || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (!m || d.toISOString().slice(0, 10) !== s) return { erro: rotulo + ': escolha a data.' };
  return s > hojeEvento_(tz) ? { erro: rotulo + ': a data não pode ser no futuro.' } : { iso: s };
}

// ---------------------------------------------------------------- leitura

/** Quando o registro do corpo começou (o dia em que já estava assim ou, sem ele, quando foi visto). */
function inicioCorpo_(c) {
  return isoEvento_(c.comecou_em) || isoEvento_(c.data_hora);
}

/** Tudo o que dá para ligar, indexado, para montar os itens. Uma leitura só por pedido. */
function basesEventos_(tz) {
  const evolucao = {};
  tabela_('corpo_evolucao').linhas.forEach(function (o) { (evolucao[o.evento_id] = evolucao[o.evento_id] || []).push(o); });
  const novaDe = {};   // atendimento remarcado: a linha nova aponta para a antiga
  tabela_('escala').linhas.forEach(function (e) { if (e.substitui_id) novaDe[e.substitui_id] = e; });
  return {
    tz: tz, evolucao: evolucao, novaDe: novaDe,
    corpo: indexar_(tabela_('corpo_evento').linhas), prescricao: indexar_(tabela_('prescricao').linhas),
    atendimento: indexar_(tabela_('escala').linhas), orientacao: indexar_(tabela_('orientacao_medica').linhas),
    documento: indexar_(tabela_('documento').linhas), sinais: indexar_(tabela_('sinais_vitais').linhas),
    medicamento: indexar_(tabela_('medicamento').linhas), equipe: indexar_(tabela_('equipe').linhas),
    especialidade: indexar_(tabela_('especialidade').linhas),
  };
}

/** Só o que está alterado na medição (DESTAQUES_SINAIS): "PA 150 × 65 · Temperatura 37,9 °C". '' = nada alterado. */
function sinaisAlterados_(s) {
  const fora = function (c) { const n = numero_(s[c]); return n !== null && !isNaN(n) && DESTAQUES_SINAIS[c](n); };
  const v = function (c) { return String(s[c] || '?').replace('.', ','); };
  return [fora('pa_sistolica') || fora('pa_diastolica') ? 'Pressão ' + v('pa_sistolica') + ' × ' + v('pa_diastolica') : '',
    fora('temperatura') ? 'Temperatura ' + v('temperatura') + ' °C' : '',
    fora('spo2') ? 'Saturação ' + v('spo2') + '%' : ''].filter(Boolean).join(' · ');
}

/** Um item para a tela: { tipo, id, data, texto, sub, … } ou null (não existe mais). */
function itemEvento_(b, tipo, id) {
  let l = b[tipo] && b[tipo][id];
  if (!l) return null;
  if (tipo === 'atendimento') {
    for (let i = 0; i < 50 && l.situacao === 'Remarcada' && b.novaDe[l.id]; i++) l = b.novaDe[l.id];
    const p = b.equipe[l.profissional_id] || {};
    const esp = (b.especialidade[p.especialidade_id] || {}).nome || '';
    const hora = lerHorario_(l.hora_inicio);
    return { tipo: tipo, id: id, data: isoEvento_(String(l.data).slice(0, 10)) + (hora ? 'T' + hora : ''),
      texto: (p.nome || 'Atendimento') + (esp ? ' (' + esp + ')' : ''),
      sub: ['Atendimento', l.local === 'Fora de casa' && l.local_descricao ? l.local_descricao : l.local,
        l.situacao && l.situacao !== 'Prevista' ? l.situacao : ''].filter(Boolean).join(' · ') };
  }
  if (tipo === 'corpo') {
    return { tipo: tipo, id: id, data: inicioCorpo_(l), texto: l.problema, sub: corpoLugar_(l), icone: (CORPO_TIPOS[l.tipo] || {}).icone || '',
      aberto: l.situacao !== 'Encerrado',
      // o que veio depois do começo, do mais antigo para o mais novo
      evolucao: (b.evolucao[id] || []).filter(function (o) { return o.estado !== 'Início'; })
        .map(function (o) { return { data: isoEvento_(o.data_hora), estado: o.estado, observacao: o.observacao || '' }; }) };
  }
  if (tipo === 'prescricao') {
    return { tipo: tipo, id: id, data: isoEvento_(l.data_inicio), texto: nomeRemedio_(b.medicamento[l.medicamento_id]) || l.medicamento_id,
      sub: [[doseTexto_(l.dose, l.unidade), l.via].filter(Boolean).join(', '), l.tipo].filter(Boolean).join(' · '), ativo: ativo_(l.ativo) };
  }
  if (tipo === 'sinais') return { tipo: tipo, id: id, data: isoEvento_(l.data_hora), texto: sinaisAlterados_(l) || 'Medição', sub: 'Sinais vitais' };
  const x = { tipo: tipo, id: id, data: isoEvento_(l.data), texto: l.titulo, sub: tipo === 'documento' ? l.tipo : 'Orientação médica',
    arquivado: !ativo_(l.ativo) };
  if (tipo === 'documento') x.link = linkSeguro_(l.link);
  else x.detalhe = l.texto || '';
  return x;
}

/** Fases de cada evento, da primeira para a atual: { evento_id: [linha, …] }. */
function fasesPorEvento_() {
  const r = {};
  tabela_('evento_fase').linhas.forEach(function (f) { (r[f.evento_id] = r[f.evento_id] || []).push(f); });
  return r;
}

/** Ligações por destino: { 'evento:EVT-1': [linha, …], 'corpo:CRP-1': […] }. */
function ligacoesPorDestino_() {
  const r = {};
  tabela_('ligacao').linhas.forEach(function (l) { const k = l.para_tipo + ':' + l.para_id; (r[k] = r[k] || []).push(l); });
  return r;
}

/**
 * Um evento como a tela mostra. O começo é o do registro do corpo mais antigo ligado a ele (ou a data que a pessoa pôs, se
 * vier antes); nunca passa do começo da 2ª fase nem do fim (alguém pode ter desligado o primeiro registro depois).
 */
function montarEvento_(e, fases, ligacoes, b, admin) {
  const itens = [];
  const tem = {};
  (ligacoes['evento:' + e.id] || []).forEach(function (l) {
    const x = itemEvento_(b, l.de_tipo, l.de_id);
    if (!x || tem[l.de_tipo + l.de_id] || (x.arquivado && !admin)) return;
    tem[l.de_tipo + l.de_id] = true;
    x.ligacao_id = l.id;
    itens.push(x);
  });
  // o remédio que trata um registro do corpo acompanha o registro
  itens.filter(function (x) { return x.tipo === 'corpo'; }).forEach(function (c) {
    (ligacoes['corpo:' + c.id] || []).forEach(function (l) {
      const x = !tem['prescricao' + l.de_id] && itemEvento_(b, 'prescricao', l.de_id);
      if (!x) return;
      tem['prescricao' + l.de_id] = true;
      x.junto_de = c.texto;
      itens.push(x);
    });
  });
  const inicios = itens.filter(function (x) { return x.tipo === 'corpo' && x.data; }).map(function (x) { return x.data.slice(0, 10); }).sort();
  const fim = isoEvento_(e.fim);
  const limite = [fases[1] && isoEvento_(fases[1].inicio), fim].filter(Boolean).sort()[0];
  const digitado = isoEvento_(e.comecou_em);
  let inicio = [digitado, inicios[0]].filter(Boolean).sort()[0] || isoEvento_(fases[0].inicio);
  if (limite && inicio > limite) inicio = limite;
  return {
    id: e.id, aberto: e.situacao !== 'Encerrado', inicio: inicio, inicio_do_corpo: inicios[0] === inicio,
    comecou_em: digitado,  fim: fim, observacao: e.observacao || '',
    fases: fases.map(function (f, i) {
      return { id: f.id, nome: f.nome, antigos: String(f.nomes_antigos || '').split(' | ').filter(Boolean), certeza: f.certeza,
        inicio: i ? isoEvento_(f.inicio) : inicio, fim: fases[i + 1] ? isoEvento_(fases[i + 1].inicio) : fim };
    }),
    itens: itens,
  };
}

/**
 * O que aconteceu em cada dia dos eventos, contado pelo app: { 'aaaa-MM-dd': { doses, medicoes, temperatura (a maior),
 * entrada_ml, xixi, evacuacoes } }. É só o que caiu no período; não diz que tem a ver com o evento. Conta também as doses
 * de cada remédio ligado, dentro do evento.
 */
function diasDosEventos_(pacienteId, eventos, tz) {
  const hoje = hojeEvento_(tz);
  const periodos = eventos.map(function (e) { return [e.inicio, e.fim || hoje]; });
  const dias = {};
  const dia = function (iso) {
    const d = iso.slice(0, 10);
    if (!d || !periodos.some(function (p) { return d >= p[0] && d <= p[1]; })) return null;
    return dias[d] || (dias[d] = { doses: 0, medicoes: 0, temperatura: 0, entrada_ml: 0, xixi: 0, evacuacoes: 0 });
  };
  const remedios = {};
  eventos.forEach(function (e) {
    e.itens.forEach(function (x) {
      if (x.tipo !== 'prescricao') return;
      x.doses = 0;
      x.ultima_dose = '';
      (remedios[x.id] = remedios[x.id] || []).push([x, e.inicio, e.fim || hoje]);
    });
  });
  tabela_('administracao').linhas.forEach(function (a) {
    if (a.paciente_id !== pacienteId || a.status !== 'Administrado') return;
    const iso = isoEvento_(a.data_hora) || isoEvento_(a.data_hora_prevista);
    const d = dia(iso);
    if (!d) return;
    d.doses++;
    (remedios[a.prescricao_id] || []).forEach(function (r) {
      if (iso.slice(0, 10) < r[1] || iso.slice(0, 10) > r[2]) return;
      r[0].doses++;
      if (iso > r[0].ultima_dose) r[0].ultima_dose = iso;
    });
  });
  const noDia = function (aba, contar) {
    tabela_(aba).linhas.forEach(function (l) {
      const d = l.paciente_id === pacienteId && dia(isoEvento_(l.data_hora));
      if (d) contar(d, l);
    });
  };
  noDia('sinais_vitais', function (d, s) { d.medicoes++; d.temperatura = Math.max(d.temperatura, numero_(s.temperatura) || 0); });
  noDia('hidrico', function (d, h) {
    if (h.sentido === 'Entrada') d.entrada_ml += numero_(h.volume_ml) || 0;
    else if (/urina|xixi|papagaio|sonda|fralda|diurese|comadre/i.test(h.tipo)) d.xixi++;   // os mesmos tipos do Relatório
  });
  noDia('evacuacao', function (d, e) { if (numero_(e.bristol) || numero_(e.quantidade)) d.evacuacoes++; });
  return dias;
}

/** O que dá para ligar (só o admin escolhe), do mais novo para o mais antigo. */
function paraLigarEventos_(b, pacienteId, tz) {
  const desde = function (n) { return Utilities.formatDate(new Date(Date.now() - n * 864e5), tz, 'yyyy-MM-dd'); };
  const antigo = desde(LIGAR_PASSADOS_DIAS);
  const lista = [];
  const juntar = function (tipo, linhas) {
    linhas.forEach(function (l) {
      const x = itemEvento_(b, tipo, l.id);
      if (!x || !x.data || (x.data < antigo && !x.aberto && !x.ativo)) return;
      lista.push({ tipo: tipo, id: x.id, data: x.data, texto: x.texto, sub: x.sub, aberto: x.aberto, ativo: x.ativo, icone: x.icone,
        so_pressao: tipo === 'sinais' && /^Pressão [^·]*$/.test(x.texto) });
    });
  };
  const dele = function (l) { return l.paciente_id === pacienteId; };
  juntar('corpo', tabela_('corpo_evento').linhas.filter(dele));
  juntar('prescricao', tabela_('prescricao').linhas.filter(dele));
  juntar('atendimento', atendimentosParaLigar_(tz).filter(function (a) { return a.situacao === 'Prevista'; }));
  juntar('orientacao', tabela_('orientacao_medica').linhas.filter(function (l) { return ativo_(l.ativo); }));
  juntar('documento', tabela_('documento').linhas.filter(function (l) { return ativo_(l.ativo); }));
  const sinaisDesde = desde(LIGAR_SINAIS_DIAS);
  juntar('sinais', tabela_('sinais_vitais').linhas.filter(function (l) {
    return dele(l) && isoEvento_(l.data_hora) >= sinaisDesde && sinaisAlterados_(l);
  }));
  return lista.sort(function (x, y) { return x.data < y.data ? 1 : x.data > y.data ? -1 : 0; });
}

/** Tudo da tela Eventos. Qualquer perfil vê. dados: { paciente_id? } */
function eventos_(u, dados) {
  garantirAbasEventos_();
  const tz = fuso_();
  const admin = u.perfil === 'admin';
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0] || pacientes[0];
  const r = { ok: true, pode_editar: admin, hoje: hojeEvento_(tz), paciente_id: paciente ? paciente.id : '', certezas: EVENTO_CERTEZAS,
    eventos: [], dias: {}, para_ligar: [] };
  if (!paciente) return r;
  const b = basesEventos_(tz);
  const fases = fasesPorEvento_();
  const ligacoes = ligacoesPorDestino_();
  r.eventos = tabela_('evento_saude').linhas.filter(function (e) { return e.paciente_id === paciente.id && fases[e.id]; })
    .map(function (e) { return montarEvento_(e, fases[e.id], ligacoes, b, admin); })
    .sort(function (x, y) { return x.inicio < y.inicio ? 1 : x.inicio > y.inicio ? -1 : 0; });
  r.dias = diasDosEventos_(paciente.id, r.eventos, tz);
  if (admin) r.para_ligar = paraLigarEventos_(b, paciente.id, tz);
  return r;
}

/**
 * Para a tela Corpo (Corpo.gs): de que evento cada registro faz parte e que remédio trata dele.
 * Devolve { eventos: { corpoId: [{ id, nome }] }, remedios: { corpoId: [{ id, texto, sub, ativo }] }, prescricoes (só admin) }.
 */
function ligacoesDoCorpo_(u, pacienteId) {
  // só o que precisa: a tela Corpo é muito usada, e cada aba lida custa ~0,5 s (estas duas vêm do cache)
  const b = { prescricao: indexar_(tabela_('prescricao').linhas), medicamento: indexar_(tabela_('medicamento').linhas) };
  const usado = !!planilha_().getSheetByName('ligacao');   // false = ninguém ligou nada ainda
  const fases = usado ? fasesPorEvento_() : {};
  const r = { eventos: {}, remedios: {}, prescricoes: [] };
  const remedio = function (id) {
    const x = itemEvento_(b, 'prescricao', id);
    return x && { id: id, texto: x.texto, sub: x.sub, ativo: x.ativo, desde: x.data };
  };
  (usado ? tabela_('ligacao').linhas : []).forEach(function (l) {
    if (l.para_tipo === 'evento' && l.de_tipo === 'corpo' && fases[l.para_id]) {
      (r.eventos[l.de_id] = r.eventos[l.de_id] || []).push({ id: l.para_id, nome: fases[l.para_id].slice(-1)[0].nome });
    } else if (l.para_tipo === 'corpo' && remedio(l.de_id)) {
      (r.remedios[l.para_id] = r.remedios[l.para_id] || []).push(remedio(l.de_id));
    }
  });
  if (u.perfil === 'admin') {
    r.prescricoes = tabela_('prescricao').linhas.filter(function (p) { return p.paciente_id === pacienteId && ativo_(p.ativo); })
      .map(function (p) { return remedio(p.id); }).sort(function (x, y) { return x.desde < y.desde ? 1 : x.desde > y.desde ? -1 : 0; });
  }
  return r;
}

// ---------------------------------------------------------------- gravação (só o admin)

function soAdminEventos_(u) {
  return u.perfil !== 'admin' ? { ok: false, erro: 'Só a família (admin) abre e muda eventos. A enfermagem segue registrando no Corpo e nos sinais.' } : null;
}

function idEvento_(prefixo) {
  return prefixo + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
}

/** Confere permissão e acha o evento. Devolve { erro: resposta } ou { e, fases, atual (a última fase) }. */
function acharEvento_(u, id) {
  if (soAdminEventos_(u)) return { erro: soAdminEventos_(u) };
  garantirAbasEventos_();
  const e = tabela_('evento_saude').linhas.filter(function (l) { return l.id === id; })[0];
  const fases = e && fasesPorEvento_()[id];
  if (!fases) return { erro: { ok: false, erro: 'Não achei esse evento. Atualize a tela.' } };
  return { e: e, fases: fases, atual: fases[fases.length - 1] };
}

function marcaEvento_(u, tz) {
  return { editado_por: u.usuario, editado_em: "'" + Utilities.formatDate(new Date(), tz, 'dd/MM/yyyy HH:mm') };
}
function gravarEvento_(u, aba, linha, campos, tz) {
  gravarCampos_(tabela_(aba), linha._linha, Object.assign(campos, marcaEvento_(u, tz)));
  esquecerAba_(aba);   // relê da planilha: a cópia em memória tem as datas com o apóstrofo da gravação
}
function inserirEvento_(aba, linhas) {
  if (!linhas.length) return;
  inserirLinhas_(tabela_(aba), linhas);
  esquecerAba_(aba);
}

/** Tira linhas de uma aba, de baixo para cima, conferindo antes se ainda são as mesmas. Devolve false se mudou. */
function tirarLinhasEvento_(aba, linhas) {
  if (!linhas.length) return true;
  const t = tabela_(aba);
  const col = t.cab.indexOf('id') + 1;
  if (linhas.some(function (l) { return String(t.aba.getRange(l._linha, col).getValue()).trim() !== l.id; })) return false;
  linhas.slice().sort(function (a, b) { return b._linha - a._linha; }).forEach(function (l) { t.aba.deleteRow(l._linha); });
  esquecerAba_(aba);
  return true;
}
const PLANILHA_MUDOU_ = { ok: false, erro: 'A planilha mudou durante o pedido. Atualize e tente de novo.' };

/** Nome e o que se sabe. Devolve { nome, certeza } ou { erro }. */
function lerNomeEvento_(dados) {
  const nome = String(dados.nome || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  if (!nome) return { erro: 'Escreva o nome.' };
  if (nome.length > 80) return { erro: 'Nome comprido demais (até 80 letras).' };
  if (EVENTO_CERTEZAS.indexOf(dados.certeza) < 0) return { erro: 'Marque o que se sabe.' };
  return { nome: nome, certeza: dados.certeza };
}

/** Confere a lista [{ tipo, id }] escolhida para ligar. Devolve { itens } (sem repetir) ou { erro }. */
function lerItensEvento_(lista) {
  const vistos = {};
  const itens = [];
  for (const x of Array.isArray(lista) ? lista.slice(0, 300) : []) {
    const def = x && Object.prototype.hasOwnProperty.call(LIGAVEIS_, x.tipo) && LIGAVEIS_[x.tipo];
    if (!def || !indexar_(tabela_(def[0]).linhas)[x.id]) return { erro: 'Um dos itens escolhidos não existe mais. Atualize a tela.' };
    if (vistos[x.tipo + x.id]) continue;
    vistos[x.tipo + x.id] = true;
    itens.push({ tipo: x.tipo, id: String(x.id) });
  }
  return { itens: itens };
}

/** Liga ao evento o que ainda não está ligado. Devolve o texto para o log ("ligou corpo: Tosse; …"). */
function ligarItensEvento_(u, eventoId, itens, tz) {
  const ja = {};
  tabela_('ligacao').linhas.forEach(function (l) { if (l.para_tipo === 'evento' && l.para_id === eventoId) ja[l.de_tipo + l.de_id] = true; });
  const novos = itens.filter(function (x) { return !ja[x.tipo + x.id]; });
  if (!novos.length) return '';
  const b = basesEventos_(tz);
  const agora = "'" + Utilities.formatDate(new Date(), tz, 'dd/MM/yyyy HH:mm');
  inserirEvento_('ligacao', novos.map(function (x) {
    return { id: idEvento_('LIG'), de_tipo: x.tipo, de_id: x.id, para_tipo: 'evento', para_id: eventoId, registrado_por: u.usuario, registrado_em: agora };
  }));
  return 'ligou ' + novos.map(function (x) { return LIGAVEIS_[x.tipo][1] + ': ' + (itemEvento_(b, x.tipo, x.id) || {}).texto + ' (' + x.id + ')'; }).join('; ');
}

function respostaEvento_(u, e, mensagem) {
  return Object.assign(eventos_(u, { paciente_id: e.paciente_id }), { id: e.id, mensagem: mensagem });
}

/** dados: { paciente_id?, nome, certeza, itens: [{ tipo, id }], comecou_em? (só vale sem registro do corpo), observacao? } */
function eventoAbrir_(u, dados) {
  if (soAdminEventos_(u)) return soAdminEventos_(u);
  garantirAbasEventos_();
  const tz = fuso_();
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  let paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0];
  if (!paciente && !dados.paciente_id && pacientes.length === 1) paciente = pacientes[0];
  if (!paciente) return { ok: false, erro: 'Escolha o paciente.' };
  const n = lerNomeEvento_(dados);
  if (n.erro) return { ok: false, erro: n.erro };
  const lidos = lerItensEvento_(dados.itens);
  if (lidos.erro) return { ok: false, erro: lidos.erro };
  const corpo = indexar_(tabela_('corpo_evento').linhas);
  let inicio = lidos.itens.filter(function (x) { return x.tipo === 'corpo'; }).map(function (x) { return inicioCorpo_(corpo[x.id]).slice(0, 10); })
    .filter(Boolean).sort()[0];
  const digitado = !inicio;
  if (digitado) {
    const d = lerDiaEvento_(dados.comecou_em, 'Começou em', tz);
    if (d.erro) return { ok: false, erro: d.erro };
    inicio = d.iso;
  }
  const agora = "'" + Utilities.formatDate(new Date(), tz, 'dd/MM/yyyy HH:mm');
  const quem = { registrado_por: u.usuario, registrado_em: agora, editado_por: '', editado_em: '' };
  const e = Object.assign({ id: idEvento_('EVT'), paciente_id: paciente.id, comecou_em: digitado ? "'" + brEvento_(inicio) : '', situacao: 'Aberto', fim: '',
    observacao: textoLivre_(String(dados.observacao || '').trim().slice(0, 500)) }, quem);
  inserirEvento_('evento_saude', [e]);
  inserirEvento_('evento_fase', [Object.assign({ id: idEvento_('EVF'), evento_id: e.id, nome: textoLivre_(n.nome), nomes_antigos: '',
    certeza: n.certeza, inicio: "'" + brEvento_(inicio) }, quem)]);
  const ligou = ligarItensEvento_(u, e.id, lidos.itens, tz);
  logRegistro_(u, null, 'evento', e.id, 'abriu', [n.nome + ' (' + n.certeza + ')', 'começo: ' + brEvento_(inicio), ligou].filter(Boolean).join('; '));
  return respostaEvento_(u, e, 'Evento aberto ✓');
}

/** dados: { evento_id, itens: [{ tipo, id }] } */
function eventoLigar_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  const lidos = lerItensEvento_(dados.itens);
  if (lidos.erro || !lidos.itens.length) return { ok: false, erro: lidos.erro || 'Marque o que faz parte.' };
  const ligou = ligarItensEvento_(u, a.e.id, lidos.itens, fuso_());
  if (ligou) logRegistro_(u, null, 'evento', a.e.id, 'ligou', a.atual.nome + '; ' + ligou);
  return respostaEvento_(u, a.e, 'Ligado ✓');
}

/** dados: { evento_id, ligacao_id }. O registro continua onde está; só deixa de fazer parte do evento. */
function eventoDesligar_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  const l = tabela_('ligacao').linhas.filter(function (x) { return x.id === dados.ligacao_id && x.para_tipo === 'evento' && x.para_id === a.e.id; })[0];
  if (!l) return { ok: false, erro: 'Isso já não está ligado. Atualize a tela.' };
  const x = itemEvento_(basesEventos_(fuso_()), l.de_tipo, l.de_id);
  if (!tirarLinhasEvento_('ligacao', [l])) return PLANILHA_MUDOU_;
  logRegistro_(u, null, 'evento', a.e.id, 'desligou', a.atual.nome + '; ' + l.de_tipo + ': ' + (x ? x.texto : '') + ' (' + l.de_id + ')');
  return respostaEvento_(u, a.e, 'Desligado ✓');
}

/**
 * Muda o nome e o que se sabe da fase atual, e pode ligar mais coisas (a consulta e a receita do dia). O nome antigo fica
 * guardado, menos em so_escrita (era só erro de digitação).
 * dados: { evento_id, nome, certeza, so_escrita?, observacao?, comecou_em?, itens? }
 */
function eventoEditar_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  const tz = fuso_();
  const n = lerNomeEvento_(dados);
  if (n.erro) return { ok: false, erro: n.erro };
  const lidos = lerItensEvento_(dados.itens);
  if (lidos.erro) return { ok: false, erro: lidos.erro };
  const log = [];
  const doEvento = {};
  if (dados.comecou_em) {
    const d = lerDiaEvento_(dados.comecou_em, 'Começou em', tz);
    if (d.erro) return { ok: false, erro: d.erro };
    const limite = [a.fases[1] && isoEvento_(a.fases[1].inicio), isoEvento_(a.e.fim)].filter(Boolean).sort()[0];
    if (limite && d.iso > limite) return { ok: false, erro: 'O começo não pode ser depois de ' + brEvento_(limite) + '.' };
    if (d.iso !== isoEvento_(a.e.comecou_em)) {
      log.push('começo: ' + (a.e.comecou_em || '(do corpo)') + ' → ' + brEvento_(d.iso));
      doEvento.comecou_em = "'" + brEvento_(d.iso);
    }
  }
  if (dados.observacao !== undefined) {
    const obs = String(dados.observacao || '').trim().slice(0, 500);
    if (obs !== (a.e.observacao || '')) { log.push('obs: ' + (a.e.observacao || '(vazio)') + ' → ' + (obs || '(vazio)')); doEvento.observacao = textoLivre_(obs); }
  }
  const f = a.atual;
  const daFase = {};
  if (n.nome !== f.nome) {
    log.push('nome: ' + f.nome + ' → ' + n.nome + (dados.so_escrita ? ' (só a escrita)' : ''));
    daFase.nome = textoLivre_(n.nome);
    const antigos = String(f.nomes_antigos || '').split(' | ').filter(function (x) { return x && x !== n.nome && x !== f.nome; });
    if (!dados.so_escrita) antigos.push(f.nome);
    daFase.nomes_antigos = textoLivre_(antigos.join(' | '));
  }
  if (n.certeza !== f.certeza) { log.push('o que se sabe: ' + f.certeza + ' → ' + n.certeza); daFase.certeza = n.certeza; }
  if (Object.keys(daFase).length) gravarEvento_(u, 'evento_fase', f, daFase, tz);
  if (Object.keys(doEvento).length) gravarEvento_(u, 'evento_saude', a.e, doEvento, tz);
  const ligou = ligarItensEvento_(u, a.e.id, lidos.itens, tz);
  if (ligou) log.push(ligou);
  if (!log.length) return { ok: false, erro: 'Nada foi alterado.' };
  logRegistro_(u, null, 'evento', a.e.id, 'mudou', [n.nome].concat(log).join('; '));
  return respostaEvento_(u, a.e, 'Salvo ✓');
}

/** Piorou e virou outra coisa: a fase atual acaba e a nova começa no mesmo dia. dados: { evento_id, nome, certeza, inicio } */
function eventoPiora_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  if (a.e.situacao === 'Encerrado') return { ok: false, erro: 'O evento está encerrado. Se foi engano, reabra antes.' };
  const tz = fuso_();
  const n = lerNomeEvento_(dados);
  if (n.erro) return { ok: false, erro: n.erro };
  if (n.nome === a.atual.nome) return { ok: false, erro: 'A nova fase precisa de outro nome.' };
  const d = lerDiaEvento_(dados.inicio, 'A partir de', tz);
  if (d.erro) return { ok: false, erro: d.erro };
  const comecou = inicioDaFaseAtual_(u, a, tz);
  if (d.iso < comecou) return { ok: false, erro: '“' + a.atual.nome + '” começou em ' + brEvento_(comecou) + ': a nova fase não pode vir antes.' };
  const m = marcaEvento_(u, tz);
  inserirEvento_('evento_fase', [{ id: idEvento_('EVF'), evento_id: a.e.id, nome: textoLivre_(n.nome), nomes_antigos: '', certeza: n.certeza,
    inicio: "'" + brEvento_(d.iso), registrado_por: m.editado_por, registrado_em: m.editado_em, editado_por: '', editado_em: '' }]);
  logRegistro_(u, null, 'evento', a.e.id, 'piorou', a.atual.nome + ' → ' + n.nome + ' (' + n.certeza + '); a partir de ' + brEvento_(d.iso));
  return respostaEvento_(u, a.e, 'Nova fase: ' + n.nome + ' ✓');
}

function inicioDaFaseAtual_(u, a, tz) {
  const ev = montarEvento_(a.e, a.fases, ligacoesPorDestino_(), basesEventos_(tz), true);
  return ev.fases[ev.fases.length - 1].inicio;
}

/** A última fase foi engano: some, e a anterior volta a ser a atual. dados: { evento_id, fase_id } */
function eventoDesfazerFase_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  if (a.e.situacao === 'Encerrado') return { ok: false, erro: 'O evento está encerrado. Reabra antes.' };
  if (a.fases.length < 2 || a.atual.id !== dados.fase_id) return { ok: false, erro: 'Só dá para desfazer a última fase. Atualize a tela.' };
  if (!tirarLinhasEvento_('evento_fase', [a.atual])) return PLANILHA_MUDOU_;
  logRegistro_(u, null, 'evento', a.e.id, 'desfez a fase', a.atual.nome + ' (' + a.atual.certeza + '); começou em ' + a.atual.inicio
    + (a.atual.nomes_antigos ? '; antes: ' + a.atual.nomes_antigos : ''));
  return respostaEvento_(u, a.e, 'Fase desfeita ✓');
}

/**
 * Encerrar. O que está aberto no corpo só acaba junto se a pessoa marcar (a gripe passa e a tosse pode ficar).
 * dados: { evento_id, fim, corpo: [ids que também acabaram], responsavel_id (só com corpo) }
 */
function eventoEncerrar_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  if (a.e.situacao === 'Encerrado') return { ok: false, erro: 'Esse evento já estava encerrado.' };
  const tz = fuso_();
  const d = lerDiaEvento_(dados.fim, 'Acabou em', tz);
  if (d.erro) return { ok: false, erro: d.erro };
  const comecou = inicioDaFaseAtual_(u, a, tz);
  if (d.iso < comecou) return { ok: false, erro: '“' + a.atual.nome + '” começou em ' + brEvento_(comecou) + ': o fim não pode vir antes.' };

  // confere tudo do corpo antes de gravar qualquer coisa
  const corpo = indexar_(tabela_('corpo_evento').linhas);
  const ligados = tabela_('ligacao').linhas.filter(function (l) { return l.para_tipo === 'evento' && l.para_id === a.e.id && l.de_tipo === 'corpo'; })
    .map(function (l) { return l.de_id; });
  const acabaram = (Array.isArray(dados.corpo) ? dados.corpo : []).filter(function (id, i, t) { return t.indexOf(id) === i; });
  // hoje: agora; outro dia: o fim daquele dia
  const quando = d.iso === hojeEvento_(tz) ? Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'HH:mm") : d.iso + 'T23:59';
  for (const id of acabaram) {
    const c = corpo[id];
    if (!c || ligados.indexOf(id) < 0 || c.situacao === 'Encerrado') return { ok: false, erro: 'O que está aberto no corpo mudou. Atualize a tela.' };
    const ultima = tabela_('corpo_evolucao').linhas.filter(function (o) { return o.evento_id === id; })
      .reduce(function (m, o) { const x = isoEvento_(o.data_hora); return x > m ? x : m; }, isoEvento_(c.data_hora));
    if (ultima > quando) {
      return { ok: false, erro: c.problema + ' tem uma anotação de ' + brEvento_(ultima) + ', depois desse fim. Desmarque ou mude a data.' };
    }
  }
  if (acabaram.length) {
    const quem = indexar_(tabela_('equipe').linhas)[dados.responsavel_id];
    if (!quem || !ativo_(quem.ativo)) return { ok: false, erro: 'Escolha quem foi o responsável.' };
  }
  for (const id of acabaram) {
    const r = corpoEvoluir_(u, { evento_id: id, estado: 'Acabou', data_hora: quando, responsavel_id: dados.responsavel_id,
      observacao: 'Acabou junto com o evento: ' + a.atual.nome });
    if (!r.ok) return r;
  }
  gravarEvento_(u, 'evento_saude', a.e, { situacao: 'Encerrado', fim: "'" + brEvento_(d.iso) }, tz);
  logRegistro_(u, null, 'evento', a.e.id, 'encerrou', a.atual.nome + '; fim: ' + brEvento_(d.iso)
    + (acabaram.length ? '; acabaram junto: ' + acabaram.map(function (id) { return corpo[id].problema; }).join(', ') : ''));
  return respostaEvento_(u, a.e, 'Evento encerrado ✓');
}

/** Encerrou por engano. O que acabou junto no corpo continua encerrado (reabre-se lá). dados: { evento_id } */
function eventoReabrir_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  if (a.e.situacao !== 'Encerrado') return { ok: false, erro: 'Esse evento já está aberto.' };
  logRegistro_(u, null, 'evento', a.e.id, 'reabriu', a.atual.nome + '; tinha encerrado em ' + a.e.fim);
  gravarEvento_(u, 'evento_saude', a.e, { situacao: 'Aberto', fim: '' }, fuso_());
  return respostaEvento_(u, a.e, 'Reaberto ✓');
}

/** Apaga o evento, as fases e as ligações. Os registros ligados ficam. Antes, o log guarda cada linha. dados: { evento_id } */
function eventoApagar_(u, dados) {
  const a = acharEvento_(u, dados.evento_id);
  if (a.erro) return a.erro;
  const alvos = [
    ['ligacao', tabela_('ligacao').linhas.filter(function (l) { return l.para_tipo === 'evento' && l.para_id === a.e.id; })],
    ['evento_fase', a.fases], ['evento_saude', [a.e]]];
  alvos.forEach(function (x) {
    x[1].forEach(function (l) {
      logRegistro_(u, null, 'evento', l.id, 'apagou', tabela_(x[0]).cab.filter(function (c) { return c && c !== 'id' && l[c]; })
        .map(function (c) { return c + ': ' + l[c]; }).join('; '));
    });
  });
  for (const x of alvos) if (!tirarLinhasEvento_(x[0], x[1])) return PLANILHA_MUDOU_;
  return respostaEvento_(u, a.e, 'Evento apagado ✓');
}

/**
 * O que está tratando um registro do corpo: a lista inteira de prescrições (as que saíram são desligadas; as que já
 * pararam continuam, para a história). dados: { evento_id (do corpo), prescricoes: [ids] }. Responde com a tela Corpo.
 */
function corpoRemedio_(u, dados) {
  if (u.perfil !== 'admin') return { ok: false, erro: 'Só a família (admin) liga um remédio.' };
  garantirAbasEventos_();
  const c = tabela_('corpo_evento').linhas.filter(function (l) { return l.id === dados.evento_id; })[0];
  if (!c) return { ok: false, erro: 'Não achei esse registro. Atualize a tela.' };
  const prescricoes = indexar_(tabela_('prescricao').linhas);
  const quer = (Array.isArray(dados.prescricoes) ? dados.prescricoes : []).filter(function (id, i, t) { return t.indexOf(id) === i; });
  if (quer.some(function (id) { return !prescricoes[id] || prescricoes[id].paciente_id !== c.paciente_id; })) {
    return { ok: false, erro: 'Escolha o remédio na lista.' };
  }
  const tem = tabela_('ligacao').linhas.filter(function (l) { return l.para_tipo === 'corpo' && l.para_id === c.id && prescricoes[l.de_id]; });
  const saem = tem.filter(function (l) { return ativo_(prescricoes[l.de_id].ativo) && quer.indexOf(l.de_id) < 0; });
  const entram = quer.filter(function (id) { return !tem.some(function (l) { return l.de_id === id; }); });
  if (!saem.length && !entram.length) return { ok: false, erro: 'Nada foi alterado.' };
  if (!tirarLinhasEvento_('ligacao', saem)) return PLANILHA_MUDOU_;
  const agora = "'" + Utilities.formatDate(new Date(), fuso_(), 'dd/MM/yyyy HH:mm');
  inserirEvento_('ligacao', entram.map(function (id) {
    return { id: idEvento_('LIG'), de_tipo: 'prescricao', de_id: id, para_tipo: 'corpo', para_id: c.id, registrado_por: u.usuario, registrado_em: agora };
  }));
  const nome = function (id) { return remedioDoLog_(prescricoes[id].medicamento_id) + ' (' + id + ')'; };
  corpoLog_(u, null, c, 'remédio', c.data_hora, {}, entram.map(function (id) { return 'ligou ' + nome(id); })
    .concat(saem.map(function (l) { return 'desligou ' + nome(l.de_id); })).join('; '));
  return Object.assign(corpo_(u, { paciente_id: c.paciente_id }), { id: c.id, mensagem: entram.length ? 'Remédio ligado ✓' : 'Remédio desligado ✓' });
}

// ---------------------------------------------------------------- chamadas pelos outros arquivos

/** Mudar a dose cria uma prescrição nova (cadastroSalvar_): o que está em andamento passa a valer para as duas. */
function ligacoesDaPrescricaoNova_(u, antigaId, novaId) {
  if (!planilha_().getSheetByName('ligacao')) return;   // ninguém usou ainda
  garantirAbasEventos_();
  const eventos = indexar_(tabela_('evento_saude').linhas);
  const corpo = indexar_(tabela_('corpo_evento').linhas);
  const agora = "'" + Utilities.formatDate(new Date(), fuso_(), 'dd/MM/yyyy HH:mm');
  inserirEvento_('ligacao', tabela_('ligacao').linhas.filter(function (l) {
    const destino = (l.para_tipo === 'evento' ? eventos : corpo)[l.para_id];
    return l.de_tipo === 'prescricao' && l.de_id === antigaId && destino && destino.situacao !== 'Encerrado';
  }).map(function (l) {
    return { id: idEvento_('LIG'), de_tipo: 'prescricao', de_id: novaId, para_tipo: l.para_tipo, para_id: l.para_id,
      registrado_por: u.usuario, registrado_em: agora };
  }));
}

/** Um registro foi apagado: as ligações dele vão junto (nos dois sentidos). */
function tirarLigacoesDe_(tipo, id) {
  if (!planilha_().getSheetByName('ligacao')) return;
  tirarLinhasEvento_('ligacao', tabela_('ligacao').linhas.filter(function (l) {
    return (l.de_tipo === tipo && l.de_id === id) || (l.para_tipo === tipo && l.para_id === id);
  }));
}
