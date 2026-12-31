'use strict';
// Registro do corpo (0.26.0). Carregado depois do app.js e do cuidados.js. Servidor: apps_script/Corpo.gs.
//
// Uma tela só para qualquer coisa em qualquer parte do corpo. Cada escolha filtra a próxima:
//   região → parte → lado → tipo → problema → como está.
// A busca corta o caminho nos dois sentidos: "virilha" já escolhe o lugar; "tosse" já escolhe o problema.
// Todo mundo vê; enfermagem e admin registram e atualizam; só o admin apaga e reabre. Vai pela fila (funciona sem internet).

const CH_CORPO = 'saudepai.corpo';
let corpo = lerJson(CH_CORPO, null);   // { r, quando }
let pedidoCorpo = 0;
let pacienteCorpo = '';
const verCorpo = { situacao: 'Abertos', regiao: 'Todas', tipo: 'Todos', busca: '' };

Object.assign(DESENHAR, { 'tela-corpo': () => { desenharCorpo(); carregarCorpo(); } });
Object.assign(ENDERECO, { 'tela-corpo': 'corpo' });
Object.assign(RELER, { 'tela-corpo': [() => carregarCorpo(), () => desenharCorpo()] });
FORMULARIOS.corpo = { titulo: 'Corpo (pele, dor, tosse…)', icone: '🧍', abrir: () => { corpoAoAbrir = true; irPara('tela-corpo'); } };
let corpoAoAbrir = false;   // veio do Registrar: já abre a escolha do lugar

async function carregarCorpo() {
  const meu = ++pedidoCorpo;
  try {
    const r = await chamar('corpo', { paciente_id: pacienteCorpo });
    if (meu !== pedidoCorpo) return;
    if (r.ok) {
      corpo = { r, quando: Date.now() };
      gravarJson(CH_CORPO, corpo);
    } else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoCorpo) avisar(corpo ? 'Sem conexão: mostrando o que estava guardado.' : 'Sem conexão. Tente de novo.', 5);
  }
  if (meu === pedidoCorpo && telaAtual === 'tela-corpo' && !$('tela-corpo').querySelector('form')) desenharCorpo();
}

const lugarCorpo = (e) => [e.regiao, e.parte, e.lado].filter(Boolean).join(' › ');
/** "2026-12-30T14:00" → "30/12 14:00"; só a data quando `semHora`. */
const quandoCorpo = (iso, semHora) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}${semHora ? '' : ' ' + iso.slice(11, 16)}` : '');
const inicioCorpo = (e) => e.comecou_em || e.data_hora;

/** Dias do calendário, contando o primeiro: começou e acabou no mesmo dia = 1 dia. */
function diasCorpo(e) {
  const dia = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 864e5;
  return dia(e.aberto ? agoraLocal() : e.fim) - dia(inicioCorpo(e)) + 1;
}
const textoDias = (n) => (n === 1 ? '1 dia' : `${n} dias`);

function textoDetalhes(d) {
  return Object.entries(d).map(([k, v]) => (k === 'tamanho_cm' ? `${String(v).replace('.', ',')} cm` : v)).join(' · ');
}

// ---------------------------------------------------------------- tela: o que está aberto e o que já passou

function desenharCorpo() {
  if (!estado) return;
  const tela = $('tela-corpo');
  if (corpoAoAbrir && corpo) { corpoAoAbrir = false; return abrirEscolhaCorpo(); }
  const topo = [
    el('h2', { class: 'titulo-secao' }, 'Corpo'),
    estado.varios_pacientes ? el('label', { class: 'campo' }, 'Paciente',
      el('select', { onchange: (ev) => { pacienteCorpo = ev.target.value; corpo = null; desenharCorpo(); carregarCorpo(); } },
        estado.pacientes.map((p) => el('option', { value: p.id, selected: !!corpo && corpo.r.paciente_id === p.id }, p.nome)))) : null,
  ];
  if (!corpo) return preencher(tela, topo, el('p', { class: 'nota' }, 'Carregando…'));
  const { eventos, listas } = corpo.r;
  const pendentes = fila().filter((f) => f.acao.startsWith('corpo_')).length;
  const seletor = (rotulo, chave, todos, opcoes) => el('label', { class: 'campo-mini' }, rotulo,
    el('select', { onchange: (ev) => { verCorpo[chave] = ev.target.value; desenharListaCorpo(lista); } },
      [todos, ...opcoes].map((o) => el('option', { value: o, selected: o === verCorpo[chave] }, o))));
  const abertos = eventos.filter((e) => e.aberto).length;
  const lista = el('div', { class: 'lista' });
  preencher(tela, topo,
    estado.pode_registrar ? el('button', { class: 'btn-grande', type: 'button', onclick: () => abrirEscolhaCorpo() }, '+ Registrar algo no corpo') : null,
    pendentes ? el('p', { class: 'etiqueta-envio' }, `⬆ ${pendentes} registro(s) a caminho da planilha: aparecem aqui quando chegarem.`) : null,
    el('p', { class: 'nota' }, `Atualizado às ${horaDe(corpo.quando)}. `,
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarCorpo(); } }, 'Atualizar')),
    el('div', { class: 'chips hoje-abas duas' }, [['Abertos', `Abertos (${abertos})`], ['Encerrados', `Encerrados (${eventos.length - abertos})`]]
      .map(([k, t]) => el('button', { class: 'chip' + (verCorpo.situacao === k ? ' ativo' : ''), type: 'button',
        onclick: () => { verCorpo.situacao = k; desenharCorpo(); } }, t))),
    eventos.length ? [
      buscaCuid(verCorpo.busca, 'Buscar: tosse, virilha…', (b) => { verCorpo.busca = b; desenharListaCorpo(lista); }),
      el('div', { class: 'linha-dupla' },
        seletor('Região', 'regiao', 'Todas', listas.regioes), seletor('Tipo', 'tipo', 'Todos', Object.keys(listas.tipos))),
    ] : null,
    lista);
  desenharListaCorpo(lista);
}

function desenharListaCorpo(lista) {
  const { eventos, listas } = corpo.r;
  const tecnico = (e) => (listas.problemas.find((p) => p.tipo === e.tipo && p.nome === e.problema) || {}).tecnico || '';
  const itens = eventos.filter((e) => e.aberto === (verCorpo.situacao === 'Abertos')
    && (verCorpo.regiao === 'Todas' || e.regiao === verCorpo.regiao) && (verCorpo.tipo === 'Todos' || e.tipo === verCorpo.tipo)
    && temTextoCuid(verCorpo.busca, e.problema, tecnico(e), e.tipo, lugarCorpo(e), e.evolucao.map((o) => o.observacao).join(' ')))
    .sort((a, b) => { const x = a.aberto ? a.data_hora : a.fim, y = b.aberto ? b.data_hora : b.fim; return x < y ? 1 : x > y ? -1 : 0; });
  const filtrando = verCorpo.busca || verCorpo.regiao !== 'Todas' || verCorpo.tipo !== 'Todos';
  preencher(lista, itens.length ? itens.map(cartaoCorpo)
    : el('p', { class: 'nota centro-texto' }, filtrando ? 'Nada com esses filtros.'
      : verCorpo.situacao === 'Abertos' ? 'Nada aberto agora.' : 'Nada encerrado no último ano.'));
}

function cartaoCorpo(e) {
  const vezes = corpo.r.eventos.filter((x) => x.problema === e.problema && x.regiao === e.regiao && x.parte === e.parte && x.lado === e.lado).length;
  const ultima = e.evolucao[0];
  const caminho = fila().some((f) => f.acao.startsWith('corpo_') && f.dados.evento_id === e.id);
  const linha = (o) => el('li', {}, el('strong', {}, `${quandoCorpo(o.data_hora)} · ${o.estado}`),
    Object.keys(o.detalhes).length ? ' · ' + textoDetalhes(o.detalhes) : '',
    o.observacao ? el('span', { class: 'nota' }, `“${o.observacao}”`) : null,
    o.responsavel ? el('span', { class: 'nota' }, o.responsavel) : null);
  const desde = `desde ${quandoCorpo(inicioCorpo(e), true)}`;
  return el('div', { class: 'cartao corpo-cartao' + (ultima && ultima.estado === 'Pior' ? ' pior' : '') },
    el('div', { class: 'cad-cartao-topo' }, el('strong', {}, `${(corpo.r.listas.tipos[e.tipo] || {}).icone || '🧍'} ${e.problema}`),
      el('span', { class: 'cad-id' }, e.aberto ? `${desde} · ${textoDias(diasCorpo(e))}` : `durou ${textoDias(diasCorpo(e))}`)),
    el('p', { class: 'sem-margem' }, lugarCorpo(e)),
    e.aberto ? null : el('p', { class: 'nota sem-margem' }, `${quandoCorpo(inicioCorpo(e), true)} a ${quandoCorpo(e.fim, true)}`),
    vezes > 1 ? el('p', { class: 'nota sem-margem' }, `🔁 ${vezes} vezes nesse lugar no último ano`) : null,
    ultima ? el('ul', { class: 'corpo-evolucao' }, linha(ultima)) : null,
    e.evolucao.length > 1 ? el('details', {}, el('summary', {}, `Ver as ${e.evolucao.length} anotações`),
      el('ul', { class: 'corpo-evolucao' }, e.evolucao.slice(1).map(linha))) : null,
    ligacoesNoCorpo(e),   // 0.27.0, eventos.js: remédio que trata e evento de que faz parte
    caminho ? el('p', { class: 'etiqueta-envio sem-margem' }, '⬆ mudança a caminho') : null,
    estado.pode_registrar && !caminho ? el('div', { class: 'cad-acoes' },
      e.aberto ? el('button', { class: 'btn-link', type: 'button', onclick: () => abrirEvolucaoCorpo(e) }, '✏️ Como está agora?') : null,
      !e.aberto && ehAdmin() ? el('button', { class: 'btn-link', type: 'button', onclick: () => reabrirCorpo(e) }, 'Reabrir') : null,
      ehAdmin() ? el('button', { class: 'btn-link perigo', type: 'button', onclick: () => apagarCorpo(e) }, 'Apagar') : null) : null);
}

// ---------------------------------------------------------------- escolher onde e o quê (cada passo filtra o próximo)

/** O problema existe nesse lugar? A mesma conta do servidor (corpoAplica_). */
function aplicaCorpo(p, regiao, parte) {
  if (!p.onde.length || p.onde.includes(regiao)) return true;
  if (parte) return p.onde.includes(parte);
  return corpo.r.listas.partes.some((x) => x.regiao === regiao && p.onde.includes(x.nome));
}

/**
 * Escolhas até agora. undefined = falta perguntar; '' = respondido sem valor ("a região toda", ou não tem lado).
 * problema: { nome, alerta } da lista, ou { outro: true }.
 */
function abrirEscolhaCorpo(inicial = {}) {
  const L = corpo.r.listas;
  let e = { ...inicial };
  const tela = $('tela-corpo');
  const voltar = abrirCamada(() => desenharCorpo());
  const caixa = el('div', {});
  const form = el('form', { class: 'cartao formulario', novalidate: true },   // form: a tela não se redesenha por cima
    el('div', { class: 'form-topo' }, el('button', { class: 'btn-link', type: 'button', onclick: voltar }, '← Voltar'),
      el('h2', {}, 'Registrar no corpo')), caixa);
  form.addEventListener('submit', (ev) => ev.preventDefault());

  const partesDe = (regiao) => L.partes.filter((p) => p.regiao === regiao);
  const serve = (regiao, parte) => !e.problema || e.problema.outro || aplicaCorpo(e.problema, regiao, parte);
  const temLado = () => !!e.parte && partesDe(e.regiao).some((p) => p.nome === e.parte && p.lado);

  /** Junta a escolha e pula o que só tem uma resposta possível. */
  function escolher(novo) {
    e = { ...e, ...novo };
    if (e.regiao === undefined && e.problema && !e.problema.outro) {
      const regioes = L.regioes.filter((r) => aplicaCorpo(e.problema, r));
      if (regioes.length === 1) e.regiao = regioes[0];
    }
    if (e.regiao !== undefined && e.parte === undefined) {
      const ps = partesDe(e.regiao);
      const servem = ps.filter((p) => serve(e.regiao, p.nome));
      if (!ps.length) e.parte = '';
      else if (e.problema && !e.problema.outro && servem.length === 1 && !e.problema.onde.includes(e.regiao)) e.parte = servem[0].nome;
    }
    if (e.parte !== undefined && e.lado === undefined && !temLado()) e.lado = '';
    // trocou o lugar e o tipo não existe lá (ex.: Estado geral só no corpo todo): pergunta o tipo de novo
    if (e.regiao !== undefined && e.tipo && !e.problema
      && !L.problemas.some((p) => p.tipo === e.tipo && aplicaCorpo(p, e.regiao, e.parte))) delete e.tipo;
    if (e.regiao !== undefined && e.parte !== undefined && e.lado !== undefined && e.problema) return abrirDetalhesCorpo(e);
    desenhar();
    window.scrollTo(0, 0);
  }

  const botoes = (itens, classe = '') => el('div', { class: 'corpo-opcoes ' + classe }, itens.map(([texto, ajuda, aoTocar]) =>
    el('button', { class: 'corpo-opcao', type: 'button', onclick: aoTocar }, el('strong', {}, texto), ajuda ? el('span', { class: 'nota' }, ajuda) : null)));

  function pergunta() {
    if (e.regiao === undefined) {
      return [el('h3', {}, 'Onde é?'), botoes(L.regioes.filter((r) => serve(r)).map((r) => [r,
        r === 'Corpo todo' ? 'Não é num lugar só' : partesDe(r).slice(0, 3).map((p) => p.nome.toLowerCase()).join(', ') + '…', () => escolher({ regiao: r })]), 'duas')];
    }
    if (e.parte === undefined) {
      const ps = partesDe(e.regiao).filter((p) => serve(e.regiao, p.nome));
      return [el('h3', {}, 'Que parte?'), botoes([...ps.map((p) => [p.nome, '', () => escolher({ parte: p.nome })]),
        ['A região toda', '', () => escolher({ parte: '' })]], 'duas')];
    }
    if (e.lado === undefined) {
      return [el('h3', {}, 'Que lado?'), el('p', { class: 'nota' }, 'O lado dele, não o de quem olha de frente.'),
        botoes(L.lados.map((l) => [l, '', () => escolher({ lado: l })]))];
    }
    const cabem = L.problemas.filter((p) => aplicaCorpo(p, e.regiao, e.parte));
    if (e.tipo === undefined) {
      // "Estado geral" só tem sentido no corpo todo: os tipos sem nada nesse lugar somem
      return [el('h3', {}, 'O que aconteceu?'), botoes(Object.entries(L.tipos).filter(([t]) => cabem.some((p) => p.tipo === t))
        .map(([t, d]) => [`${d.icone} ${t}`, d.ajuda, () => escolher({ tipo: t })]), 'duas')];
    }
    return [el('h3', {}, 'O que é?'),
      e.tipo === 'Saiu algo' ? el('p', { class: 'nota' }, 'Vômito, urina e fezes continuam em Saída hídrica e Evacuação.') : null,
      botoes([...cabem.filter((p) => p.tipo === e.tipo).map((p) => [p.nome, p.tecnico !== p.nome ? p.tecnico : '', () => escolher({ problema: p })]),
        ['Outro', 'Não está na lista: escrever', () => escolher({ problema: { outro: true } })]], 'duas')];
  }

  function resultados(busca) {
    const palavras = semAcento(busca).split(/\s+/).filter(Boolean);
    const acha = (...t) => { const x = semAcento(t.join(' ')); return palavras.every((p) => x.includes(p)); };
    const semLugar = e.regiao === undefined;
    const lugares = semLugar ? L.partes.filter((p) => acha(p.nome, p.regiao) && serve(p.regiao, p.nome)) : [];
    const problemas = L.problemas.filter((p) => acha(p.nome, p.tecnico, p.tipo) && (semLugar || aplicaCorpo(p, e.regiao, e.parte || '')));
    if (!lugares.length && !problemas.length) {
      return el('p', { class: 'nota' }, 'Nada com esse nome. Escolha o lugar abaixo e, no fim, use “Outro” para escrever.');
    }
    return el('div', {}, lugares.length ? [el('h3', {}, 'Lugares'), botoes(lugares.map((p) => [p.nome, p.regiao, () => escolher({ regiao: p.regiao, parte: p.nome })]), 'duas')] : null,
      problemas.length ? [el('h3', {}, 'O que é'), botoes(problemas.map((p) => [p.nome, p.tecnico !== p.nome ? p.tecnico : p.tipo, () => escolher({ problema: p, tipo: p.tipo })]), 'duas')] : null);
  }

  /** Trilha do que já foi escolhido; tocar desfaz daquele ponto em diante (o que não depende dele fica). */
  function trilha() {
    const item = (rotulo, valor, desfaz) => el('button', { class: 'chip ativo', type: 'button', title: 'Trocar', onclick: () => { desfaz(); desenhar(); } },
      `${rotulo}: ${valor} ✕`);
    return el('div', { class: 'chips' },
      e.regiao !== undefined ? item('Onde', e.regiao, () => { delete e.regiao; delete e.parte; delete e.lado; }) : null,
      e.parte ? item('Parte', e.parte, () => { delete e.parte; delete e.lado; }) : null,
      e.lado ? item('Lado', e.lado, () => { delete e.lado; }) : null,
      e.problema && !e.problema.outro ? item('O que é', e.problema.nome, () => { delete e.problema; delete e.tipo; })
        : e.tipo ? item('Tipo', e.tipo, () => { delete e.tipo; }) : null);
  }

  function desenhar() {
    const corpoPergunta = el('div', {}, pergunta());
    const achados = el('div', {});
    const procura = e.problema ? null : buscaCuid('', e.regiao === undefined ? 'Buscar: tosse, virilha, coceira…' : 'Buscar o que é: coceira, dor…', (b) => {
      preencher(achados, b.trim() ? resultados(b) : null);
      corpoPergunta.hidden = !!b.trim() && !!achados.querySelector('button');
    });
    preencher(caixa, trilha(), procura, achados, corpoPergunta);
  }

  preencher(tela, form);
  escolher({});
}

// ---------------------------------------------------------------- como está (evento novo e atualização)

/** Campos dos detalhes que esse tipo pede, já no formato do formulario(). */
function camposDetalhes(tipo) {
  const L = corpo.r.listas;
  return ((L.tipos[tipo] || {}).detalhes || []).map((k) => ({ nome: k, ...L.detalhes[k], ...(k === 'cor' ? { opcoes: L.tipos[tipo].cores } : {}) }));
}
const SECAO_DETALHES = { tipo: 'secao', rotulo: 'Como está', ajuda: 'Tudo opcional: marque só o que der para ver.' };
const conferirTamanho = (d) => (!vazio(d.tamanho_cm) && !(num(d.tamanho_cm) > 0 && num(d.tamanho_cm) <= 200) ? 'Tamanho: informe em cm (até 200).' : '');

function abrirDetalhesCorpo(e) {
  const nome = e.problema.outro ? '' : e.problema.nome;
  const lugar = lugarCorpo(e);
  const igual = nome && corpo.r.eventos.find((x) => x.aberto && x.problema === nome && x.regiao === e.regiao && x.parte === e.parte && x.lado === e.lado);
  const spec = {
    titulo: nome || e.tipo, nota: lugar, acao: 'corpo_registrar',
    conferir: (d) => (!nome && !d.outro ? 'Escreva o que é.' : conferirTamanho(d)
      || (d.comecou_em && d.comecou_em > d.data_hora.slice(0, 10) ? 'O começo não pode ser depois de quando foi visto.' : '')),
    descrever: (d) => `Corpo: ${nome || d.outro} · ${lugar}`,
    campos: [
      ...['regiao', 'parte', 'lado', 'tipo'].map((k) => ({ nome: k, tipo: 'fixo', valor: e[k] })),
      nome ? { nome: 'problema', tipo: 'fixo', valor: nome } : { nome: 'outro', rotulo: 'O que é', exemplo: 'Escreva em poucas palavras' },
      { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
      SECAO_DETALHES, ...camposDetalhes(e.tipo),
      { nome: 'comecou_em', rotulo: 'Já estava assim antes? Desde quando (opcional)', tipo: 'date' },
      ...RODAPE_REGISTRO,
    ],
  };
  const form = formulario(spec, () => desenharCorpo(), estado.varios_pacientes ? { paciente_id: corpo.r.paciente_id } : null);
  const nota = form.querySelector('.nota');
  if (nome && e.problema.alerta) {
    nota.after(el('p', { class: 'aviso-estoque', role: 'alert' }, el('strong', {}, 'Pode ser urgência. '),
      'Se começou de repente ou está forte, ligue 192 (SAMU) agora. O registro pode esperar.'));
  }
  if (igual) {
    nota.after(el('div', { class: 'cartao corpo-igual' }, el('p', { class: 'sem-margem' }, `Já existe um aberto nesse lugar, desde ${quandoCorpo(inicioCorpo(igual), true)}.`),
      el('button', { class: 'btn-link', type: 'button', onclick: () => abrirEvolucaoCorpo(igual) }, 'Atualizar esse em vez de abrir outro')));
  }
  preencher($('tela-corpo'), form);
  window.scrollTo(0, 0);
}

function abrirEvolucaoCorpo(e) {
  const spec = {
    titulo: 'Como está agora?', nota: `${e.problema} · ${lugarCorpo(e)}`, acao: 'corpo_evoluir',
    conferir: (d) => (!d.estado ? 'Marque como está: igual, melhor, pior ou acabou.' : conferirTamanho(d)
      || (d.data_hora < e.data_hora ? 'A hora vem antes do começo do registro.' : '')),
    descrever: (d) => `Corpo: ${e.problema} · ${lugarCorpo(e)} · ${d.estado}`,
    campos: [
      { nome: 'evento_id', tipo: 'fixo', valor: e.id },
      { nome: 'estado', rotulo: 'Está', tipo: 'botoes', opcoes: ['Igual', 'Melhor', 'Pior', 'Acabou'] },
      SECAO_DETALHES, ...camposDetalhes(e.tipo),
      ...RODAPE_REGISTRO,
    ],
    // acabou: não há mais o que descrever
    aoMudar: (form) => {
      const acabou = form.elements.estado.value === 'Acabou';
      for (const c of camposDetalhes(e.tipo)) {
        const x = form.elements[c.nome];
        const campoEl = (x instanceof RadioNodeList ? x[0] : x).closest('.campo');
        campoEl.hidden = acabou;
      }
    },
  };
  preencher($('tela-corpo'), formulario(spec, () => desenharCorpo()));
  window.scrollTo(0, 0);
}

async function apagarCorpo(e) {
  if (!(await perguntar({ titulo: 'Apagar este registro?',
    texto: `${e.problema} · ${lugarCorpo(e)}, com ${e.evolucao.length === 1 ? 'a anotação' : `as ${e.evolucao.length} anotações`}. Uma cópia completa fica na aba log_registros da planilha.`,
    sim: 'Apagar', nao: 'Cancelar', perigo: true }))) return;
  enfileirar('corpo_apagar', { evento_id: e.id }, `Apagar — Corpo: ${e.problema} · ${lugarCorpo(e)}`);
  avisar('Exclusão enviada ✓', 2);
  desenharCorpo();
}

async function reabrirCorpo(e) {
  if (!(await perguntar({ titulo: 'Reabrir este registro?', texto: 'Use quando foi encerrado por engano. Se o problema voltou, registre de novo: assim o app conta as vezes.',
    sim: 'Reabrir', nao: 'Cancelar' }))) return;
  enfileirar('corpo_reabrir', { evento_id: e.id }, `Reabrir — Corpo: ${e.problema} · ${lugarCorpo(e)}`);
  avisar('Enviado ✓', 2);
  desenharCorpo();
}

abrirEnderecoInicial({ '#corpo': 'tela-corpo' });
if (telaAtual === 'tela-registrar' && estado && !$('tela-registrar').querySelector('form')) desenharRegistrar();   // abriu direto no Registrar
