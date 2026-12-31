'use strict';
// Eventos de saúde (0.27.0). Carregado depois do corpo.js. Servidor: apps_script/Eventos.gs.
//
// Um evento junta o que é da mesma história (gripe, herpes zoster): registros do corpo, medições, remédios, consultas,
// também o que foi anotado antes de alguém saber o que era. Tem começo e fim, e pode piorar e virar outra coisa (fases).
//   Em destaque: o que uma pessoa ligou. Embaixo de cada dia: o que o app contou naquele dia, sem dizer que é por causa disso.
// Todo mundo vê; só o admin (a família) abre, liga, muda e encerra. Salvar vai direto ao servidor, como nos Cadastros.
// Daqui também saem os dois botões do cartão do Corpo: "Ligar um remédio" e "Juntar num evento".

const CH_EVENTOS = 'saudepai.eventos';
let eventos = lerJson(CH_EVENTOS, null);   // { r, quando }; r.para_ligar só existe depois de falar com o servidor
let pedidoEventos = 0;
let pacienteEventos = '';
let eventoNaTela = '';        // id do evento aberto ('' = lista)
let eventosAoChegar = null;   // veio do Corpo: o que fazer quando a lista chegar do servidor
let situacaoEventos = 'Abertos';
let eventoInteiro = false;    // linha do tempo comprida: mostrar desde o começo

const DIAS_PARA_LIGAR = 30;   // a lista para ligar começa com o último mês; "Ver mais antigos" mostra o resto
const DIAS_NA_LINHA = 12;     // evento comprido: a linha do tempo começa pelos últimos dias com alguma coisa
const TIPOS_EVENTO = {        // nas etiquetas do filtro; a ordem é a da tela
  corpo: ['🧍', 'Corpo'], prescricao: ['💊', 'Remédios'], atendimento: ['📅', 'Consultas'], sinais: ['🌡️', 'Medições'],
  orientacao: ['🩺', 'Orientações'], documento: ['📁', 'Documentos'],
};
const SABE_EVENTO = ['Sem diagnóstico', 'Suspeita', 'Médico confirmou'];

Object.assign(DESENHAR, { 'tela-eventos': () => { eventoNaTela = ''; desenharEventos(); carregarEventos(); } });
Object.assign(ENDERECO, { 'tela-eventos': 'eventos' });

async function carregarEventos() {
  const meu = ++pedidoEventos;
  try {
    const r = await chamar('eventos', { paciente_id: pacienteEventos });
    if (meu !== pedidoEventos) return;
    if (r.ok) receberEventos(r);
    else {
      eventosAoChegar = null;
      if (!r.sair) avisar(r.erro, 6);
    }
  } catch (err) {
    if (meu !== pedidoEventos) return;
    eventosAoChegar = null;
    avisar(eventos ? 'Sem conexão: mostrando o que estava guardado.' : 'Sem conexão. Tente de novo.', 5);
  }
  if (meu !== pedidoEventos || telaAtual !== 'tela-eventos') return;
  const fazer = eventosAoChegar;
  eventosAoChegar = null;
  if (fazer) return fazer();
  if (!$('tela-eventos').querySelector('form')) redesenharEventos();
}

function receberEventos(r) {
  eventos = { r, quando: Date.now() };
  gravarJson(CH_EVENTOS, { r: { ...r, para_ligar: null }, quando: eventos.quando });
}

const acharEvento = (id) => eventos && eventos.r.eventos.find((e) => e.id === id);
const faseAtual = (e) => e.fases[e.fases.length - 1];
const nomeEvento = (e) => e.fases.map((f) => f.nome).join(' → ');
/** "2026-12-30" → "30/12"; com o ano só quando está longe de hoje (senão, em janeiro, tudo de dezembro ganharia o ano). */
const longeDeHoje = (iso) => Math.abs(diasEntre(iso, hojeEvento())) > 300;
const diaEvento = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}${longeDeHoje(iso) ? '/' + iso.slice(0, 4) : ''}` : '');
/** O dia na margem da linha do tempo: o ano vai embaixo, para caber. */
const diaNaMargem = (iso) => el('strong', {}, `${iso.slice(8, 10)}/${iso.slice(5, 7)}`, longeDeHoje(iso) ? el('span', { class: 'nota' }, iso.slice(0, 4)) : null);
const diasEntre = (de, ate) => (Date.parse(ate.slice(0, 10)) - Date.parse(de.slice(0, 10))) / 864e5;
const hojeEvento = () => agoraLocal().slice(0, 10);
const duracaoEvento = (e) => textoDias(diasEntre(e.inicio, e.fim || hojeEvento()) + 1);
const iconeItem = (x) => x.icone || TIPOS_EVENTO[x.tipo][0];

/** Quando esse mesmo nome já apareceu, num evento anterior ('' = nunca). */
function jaTeveEvento(e) {
  const nome = semAcento(faseAtual(e).nome);
  const antes = eventos.r.eventos.find((x) => x.id !== e.id && x.inicio < e.inicio && x.fases.some((f) => semAcento(f.nome) === nome));
  return antes ? antes.inicio : '';
}

// ---------------------------------------------------------------- lista

function redesenharEventos() {
  if (eventoNaTela && acharEvento(eventoNaTela)) desenharPaginaEvento();
  else { eventoNaTela = ''; desenharEventos(); }
}

function desenharEventos() {
  if (!estado) return;
  const tela = $('tela-eventos');
  const topo = [el('h2', { class: 'titulo-secao' }, 'Eventos'),
    estado.varios_pacientes ? el('label', { class: 'campo' }, 'Paciente',
      el('select', { onchange: (ev) => { pacienteEventos = ev.target.value; eventos = null; desenharEventos(); carregarEventos(); } },
        estado.pacientes.map((p) => el('option', { value: p.id, selected: !!eventos && eventos.r.paciente_id === p.id }, p.nome)))) : null];
  if (!eventos || eventosAoChegar) return preencher(tela, topo, el('p', { class: 'nota' }, 'Carregando…'));
  const lista = eventos.r.eventos;
  const abertos = lista.filter((e) => e.aberto);
  const mostra = situacaoEventos === 'Abertos' ? abertos : lista.filter((e) => !e.aberto);
  preencher(tela, topo,
    ehAdmin() ? el('button', { class: 'btn-grande', type: 'button', onclick: () => abrirNovoEvento() }, '+ Abrir evento') : null,
    el('p', { class: 'nota' }, `Atualizado às ${horaDe(eventos.quando)}. `,
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarEventos(); } }, 'Atualizar')),
    el('div', { class: 'chips hoje-abas duas' }, [['Abertos', `Abertos (${abertos.length})`], ['Encerrados', `Encerrados (${lista.length - abertos.length})`]]
      .map(([k, t]) => el('button', { class: 'chip' + (situacaoEventos === k ? ' ativo' : ''), type: 'button',
        onclick: () => { situacaoEventos = k; desenharEventos(); } }, t))),
    el('div', { class: 'lista' }, mostra.length ? mostra.map(cartaoEvento) : el('p', { class: 'nota centro-texto' },
      situacaoEventos === 'Abertos' ? 'Nenhum evento aberto. O que está em Corpo pode ficar solto, sem problema.' : 'Nenhum evento encerrado ainda.')),
    lista.length ? null : el('p', { class: 'nota' }, 'Um evento junta o que é da mesma história, como uma gripe: o que apareceu no corpo, '
      + 'as medições, os remédios e as consultas. Dá para abrir sem saber o que é e trocar o nome depois. '
      + 'Pressão, diabetes e outras doenças que não têm fim continuam nos sinais vitais.'));
}

function etiquetaCerteza(f) {
  return el('span', { class: 'evento-etiqueta' + (f.certeza === 'Médico confirmou' ? ' ok' : '') }, (f.certeza === 'Médico confirmou' ? '✓ ' : '') + f.certeza);
}

const periodoEvento = (e) => (e.aberto ? `Desde ${diaEvento(e.inicio)}, ${duracaoEvento(e)}` : `De ${diaEvento(e.inicio)} a ${diaEvento(e.fim)}, durou ${duracaoEvento(e)}`);

function cartaoEvento(e) {
  const antes = jaTeveEvento(e);
  return el('button', { class: 'cartao evento-cartao', type: 'button', onclick: () => abrirPaginaEvento(e.id) },
    el('strong', {}, nomeEvento(e)), el('span', {}, periodoEvento(e)), etiquetaCerteza(faseAtual(e)),
    antes ? el('span', { class: 'nota' }, `🔁 Já teve antes, em ${diaEvento(antes)}`) : null,
    el('span', { class: 'nota' }, e.itens.length === 1 ? '1 coisa faz parte' : `${e.itens.length} coisas fazem parte`));
}

// ---------------------------------------------------------------- página do evento

/** Abre a página como "camada": o voltar do aparelho volta para a lista. */
function abrirPaginaEvento(id) {
  eventoNaTela = id;
  eventoInteiro = false;
  desenharPaginaEvento();
  window.scrollTo(0, 0);
}

function desenharPaginaEvento() {
  const e = acharEvento(eventoNaTela);
  if (!e) return redesenharEventos();
  const voltar = abrirCamada(() => { eventoNaTela = ''; desenharEventos(); window.scrollTo(0, 0); });
  const f = faseAtual(e);
  const antes = jaTeveEvento(e);
  const admin = ehAdmin();
  const botao = (texto, aoTocar, classe = 'btn-grande btn-secundario') => el('button', { class: classe, type: 'button', onclick: aoTocar }, texto);
  preencher($('tela-eventos'), el('div', { class: 'evento-pagina' },
    el('div', { class: 'form-topo' }, botao('← Eventos', voltar, 'btn-link')),
    el('h2', { class: 'sem-margem' }, f.nome),
    el('p', { class: 'sem-margem' }, periodoEvento(e), e.fases.length > 1 ? `. Começou como ${e.fases[0].nome}` : ''),
    el('p', { class: 'sem-margem' }, etiquetaCerteza(f)),
    f.antigos.length ? el('p', { class: 'nota sem-margem' }, `Antes se chamava: ${f.antigos.join(', ')}`) : null,
    antes ? el('p', { class: 'nota sem-margem' }, `🔁 Já teve antes, em ${diaEvento(antes)}`) : null,
    e.observacao ? el('p', { class: 'texto-orientacao' }, e.observacao) : null,
    admin ? el('div', { class: 'evento-acoes' },
      f.certeza !== 'Médico confirmou' ? botao('🩺 O médico disse o que é', () => abrirNomeEvento(e, true), 'btn-grande') : null,
      botao('🔗 Ligar mais alguma coisa', () => abrirLigarEvento(e)),
      e.aberto ? botao('📈 Piorou e virou outra coisa', () => abrirPioraEvento(e)) : null,
      e.aberto ? botao('✓ Encerrar o evento', () => abrirFimEvento(e)) : null) : null,
    e.fases.length > 1 ? [el('h3', {}, 'Fases'), el('div', { class: 'evento-fases' }, e.fases.map((x, i) => {
      const ultima = i === e.fases.length - 1;
      return el('div', { class: ultima && e.aberto ? 'atual' : '' },
        el('span', {}, el('strong', {}, x.nome), x.antigos.length && !ultima ? el('span', { class: 'nota' }, ` (antes: ${x.antigos.join(', ')})`) : null),
        el('span', {}, `${diaEvento(x.inicio)} ${x.fim ? 'a ' + diaEvento(x.fim) : 'até agora'}`));
    })),
    admin && e.aberto ? botao(`Desfazer a fase ${f.nome}`, () => desfazerFaseEvento(e, f), 'btn-link') : null] : null,
    el('h3', {}, 'Linha do tempo'),
    linhaDoTempo(e),
    parteDoEvento(e),
    admin ? el('div', { class: 'cad-acoes' },
      botao('Mudar nome ou dados', () => abrirNomeEvento(e, false), 'btn-link'),
      e.aberto ? null : botao('Reabrir', () => reabrirEvento(e), 'btn-link'),
      botao('Apagar', () => apagarEvento(e), 'btn-link perigo')) : null));
}

/** O que o app contou naquele dia: "5 doses · 3 medições, temperatura até 38,4 °C · bebeu 1.300 ml · 6 xixis". */
function contaDoDia(dia) {
  const d = eventos.r.dias[dia];
  if (!d) return '';
  const n = (q, um, varios) => (q ? `${q.toLocaleString('pt-BR')} ${q === 1 ? um : varios}` : '');
  return [n(d.doses, 'dose', 'doses'),
    n(d.medicoes, 'medição', 'medições') + (d.temperatura ? `, temperatura até ${d.temperatura.toLocaleString('pt-BR')} °C` : ''),
    d.entrada_ml ? `bebeu ${d.entrada_ml.toLocaleString('pt-BR')} ml` : '',
    n(d.xixi, 'xixi', 'xixis'), n(d.evacuacoes, 'evacuação', 'evacuações')].filter(Boolean).join(' · ');
}

/** Tudo o que tem data, do começo para o fim. */
function marcosEvento(e) {
  const marcos = [];
  const por = (data, icone, texto, sub, extra = {}) => marcos.push({ data, icone, texto, sub, ...extra });
  for (const x of e.itens) {
    if (x.tipo === 'prescricao') {
      // remédio que ele já tomava antes: entra no 1º dia do evento
      const antigo = x.data.slice(0, 10) < e.inicio;
      por(antigo ? e.inicio : x.data, '💊', x.texto, [x.sub, antigo ? `já em uso, desde ${diaEvento(x.data)}` : '',
        x.junto_de ? `para ${x.junto_de.toLowerCase()}` : '',
        x.doses ? `${x.doses} ${x.doses === 1 ? 'dose' : 'doses'} no evento, última em ${diaEvento(x.ultima_dose)}` : 'nenhuma dose no evento'].filter(Boolean).join(' · '));
      continue;
    }
    por(x.data, iconeItem(x), x.texto, [x.data.slice(11), x.sub].filter(Boolean).join(' · '), { link: x.link });
    for (const o of x.evolucao || []) {
      por(o.data, iconeItem(x), `${x.texto}: ${o.estado.toLowerCase()}`, [o.data.slice(11), o.observacao && `“${o.observacao}”`].filter(Boolean).join(' · '), { evolucao: true });
    }
  }
  e.fases.slice(1).forEach((f, i) => por(f.inicio, '📈', `Piorou: ${f.nome}`, `${e.fases[i].nome} acabou neste dia`, { fase: true }));
  if (!e.aberto) por(e.fim + 'T99', '✅', 'Evento encerrado', '');
  return marcos.map((m, i) => ({ ...m, i })).sort((a, b) => (a.data < b.data ? -1 : a.data > b.data ? 1 : a.i - b.i));
}

function linhaDoTempo(e) {
  const porDia = new Map();
  for (const m of marcosEvento(e)) {
    const d = m.data.slice(0, 10);
    if (!porDia.has(d)) porDia.set(d, []);
    porDia.get(d).push(m);
  }
  const dias = [...porDia.keys()].sort();
  const escondidos = eventoInteiro ? 0 : Math.max(0, dias.length - DIAS_NA_LINHA);
  const partes = [];
  if (escondidos) {
    partes.push(el('button', { class: 'btn-link', type: 'button', onclick: () => { eventoInteiro = true; desenharPaginaEvento(); } },
      `↑ Ver desde o começo (mais ${escondidos} ${escondidos === 1 ? 'data' : 'datas'})`));
  }
  const conta = (d) => (contaDoDia(d) ? el('p', { class: 'nota' }, 'No dia: ' + contaDoDia(d)) : null);
  dias.slice(escondidos).forEach((d, i, mostrados) => {
    const anterior = mostrados[i - 1];
    const pulou = anterior ? diasEntre(anterior, d) - 1 : 0;
    if (pulou > 0) partes.push(pausaNaLinha(anterior, pulou, conta));
    partes.push(el('div', { class: 'evento-dia' }, diaNaMargem(d),
      el('div', {}, porDia.get(d).map((m) => el('div', { class: 'evento-marco' + (m.fase ? ' fase' : '') },
        el(m.evolucao ? 'span' : 'strong', {}, `${m.icone} `, m.link ? el('a', { class: 'link-doc', href: linkCuid(m.link), target: '_blank', rel: 'noopener noreferrer' }, m.texto) : m.texto),
        m.sub ? el('span', { class: 'nota' }, m.sub) : null)), conta(d))));
  });
  const ultimo = dias[dias.length - 1];
  const resto = ultimo && e.aberto ? diasEntre(ultimo, hojeEvento()) : 0;
  if (resto > 0) partes.push(pausaNaLinha(ultimo, resto, conta));
  return el('div', {}, partes.length ? partes : el('p', { class: 'nota' }, 'Nada ligado ainda.'),
    el('p', { class: 'nota' }, '“No dia” é o que foi registrado naquele dia, contado pelo app. Não quer dizer que foi por causa do evento.'));
}

/** Dias seguidos sem nada ligado: uma linha só, que abre a conta de cada dia. */
function pausaNaLinha(depoisDe, quantos, conta) {
  const caixa = el('details', { class: 'evento-pausa' }, el('summary', {}, quantos === 1 ? '1 dia sem nada ligado' : `${quantos} dias sem nada ligado`));
  caixa.addEventListener('toggle', () => {   // só monta quando abre: num evento de 1 ano são centenas de dias
    if (!caixa.open || caixa.children.length > 1) return;
    for (let i = 1; i <= quantos; i++) {
      const d = new Date(Date.parse(depoisDe.slice(0, 10)) + i * 864e5).toISOString().slice(0, 10);
      caixa.append(el('div', { class: 'evento-dia' }, diaNaMargem(d), el('div', {}, conta(d) || el('p', { class: 'nota' }, 'Sem registros.'))));
    }
  });
  return caixa;
}

/** A lista do que foi ligado, com o Desligar. */
function parteDoEvento(e) {
  if (!e.itens.length) return null;
  return el('details', { class: 'evento-parte' }, el('summary', {}, `O que faz parte (${e.itens.length})`),
    e.itens.map((x) => el('div', { class: 'evento-item' },
      el('span', {}, el('strong', {}, `${iconeItem(x)} ${x.texto}`), el('span', { class: 'nota' },
        [diaEvento(x.data), x.sub, x.junto_de ? `veio junto com ${x.junto_de.toLowerCase()}` : '', x.arquivado ? 'arquivado' : ''].filter(Boolean).join(' · '))),
      ehAdmin() && x.ligacao_id ? el('button', { class: 'btn-link', type: 'button', 'aria-label': `Desligar ${x.texto}`, onclick: () => desligarDoEvento(e, x) }, 'Desligar') : null)));
}

// ---------------------------------------------------------------- escolher o que faz parte

/**
 * Lista de marcar com o que dá para ligar, do mais novo para o mais antigo. O app não sugere nada: a pessoa escolhe.
 * `fora`: chaves (tipo+id) que já estão ligadas; `marcados`: Map chave → item, mudado aqui; aoMudar: avisa quem usa.
 */
function seletorEvento(fora, marcados, aoMudar) {
  const chave = (x) => x.tipo + x.id;
  const todos = eventos.r.para_ligar.filter((x) => !fora.has(chave(x)));
  const ver = { tipo: 'Tudo', busca: '', antigos: false };
  const recente = new Date(Date.now() - DIAS_PARA_LIGAR * 864e5).toLocaleDateString('sv-SE');
  const caixa = el('div', { class: 'evento-lista' });
  const chips = el('div', {});
  const rotuloDe = Object.fromEntries(Object.entries(TIPOS_EVENTO).map(([k, [i, t]]) => [`${i} ${t}`, k]));
  const rotulos = ['Tudo', ...Object.keys(rotuloDe).filter((r) => todos.some((x) => x.tipo === rotuloDe[r]))];

  function desenhar() {
    preencher(chips, chipsCuid(rotulos, ver.tipo, (t) => { ver.tipo = t; desenhar(); }));
    const passam = todos.filter((x) => (ver.tipo === 'Tudo' || x.tipo === rotuloDe[ver.tipo]) && temTextoCuid(ver.busca, x.texto, x.sub, TIPOS_EVENTO[x.tipo][1], diaEvento(x.data)));
    // remédio de uso contínuo e medição só com a pressão alterada ficam nas etiquetas deles, para não encher a lista geral
    const mostra = passam.filter((x) => ver.antigos || ver.busca || marcados.has(chave(x))
      || (x.data >= recente && !(x.so_pressao && ver.tipo === 'Tudo')) || x.aberto || (x.ativo && ver.tipo !== 'Tudo'));
    preencher(caixa, mostra.length ? mostra.map((x) => el('label', { class: 'evento-marca' },
      el('input', { type: 'checkbox', checked: marcados.has(chave(x)), onchange: (ev) => {
        if (ev.target.checked) marcados.set(chave(x), x); else marcados.delete(chave(x));
        aoMudar();
      } }),
      el('span', {}, el('strong', {}, `${iconeItem(x)} ${x.texto}`), el('span', { class: 'nota' }, [diaEvento(x.data), x.sub].filter(Boolean).join(' · ')))))
      : el('p', { class: 'nota' }, ver.busca ? 'Nada com esse nome.' : 'Nada no último mês.'),
    mostra.length < passam.length ? el('button', { class: 'btn-link', type: 'button', onclick: () => { ver.antigos = true; desenhar(); } },
      `Ver mais antigos (${passam.length - mostra.length})`) : null);
  }
  const busca = buscaCuid('', 'Buscar: tosse, consulta…', (b) => { ver.busca = b; desenhar(); });
  busca.querySelector('input').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ev.preventDefault(); });   // Enter na busca não salva
  desenhar();
  return el('div', {}, chips, busca, caixa);
}

const itensMarcados = (marcados) => [...marcados.values()].map((x) => ({ tipo: x.tipo, id: x.id }));

// ---------------------------------------------------------------- formulários

/** Depois que o formulário fecha: espera o passo dele sair do histórico do navegador, senão levaria junto a página do evento. */
function depoisDoForm(fazer) {
  if (history.state && history.state.camada) window.addEventListener('popstate', fazer, { once: true });
  else fazer();
}

/**
 * Formulário de evento, gravado direto no servidor. `meio`: elementos entre os campos e o Salvar.
 * spec: { titulo, nota, campos, conferir(d), acao, dados(d) → o que vai, botao }
 */
function formEvento(spec, inicial, ...meio) {
  if (!eventos || !eventos.r.para_ligar) return avisar('Sem conexão com a planilha. Toque em Atualizar e tente de novo.', 5);
  const uid = novoUid();   // um por formulário: tentar de novo depois de uma queda não grava duas vezes
  const form = formulario({
    titulo: spec.titulo, nota: spec.nota, acao: spec.acao, campos: spec.campos,
    salvar: async (f, erro, voltar) => {
      const d = dadosDoForm(f);
      const problema = spec.conferir ? spec.conferir(d) : '';
      if (problema) return erro(problema);
      const botao = f.querySelector('button[type=submit]');
      botao.disabled = true;
      botao.textContent = 'Salvando…';
      try {
        const r = await chamar(spec.acao, { ...spec.dados(d), uid });
        if (!r.ok) return erro(r.erro);
        if (r.repetido) carregarEventos();
        else { receberEventos(r); eventoNaTela = r.id; }
        avisar(r.mensagem || 'Salvo ✓', 3);
        voltar();
      } catch (err) {
        erro('Sem conexão: não foi salvo. Tente de novo.');
      } finally {
        botao.disabled = false;
        botao.textContent = spec.botao || 'Salvar';
      }
    },
  }, () => depoisDoForm(() => { redesenharEventos(); window.scrollTo(0, 0); }));
  if (inicial) preencherForm(form, inicial);   // já, e não um instante depois como no formulario(): não apaga o que a pessoa digitar
  form.querySelector('.erro').before(...meio);
  form.querySelector('button[type=submit]').textContent = spec.botao || 'Salvar';
  preencher($('tela-eventos'), form);
  window.scrollTo(0, 0);
}

const CAMPO_NOME_EVENTO = { nome: 'nome', rotulo: 'Nome', exemplo: 'Ex.: Gripe, ou o que estiver vendo', autocomplete: 'off' };
const campoSabe = (opcoes) => ({ nome: 'certeza', rotulo: 'O que se sabe', tipo: 'botoes', opcoes });
const conferirNomeEvento = (d) => (!d.nome ? 'Escreva o nome.' : d.nome.length > 80 ? 'Nome comprido demais (até 80 letras).' : !d.certeza ? 'Marque o que se sabe.' : '');
const tituloEvento = (t, ajuda) => el('div', { class: 'secao-form' }, el('h3', {}, t), ajuda ? el('span', { class: 'ajuda' }, ajuda) : null);

/** `corpoId`: veio do cartão do Corpo, já entra marcado. */
function abrirNovoEvento(corpoId) {
  const marcados = new Map();
  const primeiro = corpoId && eventos.r.para_ligar && eventos.r.para_ligar.find((x) => x.tipo === 'corpo' && x.id === corpoId);
  if (primeiro) marcados.set('corpo' + corpoId, primeiro);
  const comeco = el('div', { class: 'evento-comeco' });
  const data = el('input', { type: 'date', max: hojeEvento(), id: 'evento-comecou' });
  const doCorpo = () => [...marcados.values()].filter((x) => x.tipo === 'corpo').map((x) => x.data.slice(0, 10)).sort()[0];
  const atualizar = () => preencher(comeco, doCorpo()
    ? [el('strong', {}, `Começo: ${diaEvento(doCorpo())}`), el('span', { class: 'nota' }, 'É o primeiro registro do corpo que você marcou.')]
    : el('label', { class: 'campo' }, 'Começou em', data, el('span', { class: 'ajuda' }, 'Nenhum registro do corpo marcado: escolha a data.')));
  atualizar();
  formEvento({
    titulo: 'Abrir evento', nota: 'Pode abrir sem saber o que é. O nome muda depois.', acao: 'evento_abrir', botao: 'Abrir evento',
    campos: [CAMPO_NOME_EVENTO, campoSabe(SABE_EVENTO)],
    conferir: (d) => conferirNomeEvento(d) || (!doCorpo() && !data.value ? 'Escolha quando começou, ou marque um registro do corpo.' : ''),
    dados: (d) => ({ paciente_id: eventos.r.paciente_id, nome: d.nome, certeza: d.certeza, itens: itensMarcados(marcados), comecou_em: doCorpo() ? '' : data.value }),
  }, { certeza: 'Sem diagnóstico', ...(primeiro ? { nome: primeiro.texto } : {}) },
  tituloEvento('O que faz parte?', 'Marque o que é da mesma história, também o que veio antes. Nada muda de lugar, e dá para desligar depois.'),
  eventos.r.para_ligar ? seletorEvento(new Set(), marcados, atualizar) : '', comeco);
}

const ligadosAoEvento = (e) => new Set(e.itens.filter((x) => x.ligacao_id).map((x) => x.tipo + x.id));

function abrirLigarEvento(e) {
  const marcados = new Map();
  formEvento({
    titulo: 'Ligar mais alguma coisa', nota: `${faseAtual(e).nome}. Marque o que é da mesma história.`, acao: 'evento_ligar', botao: 'Ligar', campos: [],
    conferir: () => (marcados.size ? '' : 'Marque o que faz parte.'),
    dados: () => ({ evento_id: e.id, itens: itensMarcados(marcados) }),
  }, null, eventos.r.para_ligar ? seletorEvento(ligadosAoEvento(e), marcados, () => {}) : '');
}

/** diagnostico: "O médico disse o que é" (já marca confirmado e oferece juntar a consulta); senão, mudar nome ou dados. */
function abrirNomeEvento(e, diagnostico) {
  const f = faseAtual(e);
  const marcados = new Map();
  const dataNossa = !diagnostico && (!e.inicio_do_corpo || e.comecou_em);
  formEvento({
    titulo: diagnostico ? 'O médico disse o que é' : 'Mudar nome ou dados', acao: 'evento_editar',
    nota: diagnostico ? `O nome de agora, “${f.nome}”, fica guardado.` : 'O nome antigo fica guardado, a não ser que seja só um erro de escrita.',
    campos: [CAMPO_NOME_EVENTO, campoSabe([...SABE_EVENTO, 'Descartado']),
      ...(diagnostico ? [] : [{ nome: 'so_escrita', rotulo: 'Se mudou o nome', tipo: 'marcas', opcoes: [{ nome: 'so_escrita', texto: 'Era só erro de escrita' }] },
        ...(dataNossa ? [{ nome: 'comecou_em', rotulo: 'Começou em', tipo: 'date' }] : []),
        { nome: 'observacao', rotulo: 'Observação', tipo: 'area' }])],
    conferir: conferirNomeEvento,
    dados: (d) => ({ evento_id: e.id, nome: d.nome, certeza: d.certeza, itens: itensMarcados(marcados),
      ...(diagnostico ? {} : { so_escrita: d.so_escrita === 'Sim', observacao: d.observacao, comecou_em: d.comecou_em || '' }) }),
  }, { nome: f.nome, certeza: diagnostico ? 'Médico confirmou' : f.certeza, observacao: e.observacao, comecou_em: e.inicio },
  ...(diagnostico && eventos.r.para_ligar ? [tituloEvento('Juntar a consulta, a receita e os remédios', 'Opcional. O que você marcar passa a fazer parte.'),
    seletorEvento(ligadosAoEvento(e), marcados, () => {})] : []));
}

function abrirPioraEvento(e) {
  const f = faseAtual(e);
  formEvento({
    titulo: 'Piorou e virou o quê?', acao: 'evento_piora', botao: 'Começar a nova fase',
    nota: `“${f.nome}” acaba no dia em que a nova fase começa. A história continua a mesma, com tudo o que já foi juntado. `
      + 'Se só descobriram o que era, volte e use “O médico disse o que é”.',
    campos: [{ ...CAMPO_NOME_EVENTO, rotulo: 'Nome da nova fase', exemplo: 'Ex.: Pneumonia' }, campoSabe(SABE_EVENTO),
      { nome: 'inicio', rotulo: 'A partir de', tipo: 'date', valor: hojeEvento() }],
    conferir: (d) => conferirNomeEvento(d) || (!d.inicio ? 'Escolha a data.' : d.inicio > hojeEvento() ? 'A data não pode ser no futuro.'
      : d.inicio < f.inicio ? `“${f.nome}” começou em ${diaEvento(f.inicio)}: a nova fase não pode vir antes.` : ''),
    dados: (d) => ({ evento_id: e.id, nome: d.nome, certeza: d.certeza, inicio: d.inicio }),
  }, null);
}

function abrirFimEvento(e) {
  const f = faseAtual(e);
  const abertos = e.itens.filter((x) => x.tipo === 'corpo' && x.aberto);
  const acabaram = new Set();
  const quem = el('label', { class: 'campo', hidden: true }, 'Responsável', el('select', { id: 'evento-quem' }, opcoesEquipe()));
  quem.querySelector('select').value = sugerirResponsavel();
  formEvento({
    titulo: 'Encerrar o evento', nota: `${nomeEvento(e)}. Fica guardado em Encerrados.`, acao: 'evento_encerrar', botao: 'Encerrar',
    campos: [{ nome: 'fim', rotulo: 'Acabou em', tipo: 'date', valor: hojeEvento() }],
    conferir: (d) => (!d.fim ? 'Escolha a data.' : d.fim > hojeEvento() ? 'A data não pode ser no futuro.'
      : d.fim < f.inicio ? `“${f.nome}” começou em ${diaEvento(f.inicio)}: o fim não pode vir antes.`
        : acabaram.size && !quem.querySelector('select').value ? 'Escolha o responsável.' : ''),
    dados: (d) => ({ evento_id: e.id, fim: d.fim, corpo: [...acabaram], responsavel_id: acabaram.size ? quem.querySelector('select').value : '' }),
  }, null, ...(abertos.length ? [tituloEvento('Ainda está aberto no corpo', 'Marque só o que acabou também. O resto continua aberto, mesmo com o evento encerrado.'),
    el('div', { class: 'evento-lista' }, abertos.map((x) => el('label', { class: 'evento-marca' },
      el('input', { type: 'checkbox', onchange: (ev) => { acabaram[ev.target.checked ? 'add' : 'delete'](x.id); quem.hidden = !acabaram.size; } }),
      el('span', {}, el('strong', {}, `${iconeItem(x)} ${x.texto}`), el('span', { class: 'nota' }, x.sub))))), quem] : []));
}

// ---------------------------------------------------------------- ações com pergunta

async function mudarEvento(acao, dados, pergunta) {
  if (!(await perguntar(pergunta))) return;
  try {
    const r = await chamar(acao, { ...dados, uid: novoUid() });
    if (!r.ok) return avisar(r.erro, 8);
    if (r.repetido) return carregarEventos();
    receberEventos(r);
    avisar(r.mensagem, 3);
    if (acharEvento(eventoNaTela)) desenharPaginaEvento();
    else if (camadaAberta) history.back();   // apagou: fecha a página, que volta para a lista
  } catch (err) {
    avisar('Sem conexão: nada foi mudado.', 5);
  }
}

const desligarDoEvento = (e, x) => mudarEvento('evento_desligar', { evento_id: e.id, ligacao_id: x.ligacao_id }, {
  titulo: 'Desligar do evento?', texto: `${x.texto} deixa de fazer parte de ${faseAtual(e).nome}. O registro continua onde está.`, sim: 'Desligar' });
const desfazerFaseEvento = (e, f) => mudarEvento('evento_desfazer_fase', { evento_id: e.id, fase_id: f.id }, {
  titulo: `Desfazer a fase ${f.nome}?`, texto: `Use se foi engano. ${e.fases[e.fases.length - 2].nome} volta a ser a fase de agora.`, sim: 'Desfazer' });
const reabrirEvento = (e) => mudarEvento('evento_reabrir', { evento_id: e.id }, {
  titulo: 'Reabrir este evento?', texto: 'Use quando foi encerrado por engano. Se aconteceu de novo, abra outro evento: assim o app mostra que já teve antes.', sim: 'Reabrir' });
const apagarEvento = (e) => mudarEvento('evento_apagar', { evento_id: e.id }, {
  titulo: 'Apagar este evento?', texto: `${nomeEvento(e)}. Some só o evento: o que foi ligado a ele continua no Corpo, nos sinais e nos remédios. Uma cópia fica na aba log_registros da planilha.`,
  sim: 'Apagar', perigo: true });

// ---------------------------------------------------------------- no cartão do Corpo

/** Parte do cartão do Corpo: o remédio que trata, o evento de que faz parte e, para o admin, os botões de ligar. */
function ligacoesNoCorpo(e) {
  const L = corpo.r.ligacoes;
  if (!L) return null;   // servidor ainda sem o Eventos.gs
  const remedios = L.remedios[e.id] || [];
  const emUso = remedios.filter((r) => r.ativo);
  const pararam = remedios.filter((r) => !r.ativo);
  const dele = L.eventos[e.id] || [];
  return [
    emUso.length ? el('div', { class: 'corpo-remedio' }, el('strong', {}, '💊 Para tratar isto'),
      emUso.map((r) => el('span', {}, r.texto, el('span', { class: 'nota' }, ` ${r.sub}`)))) : null,
    pararam.length ? el('p', { class: 'nota sem-margem' }, '💊 Já usou: ' + pararam.map((r) => `${r.texto} (${r.sub})`).join(', ')) : null,
    dele.map((x) => el('button', { class: 'evento-etiqueta', type: 'button', onclick: () => irParaEvento(() => {
      if (acharEvento(x.id)) abrirPaginaEvento(x.id); else redesenharEventos();
    }) }, `🗂️ Faz parte de: ${x.nome}`)),
    ehAdmin() ? el('div', { class: 'corpo-ligar' },
      el('button', { class: 'btn-link', type: 'button', onclick: () => abrirRemedioCorpo(e) }, emUso.length ? '💊 Trocar o remédio' : '💊 Ligar um remédio'),
      el('button', { class: 'btn-link', type: 'button', onclick: () => irParaEvento(() => juntarNumEvento(e)) }, '🔗 Juntar num evento')) : null,
  ];
}

/** Vai para a tela Eventos e, quando a lista chegar do servidor, faz o que foi pedido. */
function irParaEvento(fazer) {
  eventosAoChegar = fazer;
  pacienteEventos = corpo.r.paciente_id;
  irPara('tela-eventos');
}

/** Num evento que já está aberto ou num novo. */
function juntarNumEvento(e) {
  const cabem = eventos.r.eventos.filter((x) => x.aberto && !x.itens.some((i) => i.tipo === 'corpo' && i.id === e.id));
  if (!cabem.length) return abrirNovoEvento(e.id);
  const marcado = new Map([['corpo' + e.id, { tipo: 'corpo', id: e.id }]]);
  formEvento({
    titulo: 'Juntar em qual evento?', nota: `${e.problema} · ${lugarCorpo(e)}`, acao: 'evento_ligar', botao: 'Juntar',
    campos: [{ nome: 'evento_id', rotulo: 'Eventos abertos', tipo: 'lista', opcoes: cabem.map((x) => ({ valor: x.id, texto: `${nomeEvento(x)} (desde ${diaEvento(x.inicio)})` })) }],
    conferir: (d) => (d.evento_id ? '' : 'Escolha o evento.'),
    dados: (d) => ({ evento_id: d.evento_id, itens: itensMarcados(marcado) }),
  }, cabem.length === 1 ? { evento_id: cabem[0].id } : null,
  el('button', { class: 'btn-link', type: 'button', onclick: () => abrirNovoEvento(e.id) }, '+ Abrir um evento novo com isto'));
}

function abrirRemedioCorpo(e) {
  const L = corpo.r.ligacoes;
  const marcados = new Set((L.remedios[e.id] || []).filter((r) => r.ativo).map((r) => r.id));
  const uid = novoUid();
  const lista = el('div', { class: 'evento-lista' });
  const desenhar = (busca) => {
    const passam = L.prescricoes.filter((p) => temTextoCuid(busca, p.texto, p.sub));
    preencher(lista, passam.length ? passam.map((p) => el('label', { class: 'evento-marca' },
      el('input', { type: 'checkbox', checked: marcados.has(p.id), onchange: (ev) => marcados[ev.target.checked ? 'add' : 'delete'](p.id) }),
      el('span', {}, el('strong', {}, `💊 ${p.texto}`), el('span', { class: 'nota' }, [p.sub, p.desde ? `desde ${diaEvento(p.desde)}` : ''].filter(Boolean).join(' · ')))))
      : el('p', { class: 'nota' }, L.prescricoes.length ? 'Nada com esse nome.' : 'Nenhum remédio em uso.'));
  };
  desenhar('');
  const busca = buscaCuid('', 'Buscar remédio', desenhar);
  busca.querySelector('input').addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ev.preventDefault(); });
  const form = formulario({
    titulo: 'O que está tratando isto?', nota: `${e.problema} · ${lugarCorpo(e)}`, acao: 'corpo_remedio', campos: [],
    salvar: async (f, erro, voltar) => {
      const botao = f.querySelector('button[type=submit]');
      botao.disabled = true;
      try {
        const r = await chamar('corpo_remedio', { evento_id: e.id, prescricoes: [...marcados], uid });
        if (!r.ok) return erro(r.erro);
        if (r.repetido) carregarCorpo();
        else { corpo = { r, quando: Date.now() }; gravarJson(CH_CORPO, corpo); }
        avisar(r.mensagem || 'Salvo ✓', 3);
        voltar();
      } catch (err) {
        erro('Sem conexão: não foi salvo. Tente de novo.');
      } finally {
        botao.disabled = false;
      }
    },
  }, () => desenharCorpo());
  form.querySelector('.erro').before(busca, lista,
    el('p', { class: 'nota' }, 'Marque uma vez só: as doses que forem dadas já contam. O remédio não está aqui? Cadastre a prescrição em Cadastros.'));
  preencher($('tela-corpo'), form);
  window.scrollTo(0, 0);
}

abrirEnderecoInicial({ '#eventos': 'tela-eventos' });
