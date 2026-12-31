'use strict';
// Orientações médicas e documentos (0.23.0). Carregado depois do app.js: usa as funções de lá (el, preencher,
// formulario, chamar…) e registra as duas telas na navegação. Servidor: apps_script/Cuidados.gs.
//
// Todo mundo vê; só admin escreve. Salvar precisa de internet (vai direto, sem a fila, como os Cadastros).
// A última resposta fica guardada no aparelho: sem internet, as orientações continuam aparecendo.

const CH_CUIDADOS = 'saudepai.cuidados';
let cuidados = lerJson(CH_CUIDADOS, null);   // { r, quando }
let pedidoCuidados = 0;
const verOri = { especialidade: 'Todas', situacao: 'Valendo', busca: '' };
const verDoc = { tipo: 'Todos', situacao: 'Ativos', busca: '', atendimento: '' };
const ICONE_DOC = { Exame: '🧪', Laudo: '📄', 'Relatório médico': '📝', 'Receita / prescrição': '💊', 'Pedido de exame': '📋', Pasta: '📁', Outro: '📎' };

Object.assign(DESENHAR, {
  'tela-orientacoes': () => { desenharOrientacoes(); carregarCuidados(); },
  'tela-documentos': () => { desenharDocumentos(); carregarCuidados(); },
});
Object.assign(ENDERECO, { 'tela-orientacoes': 'orientacoes', 'tela-documentos': 'documentos' });

async function carregarCuidados() {
  const meu = ++pedidoCuidados;
  try {
    const r = await chamar('cuidados');
    if (meu !== pedidoCuidados) return;
    if (r.ok) receberCuidados(r);
    else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoCuidados) avisar(cuidados ? 'Sem conexão: mostrando o que estava guardado.' : 'Sem conexão. Tente de novo.', 5);
  }
  if (meu === pedidoCuidados) redesenharCuidados();
}

function receberCuidados(r) {
  cuidados = { r, quando: Date.now() };
  gravarJson(CH_CUIDADOS, cuidados);
}

/** Redesenha a tela aberta (se não houver formulário aberto nela). */
function redesenharCuidados() {
  if (telaAtual === 'tela-orientacoes' && !$('tela-orientacoes').querySelector('form')) desenharOrientacoes();
  if (telaAtual === 'tela-documentos' && !$('tela-documentos').querySelector('form')) desenharDocumentos();
}

const brParaIsoCuid = (d) => (/^\d{2}\/\d{2}\/\d{4}/.test(d || '') ? d.slice(0, 10).split('/').reverse().join('-') : '');
const hojeIsoCuid = () => new Date().toLocaleDateString('sv-SE');
/** Só endereços https:// viram link (nunca javascript: ou outro esquema). */
const linkCuid = (s) => (/^https:\/\/[^\s<>"]+$/i.test(String(s || '')) ? s : '');

function topoCuidados(titulo, novo) {
  const r = cuidados && cuidados.r;
  return [
    el('h2', { class: 'titulo-secao' }, titulo),
    r && r.pode_editar ? el('button', { class: 'btn-grande btn-secundario sem-margem', type: 'button', onclick: novo.abrir }, novo.texto) : null,
    el('p', { class: 'nota' }, cuidados ? `Atualizado às ${horaDe(cuidados.quando)}. ` : 'Carregando… ',
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarCuidados(); } }, 'Atualizar')),
  ];
}

function chipsCuid(opcoes, atual, aoEscolher) {
  return el('div', { class: 'chips' }, opcoes.map((o) => el('button', {
    class: 'chip' + (o === atual ? ' ativo' : ''), type: 'button', onclick: () => aoEscolher(o),
  }, o)));
}

function buscaCuid(valor, exemplo, aoMudar) {
  const entrada = el('input', { type: 'search', value: valor, placeholder: exemplo, 'aria-label': exemplo });
  entrada.addEventListener('input', () => aoMudar(entrada.value));
  return el('label', { class: 'busca-hist' }, entrada);
}

const temTextoCuid = (busca, ...partes) => !busca || semAcento(partes.join(' ')).includes(semAcento(busca));

function acoesCuidado(tabela, x, abrir) {
  const r = cuidados.r;
  if (!r.pode_editar) return null;
  return el('div', { class: 'cad-acoes' },
    x.ativo ? el('button', { class: 'btn-link', type: 'button', onclick: () => abrir(x) }, '✏️ Editar') : null,
    el('button', { class: 'btn-link' + (x.ativo ? ' perigo' : ''), type: 'button', onclick: () => arquivarCuidado(tabela, x, !x.ativo) },
      x.ativo ? 'Arquivar' : 'Desarquivar'),
    el('span', { class: 'cad-id' }, x.id));
}

function linkDocumento(d) {
  const link = linkCuid(d.link);
  const texto = `${ICONE_DOC[d.tipo] || '📎'} ${d.titulo}`;
  return link ? el('a', { class: 'link-doc', href: link, target: '_blank', rel: 'noopener noreferrer' }, texto, ' ↗') : el('span', {}, texto);
}

// ---------------------------------------------------------------- tela Orientações médicas

function desenharOrientacoes() {
  if (!estado) return;
  const tela = $('tela-orientacoes');
  const topo = topoCuidados('Orientações médicas', { texto: '+ Nova orientação', abrir: () => abrirOrientacao(null) });
  if (!cuidados) return preencher(tela, topo);
  const r = cuidados.r;
  const especialidades = [...new Set(r.orientacoes.map((o) => o.especialidade || 'Sem especialidade'))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  if (verOri.especialidade !== 'Todas' && !especialidades.includes(verOri.especialidade)) verOri.especialidade = 'Todas';
  const situacoes = r.pode_editar ? ['Valendo', 'Vencidas', 'Arquivadas'] : ['Valendo', 'Vencidas'];
  const lista = el('div', { class: 'lista' });
  preencher(tela, topo,
    el('p', { class: 'nota' }, 'O que cada profissional orientou sobre o cuidado. Toque num documento para abrir no Google Drive.'),
    especialidades.length > 1 ? chipsCuid(['Todas', ...especialidades], verOri.especialidade, (e) => { verOri.especialidade = e; desenharOrientacoes(); }) : null,
    chipsCuid(situacoes, verOri.situacao, (s) => { verOri.situacao = s; desenharOrientacoes(); }),
    buscaCuid(verOri.busca, 'Buscar nas orientações', (b) => { verOri.busca = b; desenharListaOrientacoes(lista); }),
    lista);
  desenharListaOrientacoes(lista);
}

function desenharListaOrientacoes(lista) {
  const r = cuidados.r;
  const passa = (o) => (verOri.especialidade === 'Todas' || (o.especialidade || 'Sem especialidade') === verOri.especialidade)
    && (verOri.situacao === 'Arquivadas' ? !o.ativo : o.ativo && (verOri.situacao === 'Vencidas') === o.vencida)
    && temTextoCuid(verOri.busca, o.titulo, o.texto, o.especialidade, o.profissional, o.data);
  const itens = r.orientacoes.filter(passa);
  if (!itens.length) {
    const vazioTexto = r.orientacoes.length ? 'Nenhuma orientação com esses filtros.'
      : r.pode_editar ? 'Nenhuma orientação ainda. Use “+ Nova orientação” depois de cada consulta.' : 'Nenhuma orientação ainda.';
    return preencher(lista, el('p', { class: 'nota centro-texto' }, vazioTexto));
  }
  // agrupadas por especialidade (na ordem do nome); dentro, da mais nova para a mais antiga
  const grupos = {};
  for (const o of itens) (grupos[o.especialidade || 'Sem especialidade'] = grupos[o.especialidade || 'Sem especialidade'] || []).push(o);
  preencher(lista, Object.keys(grupos).sort((a, b) => a.localeCompare(b, 'pt-BR')).map((esp) => [
    el('h3', { class: 'grupo-cuidado' }, `🩺 ${esp}`),
    grupos[esp].map(cartaoOrientacao),
  ]));
}

function cartaoOrientacao(o) {
  const r = cuidados.r;
  const docs = o.atendimento_id ? r.documentos.filter((d) => d.ativo && d.atendimento_id === o.atendimento_id) : [];
  return el('div', { class: 'cartao cuidado' + (o.ativo ? '' : ' inativo') + (o.vencida ? ' vencida' : '') },
    el('div', { class: 'cad-cartao-topo' }, el('strong', {}, o.titulo), el('span', { class: 'cad-id' }, o.data)),
    o.profissional ? el('p', { class: 'nota sem-margem' }, o.profissional + (o.especialidade ? ` (${o.especialidade})` : '')) : null,
    el('p', { class: 'texto-orientacao' }, o.texto),
    o.valida_ate ? el('p', { class: 'nota sem-margem' }, (o.vencida ? '⏱ Venceu em ' : '⏱ Vale até ') + o.valida_ate) : null,
    o.atendimento ? el('p', { class: 'nota sem-margem' }, '📅 Atendimento: ' + o.atendimento) : null,
    docs.length ? el('div', { class: 'docs-ligados' }, docs.map((d) => linkDocumento(d))) : null,
    acoesCuidado('orientacao', o, abrirOrientacao));
}

function opcoesEspecialidade(r, atual) {
  const lista = r.especialidades.map((e) => ({ valor: e.id, texto: e.nome }));
  if (atual && !lista.some((x) => x.valor === atual)) lista.push({ valor: atual, texto: `${atual} (inativa)` });
  return lista;
}
function opcoesProfissional(r, atual) {
  const lista = r.profissionais.map((p) => ({ valor: p.id, texto: p.nome + (p.especialidade ? ` (${p.especialidade})` : '') }));
  if (atual && !lista.some((x) => x.valor === atual)) lista.push({ valor: atual, texto: `${atual} (inativo)` });
  return lista;
}
function opcoesAtendimento(r) {
  return r.atendimentos.map((a) => ({ valor: a.id, texto: a.texto }));
}

/** Formulário de nova (o = null) ou edição. */
function abrirOrientacao(o) {
  const r = cuidados.r;
  const atual = o || {};
  abrirFormCuidado('tela-orientacoes', 'orientacao', o, {
    titulo: o ? `Editar: ${o.titulo}` : 'Nova orientação',
    nota: 'Escreva do jeito que o profissional orientou. Todos que entram no app vão ler.',
    campos: [
      { nome: 'data', rotulo: 'Data da orientação', tipo: 'date', valor: hojeIsoCuid(), meia: true },
      { nome: 'valida_ate', rotulo: 'Vale até (opcional)', tipo: 'date', meia: true, ajuda: 'Para orientação com prazo (ex.: por 7 dias).' },
      { nome: 'especialidade_id', rotulo: 'Especialidade', tipo: 'lista', opcoes: opcoesEspecialidade(r, atual.especialidade_id),
        ajuda: 'Falta alguma? Cadastre em Cadastros → Especialidades.' },
      { nome: 'profissional_id', rotulo: 'Profissional (opcional)', tipo: 'lista', opcoes: opcoesProfissional(r, atual.profissional_id) },
      { nome: 'atendimento_id', rotulo: 'Atendimento (opcional)', tipo: 'lista', opcoes: opcoesAtendimento(r),
        ajuda: 'A consulta da escala em que foi orientado. Os documentos desse atendimento aparecem junto.' },
      { nome: 'titulo', rotulo: 'Título', exemplo: 'Ex.: Posição para dormir' },
      { nome: 'texto', rotulo: 'Orientação', tipo: 'area' },
    ],
    conferir: (d) => (!d.data ? 'Escolha a data.' : !d.especialidade_id && !d.profissional_id ? 'Escolha a especialidade.'
      : !d.titulo ? 'Escreva o título.' : !d.texto ? 'Escreva a orientação.'
        : d.valida_ate && d.valida_ate < d.data ? '“Vale até” vem antes da data.' : ''),
  });
}

// ---------------------------------------------------------------- tela Documentos e exames

function desenharDocumentos() {
  if (!estado) return;
  const tela = $('tela-documentos');
  const topo = topoCuidados('Documentos e exames', { texto: '+ Novo documento', abrir: () => abrirDocumento(null) });
  if (!cuidados) return preencher(tela, topo);
  const r = cuidados.r;
  const tipos = r.tipos_documento.filter((t) => r.documentos.some((d) => d.tipo === t));
  if (verDoc.tipo !== 'Todos' && !tipos.includes(verDoc.tipo)) verDoc.tipo = 'Todos';
  const at = verDoc.atendimento && r.atendimentos.find((a) => a.id === verDoc.atendimento);
  const lista = el('div', { class: 'lista' });
  preencher(tela, topo,
    el('p', { class: 'nota' }, 'Exames, laudos e relatórios que estão no Google Drive. Toque no nome para abrir.'),
    verDoc.atendimento ? el('div', { class: 'cartao filtro-atendimento' },
      el('span', {}, '📅 Só do atendimento ', el('strong', {}, at ? at.texto : verDoc.atendimento)),
      el('button', { class: 'btn-link', type: 'button', onclick: () => { verDoc.atendimento = ''; desenharDocumentos(); } }, 'Ver todos')) : null,
    tipos.length > 1 ? chipsCuid(['Todos', ...tipos], verDoc.tipo, (t) => { verDoc.tipo = t; desenharDocumentos(); }) : null,
    r.pode_editar ? chipsCuid(['Ativos', 'Arquivados'], verDoc.situacao, (s) => { verDoc.situacao = s; desenharDocumentos(); }) : null,
    buscaCuid(verDoc.busca, 'Buscar documento', (b) => { verDoc.busca = b; desenharListaDocumentos(lista); }),
    lista);
  desenharListaDocumentos(lista);
}

function desenharListaDocumentos(lista) {
  const r = cuidados.r;
  const passa = (d) => (verDoc.tipo === 'Todos' || d.tipo === verDoc.tipo)
    && (verDoc.situacao === 'Arquivados' ? !d.ativo : d.ativo)
    && (!verDoc.atendimento || d.atendimento_id === verDoc.atendimento)
    && temTextoCuid(verDoc.busca, d.titulo, d.tipo, d.especialidade, d.profissional, d.atendimento, d.prescricao, d.observacao, d.data);
  const itens = r.documentos.filter(passa);
  if (!itens.length) {
    const vazioTexto = r.documentos.length ? 'Nenhum documento com esses filtros.'
      : r.pode_editar ? 'Nenhum documento ainda. No Google Drive: Compartilhar → Copiar link, e cole em “+ Novo documento”.' : 'Nenhum documento ainda.';
    return preencher(lista, el('p', { class: 'nota centro-texto' }, vazioTexto));
  }
  preencher(lista, itens.map(cartaoDocumento));
}

function cartaoDocumento(d) {
  const r = cuidados.r;
  const orientacoes = d.atendimento_id ? r.orientacoes.filter((o) => o.ativo && o.atendimento_id === d.atendimento_id).length : 0;
  const det = [['Tipo', d.tipo], ['Especialidade', d.especialidade], ['Profissional', d.profissional], ['Atendimento', d.atendimento],
    ['Prescrição', d.prescricao], ['Observação', d.observacao]].filter(([, v]) => v);
  return el('div', { class: 'cartao cuidado' + (d.ativo ? '' : ' inativo') },
    el('div', { class: 'cad-cartao-topo' }, el('strong', {}, linkDocumento(d)), el('span', { class: 'cad-id' }, d.data)),
    el('dl', { class: 'cuidado-dl' }, det.map(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
    d.atendimento_id ? el('div', { class: 'cad-acoes' },
      el('button', { class: 'btn-link', type: 'button', onclick: () => { verDoc.atendimento = d.atendimento_id; desenharDocumentos(); window.scrollTo(0, 0); } },
        '📁 Tudo deste atendimento'),
      orientacoes ? el('button', { class: 'btn-link', type: 'button', onclick: () => irPara('tela-orientacoes') },
        `🩺 ${orientacoes} orientação(ões)`) : null) : null,
    acoesCuidado('documento', d, abrirDocumento));
}

function abrirDocumento(d) {
  const r = cuidados.r;
  const atual = d || {};
  abrirFormCuidado('tela-documentos', 'documento', d, {
    titulo: d ? `Editar: ${d.titulo}` : 'Novo documento',
    nota: 'O arquivo continua no Google Drive; aqui fica o link. No Drive: Compartilhar → Copiar link. '
      + 'Quem for abrir precisa ter acesso ao arquivo no Drive.',
    campos: [
      { nome: 'tipo', rotulo: 'Tipo', tipo: 'lista', opcoes: r.tipos_documento },
      { nome: 'data', rotulo: 'Data do documento', tipo: 'date', valor: hojeIsoCuid(), ajuda: 'Data do exame, do laudo ou da consulta.' },
      { nome: 'titulo', rotulo: 'Nome', exemplo: 'Ex.: Ressonância de crânio' },
      { nome: 'link', rotulo: 'Link do Google Drive', tipo: 'url', exemplo: 'https://drive.google.com/…' },
      { nome: 'atendimento_id', rotulo: 'Atendimento (opcional)', tipo: 'lista', opcoes: opcoesAtendimento(r),
        ajuda: 'A consulta da escala a que o documento pertence.' },
      { nome: 'especialidade_id', rotulo: 'Especialidade (opcional)', tipo: 'lista', opcoes: opcoesEspecialidade(r, atual.especialidade_id) },
      { nome: 'profissional_id', rotulo: 'Profissional (opcional)', tipo: 'lista', opcoes: opcoesProfissional(r, atual.profissional_id) },
      { nome: 'prescricao_id', rotulo: 'Prescrição (opcional)', tipo: 'lista', opcoes: r.prescricoes.map((p) => ({ valor: p.id, texto: p.texto })),
        ajuda: 'O remédio que veio desta receita ou consulta.' },
      { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
    ],
    conferir: (x) => (!x.tipo ? 'Escolha o tipo.' : !x.data ? 'Escolha a data.' : !x.titulo ? 'Escreva o nome.'
      : !linkCuid(x.link) ? 'Cole o link completo, começando com https:// (no Drive: Compartilhar → Copiar link).' : ''),
  });
}

// ---------------------------------------------------------------- formulário e gravação (direto no servidor)

/** Abre o formulário na tela; ao escolher um atendimento, já preenche profissional e especialidade (se vazios). */
function abrirFormCuidado(telaId, tabela, item, spec) {
  const r = cuidados.r;
  const desenhar = telaId === 'tela-orientacoes' ? desenharOrientacoes : desenharDocumentos;
  const inicial = item ? Object.fromEntries(spec.campos.map((c) => {
    const v = item[c.nome] ?? '';
    return [c.nome, c.tipo === 'date' ? brParaIsoCuid(v) : v];
  })) : null;
  const form = formulario({
    titulo: spec.titulo, nota: spec.nota, acao: 'cuidado', campos: spec.campos,
    salvar: async (f, erro, voltar) => {
      const d = dadosDoForm(f);
      const problema = spec.conferir(d);
      if (problema) return erro(problema);
      const botao = f.querySelector('button[type=submit]');
      botao.disabled = true;
      botao.textContent = 'Salvando…';
      try {
        const resp = await chamar('cuidado_salvar', { tabela, id: item ? item.id : '', campos: d, uid: novoUid() });
        if (!resp.ok) return erro(resp.erro);
        receberCuidados(resp);
        avisar(resp.mensagem || 'Salvo ✓', 3);
        voltar();
      } catch (err) {
        erro('Sem conexão: não foi salvo. Tente de novo.');
      } finally {
        botao.disabled = false;
        botao.textContent = 'Salvar';
      }
    },
  }, () => desenhar(), inicial);
  const texto = form.querySelector('textarea[name=texto]');   // a orientação pode ser longa
  if (texto) { texto.maxLength = 4000; texto.rows = 8; }
  const at = form.elements.atendimento_id;
  if (at) {
    at.addEventListener('change', () => {
      const a = r.atendimentos.find((x) => x.id === at.value);
      if (!a) return;
      const prof = form.elements.profissional_id;
      const esp = form.elements.especialidade_id;
      if (prof && !prof.value && [...prof.options].some((o) => o.value === a.profissional_id)) prof.value = a.profissional_id;
      if (esp && !esp.value && [...esp.options].some((o) => o.value === a.especialidade_id)) esp.value = a.especialidade_id;
      const data = form.elements.data;
      if (data && !item && a.chave) data.value = `${a.chave.slice(0, 4)}-${a.chave.slice(4, 6)}-${a.chave.slice(6, 8)}`;
    });
  }
  const prof = form.elements.profissional_id;
  if (prof) {
    prof.addEventListener('change', () => {
      const p = r.profissionais.find((x) => x.id === prof.value);
      const esp = form.elements.especialidade_id;
      if (p && esp && !esp.value && p.especialidade_id) esp.value = p.especialidade_id;
    });
  }
  preencher($(telaId), form);
  window.scrollTo(0, 0);
}

async function arquivarCuidado(tabela, x, ativo) {
  const nome = tabela === 'orientacao' ? 'a orientação' : 'o documento';
  if (!ativo && !(await perguntar({
    titulo: `Arquivar “${x.titulo}”?`,
    texto: `Sai da lista, mas fica guardad${tabela === 'orientacao' ? 'a' : 'o'} na planilha e dá para desarquivar.`,
    sim: 'Arquivar', nao: 'Cancelar',
  }))) return;
  avisar(ativo ? 'Desarquivando…' : 'Arquivando…');
  try {
    const r = await chamar('cuidado_ativo', { tabela, id: x.id, ativo, uid: novoUid() });
    if (!r.ok) return avisar(r.erro, 8);
    receberCuidados(r);
    avisar(r.mensagem || 'Feito ✓', 3);
    redesenharCuidados();
  } catch (err) {
    avisar(`Sem conexão: ${nome} não foi alterad${tabela === 'orientacao' ? 'a' : 'o'}.`, 5);
  }
}

// Abriu o app direto num endereço destas telas (…#orientacoes): o app.js começou antes deste arquivo carregar e foi
// para a Hoje; o endereço pedido foi guardado no index.html, antes do app.js. Espera o login carregar (até 30 s).
function abrirEnderecoInicial(telas) {
  const alvo = telas[window.ENDERECO_INICIAL];
  if (!alvo || !lerSessao()) return;
  let vezes = 0;
  const tentar = () => {
    if (estado && !$('menu').hidden) { if (telaAtual === 'tela-hoje') irPara(alvo); return; }
    if (++vezes < 100) setTimeout(tentar, 300);
  };
  tentar();
}
abrirEnderecoInicial({ '#orientacoes': 'tela-orientacoes', '#documentos': 'tela-documentos' });
