'use strict';

// URL da implantação "App da Web" do Apps Script da planilha (termina em /exec).
const API_URL = 'https://script.google.com/macros/s/AKfycbwusPKwehmZHspB8FGywRpucv6mZGKdxtUoqbhUTZeIZA9L1bJ2MeYp3v-p_i1CJtNPqg/exec';
const ESPERA_MAX_MS = 30000;   // desiste de um envio depois de 30 s (a fila tenta de novo)
const REENVIO_MS = 20000;      // sem conexão: tenta de novo a cada 20 s

// Chaves no armazenamento do aparelho (sessão e responsável: texto; o resto: JSON)
const CH_SESSAO = 'saudepai.sessao';
const CH_RESPONSAVEL = 'saudepai.responsavel';
const CH_HOJE = 'saudepai.hoje';
const CH_FILA = 'saudepai.fila';
const CH_RECUSADOS = 'saudepai.recusados';

const $ = (id) => document.getElementById(id);

let estado = null;         // última resposta "hoje" do servidor
let telaAtual = 'tela-hoje';
const conexao = { online: navigator.onLine, ultimoContato: null };

// ---------------------------------------------------------------- armazenamento no aparelho

function lerTexto(chave) {
  try { return localStorage.getItem(chave); } catch (e) { return null; }
}
function gravarTexto(chave, valor) {
  try {
    if (valor) localStorage.setItem(chave, valor);
    else localStorage.removeItem(chave);
  } catch (e) { /* navegador sem armazenamento */ }
}
function lerJson(chave, padrao) {
  try { const v = localStorage.getItem(chave); return v === null ? padrao : JSON.parse(v); } catch (e) { return padrao; }
}
function gravarJson(chave, valor) {
  try {
    if (valor === null || valor === undefined) localStorage.removeItem(chave);
    else localStorage.setItem(chave, JSON.stringify(valor));
  } catch (e) { /* navegador sem armazenamento */ }
}
const lerSessao = () => lerTexto(CH_SESSAO);

// ---------------------------------------------------------------- comunicação com o servidor

/** Chama uma ação do servidor. Sem cabeçalhos extras para o navegador não fazer pré-verificação (CORS). */
async function chamar(acao, dados = {}) {
  const controle = new AbortController();
  const limite = setTimeout(() => controle.abort(), ESPERA_MAX_MS);
  let r;
  try {
    const resp = await fetch(API_URL, {
      method: 'POST',
      body: JSON.stringify({ acao, dados, sessao: lerSessao() }),
      signal: controle.signal,
    });
    if (!resp.ok) throw new Error('Servidor respondeu ' + resp.status);
    r = await resp.json();
  } catch (err) {
    conexao.online = false;
    atualizarIndicador();
    throw err;
  } finally {
    clearTimeout(limite);
  }
  conexao.online = true;
  conexao.ultimoContato = new Date();
  atualizarIndicador();
  if (!r.ok && r.sair) {
    gravarTexto(CH_SESSAO, null);
    mostrarLogin(r.erro);
  }
  return r;
}

// ---------------------------------------------------------------- fila de envios

const fila = () => lerJson(CH_FILA, []);
const recusados = () => lerJson(CH_RECUSADOS, []);

function novoUid() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
}

/** Guarda o registro no aparelho e envia em segundo plano. A tela já mostra como feito. */
function enfileirar(acao, dados, descricao) {
  const item = { uid: novoUid(), acao, dados, descricao, criado: Date.now(), tentativas: 0, erro: '' };
  item.dados.uid = item.uid;
  gravarJson(CH_FILA, [...fila(), item]);
  atualizarIndicador();
  processarFila();
  return item;
}

let processando = false;
let reenvio = null;

async function processarFila() {
  if (processando || !lerSessao()) return;
  processando = true;
  clearTimeout(reenvio);
  let ultimaTela = null;
  let recarregar = false;
  try {
    for (;;) {
      const item = fila()[0];
      if (!item) break;
      let r;
      try {
        r = await chamar(item.acao, item.dados);
      } catch (err) {
        gravarJson(CH_FILA, fila().map((x) => (x.uid === item.uid
          ? { ...x, tentativas: x.tentativas + 1, erro: 'Sem conexão. Tentando de novo…' } : x)));
        reenvio = setTimeout(processarFila, REENVIO_MS);
        return;
      }
      if (!r.ok && r.sair) return; // sessão venceu: a fila espera o próximo login
      gravarJson(CH_FILA, fila().filter((x) => x.uid !== item.uid));
      if (r.ok) {
        if (r.hoje) ultimaTela = r;           // dose: a resposta já traz a tela Hoje atualizada
        else if (r.repetido) recarregar = true;
        // sinais, hídrico, evacuação: salvo; nada a redesenhar
      } else {
        gravarJson(CH_RECUSADOS, [...recusados(), { ...item, erro: r.erro, quando: Date.now() }]);
        avisar('Um registro NÃO foi salvo: ' + r.erro + ' (veja em Envios)', 10);
        recarregar = true;
      }
    }
  } finally {
    processando = false;
    atualizarIndicador();
  }
  if (recarregar) carregarHoje(true);
  else if (ultimaTela) receberHoje(ultimaTela);
}

window.addEventListener('online', () => { conexao.online = true; atualizarIndicador(); processarFila(); });
window.addEventListener('offline', () => { conexao.online = false; atualizarIndicador(); });

/** Indicador do topo: pendentes, recusados ou estado da conexão. */
function atualizarIndicador() {
  const n = fila().length;
  const nr = recusados().length;
  const el = $('conexao');
  let texto = '● Online';
  let classe = 'ok';
  if (nr) { texto = `⚠ ${nr} não salvo${nr > 1 ? 's' : ''}`; classe = 'erro'; }
  else if (n) { texto = `⬆ ${n} pendente${n > 1 ? 's' : ''}`; classe = 'pendente'; }
  else if (!conexao.online) { texto = '○ Sem internet'; classe = 'pendente'; }
  el.textContent = texto;
  el.className = 'conexao ' + classe;
  if (telaAtual === 'tela-envios') desenharEnvios();
}

// ---------------------------------------------------------------- utilidades de tela

function avisar(texto, segundos = 0) {
  const el = $('aviso');
  el.textContent = texto;
  el.hidden = !texto;
  if (texto && segundos) setTimeout(() => { if (el.textContent === texto) el.hidden = true; }, segundos * 1000);
}

/** Cria um elemento: el('p', { class: 'x' }, 'texto', outroEl). Texto sempre como texto (nunca HTML). */
function el(tag, attrs = {}, ...filhos) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const f of filhos.flat()) if (f !== null && f !== undefined && f !== '' && f !== false) e.append(f);
  return e;
}

/** Troca o conteúdo de um elemento, ignorando partes vazias (null/false). */
function preencher(alvo, ...filhos) {
  alvo.replaceChildren(...filhos.flat().filter((f) => f !== null && f !== undefined && f !== false && f !== ''));
}

/** "aaaa-MM-ddTHH:mm" do horário local, para o campo datetime-local. */
function agoraLocal() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
const horaDe = (d) => new Date(d).toTimeString().slice(0, 5);
const ehAdmin = () => estado && estado.usuario.perfil === 'admin';

// ---------------------------------------------------------------- navegação

const DESENHAR = {
  'tela-hoje': () => estado && desenharHoje(estado),
  'tela-registrar': () => desenharRegistrar(),
  'tela-historico': () => desenharHistorico(),
  'tela-escala': () => desenharEscala(),
  'tela-cadastros': () => desenharCadastros(),
  'tela-envios': () => desenharEnvios(),
};

function mostrarTela(id) {
  if (id === 'tela-cadastros' && !ehAdmin()) id = 'tela-hoje';
  telaAtual = id;
  for (const t of document.querySelectorAll('main > section')) t.hidden = t.id !== id;
  for (const b of document.querySelectorAll('#menu button')) b.classList.toggle('ativo', b.dataset.tela === id);
  $('menu').hidden = false;
  if (DESENHAR[id]) DESENHAR[id]();
  window.scrollTo(0, 0);
}

for (const b of document.querySelectorAll('#menu button')) {
  b.addEventListener('click', () => mostrarTela(b.dataset.tela));
}
$('conexao').addEventListener('click', () => mostrarTela('tela-envios'));

// ---------------------------------------------------------------- login

function mostrarLogin(mensagem = '') {
  telaAtual = 'tela-hoje';
  $('quem').hidden = true;
  $('menu').hidden = true;
  $('login-erro').textContent = mensagem;
  for (const t of document.querySelectorAll('main > section')) t.hidden = t.id !== 'tela-login';
  $('login-usuario').focus();
}

function mostrarUsuario(u) {
  $('quem-nome').textContent = u.nome;
  $('quem').hidden = false;
  for (const b of document.querySelectorAll('#menu [data-admin]')) b.hidden = u.perfil !== 'admin';
  atualizarIndicador();
}

$('form-login').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const botao = ev.submitter || ev.target.querySelector('button');
  botao.disabled = true;
  botao.textContent = 'Entrando…';
  $('login-erro').textContent = '';
  try {
    const r = await chamar('entrar', {
      usuario: $('login-usuario').value.trim(),
      senha: $('login-senha').value,
    });
    if (!r.ok) {
      $('login-erro').textContent = r.erro;
      return;
    }
    gravarTexto(CH_SESSAO, r.sessao);
    $('login-senha').value = '';
    mostrarUsuario(r.usuario);
    await carregarHoje();
    processarFila();
  } catch (err) {
    $('login-erro').textContent = 'Sem conexão com o servidor. ' + err.message;
  } finally {
    botao.disabled = false;
    botao.textContent = 'Entrar';
  }
});

$('btn-sair').addEventListener('click', async () => {
  const n = fila().length;
  if (n && !confirm(`Há ${n} registro(s) ainda não enviado(s) para a planilha. Se sair agora, eles se perdem. Sair mesmo assim?`)) return;
  try { await chamar('sair'); } catch (e) { /* sai do aparelho mesmo sem internet */ }
  for (const ch of [CH_SESSAO, CH_HOJE, CH_FILA, CH_RECUSADOS]) gravarJson(ch, null);
  estado = null;
  mostrarLogin();
});

// ---------------------------------------------------------------- tela Hoje

/** Busca a tela no servidor. `silencioso`: atualiza por trás, sem "Carregando…". */
async function carregarHoje(silencioso = false) {
  if (!silencioso) avisar('Carregando…');
  try {
    const r = await chamar('hoje');
    if (r.ok) receberHoje(r);
    else if (!r.sair) avisar(r.erro, 6);
    return r;
  } catch (err) {
    avisar(estado ? 'Sem conexão: mostrando a última lista guardada.' : 'Sem conexão. Tente de novo.', 6);
    return null;
  } finally {
    if ($('aviso').textContent === 'Carregando…') avisar('');
  }
}

function receberHoje(r) {
  gravarJson(CH_HOJE, { r, quando: Date.now() });
  estado = r;
  mostrarUsuario(r.usuario);
  // Só redesenha a Hoje (sem pular para o topo); outras telas não são apagadas no meio do preenchimento.
  if (telaAtual !== 'tela-hoje') return;
  if ($('tela-hoje').hidden) mostrarTela('tela-hoje');
  else desenharHoje(r);
}

/** Aplica sobre a resposta do servidor o que ainda está na fila (o que a pessoa já fez e não chegou à planilha). */
function comFila(r) {
  const v = JSON.parse(JSON.stringify(r));
  const nomeDe = (id) => (v.equipe.find((e) => e.id === id) || {}).nome || '';
  for (const item of fila()) {
    const d = item.dados;
    const quando = d.data_hora ? d.data_hora.slice(11, 16) : horaDe(item.criado);
    if (item.acao === 'registrar_dose') {
      const dose = [...v.hoje, ...v.atrasadas].find((x) => x.id === d.id);
      if (dose) Object.assign(dose, { status: d.status, dada: quando, responsavel: nomeDe(d.responsavel_id), observacao: d.observacao, enviando: true });
    } else if (item.acao === 'dose_esporadica') {
      const p = v.esporadicas.find((x) => x.id === d.prescricao_id) || {};
      v.hoje.push({
        id: item.uid, paciente: p.paciente || '', remedio: (p.texto || '').split(' — ')[0], dose: (p.texto || '').split(' — ')[1] || '',
        via: '', esporadica: true, prevista: '', prevista_dia: '', dada: quando, status: 'Administrado', atrasada: false,
        responsavel: nomeDe(d.responsavel_id), observacao: d.observacao, enviando: true,
      });
    }
  }
  return v;
}

function desenharHoje(r) {
  const v = comFila(r);
  const p = v.plantao;
  $('plantao').textContent = p.pessoas.length
    ? `Plantão ${p.turno.toLowerCase()}: ${p.pessoas.map((x) => x.nome).join(', ')}`
    : `Plantão ${p.turno.toLowerCase()}: ninguém na escala`;

  $('hoje-data').textContent = v.data;
  $('bloco-atrasadas').hidden = !v.atrasadas.length;
  $('lista-atrasadas').replaceChildren(...v.atrasadas.map((d) => cartaoDose(d, true)));
  $('lista-hoje').replaceChildren(
    ...(v.hoje.length ? v.hoje.map((d) => cartaoDose(d, false)) : [el('p', { class: 'nota' }, 'Nenhuma dose para hoje.')]),
  );
  $('btn-esporadica').hidden = !(v.pode_registrar && v.esporadicas.length);
  const guardado = lerJson(CH_HOJE, null);
  $('hoje-atualizado').textContent = guardado ? `Atualizado às ${horaDe(guardado.quando)}.` : '';
}

const ICONES = { Administrado: '✅', Recusado: '🚫', 'Não administrado': '❌' };

function cartaoDose(d, deOutroDia) {
  const pendente = d.status === 'Pendente';
  const icone = pendente ? (d.atrasada ? '⚠️' : '⏳') : ICONES[d.status] || '';
  const hora = d.esporadica ? d.dada : (deOutroDia ? d.prevista_dia + ' ' : '') + d.prevista;

  let situacao;
  if (pendente) situacao = d.atrasada ? 'Atrasada' : 'Pendente';
  else situacao = [d.status, d.dada, d.responsavel].filter(Boolean).join(' · ');

  const cartao = el('article', { class: 'dose' + (pendente && d.atrasada ? ' dose-atrasada' : '') + (pendente ? '' : ' dose-feita') },
    el('div', { class: 'dose-hora' }, el('span', { class: 'icone' }, icone), hora),
    el('div', { class: 'dose-corpo' },
      el('strong', {}, d.remedio),
      el('div', {}, [d.dose, d.via].filter(Boolean).join(' · ') + (d.esporadica ? ' · esporádica' : '')),
      estado.varios_pacientes ? el('div', { class: 'nota' }, d.paciente) : null,
      el('div', { class: 'nota' }, situacao),
      d.enviando ? el('div', { class: 'etiqueta-envio' }, '⬆ aguardando envio') : null,
      d.observacao ? el('div', { class: 'nota' }, '“' + d.observacao + '”') : null,
    ),
  );

  if (pendente && estado.pode_registrar) {
    cartao.append(el('div', { class: 'dose-botoes' },
      el('button', { class: 'btn-dei', type: 'button', onclick: () => abrirDose('dei', d) }, 'Dei'),
      el('button', { class: 'btn-naodei', type: 'button', onclick: () => abrirDose('naodei', d) }, 'Não dei'),
    ));
  }
  return cartao;
}

$('btn-atualizar').addEventListener('click', () => carregarHoje());
$('btn-esporadica').addEventListener('click', () => abrirDose('esporadica'));

// ---------------------------------------------------------------- formulário da dose

let modoDose = null; // { tipo: 'dei' | 'naodei' | 'esporadica', dose? }

function sugerirResponsavel() {
  const ultimo = lerTexto(CH_RESPONSAVEL);
  const noPlantao = estado.plantao.pessoas.map((p) => p.id);
  const naEquipe = (id) => estado.equipe.some((e) => e.id === id);
  if (ultimo && noPlantao.includes(ultimo)) return ultimo;
  if (noPlantao.length && naEquipe(noPlantao[0])) return noPlantao[0];
  if (ultimo && naEquipe(ultimo)) return ultimo;
  return '';
}

function opcoesEquipe() {
  return [el('option', { value: '' }, 'Escolha…'), ...estado.equipe.map((e) => el('option', { value: e.id }, e.nome))];
}

function abrirDose(tipo, dose) {
  modoDose = { tipo, dose };
  const esporadica = tipo === 'esporadica';

  $('dose-titulo').textContent = { dei: 'Dei a dose', naodei: 'Não dei a dose', esporadica: 'Dose esporádica' }[tipo];
  $('dose-detalhe').textContent = esporadica ? 'Remédio “se necessário”. Escreva o motivo.'
    : `${dose.remedio} · ${dose.dose} · previsto ${dose.prevista_dia} ${dose.prevista}`;

  $('dose-situacao').hidden = tipo !== 'naodei';
  for (const r of document.querySelectorAll('input[name="situacao"]')) r.checked = false;

  $('lbl-prescricao').hidden = !esporadica;
  if (esporadica) {
    $('dose-prescricao').replaceChildren(
      el('option', { value: '' }, 'Escolha…'),
      ...estado.esporadicas.map((p) => el('option', { value: p.id },
        p.texto + (estado.varios_pacientes ? ` (${p.paciente})` : ''))),
    );
  }

  $('dose-responsavel').replaceChildren(...opcoesEquipe());
  $('dose-responsavel').value = sugerirResponsavel();

  $('dose-hora').value = agoraLocal();
  $('dose-hora').max = agoraLocal();
  $('dose-obs').value = '';
  $('dose-obs-rotulo').textContent = tipo === 'dei' ? 'Observação (opcional)' : 'Motivo (obrigatório)';
  $('dose-erro').textContent = '';
  $('dlg-dose').showModal();
}

$('dose-cancelar').addEventListener('click', () => $('dlg-dose').close());

$('dose-prescricao').addEventListener('change', () => {
  const p = estado.esporadicas.find((x) => x.id === $('dose-prescricao').value);
  $('dose-detalhe').textContent = p && p.posologia ? 'Orientação: ' + p.posologia : 'Remédio “se necessário”. Escreva o motivo.';
});

/** As mesmas regras do servidor, para avisar na hora (o servidor confere de novo). */
function conferirHora(dataHora, observacao, exigirMotivoAtraso = true) {
  const quando = new Date(dataHora);
  if (isNaN(quando)) return 'Hora inválida.';
  const atraso = Date.now() - quando.getTime();
  if (atraso < -5 * 60000) return 'A hora não pode estar no futuro.';
  if (atraso > 48 * 3600000 && !ehAdmin()) return 'Mais de 48 h atrás: só um admin pode lançar.';
  if (exigirMotivoAtraso && atraso > 3600000 && !observacao) return 'Mais de 1 h atrás: escreva o motivo do atraso na observação.';
  return '';
}

$('form-dose').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const { tipo, dose } = modoDose;
  const erro = (t) => { $('dose-erro').textContent = t; };
  const dados = {
    responsavel_id: $('dose-responsavel').value,
    data_hora: $('dose-hora').value,
    observacao: $('dose-obs').value.trim(),
  };

  let descricao;
  if (tipo === 'esporadica') {
    dados.prescricao_id = $('dose-prescricao').value;
    if (!dados.prescricao_id) return erro('Escolha o remédio.');
    const p = estado.esporadicas.find((x) => x.id === dados.prescricao_id);
    descricao = `Dose esporádica: ${p.texto}`;
  } else {
    dados.id = dose.id;
    if (tipo === 'dei') dados.status = 'Administrado';
    else {
      const marcado = document.querySelector('input[name="situacao"]:checked');
      if (!marcado) return erro('Marque o que aconteceu.');
      dados.status = marcado.value;
    }
    descricao = `${dose.remedio} (${dose.prevista_dia} ${dose.prevista}): ${dados.status}`;
  }
  if (!dados.responsavel_id) return erro('Escolha o responsável.');
  if (tipo !== 'dei' && !dados.observacao) return erro('Escreva o motivo.');
  const problema = conferirHora(dados.data_hora, dados.observacao);
  if (problema) return erro(problema);

  gravarTexto(CH_RESPONSAVEL, dados.responsavel_id);
  enfileirar(tipo === 'esporadica' ? 'dose_esporadica' : 'registrar_dose', dados, descricao);
  $('dlg-dose').close();
  desenharHoje(estado);
  avisar('Registrado ✓', 2);
});

// ---------------------------------------------------------------- tela Envios

function desenharEnvios() {
  const f = fila();
  const rec = recusados();
  const tela = $('tela-envios');
  const online = conexao.online && navigator.onLine;
  preencher(tela, 
    el('h2', { class: 'titulo-secao' }, 'Envios e conexão'),
    el('div', { class: 'cartao' },
      el('p', {}, el('strong', {}, online ? '● Conectado' : '○ Sem internet')),
      el('p', { class: 'nota' }, conexao.ultimoContato
        ? `Último contato com a planilha: ${horaDe(conexao.ultimoContato)}.` : 'Ainda sem contato com a planilha nesta abertura.'),
      el('p', { class: 'nota' }, 'O que você registra aparece na hora na tela e fica guardado neste aparelho até chegar à planilha. '
        + 'Sem internet, o app tenta de novo sozinho.'),
    ),
    el('h2', { class: 'titulo-secao' }, `Aguardando envio (${f.length})`),
    f.length
      ? el('div', { class: 'lista' }, f.map((i) => el('div', { class: 'cartao item-envio' },
        el('strong', {}, i.descricao),
        el('div', { class: 'nota' }, `Registrado às ${horaDe(i.criado)}` + (i.tentativas ? ` · ${i.tentativas} tentativa(s)` : '')),
        i.erro ? el('div', { class: 'nota' }, i.erro) : null)))
      : el('p', { class: 'nota' }, 'Nada pendente: tudo foi salvo na planilha.'),
    f.length ? el('button', { class: 'btn-grande espaco-acima', type: 'button', onclick: () => { avisar('Enviando…', 2); processarFila(); } }, 'Enviar agora') : null,
    rec.length ? el('h2', { class: 'titulo-secao alerta' }, `Não salvos (${rec.length})`) : null,
    rec.length ? el('p', { class: 'nota' }, 'A planilha recusou estes registros. Confira e registre de novo, se for o caso.') : null,
    rec.length ? el('div', { class: 'lista' }, rec.map((i) => el('div', { class: 'cartao item-envio item-recusado' },
      el('strong', {}, i.descricao),
      el('div', { class: 'nota' }, `Registrado às ${horaDe(i.criado)} · motivo: ${i.erro}`),
      el('button', { class: 'btn-link', type: 'button', onclick: () => {
        gravarJson(CH_RECUSADOS, recusados().filter((x) => x.uid !== i.uid));
        atualizarIndicador();
        desenharEnvios();
      } }, 'Já conferi, dispensar')))) : null,
  );
}

// ---------------------------------------------------------------- formulários (moldes)

const LISTAS = {
  tipoHidrico: ['Água', 'Suco', 'Leite', 'Sopa/Alimento líquido', 'Soro/Hidratação EV', 'Dieta enteral', 'Urina', 'Vômito', 'Drenagem', 'Outro'],
  corFezes: ['Marrom', 'Amarelada', 'Esverdeada', 'Escura/Preta', 'Clara/Esbranquiçada', 'Com sangue'],
  unidadeConc: ['mcg', 'mg', 'g', 'unidades internacionais'],
  porUnidade: ['comprimido', 'cápsula', 'ml', 'gota', 'aplicação', 'jato'],
  forma: ['Comprimido', 'Cápsula', 'Gotas', 'Xarope/Solução', 'Injetável', 'Pomada/Creme', 'Inalatório', 'Outro'],
  unidadeDose: ['comprimido', 'cápsula', 'gotas', 'ml', 'mg', 'mcg', 'g', 'unidades internacionais', 'aplicação', 'jato'],
  via: ['Oral', 'Sublingual', 'Subcutânea', 'Intramuscular', 'Endovenosa', 'Tópica', 'Inalatória', 'Sonda', 'Retal', 'Outra'],
  funcao: ['Técnico(a) de enfermagem', 'Enfermeiro(a)', 'Cuidador(a)', 'Familiar', 'Médico(a)', 'Terapeuta'],
};

/** Um campo de formulário a partir de uma descrição curta. */
function campo(c) {
  const id = 'f-' + c.nome;
  let entrada;
  switch (c.tipo) {
    case 'numero':
      entrada = el('input', { id, name: c.nome, type: 'number', inputmode: 'decimal', step: c.passo || 'any', min: c.min, max: c.max, value: c.valor });
      break;
    case 'lista':
      entrada = el('select', { id, name: c.nome }, el('option', { value: '' }, 'Escolha…'), c.opcoes.map((o) => el('option', { value: o }, o)));
      break;
    case 'botoes':
      entrada = el('div', { class: 'grupo-botoes' + (c.opcoes.length > 4 ? ' muitos' : '') },
        c.opcoes.map((o) => el('label', {}, el('input', { type: 'radio', name: c.nome, value: o }), el('span', {}, o))));
      break;
    case 'area':
      entrada = el('textarea', { id, name: c.nome, rows: 2, maxlength: 500 });
      break;
    case 'responsavel':
      entrada = el('select', { id, name: c.nome }, opcoesEquipe());
      break;
    case 'paciente':
      if (!estado.varios_pacientes) return null;
      entrada = el('select', { id, name: c.nome }, el('option', { value: '' }, 'Escolha…'),
        (estado.pacientes || []).map((p) => el('option', { value: p.id }, p.nome)));
      break;
    case 'datahora':
      entrada = el('input', { id, name: c.nome, type: 'datetime-local', value: agoraLocal(), max: agoraLocal() });
      break;
    default:
      entrada = el('input', { id, name: c.nome, type: c.tipo || 'text', value: c.valor, placeholder: c.exemplo });
  }
  const rotulo = c.rotulo + (c.unidade ? ` (${c.unidade})` : '');
  const cx = el(c.tipo === 'botoes' ? 'fieldset' : 'label', { class: 'campo' + (c.meia ? ' meia' : '') },
    c.tipo === 'botoes' ? el('legend', {}, rotulo) : rotulo,
    entrada,
    c.ajuda ? el('span', { class: 'ajuda' }, c.ajuda) : null);
  if (c.tipo === 'responsavel') setTimeout(() => { entrada.value = sugerirResponsavel(); });
  return cx;
}

/** Formulário a partir da descrição. Com `acao`, grava pela fila; sem, é molde (Salvar só avisa). */
function formulario(spec, voltar) {
  const grava = !!spec.acao;
  const podeSalvar = !grava || estado.pode_registrar;
  const form = el('form', { class: 'cartao formulario', novalidate: true },
    el('div', { class: 'form-topo' },
      el('button', { class: 'btn-link', type: 'button', onclick: voltar }, '← Voltar'),
      el('h2', {}, spec.titulo)),
    el('div', { class: 'grade' }, spec.campos.map(campo)),
    el('p', { class: 'erro', role: 'alert' }),
    podeSalvar ? el('button', { class: 'btn-grande', type: 'submit' }, 'Salvar') : null,
    !podeSalvar ? el('p', { class: 'nota centro-texto' }, 'Seu perfil só pode ver.') : null,
    !grava ? el('p', { class: 'nota centro-texto' }, 'Molde para revisar os campos — ainda não grava.') : null);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!grava) return avisar('Molde: o salvar entra na próxima etapa.', 4);
    salvarRegistro(spec, form, voltar);
  });
  return form;
}

function salvarRegistro(spec, form, voltar) {
  const d = {};
  for (const [k, v] of new FormData(form)) d[k] = String(v).trim();
  const erroEl = form.querySelector('.erro');
  const erro = (t) => { erroEl.textContent = t; erroEl.scrollIntoView({ block: 'center' }); };
  if (estado.varios_pacientes && !d.paciente_id) return erro('Escolha o paciente.');
  const problema = spec.conferir(d) || (!d.responsavel_id ? 'Escolha o responsável.' : '')
    || conferirHora(d.data_hora, d.observacao, false);
  if (problema) return erro(problema);

  const pac = estado.varios_pacientes ? ` (${(estado.pacientes.find((p) => p.id === d.paciente_id) || {}).nome || ''})` : '';
  gravarTexto(CH_RESPONSAVEL, d.responsavel_id);
  enfileirar(spec.acao, d, spec.descrever(d) + pac);
  avisar('Registrado ✓', 2);
  voltar();
}

const vazio = (v) => v === undefined || v === null || v === '';
const num = (v) => Number(String(v).replace(',', '.'));

const FAIXAS_SINAIS = {
  pa_sistolica: ['PA sistólica', 50, 260], pa_diastolica: ['PA diastólica', 20, 160], fc: ['Freq. cardíaca', 20, 250],
  fr: ['Freq. respiratória', 4, 60], temperatura: ['Temperatura', 30, 43], spo2: ['Saturação', 50, 100],
  glicemia: ['Glicemia', 10, 700], dor: ['Dor', 0, 10],
};

function conferirSinais(d) {
  let algum = false;
  for (const [c, [rotulo, min, max]] of Object.entries(FAIXAS_SINAIS)) {
    if (vazio(d[c])) continue;
    const n = num(d[c]);
    if (isNaN(n) || n < min || n > max) return `${rotulo}: valor fora da faixa (${min} a ${max}).`;
    algum = true;
  }
  if (!algum) return 'Preencha pelo menos uma medida.';
  if (vazio(d.pa_sistolica) !== vazio(d.pa_diastolica)) return 'Pressão: preencha a sistólica e a diastólica.';
  if (!vazio(d.pa_sistolica) && num(d.pa_sistolica) <= num(d.pa_diastolica)) return 'Pressão: a sistólica deve ser maior que a diastólica.';
  return '';
}

function descreverSinais(d) {
  const partes = [];
  if (!vazio(d.pa_sistolica)) partes.push(`PA ${d.pa_sistolica}/${d.pa_diastolica}`);
  if (!vazio(d.fc)) partes.push(`FC ${d.fc}`);
  if (!vazio(d.fr)) partes.push(`FR ${d.fr}`);
  if (!vazio(d.temperatura)) partes.push(`T ${String(d.temperatura).replace('.', ',')} °C`);
  if (!vazio(d.spo2)) partes.push(`SpO₂ ${d.spo2}%`);
  if (!vazio(d.glicemia)) partes.push(`Glic ${d.glicemia}`);
  if (!vazio(d.dor)) partes.push(`Dor ${d.dor}`);
  return 'Sinais vitais: ' + partes.join(' · ');
}

const RODAPE_REGISTRO = [
  { nome: 'responsavel_id', rotulo: 'Responsável', tipo: 'responsavel', meia: true },
  { nome: 'data_hora', rotulo: 'Quando', tipo: 'datahora', meia: true },
  { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
];

const FORMULARIOS = {
  sinais: { titulo: 'Sinais vitais', icone: '❤️', acao: 'registrar_sinais', conferir: conferirSinais, descrever: descreverSinais, campos: [
    { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
    { nome: 'pa_sistolica', rotulo: 'PA sistólica', tipo: 'numero', unidade: 'mmHg', meia: true },
    { nome: 'pa_diastolica', rotulo: 'PA diastólica', tipo: 'numero', unidade: 'mmHg', meia: true },
    { nome: 'fc', rotulo: 'Freq. cardíaca', tipo: 'numero', unidade: 'bpm', meia: true },
    { nome: 'fr', rotulo: 'Freq. respiratória', tipo: 'numero', unidade: 'irpm', meia: true },
    { nome: 'temperatura', rotulo: 'Temperatura', tipo: 'numero', unidade: '°C', passo: '0.1', meia: true },
    { nome: 'spo2', rotulo: 'Saturação', tipo: 'numero', unidade: '%', meia: true },
    { nome: 'glicemia', rotulo: 'Glicemia', tipo: 'numero', unidade: 'mg/dL', meia: true },
    { nome: 'dor', rotulo: 'Dor (0 a 10)', tipo: 'botoes', opcoes: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] },
    ...RODAPE_REGISTRO,
  ] },
  hidrico: { titulo: 'Balanço hídrico', icone: '💧', acao: 'registrar_hidrico',
    conferir: (d) => (!d.sentido ? 'Marque Entrada ou Saída.' : !d.tipo ? 'Escolha o tipo.'
      : (vazio(d.volume_ml) || !(num(d.volume_ml) > 0 && num(d.volume_ml) <= 5000)) ? 'Volume: informe em ml (1 a 5000).' : ''),
    descrever: (d) => `Hídrico: ${d.sentido} ${d.volume_ml} ml (${d.tipo})`,
    campos: [
    { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
    { nome: 'sentido', rotulo: 'Entrada ou saída', tipo: 'botoes', opcoes: ['Entrada', 'Saída'] },
    { nome: 'tipo', rotulo: 'Tipo', tipo: 'lista', opcoes: LISTAS.tipoHidrico, meia: true },
    { nome: 'volume_ml', rotulo: 'Volume', tipo: 'numero', unidade: 'ml', meia: true },
    ...RODAPE_REGISTRO,
  ] },
  evacuacao: { titulo: 'Evacuação', icone: '🚽', acao: 'registrar_evacuacao',
    conferir: (d) => (!d.bristol ? 'Marque a escala de Bristol (1 a 7).' : !d.quantidade ? 'Marque a quantidade.' : ''),
    descrever: (d) => `Evacuação: Bristol ${d.bristol} · ${d.quantidade}` + (d.cor ? ` · ${d.cor}` : ''),
    campos: [
    { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
    { nome: 'bristol', rotulo: 'Escala de Bristol', tipo: 'botoes', opcoes: ['1', '2', '3', '4', '5', '6', '7'],
      ajuda: '1 = bolinhas duras · 4 = normal · 7 = líquida' },
    { nome: 'quantidade', rotulo: 'Quantidade', tipo: 'botoes', opcoes: ['Pequena', 'Média', 'Grande'] },
    { nome: 'cor', rotulo: 'Cor', tipo: 'lista', opcoes: LISTAS.corFezes },
    ...RODAPE_REGISTRO,
  ] },
  medicamento: { titulo: 'Remédio', icone: '💊', campos: [
    { nome: 'nome', rotulo: 'Nome', exemplo: 'Ex.: Losartana' },
    { nome: 'concentracao_valor', rotulo: 'Concentração', tipo: 'numero', meia: true, exemplo: '50' },
    { nome: 'concentracao_unidade', rotulo: 'Unidade', tipo: 'lista', opcoes: LISTAS.unidadeConc, meia: true },
    { nome: 'por_quantidade', rotulo: 'Por', tipo: 'numero', valor: '1', meia: true },
    { nome: 'por_unidade', rotulo: 'Unidade', tipo: 'lista', opcoes: LISTAS.porUnidade, meia: true },
    { nome: 'forma', rotulo: 'Forma', tipo: 'lista', opcoes: LISTAS.forma },
    { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
  ] },
  prescricao: { titulo: 'Prescrição', icone: '📝', campos: [
    { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
    { nome: 'medicamento_id', rotulo: 'Remédio', tipo: 'lista', opcoes: ['(lista dos remédios ativos)'] },
    { nome: 'tipo', rotulo: 'Tipo', tipo: 'botoes', opcoes: ['Regular', 'Esporádica'], ajuda: 'Esporádica = “se necessário”, sem horários' },
    { nome: 'dose', rotulo: 'Dose', tipo: 'numero', meia: true },
    { nome: 'unidade', rotulo: 'Unidade', tipo: 'lista', opcoes: LISTAS.unidadeDose, meia: true },
    { nome: 'via', rotulo: 'Via', tipo: 'lista', opcoes: LISTAS.via },
    { nome: 'posologia', rotulo: 'Orientação', exemplo: 'Ex.: 12/12h; se febre ≥ 37,8 °C' },
    { nome: 'horarios', rotulo: 'Horários', exemplo: 'Ex.: 08:00, 20:00', ajuda: 'Só na Regular' },
    { nome: 'data_inicio', rotulo: 'Início', tipo: 'date', meia: true },
    { nome: 'data_fim', rotulo: 'Fim', tipo: 'date', meia: true, ajuda: 'Vazio = uso contínuo' },
    { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
  ] },
  equipe: { titulo: 'Pessoa da equipe', icone: '👤', campos: [
    { nome: 'nome', rotulo: 'Nome' },
    { nome: 'funcao', rotulo: 'Função', tipo: 'lista', opcoes: LISTAS.funcao },
    { nome: 'especialidade_id', rotulo: 'Especialidade', tipo: 'lista', opcoes: ['(lista de especialidades)'], ajuda: 'Só para Médico(a) e Terapeuta' },
  ] },
};

// ---------------------------------------------------------------- Registrar e Cadastros (cadastros ainda são moldes)

function menuDeBotoes(tela, titulo, chaves, nota) {
  preencher($(tela), 
    el('h2', { class: 'titulo-secao' }, titulo),
    el('div', { class: 'grade-botoes' }, chaves.map((k) => el('button', { class: 'botao-tela', type: 'button',
      onclick: () => { preencher($(tela), formulario(FORMULARIOS[k], () => DESENHAR[tela]())); window.scrollTo(0, 0); } },
    el('span', { class: 'icone' }, FORMULARIOS[k].icone), FORMULARIOS[k].titulo))),
    nota ? el('p', { class: 'nota' }, nota) : null,
  );
}

function desenharRegistrar() {
  if (!estado) return;
  menuDeBotoes('tela-registrar', 'Registrar', ['sinais', 'hidrico', 'evacuacao'],
    estado.pode_registrar ? null : 'Seu perfil só pode ver.');
}

function desenharCadastros() {
  if (!estado) return;
  menuDeBotoes('tela-cadastros', 'Cadastros (só admin)', ['medicamento', 'prescricao', 'equipe'],
    'Molde. Cada cadastro terá a lista dos ativos e o botão Novo. Nada é apagado: desativar e criar outro.');
}

// ---------------------------------------------------------------- Histórico e Escala (moldes)

function desenharHistorico() {
  if (!estado) return;
  const v = comFila(estado);
  const feitas = v.hoje.filter((d) => d.status !== 'Pendente');
  const filtros = ['Tudo', 'Doses', 'Sinais', 'Hídrico', 'Evacuação'];
  preencher($('tela-historico'), 
    el('h2', { class: 'titulo-secao' }, 'Histórico (últimos 15 dias)'),
    el('div', { class: 'chips' }, filtros.map((f, i) => el('button', { type: 'button', class: 'chip' + (i ? '' : ' ativo') }, f))),
    el('h3', { class: 'dia' }, `Hoje, ${v.data}`),
    el('div', { class: 'cartao resumo-dia' },
      el('div', {}, el('strong', {}, 'Saldo hídrico: '), '— ml (entradas − saídas)'),
      el('div', {}, el('strong', {}, 'Evacuações: '), '—'),
      el('div', {}, el('strong', {}, 'Sinais: '), '— (destaques fora do normal em vermelho)')),
    el('div', { class: 'lista' }, feitas.length
      ? feitas.map((d) => el('div', { class: 'linha-hist' }, el('span', {}, d.dada || d.prevista),
        el('span', {}, `${ICONES[d.status] || ''} ${d.remedio} · ${d.dose}`), el('span', { class: 'nota' }, d.responsavel)))
      : el('p', { class: 'nota' }, 'Nenhuma dose registrada hoje.')),
    el('h3', { class: 'dia' }, 'Dias anteriores'),
    el('p', { class: 'nota' }, 'Molde: aqui vêm os outros dias, agrupados, com o botão Corrigir para quem pode.'),
  );
}

function desenharEscala() {
  if (!estado) return;
  const p = estado.plantao;
  const dias = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(Date.now() + i * 864e5);
    dias.push(d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' }));
  }
  preencher($('tela-escala'), 
    el('h2', { class: 'titulo-secao' }, 'Escala'),
    el('div', { class: 'cartao' }, el('strong', {}, `Agora (${p.turno.toLowerCase()}): `),
      p.pessoas.length ? p.pessoas.map((x) => x.nome).join(', ') : 'ninguém na escala'),
    el('h3', { class: 'dia' }, 'Próximos 7 dias'),
    el('div', { class: 'lista' }, dias.map((d) => el('div', { class: 'cartao linha-escala' },
      el('strong', {}, d),
      el('div', {}, '☀️ Diurno: —'),
      el('div', {}, '🌙 Noturno: —'),
      el('div', { class: 'nota' }, 'Atendimentos: —'),
      ehAdmin() ? el('button', { class: 'btn-link', type: 'button', onclick: () => avisar('Molde: a troca entra na etapa da Escala.', 3) }, 'Trocar') : null))),
    el('p', { class: 'nota' }, 'Molde: os nomes vêm da aba escala na etapa da Escala.'),
  );
}

// ---------------------------------------------------------------- início

(async function iniciar() {
  if (!lerSessao()) return mostrarLogin();
  const guardado = lerJson(CH_HOJE, null);
  if (guardado) {           // mostra na hora a última lista guardada e atualiza por trás
    estado = guardado.r;
    mostrarUsuario(estado.usuario);
    mostrarTela('tela-hoje');
  }
  const r = await carregarHoje(!!guardado);
  if (!guardado) {
    if (!r) return mostrarLogin('Sem conexão com o servidor. Tente de novo.');
    if (!r.ok && !r.sair) return mostrarLogin(r.erro);
  }
  processarFila();
})();
