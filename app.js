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
const CH_HISTORICO = 'saudepai.historico';
const CH_ESCALA = 'saudepai.escala';
const CH_RELATORIO = 'saudepai.relatorio';
const CH_REL_HIDRICO = 'saudepai.relatorio_hidrico';
const CH_ABA_REL = 'saudepai.relatorio_aba';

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
    return true;
  } catch (e) { return false; /* navegador sem armazenamento, ou cheio */ }
}
const lerSessao = () => lerTexto(CH_SESSAO);

// ---------------------------------------------------------------- comunicação com o servidor

/** Chama uma ação do servidor. Sem cabeçalhos extras para o navegador não fazer pré-verificação (CORS). */
async function chamar(acao, dados = {}) {
  const controle = new AbortController();
  const limite = setTimeout(() => controle.abort(), acao === 'lote' ? 2 * ESPERA_MAX_MS : ESPERA_MAX_MS);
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

const LOTE = ['registrar_dose', 'dose_esporadica', 'registrar_sinais', 'registrar_hidrico', 'registrar_evacuacao', 'registrar_baixa'];
const MAX_FALHAS = 15;       // erro do servidor seguidas vezes no mesmo registro: vai para "Não salvos"

// Se o aparelho não consegue guardar (armazenamento cheio ou bloqueado), as listas ficam na memória até o app fechar.
const soNaMemoria = {};
const lerLista = (chave) => soNaMemoria[chave] || lerJson(chave, []);
function gravarLista(chave, lista) {
  if (gravarJson(chave, lista.length ? lista : null)) delete soNaMemoria[chave];
  else soNaMemoria[chave] = lista;
}
const fila = () => lerLista(CH_FILA);
const recusados = () => lerLista(CH_RECUSADOS);
const mudarNaFila = (uids, mudar) => gravarLista(CH_FILA, fila().map((x) => (uids.includes(x.uid) ? { ...x, ...mudar(x) } : x)));

function novoUid() {
  return (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
}

/** Guarda o registro no aparelho e envia em segundo plano. "Salvo" só aparece quando a planilha confirma. */
function enfileirar(acao, dados, descricao) {
  const item = { uid: novoUid(), acao, dados, descricao, criado: Date.now(), tentativas: 0, erro: '', saiu: false };
  item.dados.uid = item.uid;
  gravarLista(CH_FILA, [...fila(), item]);
  const n = fila().length;
  avisar(soNaMemoria[CH_FILA] ? '⬆ Enviando… Este aparelho está sem espaço para guardar: não feche o app até aparecer “Salvo”.'
    : `⬆ Enviando ${n > 1 ? n + ' registros' : ''}… espere o “Salvo”.`.replace(' …', '…'));
  atualizarIndicador();
  processarFila();
  return item;
}

/** Devolve um "não salvo" para a fila (mesmo uid: se já tinha sido gravado, o servidor não repete). */
function tentarDeNovo(uid) {
  const item = recusados().find((x) => x.uid === uid);
  if (!item) return;
  gravarLista(CH_FILA, [...fila(), { ...item, tentativas: 0, falhas: 0, erro: '', saiu: true }]);
  gravarLista(CH_RECUSADOS, recusados().filter((x) => x.uid !== uid));
  avisar('⬆ Enviando… espere o “Salvo”.');
  atualizarIndicador();
  processarFila();
}

/** Telas que releem quando um envio chega à planilha: [buscar, redesenhar]. Outros arquivos acrescentam as suas. */
const RELER = {
  'tela-historico': [() => carregarHistorico(), () => desenharHistorico()],
  'tela-escala': [() => carregarEscala(), () => desenharEscala()],
  'tela-relatorios': [() => carregarRelatorio(), () => {}],
};
let processando = false;
let reenvio = null;
let emVoo = [];            // uids do pedido que está no ar

/** O que vai para o servidor: quando a pessoa salvou e se este registro já tinha sido enviado (fila de versão antiga: talvez). */
const paraEnvio = (item) => ({ ...item.dados, uid: item.uid, criado: item.criado, reenvio: item.saiu !== false });

/** Os próximos a enviar: os registros comuns do começo da fila vão juntos, se o servidor aceita; o resto, um a um. */
function proximoGrupo(itens) {
  const max = (estado && estado.lote) || 1;
  let n = 0;
  while (n < max && n < itens.length && LOTE.includes(itens[n].acao)) n++;
  return itens.slice(0, Math.max(1, n));
}

async function processarFila() {
  if (processando || !lerSessao()) return;
  processando = true;
  clearTimeout(reenvio);
  let ultimaTela = null;
  let recarregar = false;
  let chegou = false;       // algo foi gravado: o Histórico aberto se atualiza
  let recusou = false;
  let caiu = false;
  const adiados = new Set();   // o servidor falhou neles agora: ficam para a próxima passada
  try {
    for (;;) {
      const pendentes = fila().filter((x) => !adiados.has(x.uid));
      if (!pendentes.length) break;
      const grupo = proximoGrupo(pendentes);
      const junto = grupo.length > 1;
      const uids = grupo.map((x) => x.uid);
      const envios = grupo.map((x) => ({ acao: x.acao, dados: paraEnvio(x) }));
      mudarNaFila(uids, () => ({ saiu: true }));
      emVoo = uids;
      let r;
      try {
        r = junto ? await chamar('lote', { itens: envios }) : await chamar(envios[0].acao, envios[0].dados);
      } catch (err) {
        if (grupo.some((x) => !x.tentativas)) avisar('Sem conexão: guardado neste aparelho, ainda NÃO está na planilha. Abra o app com internet para enviar.', 10);
        mudarNaFila(uids, (x) => ({ tentativas: x.tentativas + 1, erro: 'Sem conexão. Tentando de novo…' }));
        caiu = true;
        break;
      }
      if (!r.ok && r.sair) { avisar(''); return; }   // sessão venceu: a fila espera o próximo login
      if (junto && !r.ok && r.erro === 'Ação desconhecida.') { estado.lote = 0; continue; }   // servidor antigo
      if (junto ? r.tela : r.hoje) ultimaTela = junto ? r.tela : r;     // dose: já vem a tela Hoje atualizada
      const resultados = junto && r.ok ? r.resultados : grupo.map(() => r);
      grupo.forEach((item, i) => {
        const x = resultados[i] || { adiado: true };
        if (x.adiado) return;                         // não deu tempo neste pedido: vai no próximo
        if (x.ok) {
          chegou = true;
          if (x.repetido) recarregar = true;
        } else if ((x.tente || /^Erro no servidor/.test(x.erro)) && (item.falhas || 0) + 1 < MAX_FALHAS) {
          adiados.add(item.uid);
          mudarNaFila([item.uid], (y) => ({ tentativas: y.tentativas + 1, falhas: (y.falhas || 0) + 1, erro: 'A planilha estava ocupada. Tentando de novo…' }));
          return;
        } else {
          gravarLista(CH_RECUSADOS, [...recusados(), { ...item, saiu: true, erro: x.erro, quando: Date.now() }]);
          avisar('Um registro NÃO foi salvo: ' + x.erro + ' (toque em “não salvo”, no alto)', 12);
          recarregar = recusou = true;
        }
        gravarLista(CH_FILA, fila().filter((y) => y.uid !== item.uid));
      });
    }
    if (caiu || adiados.size) reenvio = setTimeout(processarFila, REENVIO_MS);
    if (adiados.size && !caiu && !recusou) avisar('A planilha está ocupada: guardado neste aparelho, o app tenta de novo sozinho.', 6);
    else if (chegou && !caiu && !recusou) avisar('✓ Salvo na planilha', 3);
  } finally {
    processando = false;
    emVoo = [];
    atualizarIndicador();
  }
  if (recarregar && !caiu) carregarHoje(true);
  else if (ultimaTela) receberHoje(ultimaTela);
  // Histórico e Escala abertos: relê depois que algo chegou à planilha; senão só redesenha (contagem de pendentes).
  const reler = RELER[telaAtual];
  if (reler && !caiu && (chegou || recarregar)) reler[0]();
  else if (reler && !$(telaAtual).querySelector('form')) reler[1]();
}

/**
 * O app foi para segundo plano ou está fechando: manda de uma vez o que ainda espera a vez. O pedido termina mesmo com
 * a página fechada; ninguém lê a resposta, então o registro continua na fila e é conferido na volta (o uid evita repetir).
 */
function despacharAoSair() {
  if (!lerSessao() || !estado || !estado.lote) return;
  const espera = fila().filter((x) => LOTE.includes(x.acao) && !emVoo.includes(x.uid));
  for (let i = 0; i < espera.length; i += estado.lote) {
    const grupo = espera.slice(i, i + estado.lote);
    const dados = { itens: grupo.map((x) => ({ acao: x.acao, dados: paraEnvio(x) })) };
    mudarNaFila(grupo.map((x) => x.uid), () => ({ saiu: true }));
    try {
      fetch(API_URL, { method: 'POST', keepalive: true, body: JSON.stringify({ acao: 'lote', dados, sessao: lerSessao() }) }).catch(() => {});
    } catch (e) { /* fica na fila */ }
  }
}
document.addEventListener('visibilitychange', () => { if (document.hidden) despacharAoSair(); else processarFila(); });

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
  for (const f of filhos.flat(Infinity)) if (f !== null && f !== undefined && f !== '' && f !== false) e.append(f);
  return e;
}

/** Troca o conteúdo de um elemento, ignorando partes vazias (null/false). */
function preencher(alvo, ...filhos) {
  alvo.replaceChildren(...filhos.flat(Infinity).filter((f) => f !== null && f !== undefined && f !== false && f !== ''));
}

/** "aaaa-MM-ddTHH:mm" do horário local, para o campo datetime-local. */
function agoraLocal() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
const horaDe = (d) => new Date(d).toTimeString().slice(0, 5);
const diaHora = (d) => `${new Date(d).toLocaleDateString('pt-BR').slice(0, 5)} às ${horaDe(d)}`;
const ehAdmin = () => estado && estado.usuario.perfil === 'admin';

// ---------------------------------------------------------------- navegação

const DESENHAR = {
  'tela-hoje': () => estado && desenharHoje(estado),
  'tela-registrar': () => desenharRegistrar(),
  'tela-historico': () => { limparHistorico(); desenharHistorico(); carregarHistorico(); },   // mostra o guardado e atualiza por trás
  'tela-escala': () => { desenharEscala(); carregarEscala(); },
  'tela-cadastros': () => { desenharCadastros(); carregarCadastros(); },
  'tela-relatorios': () => { desenharGraficos(); carregarRelatorio(); },
  'tela-estoque': () => { desenharEstoque(); carregarEstoque(); },
  'tela-envios': () => desenharEnvios(),
  'tela-menu': () => desenharMenuGrade(),
};

// Cada tela tem um endereço próprio (…/app-pai/#escala), na mesma página: o "voltar" do aparelho volta de tela
// em vez de sair do app, e a fila de envio e os dados em memória continuam (não recarrega nada).
const ENDERECO = {
  'tela-hoje': 'hoje', 'tela-registrar': 'registrar', 'tela-historico': 'historico',
  'tela-escala': 'escala', 'tela-cadastros': 'cadastros', 'tela-envios': 'envios', 'tela-relatorios': 'relatorio',
  'tela-menu': 'menu',
  'tela-estoque': 'estoque',
};
const telaDoEndereco = () => (location.hash === '#graficos' ? 'tela-relatorios'   // nome até a 0.21.0
  : Object.keys(ENDERECO).find((t) => location.hash === '#' + ENDERECO[t]));

function mostrarTela(id) {
  if (id === 'tela-cadastros' && !ehAdmin()) id = 'tela-hoje';
  telaAtual = id;
  for (const t of document.querySelectorAll('main > section')) t.hidden = t.id !== id;
  for (const b of document.querySelectorAll('#menu button, #dlg-menu [data-tela]')) b.classList.toggle('ativo', b.dataset.tela === id);
  $('menu').hidden = false;
  $('btn-menu').hidden = false;
  document.querySelector('main').classList.toggle('largo', id === 'tela-cadastros');   // cartões lado a lado
  document.querySelector('main').classList.toggle('medio', id === 'tela-relatorios');  // gráficos mais largos
  if (location.hash !== '#' + ENDERECO[id]) history.replaceState(history.state, '', '#' + ENDERECO[id]);
  if (DESENHAR[id]) DESENHAR[id]();
  window.scrollTo(0, 0);
}

/** Menu: troca o endereço; o 'hashchange' mostra a tela. Com formulário aberto, o endereço novo toma o lugar dele. */
function irPara(id) {
  const alvo = '#' + ENDERECO[id];
  if (location.hash === alvo) { camadaAberta = null; mostrarTela(id); }
  else if (history.state && history.state.camada) location.replace(alvo);
  else location.hash = alvo;
}

window.addEventListener('hashchange', () => {
  camadaAberta = null;
  if (!lerSessao() || !estado) return;     // sem login: fica no login
  mostrarTela(telaDoEndereco() || 'tela-hoje');
});

// Formulário ou janela aberta por cima da tela ("camada"): ganha um passo no histórico do navegador, para o
// "voltar" do aparelho fechar só ela.
let camadaAberta = null;

/** Abre a camada; devolve a função que o app usa para fechá-la (Voltar, Salvar), que também desfaz o passo. */
/**
 * Pergunta sim/não numa janela do app (no lugar do confirm() do navegador, que não dá para colorir).
 * Devolve uma promessa: true = sim. Esc, o "voltar" do aparelho ou o botão vermelho = não.
 */
function perguntar({ titulo, texto, sim = 'Confirmar', nao = 'Cancelar', perigo = false }) {
  const dlg = $('dlg-pergunta');
  dlg.classList.toggle('perigo', perigo);   // apagar: o "sim" fica vermelho e o "não" neutro
  $('pergunta-titulo').textContent = titulo;
  $('pergunta-texto').textContent = texto || '';
  $('pergunta-sim').textContent = sim;
  $('pergunta-nao').textContent = nao;
  dlg.returnValue = '';
  return new Promise((resolver) => {
    dlg.addEventListener('close', () => resolver(dlg.returnValue === 'sim'), { once: true });
    dlg.showModal();
  });
}

function abrirCamada(fechar) {
  if (!(history.state && history.state.camada)) history.pushState({ camada: true }, '');
  camadaAberta = fechar;
  return function fecharPeloApp(...args) {
    if (camadaAberta === fechar) {
      camadaAberta = null;
      if (history.state && history.state.camada) history.back();
    }
    return fechar(...args);
  };
}

window.addEventListener('popstate', () => {
  if ($('dlg-pergunta').open) $('dlg-pergunta').close('nao');   // "voltar" com a pergunta aberta = não
  if (history.state && history.state.camada) return;
  const fechar = camadaAberta;
  camadaAberta = null;
  if (fechar) fechar();                    // "voltar" do aparelho com formulário aberto: fecha o formulário
});

for (const b of document.querySelectorAll('#menu button')) {
  b.addEventListener('click', () => irPara(b.dataset.tela));
}

// Menu lateral (0.22.0): abre por cima ("camada": o voltar do aparelho fecha); escolher uma tela fecha e vai.
let fecharMenu = null;
function abrirMenu() {
  $('gaveta-quem').textContent = estado && estado.usuario ? estado.usuario.nome : '';
  fecharMenu = abrirCamada(() => { if ($('dlg-menu').open) $('dlg-menu').close(); });
  $('dlg-menu').showModal();
}
$('btn-menu').addEventListener('click', abrirMenu);
$('gaveta-fechar').addEventListener('click', () => fecharMenu && fecharMenu());
$('dlg-menu').addEventListener('cancel', (ev) => { ev.preventDefault(); if (fecharMenu) fecharMenu(); });   // Esc
$('dlg-menu').addEventListener('click', (ev) => { if (ev.target === $('dlg-menu') && fecharMenu) fecharMenu(); });   // fora
for (const b of document.querySelectorAll('#dlg-menu [data-tela]')) {
  b.addEventListener('click', () => {
    if (b.dataset.tela === telaAtual) return fecharMenu();   // já está nela: só fecha
    $('dlg-menu').close();          // a camada do menu dá lugar ao endereço da tela (como num formulário)
    irPara(b.dataset.tela);
  });
}
$('conexao').addEventListener('click', () => irPara('tela-envios'));

// Página Menu (botão "Menu" embaixo): as mesmas telas do menu lateral, em grade de botões quadrados.
// Sai da lista do menu lateral, então respeita o perfil do mesmo jeito (Cadastros só para o admin).
function desenharMenuGrade() {
  const itens = [...document.querySelectorAll('#dlg-menu [data-tela]')].filter((b) => !b.hidden);
  preencher($('tela-menu'),
    el('h2', { class: 'titulo-secao' }, 'Menu'),
    el('div', { class: 'grade-menu' }, itens.map((b) => el('button', { class: 'botao-menu', type: 'button',
      onclick: () => irPara(b.dataset.tela) },
    el('span', { class: 'icone' }, b.querySelector('span').textContent), b.textContent.replace(b.querySelector('span').textContent, '')))));
}

// ---------------------------------------------------------------- login

function mostrarSo(id) {
  document.querySelector('main').classList.remove('largo');
  for (const t of document.querySelectorAll('main > section')) t.hidden = t.id !== id;
}

function mostrarLogin(mensagem = '', aviso = '') {
  telaAtual = 'tela-hoje';
  camadaAberta = null;
  $('quem').hidden = true;
  $('menu').hidden = true;
  $('btn-menu').hidden = true;
  if ($('dlg-menu').open) $('dlg-menu').close();
  $('login-erro').textContent = mensagem;
  $('login-aviso').textContent = aviso;
  mostrarSo('tela-login');
  ($('login-usuario').value ? $('login-senha') : $('login-usuario')).focus();
}

// "Mostrar senha": a caixinha diz quais campos alterna (data-mostra="id1 id2")
document.addEventListener('change', (ev) => {
  const ids = ev.target.dataset && ev.target.dataset.mostra;
  if (!ids) return;
  for (const id of ids.split(' ')) $(id).type = ev.target.checked ? 'text' : 'password';
});

function esconderSenhas(form) {
  for (const c of form.querySelectorAll('[data-mostra]')) {
    c.checked = false;
    c.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

// ---------------------------------------------------------------- refazer a senha

let fecharSenha = () => mostrarLogin();

$('btn-refazer').addEventListener('click', () => {
  $('form-senha').reset();
  esconderSenhas($('form-senha'));
  $('senha-erro').textContent = '';
  mostrarSo('tela-senha');
  fecharSenha = abrirCamada((aviso = '') => mostrarLogin('', aviso));   // o "voltar" do aparelho volta ao login
  $('senha-email').focus();
});

$('btn-senha-voltar').addEventListener('click', () => fecharSenha());

$('form-senha').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const erro = $('senha-erro');
  const senha = $('senha-nova').value;
  erro.textContent = '';
  if (senha.length < 6) { erro.textContent = 'A senha precisa ter pelo menos 6 caracteres.'; return; }
  if (senha !== $('senha-nova2').value) { erro.textContent = 'As duas senhas não são iguais.'; return; }
  const botao = ev.submitter || ev.target.querySelector('button[type=submit]');
  botao.disabled = true;
  botao.textContent = 'Salvando…';
  try {
    // não entra na fila: precisa da internet na hora, para dizer se deu certo
    const r = await chamar('refazer_senha', {
      email: $('senha-email').value.trim(),
      data_nascimento: $('senha-nascimento').value,
      senha,
      senha2: $('senha-nova2').value,
    });
    if (!r.ok) { erro.textContent = r.erro; return; }
    ev.target.reset();
    esconderSenhas(ev.target);
    $('login-usuario').value = r.usuario || '';
    $('login-senha').value = '';
    fecharSenha('Senha trocada. Entre com a nova senha.');
  } catch (err) {
    erro.textContent = 'Sem conexão com o servidor. ' + err.message;
  } finally {
    botao.disabled = false;
    botao.textContent = 'Salvar nova senha';
  }
});

function mostrarUsuario(u) {
  $('quem-nome').textContent = u.nome;
  $('quem').hidden = false;
  for (const b of document.querySelectorAll('#menu [data-admin], #dlg-menu [data-admin]')) b.hidden = u.perfil !== 'admin';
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
  const nr = recusados().length;
  const partes = [n ? `${n} registro(s) ainda não enviado(s)` : '', nr ? `${nr} registro(s) não salvo(s)` : ''].filter(Boolean);
  if (partes.length && !(await perguntar({
    titulo: 'Sair do app?',
    texto: `Há ${partes.join(' e ')} neste aparelho. Se sair agora, eles se perdem. Toque em “Ficar” e depois no aviso do alto da tela para resolver.`,
    sim: 'Sair mesmo assim', nao: 'Ficar', perigo: true,
  }))) return;
  try { await chamar('sair'); } catch (e) { /* sai do aparelho mesmo sem internet */ }
  for (const ch of [CH_SESSAO, CH_HOJE, CH_HISTORICO, CH_ESCALA, CH_RELATORIO, CH_REL_HIDRICO]) gravarJson(ch, null);
  gravarLista(CH_FILA, []);
  gravarLista(CH_RECUSADOS, []);
  gravarJson('saudepai.cuidados', null);   // orientações e documentos (cuidados.js)
  if (typeof cuidados !== 'undefined') cuidados = null;
  gravarJson('saudepai.estoque', null);          // estoque e medicamentos do Relatório (0.23.0)
  gravarJson('saudepai.relatorio_med', null);
  estoqueDados = null;
  relMed = null;
  relatorio = null;
  relHidrico = null;
  escalaDados = null;
  estado = null;
  historico = null;
  pacienteHist = '';
  cad.dados = null;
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
  const px = v.proximo_plantao;   // servidor antigo não manda
  $('proximo-plantao').textContent = px
    ? `Próximo: ${px.turno.toLowerCase()} ${px.data} às ${px.inicio} — ${px.pessoas.length ? px.pessoas.map((x) => x.nome).join(', ') : 'ninguém na escala'}`
    : '';

  $('hoje-data').textContent = v.data;

  // três sub-abas: o que já foi registrado, o que passou da hora e o que ainda vem
  const grupos = {
    administradas: v.hoje.filter((d) => d.status !== 'Pendente').map((d) => [d, false]),
    atrasadas: [...v.atrasadas.map((d) => [d, true]), ...v.hoje.filter((d) => d.status === 'Pendente' && d.atrasada).map((d) => [d, false])],
    aadministrar: v.hoje.filter((d) => d.status === 'Pendente' && !d.atrasada).map((d) => [d, false]),
  };
  if (!hojeAba || !(hojeAba in grupos)) hojeAba = grupos.atrasadas.length ? 'atrasadas' : 'aadministrar';
  $('hoje-abas').replaceChildren(...ABAS_HOJE.map(([chave, rotulo]) => el('button', {
    class: 'chip' + (chave === hojeAba ? ' ativo' : '') + (chave === 'atrasadas' && grupos.atrasadas.length ? ' alerta' : ''),
    type: 'button', role: 'tab', 'aria-selected': chave === hojeAba ? 'true' : 'false',
    onclick: () => { hojeAba = chave; desenharHoje(estado); },
  }, `${rotulo} (${grupos[chave].length})`)));
  const lista = grupos[hojeAba];
  $('lista-hoje').replaceChildren(
    ...(lista.length ? lista.map(([d, deOutroDia]) => cartaoDose(d, deOutroDia)) : [el('p', { class: 'nota' }, VAZIO_HOJE[hojeAba])]),
  );
  $('btn-esporadica').hidden = !(v.pode_registrar && v.esporadicas.length);
  const guardado = lerJson(CH_HOJE, null);
  $('hoje-atualizado').textContent = guardado ? `Atualizado às ${horaDe(guardado.quando)}.` : '';
}

const ICONES = { Administrado: '✅', Recusado: '🚫', 'Não administrado': '❌' };
const ABAS_HOJE = [['administradas', 'Administradas'], ['atrasadas', 'Atrasadas'], ['aadministrar', 'A administrar']];
const VAZIO_HOJE = {
  administradas: 'Nenhuma dose registrada hoje ainda.',
  atrasadas: 'Nenhuma dose atrasada. ✓',
  aadministrar: 'Nenhuma dose por administrar hoje.',
};
let hojeAba = null;   // sub-aba escolhida; sem escolha, abre em Atrasadas (se houver) ou A administrar

function cartaoDose(d, deOutroDia) {
  const pendente = d.status === 'Pendente';
  const icone = pendente ? (d.atrasada ? '⚠️' : '⏳') : ICONES[d.status] || '';
  const hora = d.esporadica ? d.dada : (deOutroDia ? d.prevista_dia.slice(0, 5) + ' ' : '') + d.prevista;   // "08/12 21:00"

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
      el('button', { class: 'btn-dei', type: 'button', onclick: () => abrirDose('dei', d) }, '✓ Administrado'),
      el('button', { class: 'btn-naodei', type: 'button', onclick: () => abrirDose('naodei', d) }, '✗ Não administrado'),
    ));
  }
  return cartao;
}

$('btn-atualizar').addEventListener('click', () => carregarHoje());
$('btn-esporadica').addEventListener('click', () => abrirDose('esporadica'));

// ---------------------------------------------------------------- formulário da dose

let modoDose = null; // { tipo: 'dei' | 'naodei' | 'esporadica', dose? }

function sugerirResponsavel() {
  if (!ehAdmin()) return estado.usuario.equipe_id || '';   // enfermagem registra só em seu nome
  const ultimo = lerTexto(CH_RESPONSAVEL);
  const noPlantao = estado.plantao.pessoas.map((p) => p.id);
  const naEquipe = (id) => estado.equipe.some((e) => e.id === id);
  if (ultimo && noPlantao.includes(ultimo)) return ultimo;
  if (noPlantao.length && naEquipe(noPlantao[0])) return noPlantao[0];
  if (ultimo && naEquipe(ultimo)) return ultimo;
  return '';
}

/** Admin escolhe qualquer pessoa; enfermagem só aparece ela mesma (o servidor confere de novo). */
function opcoesEquipe() {
  if (!ehAdmin()) {
    const eu = estado.equipe.find((e) => e.id === estado.usuario.equipe_id);
    return [eu ? el('option', { value: eu.id }, eu.nome)
      : el('option', { value: '' }, 'Seu usuário não está ligado à equipe: fale com o admin')];
  }
  return [el('option', { value: '' }, 'Escolha…'), ...estado.equipe.map((e) => el('option', { value: e.id }, e.nome))];
}

function abrirDose(tipo, dose) {
  modoDose = { tipo, dose };
  const esporadica = tipo === 'esporadica';

  $('dose-titulo').textContent = { dei: 'Registrar administração', naodei: 'Dose não administrada', esporadica: 'Dose esporádica' }[tipo];
  $('dose-detalhe').textContent = esporadica ? 'Medicamento “se necessário”. Escreva o motivo.'
    : `${dose.remedio} · ${dose.dose} · previsto ${dose.prevista_dia} ${dose.prevista}`;

  $('dose-situacao').hidden = tipo !== 'naodei';
  for (const r of document.querySelectorAll('input[name="situacao"]')) r.checked = false;

  $('lbl-prescricao').hidden = !esporadica;
  $('dose-quantidade').hidden = true;   // aparece quando escolhe o medicamento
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
  $('dose-hora-rotulo').textContent = tipo === 'naodei' ? 'Hora do ocorrido' : 'Hora da administração';
  $('dose-hora-ajuda').textContent = tipo === 'naodei'
    ? 'Já vem com a hora de agora. Ajuste se foi antes.'
    : 'Já vem com a hora de agora. Ajuste se administrou antes.';
  $('dose-erro').textContent = '';
  $('dlg-dose').showModal();
  fecharDose = abrirCamada(() => $('dlg-dose').close());
}

let fecharDose = () => $('dlg-dose').close();
$('dose-cancelar').addEventListener('click', () => fecharDose());
// Fechou sozinha (tecla Esc ou o "voltar" do Android fechando a janela): desfaz o passo no histórico.
$('dlg-dose').addEventListener('close', () => fecharDose());

$('dose-prescricao').addEventListener('change', () => {
  const p = estado.esporadicas.find((x) => x.id === $('dose-prescricao').value);
  $('dose-detalhe').textContent = p && p.posologia ? 'Orientação: ' + p.posologia : 'Medicamento “se necessário”. Escreva o motivo.';
  // 0.23.0: quantidade da prescrição já preenchida; muda se deu mais ou menos (ex.: 40 → 60 gotas)
  const comQtd = !!(p && p.dose !== undefined);
  $('dose-quantidade').hidden = !comQtd;
  if (!comQtd) return;
  $('dose-qtd').value = p.dose;
  const unidades = p.unidades && p.unidades.length ? p.unidades : [p.unidade];
  $('dose-unidade').replaceChildren(...unidades.map((u) => el('option', { value: u }, u)));
  $('dose-unidade').value = p.unidade;
  $('dose-qtd-ajuda').textContent = `Prescrito: ${doseTexto(p.dose, p.unidade)}. Deu outra quantidade? É só mudar.`;
});

/** As mesmas regras do servidor, para avisar na hora (o servidor confere de novo). */
/** Plantão de um momento contado em sequência (2 por dia: 07h–19h e 19h–07h); a diferença = plantões que passaram. */
function indicePlantao(d) {
  const inicio = new Date(d.getTime() - 7 * 3600000);   // 07:00 vira 00:00: cada metade do dia é um plantão
  return (Date.UTC(inicio.getFullYear(), inicio.getMonth(), inicio.getDate()) / 864e5) * 2 + (inicio.getHours() >= 12 ? 1 : 0);
}

function conferirHora(dataHora, observacao, exigirMotivoAtraso = true) {
  const quando = new Date(dataHora);
  if (isNaN(quando)) return 'Hora inválida.';
  const atraso = Date.now() - quando.getTime();
  if (atraso < -5 * 60000) return 'A hora não pode estar no futuro.';
  if (atraso > 48 * 3600000 && !ehAdmin()) return 'Mais de 48 h atrás: só um admin pode lançar.';
  if (exigirMotivoAtraso && indicePlantao(quando) < indicePlantao(new Date()) && !observacao) {
    return 'Lançado depois da troca de plantão: escreva o motivo do atraso na observação.';
  }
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
    if (!dados.prescricao_id) return erro('Escolha o medicamento.');
    const p = estado.esporadicas.find((x) => x.id === dados.prescricao_id);
    descricao = `Dose esporádica: ${p.texto}`;
    if (!$('dose-quantidade').hidden) {
      const q = Number(String($('dose-qtd').value).replace(',', '.'));
      if (!(q > 0)) return erro('Informe a quantidade dada (maior que zero).');
      dados.dose = String(q);
      dados.unidade = $('dose-unidade').value;
      if (String(q) !== String(p.dose) || dados.unidade !== p.unidade) descricao += ` · dada: ${doseTexto(q, dados.unidade)}`;
    }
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
  fecharDose();
  desenharHoje(estado);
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
      el('p', { class: 'nota' }, 'O que você registra fica guardado neste aparelho até chegar à planilha; os outros só veem depois disso. '
        + 'Sem internet, o app tenta de novo sozinho enquanto estiver aberto.'),
    ),
    el('h2', { class: 'titulo-secao' }, `Aguardando envio (${f.length})`),
    f.length
      ? el('div', { class: 'lista' }, f.map((i) => el('div', { class: 'cartao item-envio' },
        el('strong', {}, i.descricao),
        el('div', { class: 'nota' }, `Registrado em ${diaHora(i.criado)}` + (i.tentativas ? ` · ${i.tentativas} tentativa(s)` : '')),
        i.erro ? el('div', { class: 'nota' }, i.erro) : null)))
      : el('p', { class: 'nota' }, 'Nada pendente: tudo foi salvo na planilha.'),
    f.length ? el('button', { class: 'btn-grande espaco-acima', type: 'button', onclick: () => { avisar('Enviando…', 2); processarFila(); } }, 'Enviar agora') : null,
    rec.length ? el('h2', { class: 'titulo-secao alerta' }, `Não salvos (${rec.length})`) : null,
    rec.length ? el('p', { class: 'nota' }, 'Estes registros não estão na planilha. Veja o motivo: dá para tentar de novo ou registrar outra vez com o dado certo.') : null,
    rec.length ? el('div', { class: 'lista' }, rec.map((i) => el('div', { class: 'cartao item-envio item-recusado' },
      el('strong', {}, i.descricao),
      el('div', { class: 'nota' }, `Registrado em ${diaHora(i.criado)} · motivo: ${i.erro}`),
      el('button', { class: 'btn-link', type: 'button', onclick: () => tentarDeNovo(i.uid) }, 'Tentar de novo'), ' · ',
      el('button', { class: 'btn-link', type: 'button', onclick: () => {
        gravarLista(CH_RECUSADOS, recusados().filter((x) => x.uid !== i.uid));
        atualizarIndicador();
        desenharEnvios();
      } }, 'Já conferi, dispensar')))) : null,
  );
}

// ---------------------------------------------------------------- formulários (moldes)

const LISTAS = {
  funcao: ['Técnico(a) de enfermagem', 'Enfermeiro(a)', 'Cuidador(a)', 'Familiar', 'Médico(a)', 'Terapeuta'],
};

/** Um campo de formulário a partir de uma descrição curta. */
function campo(c) {
  const id = 'f-' + c.nome;
  if (c.tipo === 'fixo') return el('input', { type: 'hidden', name: c.nome, value: c.valor });   // valor que o formulário já sabe
  let entrada;
  switch (c.tipo) {
    case 'numero':
      entrada = el('input', { id, name: c.nome, type: 'number', inputmode: 'decimal', step: c.passo || 'any', min: c.min, max: c.max, value: c.valor });
      break;
    case 'lista':
      entrada = el('select', { id, name: c.nome }, c.semEscolha ? null : el('option', { value: '' }, 'Escolha…'),
        (typeof c.opcoes === 'function' ? c.opcoes() : c.opcoes).map((o) => (typeof o === 'string' ? el('option', { value: o }, o) : el('option', { value: o.valor }, o.texto))));
      break;
    case 'botoes': {
      // com descricoes: um botão por linha, o número e ao lado o que ele quer dizer
      const ops = typeof c.opcoes === 'function' ? c.opcoes() : c.opcoes;
      entrada = el('div', { class: 'grupo-botoes' + (c.descricoes ? ' vertical' : ops.length > 4 ? ' muitos' : '') },
        ops.map((o, i) => el('label', {}, el('input', { type: 'radio', name: c.nome, value: o }),
          c.descricoes ? el('span', {}, el('strong', {}, o), el('span', {}, c.descricoes[i])) : el('span', {}, o))));
      break;
    }
    case 'dias':
      // dias da semana pelo nome (Domingo … Sábado); marca um ou vários; vai como "Terça, Quinta"
      entrada = el('div', { class: 'grupo-botoes dias' }, DIAS_SEMANA.map((dia) => el('label', {},
        el('input', { type: 'checkbox', name: c.nome, value: dia, 'data-grupo': '1' }), el('span', {}, dia))));
      break;
    case 'multi': {
      // várias opções de uma lista (ex.: funções do medicamento); vai como "Pressão arterial, Dor"
      const ops = typeof c.opcoes === 'function' ? c.opcoes() : c.opcoes;
      entrada = ops.length
        ? el('div', { class: 'grupo-botoes dias' }, ops.map((o) => el('label', {},
          el('input', { type: 'checkbox', name: c.nome, value: o, 'data-grupo': '1' }), el('span', {}, o))))
        : el('p', { class: 'nota' }, 'Nenhuma opção cadastrada ainda.');
      break;
    }
    case 'marcas':
      // caixas independentes (marca uma, várias ou nenhuma); cada uma grava "Sim"/"Não" no próprio nome
      entrada = el('div', { class: 'grupo-botoes marcas' },
        c.opcoes.map((o) => el('label', {}, el('input', { type: 'checkbox', name: o.nome, value: 'Sim' }), el('span', {}, o.texto))));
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
    case 'secao':
      return el('div', { class: 'secao-form' }, el('h3', {}, c.rotulo), c.ajuda ? el('span', { class: 'ajuda' }, c.ajuda) : null);
    case 'info':   // só mostra (não vai no envio); spec.aoMudar troca o texto (ex.: a unidade do estoque)
      return el('div', { class: 'campo campo-info' }, el('span', {}, c.rotulo), el('strong', { id }, c.valor || '—'),
        c.ajuda ? el('span', { class: 'ajuda' }, c.ajuda) : null);
    default:
      entrada = el('input', { id, name: c.nome, type: c.tipo || 'text', value: c.valor, placeholder: c.exemplo, autocomplete: c.autocomplete });
  }
  const rotulo = c.rotulo + (c.unidade ? ` (${c.unidade})` : '');
  const grupo = c.tipo === 'botoes' || c.tipo === 'marcas' || c.tipo === 'dias' || c.tipo === 'multi';
  const cx = el(grupo ? 'fieldset' : 'label', { class: 'campo' + (c.meia ? ' meia' : ''), 'data-se': c.se },
    grupo ? el('legend', {}, rotulo) : rotulo,
    entrada,
    c.ajuda ? el('span', { class: 'ajuda' }, c.ajuda) : null);
  if (c.tipo === 'responsavel') setTimeout(() => { entrada.value = sugerirResponsavel(); });
  return cx;
}

/**
 * Formulário a partir da descrição. Com `acao`, grava pela fila; sem, é molde (Salvar só avisa).
 * `inicial`: valores para já vir preenchido (correção). `spec.salvar(form, erro, voltar)` troca o salvar padrão.
 */
function formulario(spec, aoVoltar, inicial = null) {
  const voltar = abrirCamada(aoVoltar);
  const grava = !!spec.acao;
  const podeSalvar = !grava || estado.pode_registrar;
  const form = el('form', { class: 'cartao formulario', novalidate: true },
    el('div', { class: 'form-topo' },
      el('button', { class: 'btn-link', type: 'button', onclick: voltar }, '← Voltar'),
      el('h2', {}, spec.titulo)),
    spec.nota ? el('p', { class: 'nota' }, spec.nota) : null,
    el('div', { class: 'grade' }, spec.campos.map(campo)),
    el('p', { class: 'erro', role: 'alert' }),
    podeSalvar ? el('button', { class: 'btn-grande', type: 'submit' }, 'Salvar') : null,
    !podeSalvar ? el('p', { class: 'nota centro-texto' }, 'Seu perfil só pode ver.') : null,
    !grava ? el('p', { class: 'nota centro-texto' }, 'Molde para revisar os campos — ainda não grava.') : null,
    spec.extra ? spec.extra(voltar) : null);
  // Partes com "se": só aparecem com a marca ligada (ex.: Bristol só com Fezes); escondidas não vão no envio.
  // "nome=valor": só com aquela opção marcada (ex.: onde, só com local = Fora de casa).
  const mostrarPartes = () => form.querySelectorAll('[data-se]').forEach((x) => {
    const [nome, valor] = x.dataset.se.split('=');
    const m = form.elements[nome];
    x.hidden = valor === undefined ? !(m && m.checked) : !(m && m.value === valor);
  });
  const mudou = () => { mostrarPartes(); if (spec.aoMudar) spec.aoMudar(form); };
  form.addEventListener('change', mudou);
  mudou();
  // Depois da sugestão de responsável de campo(), que também roda num setTimeout.
  if (inicial) setTimeout(() => { preencherForm(form, inicial); mudou(); });
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!grava) return avisar('Molde: o salvar entra na próxima etapa.', 4);
    const erroEl = form.querySelector('.erro');
    const erro = (t) => { erroEl.textContent = t; erroEl.scrollIntoView({ block: 'center' }); };
    (spec.salvar || salvarRegistro)(form, erro, voltar, spec);
  });
  return form;
}

function preencherForm(form, valores) {
  for (const [k, v] of Object.entries(valores)) {
    const c = form.elements[k];
    if (!c || v === undefined || v === null) continue;
    const grupo = c instanceof RadioNodeList ? (c[0] && c[0].dataset.grupo ? [...c] : null) : c.dataset && c.dataset.grupo ? [c] : null;
    if (grupo) {   // grupo de caixas (dias, funções): "Terça, Quinta"
      const marcados = String(v).split(',').map((x) => x.trim());
      for (const x of grupo) x.checked = marcados.includes(x.value);
    } else if (c.type === 'checkbox') c.checked = v === 'Sim';
    else c.value = v;   // em grupo de botões (rádio), marca a opção
  }
}

/** Valores do formulário: caixa = "Sim"/"Não"; o que está escondido (parte de uma marca desligada) não vai. */
function dadosDoForm(form) {
  const d = {};
  for (const e of form.elements) {
    if (!e.name || e.disabled || e.closest('[hidden]') || ['submit', 'button'].includes(e.type)) continue;
    if (e.type === 'checkbox' && e.dataset.grupo) {   // vários marcados no mesmo nome, na ordem da tela
      d[e.name] = [d[e.name], e.checked ? e.value : ''].filter(Boolean).join(', ');
    } else if (e.type === 'checkbox') d[e.name] = e.checked ? 'Sim' : 'Não';
    else if (e.type === 'radio') { if (e.checked) d[e.name] = String(e.value).trim(); }
    else d[e.name] = String(e.value).trim();
  }
  return d;
}

function salvarRegistro(form, erro, voltar, spec) {
  const d = dadosDoForm(form);
  if (estado.varios_pacientes && !d.paciente_id) return erro('Escolha o paciente.');
  const problema = spec.conferir(d) || (!d.responsavel_id ? 'Escolha o responsável.' : '')
    || conferirHora(d.data_hora, d.observacao, false);
  if (problema) return erro(problema);

  const pac = estado.varios_pacientes ? ` (${(estado.pacientes.find((p) => p.id === d.paciente_id) || {}).nome || ''})` : '';
  gravarTexto(CH_RESPONSAVEL, d.responsavel_id);
  enfileirar(spec.acao, d, spec.descrever(d) + pac);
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
  // um embaixo do outro: lado a lado, no celular, a data e hora do "Quando" ficava cortada
  { nome: 'responsavel_id', rotulo: 'Responsável', tipo: 'responsavel' },
  { nome: 'data_hora', rotulo: 'Quando', tipo: 'datahora' },
  { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
];

/** Tipos de hídrico do sentido (Cadastros → Auxiliares); na correção, o tipo antigo entra mesmo se desativado. */
const tiposHidrico = (sentido) => (atual) => {
  const nomes = ((estado && estado.tipos_hidrico) || []).filter((t) => t.sentido === sentido).map((t) => t.nome);
  return atual && !nomes.includes(atual) ? [...nomes, atual] : nomes;
};

const formHidrico = (sentido, titulo, icone) => ({ titulo, icone, acao: 'registrar_hidrico',
  conferir: (d) => (!d.tipo ? 'Escolha o tipo.'
    : (vazio(d.volume_ml) || !(num(d.volume_ml) > 0 && num(d.volume_ml) <= 5000)) ? 'Volume: informe em ml (1 a 5000).' : ''),
  descrever: (d) => `Hídrico: ${d.sentido} ${d.volume_ml} ml (${d.tipo})`,
  campos: [
    { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
    { nome: 'sentido', tipo: 'fixo', valor: sentido },
    { nome: 'tipo', rotulo: sentido === 'Entrada' ? 'O que entrou' : 'O que saiu', tipo: 'lista', opcoes: tiposHidrico(sentido),
      ajuda: 'Falta um tipo? O admin cadastra em Cadastros → Auxiliares → Tipos de hídrico.' },
    { nome: 'volume_ml', rotulo: 'Volume', tipo: 'numero', unidade: 'ml' },
    ...RODAPE_REGISTRO,
  ] });

const BRISTOL = [
  'Caroços duros e separados, difíceis de evacuar',
  'Formato de salsicha, mas encaroçada',
  'Salsicha com rachaduras na superfície',
  'Salsicha ou cobra, lisa e macia (normal)',
  'Pedaços macios com bordas definidas',
  'Pedaços moles, bordas irregulares (pastosa)',
  'Aquosa, sem pedaços sólidos (líquida)',
];

/** "150" → "150 g"; registro antigo em texto fica como está. */
const gramas = (q) => (/^\d+$/.test(String(q)) ? `${q} g` : String(q || ''));

/** Listas da evacuação (Cadastros → Auxiliares); na correção, o valor antigo entra mesmo se desativado. */
const PADRAO_LISTA = { locais_evacuacao: ['Aparelho sanitário', 'Cama'],
  cores_fezes: ['Marrom', 'Amarelada', 'Esverdeada', 'Escura/Preta', 'Clara/Esbranquiçada', 'Com sangue'] };
const listaDoHoje = (chave) => (atual) => {
  const nomes = (estado && estado[chave]) || PADRAO_LISTA[chave];   // Hoje ainda sem a lista (antes da 0.17.0)
  return atual && !nomes.includes(atual) ? [...nomes, atual] : nomes;
};

function conferirEvacuacao(d) {
  if (!d.local) return 'Marque onde foi.';
  if (d.massagem !== 'Sim' && d.tem_gases !== 'Sim' && d.fezes !== 'Sim') return 'Marque o que houve: massagem, gases ou fezes.';
  if (d.tem_gases === 'Sim' && !d.gases) return 'Gases: marque pouco, médio ou muito.';
  if (d.fezes !== 'Sim') return '';
  if (!d.bristol) return 'Marque a escala de Bristol (1 a 7).';
  if (vazio(d.quantidade) || !(num(d.quantidade) > 0 && num(d.quantidade) <= 2000)) return 'Quantidade: informe em gramas (1 a 2000).';
  return '';
}

/** "Cama · massagem · gases médio · Bristol 4 · 100 g · Marrom" (registro antigo, sem local: só as fezes). */
function textoEvacuacao(v) {
  return [v.local, v.massagem === 'Sim' ? 'massagem' : '', v.gases ? 'gases ' + v.gases.toLowerCase() : '',
    v.bristol ? `Bristol ${v.bristol} · ${gramas(v.quantidade)}` + (v.cor ? ` · ${v.cor}` : '') : '']
    .filter(Boolean).join(' · ');
}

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
  entrada: formHidrico('Entrada', 'Entrada hídrica', '🥤'),
  saida: formHidrico('Saída', 'Saída hídrica', '🚻'),
  // um episódio: onde + o que houve (massagem, gases, fezes) em qualquer combinação (0.17.0)
  evacuacao: { titulo: 'Evacuação', icone: '🚽', acao: 'registrar_evacuacao',
    conferir: conferirEvacuacao,
    descrever: (d) => 'Evacuação: ' + textoEvacuacao(d.fezes === 'Sim' ? d : { ...d, bristol: '' }),
    campos: [
    { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
    { nome: 'local', rotulo: 'Onde', tipo: 'botoes', opcoes: listaDoHoje('locais_evacuacao') },
    { nome: '_houve', rotulo: 'O que houve (toque em um ou mais)', tipo: 'marcas',
      opcoes: [{ nome: 'massagem', texto: 'Massagem' }, { nome: 'tem_gases', texto: 'Gases' }, { nome: 'fezes', texto: 'Fezes' }] },
    { nome: 'gases', rotulo: 'Gases', tipo: 'botoes', opcoes: ['Pouco', 'Médio', 'Muito'], se: 'tem_gases' },
    { nome: 'bristol', rotulo: 'Escala de Bristol', tipo: 'botoes', opcoes: ['1', '2', '3', '4', '5', '6', '7'], descricoes: BRISTOL, se: 'fezes' },
    { nome: 'quantidade', rotulo: 'Quantidade aproximada', tipo: 'numero', unidade: 'g', passo: '1', min: 1, max: 2000,
      ajuda: 'Estimativa no olho: 50 g, 100 g, 200 g…', se: 'fezes' },
    { nome: 'cor', rotulo: 'Cor', tipo: 'lista', opcoes: listaDoHoje('cores_fezes'), se: 'fezes' },
    ...RODAPE_REGISTRO,
  ] },
  // 0.25.0: baixa manual de medicação — escolhe o remédio, vê em que o estoque é contado e diz quanto foi dado
  baixa: { titulo: 'Baixa de medicação', icone: '💊', acao: 'registrar_baixa',
    conferir: (d) => (!d.medicamento_id ? 'Escolha o medicamento.'
      : (vazio(d.quantidade) || !(num(d.quantidade) > 0 && num(d.quantidade) <= 10000)) ? 'Quantidade: informe quanto foi dado (maior que zero).' : ''),
    descrever: (d) => {
      const m = medEstoque(d.medicamento_id);
      return `Baixa: ${m ? m.nome : d.medicamento_id} · ${doseTexto(String(d.quantidade).replace('.', ','), m ? m.unidade : '')}`;
    },
    aoMudar: (form) => {
      const m = medEstoque(form.elements.medicamento_id && form.elements.medicamento_id.value);
      const unidade = m ? m.unidade : form.dataset.unidadeOriginal || '';
      const info = form.querySelector('#f-_unidade');
      if (info) info.textContent = unidade || '—';
      const q = form.querySelector('#f-quantidade');
      if (q) q.placeholder = unidade ? `em ${unidade}` : '';
    },
    campos: [
      { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'paciente' },
      { nome: 'medicamento_id', rotulo: 'Medicamento', tipo: 'lista', opcoes: (atual) => {
        const lista = ((estado && estado.medicamentos_estoque) || []).map((m) => ({ valor: m.id, texto: m.nome }));
        return atual && !lista.some((o) => o.valor === atual) ? [...lista, { valor: atual, texto: 'O de antes (sem estoque controlado agora)' }] : lista;
      }, ajuda: 'Só aparecem os medicamentos com estoque controlado (Cadastros → Medicamentos → “Estoque contado em”).' },
      { nome: '_unidade', rotulo: 'Controlado em:', tipo: 'info' },
      { nome: 'quantidade', rotulo: 'Quantidade dada', tipo: 'numero', min: 0,
        ajuda: 'Na unidade acima. Aceita fração (ex.: 0,5). Sai do estoque na hora.' },
      ...RODAPE_REGISTRO,
    ] },
};

/** Medicamento com estoque controlado (lista que vem com a tela Hoje): { id, nome, unidade }. */
const medEstoque = (id) => ((estado && estado.medicamentos_estoque) || []).find((m) => m.id === id) || null;

// ---------------------------------------------------------------- Registrar

function menuDeBotoes(tela, titulo, chaves, nota) {
  preencher($(tela), 
    el('h2', { class: 'titulo-secao' }, titulo),
    el('div', { class: 'grade-botoes' }, chaves.filter((k) => FORMULARIOS[k]).map((k) => el('button', { class: 'botao-tela', type: 'button',
      onclick: () => { if (FORMULARIOS[k].abrir) return FORMULARIOS[k].abrir(); preencher($(tela), formulario(FORMULARIOS[k], () => DESENHAR[tela]())); window.scrollTo(0, 0); } },
    el('span', { class: 'icone' }, FORMULARIOS[k].icone), FORMULARIOS[k].titulo))),
    nota ? el('p', { class: 'nota' }, nota) : null,
  );
}

function desenharRegistrar() {
  if (!estado) return;
  menuDeBotoes('tela-registrar', 'Registrar', ['sinais', 'entrada', 'saida', 'evacuacao', 'corpo', 'baixa'],   // corpo: vem do corpo.js
    estado.pode_registrar ? null : 'Seu perfil só pode ver.');
}


// ---------------------------------------------------------------- Cadastros (só admin): ver, novo, editar, desativar
//
// Cada cadastro é descrito uma vez em CAD_UI; a tela (cartões, busca, filtros, ordem) e o formulário saem daí.
// Nada é apagado: "Desativar" tira das listas e dá para reativar. Os dados ficam só na memória (admin, com internet).

const FUNCOES_ATENDIMENTO = ['Médico(a)', 'Terapeuta'];
const DIAS_SEMANA = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

let cad = { dados: null, quando: 0, aba: 'medicamento', busca: '', situacao: 'Ativos', filtros: {}, ordem: {}, desc: {} };
let pedidoCad = 0;

/** Princípio ativo com a concentração: "carmelose sódica 5 mg/ml" · "Losartana 50 mg" — igual ao servidor. */
function textoPrincipio(m) {
  return (m.principio_ativo || m.nome) + textoConcentracao(m);
}
function textoConcentracao(m) {
  let conc = m.concentracao_valor ? ` ${m.concentracao_valor} ${m.concentracao_unidade}` : '';
  if (conc && m.por_unidade && !['comprimido', 'cápsula'].includes(m.por_unidade)) {
    conc += '/' + (m.por_quantidade && String(m.por_quantidade) !== '1' ? m.por_quantidade + ' ' : '') + m.por_unidade;
  }
  return conc;
}
/** "Acu Fresh (carmelose sódica 5 mg/ml)"; se o nome é o próprio princípio ativo, só "Simeticona 75 mg/ml". */
function textoRemedio(m) {
  const igual = String(m.principio_ativo || m.nome).toLowerCase() === String(m.nome).toLowerCase();
  return igual ? m.nome + textoConcentracao(m) : `${m.nome} (${textoPrincipio(m)})`;
}
/** "2 gotas", "1 gota", "1,5 comprimido", "10 ml": o plural é só na tela; a planilha guarda a unidade como está na lista. */
function doseTexto(dose, unidade) {
  const n = parseFloat(String(dose).replace(',', '.'));
  let u = String(unidade || '');
  if (n >= 2 && u.length > 2 && /^[a-zà-ú]+$/.test(u)) {
    u = /ão$/.test(u) ? u.replace(/ão$/, 'ões') : /[aeioêé]$/.test(u) ? u + 's' : u;
  }
  return `${dose ?? ''} ${u}`.trim();
}
function nomeCad(tabela, id) {
  const l = ((cad.dados && cad.dados[tabela]) || []).find((x) => x.id === id);
  if (!l) return id || '';
  return tabela === 'medicamento' ? textoRemedio(l) : l.nome;
}

/** Opções de uma lista de outro cadastro: só os ativos (+ o atual, se ficou inativo, para não sumir na edição). */
function opcoesCad(tabela, atual, filtro = () => true) {
  return ((cad.dados && cad.dados[tabela]) || [])
    .filter((l) => (l.ativo && filtro(l)) || l.id === atual)
    .map((l) => ({ valor: l.id, texto: nomeCad(tabela, l.id) + (l.ativo ? '' : ' (inativo)') }))
    .sort((a, b) => a.texto.localeCompare(b.texto, 'pt-BR'));
}

/** Nomes ativos de uma ou mais listas, na ordem da aba (+ o atual, se saiu da lista, para não sumir na edição). */
function nomesLista(tabelas, atual) {
  const nomes = [];
  for (const t of tabelas) {
    for (const l of (cad.dados && cad.dados[t]) || []) if (l.ativo && !nomes.includes(l.nome)) nomes.push(l.nome);
  }
  if (atual && !nomes.includes(atual)) nomes.push(atual);
  return nomes;
}

/** Cadastro de uma lista simples (só o nome), no grupo Auxiliares. */
const listaSimples = (titulo, singular, icone, nota) => ({
  titulo, singular, icone, nota, feminino: true, auxiliar: true, cartao: (l) => l.nome,
  campos: [{ nome: 'nome', rotulo: 'Nome', ordenar: true }],
});

/** Filtros fixos do registro do corpo: os mesmos do servidor (CORPO_REGIOES e CORPO_TIPOS). */
const REGIOES_CORPO = ['Cabeça e rosto', 'Pescoço', 'Peito e barriga', 'Costas', 'Quadril e íntimas', 'Braço e mão', 'Perna e pé', 'Corpo todo'];
const TIPOS_CORPO = ['Pele', 'Ferida ou batida', 'Inchaço ou caroço', 'Saiu algo', 'Dor ou sensação', 'Movimento e força', 'Funcionamento', 'Estado geral'];

const CAD_UI = {
  medicamento: {
    titulo: 'Medicamentos', singular: 'medicamento', icone: '💊', cartao: (l) => l.nome,
    campos: [
      { nome: 'nome', rotulo: 'Nome', exemplo: 'Ex.: Acu Fresh', ordenar: true },
      { nome: 'principio_ativo', rotulo: 'Princípio ativo', exemplo: 'Ex.: carmelose sódica', ordenar: true, mostrar: textoPrincipio,
        ajuda: 'O que é medido na concentração abaixo. Se o nome já é o princípio ativo, pode deixar vazio.' },
      { nome: 'concentracao_valor', rotulo: 'Concentração', tipo: 'numero', meia: true, exemplo: '5', ordenar: true, noCartao: true },
      { nome: 'concentracao_unidade', rotulo: 'Unidade de concentração', tipo: 'lista', meia: true, filtro: true, noCartao: true,
        opcoes: (l) => nomesLista(['unidade_concentracao'], l.concentracao_unidade) },
      { nome: 'por_quantidade', rotulo: 'Por', tipo: 'numero', valor: '1', meia: true, noCartao: true },
      { nome: 'por_unidade', rotulo: 'Unidade de apresentação', tipo: 'lista', meia: true, filtro: true, noCartao: true,
        opcoes: (l) => nomesLista(['unidade_apresentacao'], l.por_unidade) },
      { nome: 'forma', rotulo: 'Forma', tipo: 'lista', filtro: true, ordenar: true,
        opcoes: (l) => nomesLista(['forma_farmaceutica'], l.forma),
        ajuda: 'Falta uma unidade ou forma? Cadastre em Auxiliares.' },
      // 0.23.0: função (liga o remédio aos relatórios) e estoque
      { nome: 'funcao', rotulo: 'Função', tipo: 'multi', filtro: true, multi: true,
        opcoes: (l) => nomesLista(['funcao_medicamento'], '').concat(String(l.funcao || '').split(', ')
          .filter((f) => f && !nomesLista(['funcao_medicamento'], '').includes(f))),
        ajuda: 'Para que serve (pode marcar mais de uma). Liga o remédio aos relatórios: ex.: Pressão arterial → Sinais vitais. '
          + 'Falta uma função? Cadastre em Auxiliares → Funções.' },
      { nome: '_secao_estoque', tipo: 'secao', rotulo: 'Estoque',
        ajuda: 'Deixe vazio para não controlar. Comprimido, cápsula, sachê: baixa sozinha a cada dose dada (quando a dose da '
          + 'prescrição está na mesma unidade). Gotas e líquidos: conte em frasco e lance "acabou um frasco" na tela Estoque.' },
      { nome: 'estoque_unidade', rotulo: 'Estoque contado em', tipo: 'lista', meia: true, filtro: true,
        opcoes: (l) => nomesLista(['unidade_apresentacao'], l.estoque_unidade),
        ajuda: 'Trocar depois não converte o saldo: faça uma contagem.' },
      { nome: 'estoque_minimo', rotulo: 'Estoque mínimo', tipo: 'numero', meia: true, noCartao: true,
        ajuda: 'Abaixo disso, aparece como “baixo”.' },
      { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
    ],
  },
  prescricao: {
    titulo: 'Prescrições', singular: 'prescrição', feminino: true, icone: '📝',
    nota: 'Mudar paciente, medicamento, tipo, dose, unidade, via ou horários cria uma nova versão que vale a partir de hoje; '
      + 'a antiga é desativada e fica no histórico.',
    cartao: (l) => `${nomeCad('medicamento', l.medicamento_id)} — ${doseTexto(l.dose, l.unidade)}`,
    campos: [
      { nome: 'paciente_id', rotulo: 'Paciente', tipo: 'lista', ref: 'paciente', opcoes: (l) => opcoesCad('paciente', l.paciente_id), filtro: true, ordenar: true },
      { nome: 'medicamento_id', rotulo: 'Medicamento', tipo: 'lista', ref: 'medicamento', opcoes: (l) => opcoesCad('medicamento', l.medicamento_id), filtro: true, ordenar: true },
      { nome: 'tipo', rotulo: 'Tipo', tipo: 'botoes', opcoes: ['Regular', 'Esporádica'], ajuda: 'Esporádica = “se necessário”, sem horários', filtro: true },
      { nome: 'dose', rotulo: 'Dose', tipo: 'numero', meia: true, ordenar: true },
      { nome: 'unidade', rotulo: 'Unidade', tipo: 'lista', meia: true, filtro: true,
        opcoes: (l) => nomesLista(['unidade_apresentacao', 'unidade_concentracao'], l.unidade) },
      { nome: 'via', rotulo: 'Via', tipo: 'lista', filtro: true, opcoes: (l) => nomesLista(['via_administracao'], l.via),
        ajuda: 'Falta uma via ou unidade? Cadastre em Auxiliares.' },
      { nome: 'horarios', rotulo: 'Horários', exemplo: 'Ex.: 08:00, 20:00', ajuda: 'Só na Regular', ordenar: true },
      { nome: 'posologia', rotulo: 'Orientação', exemplo: 'Ex.: 12/12h; se febre ≥ 37,8 °C' },
      { nome: 'data_inicio', rotulo: 'Início', tipo: 'date', meia: true, ordenar: true },
      { nome: 'data_fim', rotulo: 'Fim', tipo: 'date', meia: true, ajuda: 'Vazio = uso contínuo', ordenar: true },
      { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
    ],
  },
  equipe: {
    titulo: 'Equipe', singular: 'pessoa', feminino: true, icone: '👤', cartao: (l) => l.nome,
    campos: [
      { nome: 'nome', rotulo: 'Nome', ordenar: true },
      { nome: 'funcao', rotulo: 'Função', tipo: 'lista', opcoes: LISTAS.funcao, filtro: true, ordenar: true },
      { nome: 'especialidade_id', rotulo: 'Especialidade', tipo: 'lista', ref: 'especialidade', opcoes: (l) => opcoesCad('especialidade', l.especialidade_id),
        ajuda: 'Só para Médico(a) e Terapeuta', filtro: true },
      { nome: 'email', rotulo: 'E-mail', tipo: 'email', ajuda: 'Com a data de nascimento, deixa a pessoa refazer a senha sozinha.' },
      { nome: '_secao_acesso', tipo: 'secao', rotulo: 'Acesso ao app',
        ajuda: 'Deixe o usuário vazio para quem não entra no app (ex.: médico). O login compartilhado do tablet continua pelo menu da planilha.' },
      { nome: 'usuario', rotulo: 'Usuário (login)', acesso: true, meia: true, exemplo: 'Ex.: ana.silva', autocomplete: 'off',
        mostrar: (l) => (l.usuario ? `${l.usuario} · ${l.perfil}${l.acesso_ativo === false ? ' (sem acesso)' : ''}` : '') },
      { nome: 'perfil', rotulo: 'Perfil', tipo: 'lista', acesso: true, meia: true, filtro: true, noCartao: true, opcoes: [
        { valor: 'enfermagem', texto: 'Enfermagem — registra' },
        { valor: 'leitura', texto: 'Leitura — só vê' },
        { valor: 'admin', texto: 'Admin — tudo, até cadastros' }] },
      { nome: 'data_nascimento', rotulo: 'Data de nascimento', tipo: 'date', acesso: true, meia: true, noCartao: true },
      { nome: 'senha', rotulo: 'Senha', tipo: 'password', acesso: true, meia: true, noCartao: true, autocomplete: 'new-password',
        ajuda: 'Pessoa nova: obrigatória (mín. 6). Editando: vazio = mantém a atual.' },
    ],
  },
  paciente: {
    titulo: 'Pacientes', singular: 'paciente', icone: '🧓', cartao: (l) => l.nome,
    campos: [
      { nome: 'nome', rotulo: 'Nome', ordenar: true },
      { nome: 'data_nascimento', rotulo: 'Nascimento', tipo: 'date', ordenar: true },
      { nome: 'observacao', rotulo: 'Observação', tipo: 'area', ajuda: 'Alergias, diagnósticos' },
    ],
  },
  especialidade: {
    titulo: 'Especialidades', singular: 'especialidade', feminino: true, auxiliar: true, icone: '🩺', cartao: (l) => l.nome,
    campos: [{ nome: 'nome', rotulo: 'Nome', ordenar: true }],
  },
  agenda_recorrente: {
    titulo: 'Atendimentos fixos', singular: 'atendimento fixo', icone: '🔁',
    nota: 'Entram sozinhos na Escala, 30 dias à frente. Mudar profissional, local ou horário cria uma nova versão; '
      + 'a antiga é desativada e os atendimentos futuros dela são cancelados. Mudar os dias ou a repetição ajusta a Escala '
      + 'daqui para frente.',
    cartao: (l) => `${nomeCad('equipe', l.profissional_id)} — ${l.dia_semana} ${l.hora_inicio}`,
    campos: [
      { nome: 'profissional_id', rotulo: 'Profissional', tipo: 'lista', ref: 'equipe', filtro: true, ordenar: true,
        opcoes: (l) => opcoesCad('equipe', l.profissional_id, (e) => FUNCOES_ATENDIMENTO.includes(e.funcao)) },
      { nome: 'dia_semana', rotulo: 'Dias da semana', tipo: 'dias', filtro: true, multi: true, ordenar: true,
        ajuda: 'Toque em um ou mais dias.' },
      { nome: 'frequencia', rotulo: 'Repetir', tipo: 'lista', semEscolha: true, filtro: true,
        opcoes: ['Semanal', 'Quinzenal', 'A cada 3 semanas', 'A cada 4 semanas'],
        ajuda: 'Quinzenal e as outras contam as semanas a partir de "A partir de".' },
      { nome: 'local', rotulo: 'Local', tipo: 'botoes', opcoes: ['Em casa', 'Fora de casa'], filtro: true },
      { nome: 'hora_inicio', rotulo: 'Início', tipo: 'time', meia: true, ordenar: true },
      { nome: 'hora_fim', rotulo: 'Fim', tipo: 'time', meia: true },
      { nome: 'data_inicio', rotulo: 'A partir de', tipo: 'date', meia: true, ordenar: true },
      { nome: 'data_fim', rotulo: 'Até', tipo: 'date', meia: true, ajuda: 'Vazio = sem fim' },
      { nome: 'observacao', rotulo: 'Observação', tipo: 'area' },
    ],
  },
  unidade_concentracao: listaSimples('Unid. de concentração', 'unidade', '⚖️',
    'Quanto de substância: o “600 mg” de “600 mg por sachê”. Nome em uso por um medicamento não muda: cadastre o novo e desative o antigo.'),
  unidade_apresentacao: listaSimples('Unid. de apresentação', 'unidade', '📦',
    'Em que o medicamento vem e é administrado: o “sachê” de “600 mg por sachê” (comprimido, ml, gota…). Também aparece na dose da prescrição.'),
  forma_farmaceutica: listaSimples('Formas', 'forma', '💠', 'Forma do medicamento: comprimido, gotas, granulado…'),
  via_administracao: listaSimples('Vias', 'via', '💧', 'Por onde o medicamento entra: oral, ocular, nasal… Aparece na prescrição.'),
  local_evacuacao: { ...listaSimples('Locais da evacuação', 'local', '📍',
    'Desativar tira da lista; os registros antigos ficam como estão.'), feminino: false },
  cor_fezes: listaSimples('Cores das fezes', 'cor', '🎨', 'Cores que aparecem no campo Cor da evacuação.'),
  funcao_medicamento: {
    titulo: 'Funções', singular: 'função', feminino: true, auxiliar: true, icone: '🎯',
    nota: 'Para que o medicamento serve. O relatório ligado mostra, nele, as doses dos remédios com essa função. '
      + 'Nome em uso não muda: cadastre o novo e desative o antigo.',
    cartao: (l) => l.nome,
    campos: [
      { nome: 'nome', rotulo: 'Nome', exemplo: 'Ex.: Pressão arterial', ordenar: true },
      { nome: 'relatorio', rotulo: 'Relatório ligado', tipo: 'lista', filtro: true, ordenar: true,
        opcoes: ['Evacuação', 'Hídrico', 'Sinais vitais'], ajuda: 'Vazio = só aparece no bloco “Medicamentos por função”.' },
    ],
  },
  corpo_parte: {
    titulo: 'Partes do corpo', singular: 'parte do corpo', feminino: true, icone: '🦶', auxiliar: true,
    nota: 'Nome em uso por um problema do corpo não muda: cadastre o novo e desative o antigo.',
    cartao: (l) => l.nome,
    campos: [
      { nome: 'nome', rotulo: 'Nome', exemplo: 'Ex.: Umbigo', ordenar: true },
      { nome: 'regiao', rotulo: 'Região', tipo: 'lista', filtro: true, ordenar: true, opcoes: REGIOES_CORPO },
      { nome: 'lado', rotulo: 'Tem lado direito e esquerdo', tipo: 'botoes', opcoes: ['Sim', 'Não'] },
    ],
  },
  corpo_problema: {
    titulo: 'Problemas do corpo', singular: 'problema do corpo', icone: '🔎', auxiliar: true,
    nota: 'Desativar tira da lista; os registros antigos ficam como estão.',
    cartao: (l) => l.nome,
    campos: [
      { nome: 'nome', rotulo: 'Nome', exemplo: 'Ex.: Brotoeja', ordenar: true },
      { nome: 'nome_tecnico', rotulo: 'Nome técnico', exemplo: 'Ex.: Miliária', ajuda: 'Opcional. Aparece embaixo do nome e também é achado na busca.' },
      { nome: 'tipo', rotulo: 'Tipo', tipo: 'lista', filtro: true, ordenar: true, opcoes: TIPOS_CORPO },
      { nome: 'onde', rotulo: 'Onde pode aparecer', tipo: 'multi', multi: true, filtro: true,
        opcoes: (l) => [...new Set([...REGIOES_CORPO, ...nomesLista(['corpo_parte']), ...String(l.onde || '').split(', ').filter(Boolean)])],
        ajuda: 'Regiões ou partes. Nada marcado = qualquer lugar.' },
      { nome: 'alerta', rotulo: 'Pode ser urgência', tipo: 'botoes', opcoes: ['Sim', 'Não'], ajuda: 'Sim = o app lembra do SAMU 192 antes de registrar.' },
    ],
  },
  tipo_hidrico: {
    titulo: 'Tipos de hídrico', singular: 'tipo de hídrico', icone: '🥤', auxiliar: true,
    nota: 'O que aparece em "O que entrou" (Entrada hídrica) e "O que saiu" (Saída hídrica). '
      + 'O mesmo nome pode existir nos dois (ex.: Outro).',
    cartao: (l) => `${l.nome} · ${String(l.sentido || '').toLowerCase()}`,
    campos: [
      { nome: 'sentido', rotulo: 'Entrada ou saída', tipo: 'botoes', opcoes: ['Entrada', 'Saída'] },
      { nome: 'nome', rotulo: 'Nome', ordenar: true },
    ],
  },
};

/** O que cada cadastro é: [para que serve, onde aparece, de que outros cadastros depende]. */
const SOBRE_CAD = {
  medicamento: ['Cada remédio da casa: nome, princípio ativo, concentração, função e como se conta o estoque.',
    'Prescrições (qual remédio dar) e, por elas, as doses do Hoje e do Histórico; Estoque; Relatório.',
    'Unid. de concentração, Unid. de apresentação, Formas e Funções.'],
  prescricao: ['O que o médico mandou dar: remédio, dose, via, horários e período. É dela que saem as doses do dia.',
    'Hoje (doses e esporádicas) e Histórico.', 'Pacientes, Medicamentos, Unidades e Vias.'],
  equipe: ['Todas as pessoas que cuidam ou atendem (enfermagem, família, médicos, terapeutas) e o login de quem entra no app.',
    'Responsável de cada registro, Escala e Atendimentos fixos.', 'Especialidades.'],
  paciente: ['Quem recebe os cuidados.', 'Prescrições e todos os registros.', ''],
  agenda_recorrente: ['Atendimentos que se repetem (ex.: fisioterapia toda terça).',
    'Escala: entram sozinhos 30 dias à frente.', 'Equipe (o profissional).'],
  especialidade: ['Área de médicos e terapeutas (Clínica geral, Fisioterapia…).', 'Equipe.', ''],
  unidade_concentracao: ['Unidade de quanto remédio há: mg, mcg, %…', 'Medicamentos (concentração) e dose da Prescrição.', ''],
  unidade_apresentacao: ['Em que o remédio vem e é dado: comprimido, ml, gota, sachê…', 'Medicamentos e dose da Prescrição.', ''],
  forma_farmaceutica: ['Forma do remédio: comprimido, gotas, xarope…', 'Medicamentos.', ''],
  via_administracao: ['Por onde o remédio entra: oral, sonda, ocular…', 'Prescrições e doses.', ''],
  tipo_hidrico: ['O que entra e o que sai no balanço hídrico: água, dieta, urina…',
    'Registrar → Entrada hídrica e Saída hídrica.', ''],
  local_evacuacao: ['Onde foi o episódio: aparelho sanitário, cama…', 'Registrar → Evacuação (campo Onde).', ''],
  cor_fezes: ['Cor das fezes.', 'Registrar → Evacuação (campo Cor).', ''],
  funcao_medicamento: ['Para que o remédio serve: pressão arterial, intestino, dor…',
    'Medicamentos (campo Função) e Relatório (medicamentos ligados).', ''],
  corpo_parte: ['As partes de cada região do corpo: olho, virilha, calcanhar…', 'Corpo (campo Onde).', ''],
  corpo_problema: ['O que pode acontecer no corpo: tosse, brotoeja, inchaço…', 'Corpo (campo O que é), só nos lugares marcados.', 'Partes do corpo.'],
};

/** Texto que a pessoa vê de um campo (nome no lugar do id). */
function mostraCampo(c, l) {
  if (c.mostrar) return c.mostrar(l);
  const v = l[c.nome];
  if (v === undefined || v === null || v === '') return '';
  return c.ref ? nomeCad(c.ref, v) : String(v);
}

/** Valor para ordenar: número, data (aaaammdd), dia da semana na ordem da semana, ou texto. */
function chaveOrdem(c, l) {
  const v = mostraCampo(c, l);
  if (v === '') return null;
  if (c.tipo === 'numero') return Number(v.replace(',', '.'));
  if (c.tipo === 'date') return v.split('/').reverse().join('');
  if (c.nome === 'dia_semana') return DIAS_SEMANA.indexOf(v.split(',')[0].trim());   // pelo primeiro dia
  return v;
}

const semAcento = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

async function carregarCadastros() {
  const meu = ++pedidoCad;
  try {
    const r = await chamar('cadastros');
    if (meu !== pedidoCad) return;
    if (r.ok) {
      cad.dados = r.tabelas;
      cad.quando = Date.now();
    } else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoCad) avisar('Sem conexão. Os cadastros precisam de internet.', 5);
  }
  if (meu === pedidoCad && telaAtual === 'tela-cadastros' && !$('tela-cadastros').querySelector('form')) desenharCadastros();
}

function desenharCadastros() {
  if (!estado) return;
  const ui = CAD_UI[cad.aba];
  const tela = $('tela-cadastros');
  // dois grupos: Principais (o que se cadastra no dia a dia) e Auxiliares (listas usadas pelos principais)
  const auxiliar = !!ui.auxiliar;
  const grupos = el('div', { class: 'chips cad-grupos' }, [['Principais', false], ['Auxiliares', true]].map(([t, aux]) =>
    el('button', {
      class: 'chip' + (aux === auxiliar ? ' ativo' : ''), type: 'button',
      onclick: () => {
        if (aux === auxiliar) return;
        cad.aba = Object.keys(CAD_UI).find((k) => !!CAD_UI[k].auxiliar === aux);
        desenharCadastros();
      },
    }, t)));
  const abas = el('div', {}, grupos, el('div', { class: 'chips' }, Object.entries(CAD_UI)
    .filter(([, u]) => !!u.auxiliar === auxiliar)
    .map(([k, u]) => el('button', {
      class: 'chip' + (k === cad.aba ? ' ativo' : ''), type: 'button',
      onclick: () => { cad.aba = k; desenharCadastros(); },
    }, `${u.icone} ${u.titulo}`))));
  if (!cad.dados) {
    return preencher(tela, el('h2', { class: 'titulo-secao' }, 'Cadastros'), abas, el('p', { class: 'nota' }, 'Carregando…'));
  }

  // filtros e ordem
  const ordenaveis = ui.campos.filter((c) => c.ordenar);
  if (!cad.ordem[cad.aba]) cad.ordem[cad.aba] = ordenaveis[0].nome;
  const filtros = cad.filtros[cad.aba] || (cad.filtros[cad.aba] = {});
  const linhas = cad.dados[cad.aba] || [];
  const seletor = (rotulo, valor, opcoes, mudou) => el('label', { class: 'campo-mini' }, rotulo,
    el('select', { onchange: (ev) => mudou(ev.target.value) },
      opcoes.map((o) => el('option', { value: o, selected: o === valor }, o))));

  const campoOrdem = () => ordenaveis.find((c) => c.nome === cad.ordem[cad.aba]);
  const textoSentido = () => {
    const numerico = ['numero', 'date', 'time'].includes(campoOrdem().tipo) || campoOrdem().nome === 'dia_semana';
    const desc = !!cad.desc[cad.aba];
    return numerico ? (desc ? 'Maior → menor' : 'Menor → maior') : (desc ? 'Z → A' : 'A → Z');
  };
  const botaoSentido = el('button', { class: 'chip', type: 'button', onclick: () => {
    cad.desc[cad.aba] = !cad.desc[cad.aba];
    botaoSentido.textContent = '⇅ ' + textoSentido();
    desenharListaCad();
  } }, '⇅ ' + textoSentido());

  const ferramentas = el('details', { class: 'cartao cad-ferramentas', open: window.innerWidth >= 768 },
    el('summary', { id: 'cad-resumo' }),
    el('div', { class: 'cad-filtros' },
      seletor('Situação', cad.situacao, ['Ativos', 'Inativos', 'Todos'], (v) => { cad.situacao = v; desenharListaCad(); }),
      ui.campos.filter((c) => c.filtro).map((c) => {
        const valores = c.multi   // vários valores no campo ("Terça, Quinta"): filtra por cada um
          ? (c.nome === 'dia_semana' ? DIAS_SEMANA.filter((dia) => linhas.some((l) => mostraCampo(c, l).split(', ').includes(dia)))
            : [...new Set(linhas.flatMap((l) => mostraCampo(c, l).split(', ')).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR')))
          : [...new Set(linhas.map((l) => mostraCampo(c, l)).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
        return seletor(c.rotulo, filtros[c.nome] || 'Todos', ['Todos', ...valores], (v) => {
          if (v === 'Todos') delete filtros[c.nome]; else filtros[c.nome] = v;
          desenharListaCad();
        });
      }),
      el('label', { class: 'campo-mini' }, 'Ordenar por',
        el('select', { onchange: (ev) => { cad.ordem[cad.aba] = ev.target.value; botaoSentido.textContent = '⇅ ' + textoSentido(); desenharListaCad(); } },
          ordenaveis.map((c) => el('option', { value: c.nome, selected: c.nome === cad.ordem[cad.aba] }, c.rotulo)))),
      el('div', { class: 'campo-mini sentido' }, botaoSentido),
    ));

  const sobre = SOBRE_CAD[cad.aba];
  preencher(tela,
    el('h2', { class: 'titulo-secao' }, 'Cadastros'),
    abas,
    sobre ? el('div', { class: 'cad-sobre' },
      el('p', {}, el('strong', {}, 'Para que serve: '), sobre[0]),
      el('p', {}, el('strong', {}, 'Aparece em: '), sobre[1]),
      sobre[2] ? el('p', {}, el('strong', {}, 'Usa: '), sobre[2]) : null) : null,
    el('div', { class: 'cad-topo' },
      el('input', { type: 'search', placeholder: `Buscar em ${ui.titulo.toLowerCase()}…`, value: cad.busca, 'aria-label': 'Buscar',
        oninput: (ev) => { cad.busca = ev.target.value; desenharListaCad(); } }),
      el('button', { class: 'btn-grande cad-novo', type: 'button', onclick: () => abrirCadastro(null) }, `+ ${ui.feminino ? 'Nova' : 'Novo'} ${ui.singular}`)),
    ui.nota ? el('p', { class: 'nota' }, ui.nota) : null,
    ferramentas,
    el('p', { class: 'nota' }, `Atualizado às ${horaDe(cad.quando)}. `,
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarCadastros(); } }, 'Atualizar')),
    el('div', { id: 'cad-lista' }));
  desenharListaCad();
}

/** Só a lista de cartões (a busca não perde o foco ao digitar). */
function desenharListaCad() {
  const ui = CAD_UI[cad.aba];
  const filtros = cad.filtros[cad.aba] || {};
  const palavras = semAcento(cad.busca).split(/\s+/).filter(Boolean);   // todas as palavras, em qualquer campo
  const c = ui.campos.find((x) => x.nome === cad.ordem[cad.aba]);
  const sentido = cad.desc[cad.aba] ? -1 : 1;
  const todas = cad.dados[cad.aba] || [];
  const lista = todas
    .filter((l) => cad.situacao === 'Todos' || (cad.situacao === 'Ativos') === l.ativo)
    .filter((l) => Object.entries(filtros).every(([k, v]) => {
      const c = ui.campos.find((x) => x.nome === k);
      return c.multi ? mostraCampo(c, l).split(', ').includes(v) : mostraCampo(c, l) === v;
    }))
    .filter((l) => {
      if (!palavras.length) return true;
      const texto = semAcento([l.id, ui.cartao(l), ...ui.campos.map((x) => mostraCampo(x, l))].join(' '));
      return palavras.every((p) => texto.includes(p));
    })
    .sort((a, b) => {
      const x = chaveOrdem(c, a), y = chaveOrdem(c, b);
      if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;   // vazios sempre no fim
      return sentido * (typeof x === 'number' ? x - y : String(x).localeCompare(String(y), 'pt-BR', { numeric: true }));
    });
  const ativos = Object.keys(filtros).length + (cad.situacao !== 'Ativos' ? 1 : 0);
  const resumo = $('cad-resumo');
  if (resumo) resumo.textContent = `Filtrar e ordenar${ativos ? ` (${ativos} filtro${ativos > 1 ? 's' : ''})` : ''} · ${lista.length} de ${todas.length}`;
  preencher($('cad-lista'), lista.length
    ? el('div', { class: 'cad-cartoes' }, lista.map((l) => cartaoCad(ui, l)))
    : el('p', { class: 'nota' }, todas.length ? 'Nada com esses filtros.' : `Nenhum ${ui.singular} cadastrado ainda.`));
}

function cartaoCad(ui, l) {
  const titulo = ui.cartao(l);
  return el('div', { class: 'cartao cad-cartao' + (l.ativo ? '' : ' inativo') },
    el('div', { class: 'cad-cartao-topo' },
      el('strong', {}, titulo),
      el('span', { class: 'cad-id' }, l.id + (l.ativo ? '' : ' · inativo'))),
    el('dl', {}, ui.campos.filter((c) => !c.noCartao).map((c) => {
      const v = mostraCampo(c, l);
      const repete = v === titulo || (c.nome === 'nome' && titulo.startsWith(v));   // sem repetir o título
      return v && !repete ? [el('dt', {}, c.rotulo), el('dd', {}, v)] : null;
    })),
    el('div', { class: 'cad-acoes' },
      l.ativo ? el('button', { class: 'btn-link', type: 'button', onclick: () => abrirCadastro(l) }, '✏️ Editar') : null,
      el('button', { class: 'btn-link' + (l.ativo ? ' perigo' : ''), type: 'button', onclick: () => mudarAtivo(l, !l.ativo) },
        l.ativo ? 'Desativar' : 'Reativar')));
}

/** Formulário de novo (l = null) ou de edição. Salva direto no servidor (precisa de internet), sem a fila. */
function abrirCadastro(l) {
  const ui = CAD_UI[cad.aba];
  const tabela = cad.aba;
  const atual = l || {};
  const campos = ui.campos.map((c) => ({ ...c, opcoes: typeof c.opcoes === 'function' ? c.opcoes(atual) : c.opcoes }));
  const inicial = l ? Object.fromEntries(ui.campos.map((c) => {
    let v = l[c.nome] ?? '';
    if (c.tipo === 'date' && v) v = v.split('/').reverse().join('-');
    if (c.tipo === 'numero') v = String(v).replace(',', '.');
    if (c.tipo === 'time') v = String(v).slice(0, 5);
    return [c.nome, v];
  })) : null;
  const spec = {
    titulo: l ? `Editar: ${ui.cartao(l)}` : `${ui.feminino ? 'Nova' : 'Novo'} ${ui.singular}`,
    acao: 'cadastro',
    nota: l ? `${l.id}. ${ui.nota || ''}` : ui.nota,
    campos,
    salvar: async (form, erro, voltar) => {
      const botao = form.querySelector('button[type=submit]');
      botao.disabled = true;
      botao.textContent = 'Salvando…';
      try {
        const d = dadosDoForm(form);
        const campos = {};
        const acesso = {};
        for (const c of ui.campos) if (c.tipo !== 'secao') (c.acesso ? acesso : campos)[c.nome] = d[c.nome] ?? '';
        const r = await chamar('cadastro_salvar', { tabela, id: l ? l.id : '', campos, acesso, uid: novoUid() });
        if (!r.ok) return erro(r.erro);
        cad.dados = r.tabelas;
        cad.quando = Date.now();
        avisar(r.mensagem || 'Salvo ✓', r.nova_versao ? 6 : 3);
        voltar();
        carregarHoje(true);        // medicamentos, equipe e prescrições aparecem na tela Hoje
      } catch (err) {
        erro('Sem conexão: não foi salvo. Tente de novo.');
      } finally {
        botao.disabled = false;
        botao.textContent = 'Salvar';
      }
    },
  };
  preencher($('tela-cadastros'), formulario(spec, () => desenharCadastros(), inicial));
  window.scrollTo(0, 0);
}

async function mudarAtivo(l, ativo) {
  const ui = CAD_UI[cad.aba];
  const nome = ui.cartao(l);
  if (!ativo && !(await perguntar({
    titulo: `Desativar “${nome}”?`,
    texto: 'Sai das listas do app, mas fica guardado na planilha e dá para reativar.',
    sim: 'Desativar', nao: 'Cancelar',
  }))) return;
  avisar(ativo ? 'Reativando…' : 'Desativando…');
  try {
    const r = await chamar('cadastro_ativo', { tabela: cad.aba, id: l.id, ativo, uid: novoUid() });
    if (!r.ok) return avisar(r.erro, 8);
    cad.dados = r.tabelas;
    cad.quando = Date.now();
    avisar(r.mensagem || 'Feito ✓', 3);
    desenharListaCad();
    carregarHoje(true);
  } catch (err) {
    avisar('Sem conexão: nada foi alterado.', 5);
  }
}

// ---------------------------------------------------------------- Histórico (com correção)

let historico = lerJson(CH_HISTORICO, null);   // { r, quando }: última resposta guardada no aparelho
let filtroHist = 'Tudo';
let pacienteHist = '';
let pedidoHist = 0;

async function carregarHistorico() {
  const meu = ++pedidoHist;
  const paciente = pacienteHist || (historico && historico.r.paciente_id) || '';
  try {
    const r = await chamar('historico', { paciente_id: paciente, ...(hist.de && hist.ate ? { de: hist.de, ate: hist.ate } : {}) });
    if (meu !== pedidoHist) return;                 // chegou outra resposta mais nova (trocou o paciente)
    if (r.ok) {
      historico = { r, quando: Date.now() };
      if (!r.escolhido) gravarJson(CH_HISTORICO, historico);   // o período escolhido não fica para a próxima abertura
    } else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoHist) avisar(historico ? 'Sem conexão: mostrando o último histórico guardado.' : 'Sem conexão. Tente de novo.', 5);
  }
  // Não redesenha com um formulário de correção aberto.
  if (meu === pedidoHist && telaAtual === 'tela-historico' && !$('tela-historico').querySelector('form')) desenharHistorico();
}

const FILTROS_HIST = { Tudo: null, Doses: 'dose', Sinais: 'sinais', 'Hídrico': 'hidrico', 'Evacuação': 'evacuacao', Corpo: 'corpo', Baixas: 'baixa' };
/** Todos os itens do dia (baixas: 0.25.0, corpo: 0.26.0; o histórico guardado de antes não as tem). */
const itensDoDia = (d) => [...d.doses, ...d.sinais, ...d.hidrico, ...d.evacuacao, ...(d.baixas || []), ...(d.corpo || [])];

function rotuloDia(d) {
  const [dd, mm, aaaa] = d.data.split('/');
  const dia = new Date(Number(aaaa), Number(mm) - 1, Number(dd));
  const curto = `${dd}/${mm}`;
  if (d.data === new Date().toLocaleDateString('pt-BR')) return `Hoje · ${curto}`;
  if (d.data === new Date(Date.now() - 864e5).toLocaleDateString('pt-BR')) return `Ontem · ${curto}`;
  if (d.data === new Date(Date.now() + 864e5).toLocaleDateString('pt-BR')) return `Amanhã · ${curto}`;
  return `${dia.toLocaleDateString('pt-BR', { weekday: 'long' })} · ${curto}`;
}

/** Filtros, busca, ordem e período do Histórico (como em Cadastros). O período vai ao servidor; o resto filtra aqui. */
const hist = { busca: '', filtros: {}, ordem: 'ocorreu', desc: true, de: '', ate: '' };

/** Entrar no Histórico começa sempre nos últimos 5 dias, sem filtro: um período ou filtro esquecido escondia registro novo. */
function limparHistorico() {
  Object.assign(hist, { busca: '', filtros: {}, de: '', ate: '' });
  filtroHist = 'Tudo';
  if (historico && historico.r.escolhido) historico = null;
}
/** Filtros que só valem para alguns tipos: ao trocar de tipo, os que não se aplicam saem (senão a lista fica vazia). */
const TIPOS_DO_FILTRO = { remedio: ['Tudo', 'Doses', 'Baixas'], situacao: ['Tudo', 'Doses'] };
function escolherTipoHist(tipo) {
  filtroHist = tipo;
  for (const [k, tipos] of Object.entries(TIPOS_DO_FILTRO)) if (!tipos.includes(tipo)) delete hist.filtros[k];
  desenharHistorico();
}
const ORDENS_HIST = { ocorreu: 'Quando ocorreu', lancado: 'Quando foi lançado', responsavel: 'Responsável' };
const SITUACOES_HIST = ['Administrado', 'Recusado', 'Não administrado', 'Sem registro'];
const BUSCA_TIPO = { dose: 'dose medicamento', sinais: 'sinais vitais', hidrico: 'hídrico', evacuacao: 'evacuação bristol fezes gases massagem',
  baixa: 'baixa medicamento estoque', corpo: 'corpo' };
const situacaoHist = (i) => (i.registro !== 'dose' ? '' : i.status === 'Pendente' ? 'Sem registro' : i.status);
const dataCurta = (i) => `${i.data_hora.slice(8, 10)}/${i.data_hora.slice(5, 7)}`;
/** "09/12/2026 13:40" → "202612091340" (para ordenar); vazio fica no fim. */
const chaveLancado = (t) => { const m = String(t || '').match(/^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})/); return m ? m[3] + m[2] + m[1] + m[4] + m[5] : null; };
const FILTROS_CAMPOS_HIST = [
  ['responsavel', 'Responsável', (i) => i.responsavel],
  ['situacao', 'Situação da dose', situacaoHist],
  ['remedio', 'Medicamento', (i) => i.remedio || ''],
];

function desenharHistorico() {
  if (!estado) return;
  const tela = $('tela-historico');
  const r = historico && historico.r;
  const pendentes = fila().length;
  const fmt = (k) => `${k.slice(6, 8)}/${k.slice(4, 6)}`;
  const titulo = r && r.escolhido ? `Histórico (${fmt(r.de)} a ${fmt(r.ate)})` : 'Histórico (últimos 5 dias)';

  const topo = [
    el('h2', { class: 'titulo-secao' }, titulo),
    estado.varios_pacientes ? el('label', { class: 'campo' }, 'Paciente',
      el('select', { onchange: (ev) => { pacienteHist = ev.target.value; historico = null; desenharHistorico(); carregarHistorico(); } },
        estado.pacientes.map((p) => el('option', { value: p.id, selected: !!r && r.paciente_id === p.id }, p.nome)))) : null,
    el('div', { class: 'chips' }, Object.keys(FILTROS_HIST).map((f) => el('button', {
      type: 'button', class: 'chip' + (f === filtroHist ? ' ativo' : ''), onclick: () => escolherTipoHist(f),
    }, f))),
    pendentes ? el('p', { class: 'etiqueta-envio' }, `⬆ ${pendentes} registro(s) a caminho da planilha: aparecem aqui quando chegarem.`) : null,
  ];
  if (!r) return preencher(tela, topo, el('p', { class: 'nota' }, 'Carregando…'));

  const itens = r.dias.flatMap(itensDoDia);
  const seletor = (rotulo, valor, opcoes, mudou) => el('label', { class: 'campo-mini' }, rotulo,
    el('select', { onchange: (ev) => mudou(ev.target.value) },
      opcoes.map((o) => el('option', { value: o, selected: o === valor }, o))));
  const data = (rotulo, chave) => el('label', { class: 'campo-mini' }, rotulo,
    el('input', { type: 'date', value: hist[chave], max: new Date().toLocaleDateString('sv-SE'),
      onchange: (ev) => { hist[chave] = ev.target.value; } }));
  const textoSentido = () => (hist.ordem === 'responsavel' ? (hist.desc ? 'Z → A' : 'A → Z')
    : hist.desc ? 'Mais recente primeiro' : 'Mais antigo primeiro');
  const botaoSentido = el('button', { class: 'chip', type: 'button', onclick: () => {
    hist.desc = !hist.desc; botaoSentido.textContent = '⇅ ' + textoSentido(); desenharListaHist();
  } }, '⇅ ' + textoSentido());

  const ferramentas = el('details', { class: 'cartao cad-ferramentas', open: window.innerWidth >= 768 || r.escolhido },
    el('summary', { id: 'hist-resumo' }),
    el('p', { class: 'nota' }, 'Período pela data em que aconteceu (não a do lançamento). Sem período: últimos 5 dias.'),
    el('div', { class: 'cad-filtros' },
      data('De', 'de'), data('Até', 'ate'),
      el('div', { class: 'campo-mini sentido' }, el('button', { class: 'chip ativo', type: 'button', onclick: () => {
        if (!hist.de || !hist.ate) return avisar('Escolha a data de início e a de fim.', 4);
        if (hist.de > hist.ate) return avisar('A data de início é depois da data de fim.', 4);
        avisar('Buscando o período…', 2); carregarHistorico();
      } }, 'Buscar período')),
      r.escolhido ? el('div', { class: 'campo-mini sentido' }, el('button', { class: 'chip', type: 'button', onclick: () => {
        hist.de = ''; hist.ate = ''; avisar('Voltando aos últimos 5 dias…', 2); carregarHistorico();
      } }, '↺ Últimos 5 dias')) : null,
      FILTROS_CAMPOS_HIST.map(([k, rotulo, valorDe]) => {
        const valores = k === 'situacao' ? SITUACOES_HIST
          : [...new Set(itens.map(valorDe).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));
        return seletor(rotulo, hist.filtros[k] || 'Todos', ['Todos', ...valores], (v) => {
          if (v === 'Todos') delete hist.filtros[k]; else hist.filtros[k] = v;
          desenharListaHist();
        });
      }),
      el('label', { class: 'campo-mini' }, 'Ordenar por',
        el('select', { onchange: (ev) => { hist.ordem = ev.target.value; botaoSentido.textContent = '⇅ ' + textoSentido(); desenharListaHist(); } },
          Object.entries(ORDENS_HIST).map(([k, t]) => el('option', { value: k, selected: k === hist.ordem }, t)))),
      el('div', { class: 'campo-mini sentido' }, botaoSentido)));

  preencher(tela, topo,
    el('input', { type: 'search', class: 'busca-hist', placeholder: 'Buscar no histórico…', value: hist.busca, 'aria-label': 'Buscar',
      oninput: (ev) => { hist.busca = ev.target.value; desenharListaHist(); } }),
    ferramentas,
    el('p', { class: 'nota' }, `Atualizado às ${horaDe(historico.quando)}. `,
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarHistorico(); } }, 'Atualizar'),
      estado.pode_registrar ? ' · Toque num registro com ✎ para corrigir.' : ''),
    el('div', { id: 'hist-lista' }));
  desenharListaHist();
}

/** Só a lista (a busca não perde o foco ao digitar). */
function desenharListaHist() {
  const r = historico && historico.r;
  const caixa = $('hist-lista');
  if (!r || !caixa) return;
  const tipo = FILTROS_HIST[filtroHist];
  const palavras = semAcento(hist.busca).split(/\s+/).filter(Boolean);
  const passa = (i) => (!tipo || i.registro === tipo)
    && FILTROS_CAMPOS_HIST.every(([k, , valorDe]) => !hist.filtros[k] || valorDe(i) === hist.filtros[k])
    && (!palavras.length || palavras.every((p) => semAcento([BUSCA_TIPO[i.registro], i.problema, i.lugar, i.estado, i.remedio, i.dose, i.status, i.responsavel, i.observacao,
      i.registrado_por, i.valores ? Object.values(i.valores).join(' ') : ''].join(' ')).includes(p)));
  const sentido = hist.desc ? -1 : 1;
  const todos = r.dias.flatMap(itensDoDia);
  const filtrado = todos.filter(passa);
  const filtrando = !!tipo || Object.keys(hist.filtros).length || palavras.length;
  const nFiltros = Object.keys(hist.filtros).length;
  const resumo = $('hist-resumo');
  if (resumo) resumo.textContent = `Período, filtros e ordem${nFiltros ? ` (${nFiltros} filtro${nFiltros > 1 ? 's' : ''})` : ''} · ${filtrado.length} de ${todos.length}`;

  let conteudo;
  if (hist.ordem === 'ocorreu') {     // agrupado por dia
    conteudo = [...r.dias].sort((a, b) => sentido * a.chave.localeCompare(b.chave)).map((d) => {
      const itens = itensDoDia(d).filter(passa).sort((a, b) => sentido * (a.ordem - b.ordem));
      // resumo do dia: no Tudo, doses + hídrico + evacuação; nos filtros Doses, Hídrico e Evacuação, só o deles
      // (o dia sem nada desse tipo continua aparecendo, com o resumo: "Evacuação: nenhuma" também informa)
      const resumo = !nFiltros && !palavras.length ? resumoDia(d, tipo) : null;
      if (!itens.length && filtrando && !resumo) return null;
      return [el('h3', { class: 'dia' }, rotuloDia(d)), resumo, itens.length ? el('div', { class: 'lista' }, itens.map((i) => linhaHist(i))) : null];
    }).filter(Boolean);
  } else {                            // lista corrida, com a data em cada linha
    const chave = hist.ordem === 'lancado' ? (i) => chaveLancado(i.registrado_em) : (i) => i.responsavel || null;
    const lista = filtrado.sort((a, b) => {
      const x = chave(a), y = chave(b);
      if (x === null || y === null) return x === y ? b.ordem - a.ordem : x === null ? 1 : -1;   // vazios no fim
      return sentido * x.localeCompare(y, 'pt-BR') || b.ordem - a.ordem;
    });
    conteudo = lista.length ? [el('div', { class: 'lista' }, lista.map((i) => linhaHist(i, true)))] : [];
  }
  const escondidos = todos.length - filtrado.length;
  const limpar = (nFiltros || palavras.length) && escondidos ? el('p', { class: 'nota' }, `Busca ou filtro ligado: ${escondidos} registro(s) escondido(s). `,
    el('button', { class: 'btn-link', type: 'button', onclick: () => { hist.busca = ''; hist.filtros = {}; desenharHistorico(); } }, 'Limpar')) : null;
  preencher(caixa, limpar, conteudo.length ? conteudo : el('p', { class: 'nota' }, filtrando ? 'Nada com esses filtros.' : 'Nada registrado nesse período.'));
}

/** Resumo do dia; tipo = filtro do Histórico (null = Tudo). Sinais não têm resumo. */
function resumoDia(d, tipo = null) {
  if (tipo && !['dose', 'hidrico', 'evacuacao'].includes(tipo)) return null;
  const mostra = (t) => !tipo || tipo === t;
  const conta = (s) => d.doses.filter((x) => x.status === s).length;
  const naoDadas = conta('Recusado') + conta('Não administrado');
  const semRegistro = conta('Pendente');
  const doses = [`${conta('Administrado')} dada(s)`, naoDadas ? `${naoDadas} não dada(s)` : '',
    semRegistro ? `${semRegistro} sem registro` : ''].filter(Boolean).join(' · ');
  const saldo = (d.saldo_ml > 0 ? '+' : '') + d.saldo_ml;
  return el('div', { class: 'cartao resumo-dia' },
    mostra('dose') ? el('div', {}, el('strong', {}, 'Doses: '), d.doses.length ? doses : 'nenhuma') : null,
    mostra('hidrico') ? el('div', {}, el('strong', {}, 'Hídrico: '), d.hidrico.length
      ? `entrou ${d.entrada_ml} ml · saiu ${d.saida_ml} ml · saldo ${saldo} ml` : 'sem lançamentos') : null,
    mostra('evacuacao') ? el('div', {}, el('strong', {}, 'Evacuação: '), d.evacuacao.length ? [
      `fezes ${d.evacuacao.filter((i) => i.valores.bristol).length}`,
      `gases ${d.evacuacao.filter((i) => i.valores.gases).length}`,
      `massagem ${d.evacuacao.filter((i) => i.valores.massagem === 'Sim').length}`].join(' · ') : 'nenhuma') : null);
}

/** Sinais com os valores fora do normal (T5) em destaque. */
function textoSinais(i) {
  const v = i.valores;
  const dest = new Set(i.destaques);
  const partes = [];
  const parte = (texto, alerta) => partes.push(el('span', { class: alerta ? 'destaque' : null }, texto));
  if (v.pa_sistolica) parte(`PA ${v.pa_sistolica}/${v.pa_diastolica}`, dest.has('pa_sistolica') || dest.has('pa_diastolica'));
  if (v.fc) parte(`FC ${v.fc}`);
  if (v.fr) parte(`FR ${v.fr}`);
  if (v.temperatura) parte(`T ${v.temperatura.replace('.', ',')} °C`, dest.has('temperatura'));
  if (v.spo2) parte(`SpO₂ ${v.spo2}%`, dest.has('spo2'));
  if (v.glicemia) parte(`Glic ${v.glicemia}`);
  if (v.dor) parte(`Dor ${v.dor}`);
  return partes.flatMap((p, k) => (k ? [' · ', p] : [p]));
}

/** Uma linha do Histórico; comData: lista corrida (mostra a data e quando foi lançado). */
function linhaHist(i, comData = false) {
  let icone;
  let titulo;
  let detalhe = '';
  if (i.registro === 'dose') {
    const pendente = i.status === 'Pendente';
    icone = pendente ? '⚠️' : ICONES[i.status] || '';
    titulo = `${i.remedio} · ${i.dose}`;
    detalhe = [pendente ? 'Sem registro' : i.status, i.prevista ? `previsto ${i.prevista}` : '', i.esporadica ? 'esporádica' : '']
      .filter(Boolean).join(' · ');
  } else if (i.registro === 'sinais') {
    icone = '❤️';
    titulo = textoSinais(i);
  } else if (i.registro === 'baixa') {
    icone = '💊';
    titulo = `${i.remedio} · ${i.dose}`;
    detalhe = 'baixa de medicação';
  } else if (i.registro === 'corpo') {
    icone = '🧍';
    titulo = `${i.problema} · ${i.lugar}`;
    detalhe = [i.estado, ...Object.entries(i.valores).map(([k, v]) => (k === 'tamanho_cm' ? `${String(v).replace('.', ',')} cm` : v))].join(' · ');
  } else if (i.registro === 'hidrico') {
    icone = '💧';
    titulo = `${i.valores.sentido}: ${i.valores.volume_ml} ml · ${i.valores.tipo}`;
  } else {
    icone = '🚽';
    titulo = textoEvacuacao(i.valores);
  }
  const corrigindo = fila().some((f) => f.acao === 'corrigir' && f.dados.id === i.id);
  const apagando = fila().some((f) => f.acao === 'apagar' && f.dados.id === i.id);
  const pode = i.pode_corrigir && estado.pode_registrar && !corrigindo && !apagando;
  return el(pode ? 'button' : 'div', {
    class: 'linha-hist' + (pode ? ' corrigivel' : ''), type: pode ? 'button' : null,
    onclick: pode ? () => abrirCorrecao(i) : null,
  },
  el('span', { class: 'hora' }, comData ? [dataCurta(i), el('br'), i.hora] : i.hora),
  el('span', { class: 'corpo' },
    el('span', {}, icone, ' ', titulo),
    detalhe ? el('span', { class: 'nota' }, detalhe) : null,
    i.responsavel ? el('span', { class: 'nota' }, i.responsavel) : null,
    comData && i.registrado_em ? el('span', { class: 'nota' }, `Lançado ${i.registrado_em}`) : null,
    i.observacao ? el('span', { class: 'nota' }, '“' + i.observacao + '”') : null,
    corrigindo ? el('span', { class: 'etiqueta-envio' }, '⬆ correção a caminho') : null,
    apagando ? el('span', { class: 'etiqueta-envio' }, '⬆ exclusão a caminho') : null),
  el('span', { class: 'lapis', 'aria-hidden': 'true' }, pode ? '✎' : ''));
}

/** Correção de dose: só a situação, quem, quando e o motivo. */
function specCorrecaoDose(i) {
  return {
    titulo: `${i.remedio} · ${i.dose}`,
    conferir: (d) => (!d.status ? 'Marque a situação.'
      : d.dose !== undefined && !(Number(String(d.dose).replace(',', '.')) > 0) ? 'Informe a quantidade dada.'
      : (d.status !== 'Administrado' || i.esporadica) && !d.observacao ? 'Escreva o motivo na observação.' : ''),
    descrever: (d) => `${i.remedio} (${i.prevista || i.hora}): ${d.status}`,
    campos: [
      { nome: 'status', rotulo: 'Situação', tipo: 'botoes', opcoes: ['Administrado', 'Recusado', 'Não administrado'] },
      // esporádica (0.23.0): a quantidade dada também se corrige
      i.esporadica && i.valores.dose !== undefined
        ? { nome: 'dose', rotulo: 'Quantidade dada', tipo: 'numero', unidade: i.unidade, min: 0 } : null,
      ...RODAPE_REGISTRO,
    ].filter(Boolean),
  };
}

function abrirCorrecao(i) {
  const base = i.registro === 'dose' ? specCorrecaoDose(i)
    : i.registro === 'hidrico' ? FORMULARIOS[i.valores.sentido === 'Saída' ? 'saida' : 'entrada']
    : FORMULARIOS[i.registro];
  const original = { ...i.valores, responsavel_id: i.responsavel_id, data_hora: i.data_hora, observacao: i.observacao };
  const spec = {
    titulo: 'Corrigir: ' + base.titulo,
    acao: 'corrigir',
    aoMudar: base.aoMudar,
    nota: `Lançado por ${i.registrado_por} em ${i.registrado_em}`
      + (i.editado_por && i.editado_por !== i.registrado_por ? ` · última edição: ${i.editado_por}` : '')
      + '. A linha é corrigida e fica guardado quem corrigiu.'
      + (ehAdmin() && (i.registro !== 'dose' || i.esporadica) ? ' Lançamento errado ou repetido: apague no botão vermelho, no fim.' : ''),
    campos: base.campos.filter((c) => c.tipo !== 'paciente')
      .map((c) => (typeof c.opcoes === 'function' ? { ...c, opcoes: c.opcoes(original[c.nome]) } : c))
      // fora o admin, o responsável de um registro não muda na correção
      .map((c) => (c.tipo === 'responsavel' && !ehAdmin()
        ? { ...c, tipo: 'lista', semEscolha: true, opcoes: [{ valor: original.responsavel_id, texto: i.responsavel || original.responsavel_id }],
          ajuda: 'Só o admin troca o responsável.' }
        : c)),
    salvar: (form, erro, voltar) => {
      const d = dadosDoForm(form);
      const mesmaHora = d.data_hora === i.data_hora;
      const problema = base.conferir(d) || (!d.responsavel_id ? 'Escolha o responsável.' : '')
        || (mesmaHora ? '' : conferirHora(d.data_hora, d.observacao, false));
      if (problema) return erro(problema);
      if (!Object.keys(d).some((k) => String(d[k] ?? '') !== String(original[k] ?? ''))) return erro('Nada foi alterado.');
      enfileirar('corrigir', { ...d, registro: i.registro, id: i.id }, 'Correção — ' + base.descrever(d));
      voltar();
    },
    // D21: o admin apaga (sinais, hídrico, evacuação, dose esporádica). A dose do horário só se corrige.
    extra: ehAdmin() && (i.registro !== 'dose' || i.esporadica) ? (voltar) => el('button', {
      class: 'btn-grande btn-nao btn-apagar', type: 'button', onclick: async () => {
        const nome = { dose: `Dose esporádica de ${i.remedio}`, sinais: 'Sinais vitais', hidrico: `Hídrico (${i.valores.sentido})`, evacuacao: 'Evacuação',
          baixa: `Baixa de ${i.remedio} (${i.dose})` }[i.registro];
        const desc = `${nome} de ${dataCurta(i)} às ${i.hora}`;
        if (!(await perguntar({ titulo: 'Apagar este registro?',
          texto: `${desc}, lançado por ${i.registrado_por}. Ele sai do app, do histórico e dos gráficos`
            + (i.registro === 'baixa' ? ', e a quantidade volta para o estoque. ' : '. ')
            + 'Uma cópia completa fica guardada na aba log_registros da planilha.',
          sim: 'Apagar', nao: 'Cancelar', perigo: true }))) return;
        enfileirar('apagar', { registro: i.registro, id: i.id }, 'Apagar — ' + desc);
        voltar();
      } }, '🗑 Apagar registro') : null,
  };
  const form = formulario(spec, () => desenharHistorico(), original);
  if (i.unidade) form.dataset.unidadeOriginal = i.unidade;   // baixa de um remédio que saiu do controle de estoque
  preencher($('tela-historico'), form);
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- Escala (só o admin mexe: D10)

let escalaDados = lerJson(CH_ESCALA, null);   // { r, quando }
let pedidoEscala = 0;
// Como ver (0.18.0): período (mes vazio = próximos 14 dias), filtros, ordem e lista ou grade do mês
const verEsc = { mes: '', pessoa: 'Todos', turno: 'Todos', desc: false, modo: 'lista', alvo: '', parte: 'proximos' };
/** "aaaammdd" do dia de plantão de agora: o dia só passa às 07h do dia seguinte (fim do noturno). */
const diaPlantaoAgora = () => new Date(Date.now() - (new Date().getHours() < 7 ? 864e5 : 0))
  .toLocaleDateString('sv-SE').replace(/-/g, '');
const mesAtual = () => new Date().toLocaleDateString('sv-SE').slice(0, 7);
const NOMES_MES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro',
  'novembro', 'dezembro'];
const textoMes = (m) => `${NOMES_MES[Number(m.slice(5, 7)) - 1]} de ${m.slice(0, 4)}`;

async function carregarEscala() {
  const meu = ++pedidoEscala;
  try {
    const r = await chamar('escala', verEsc.mes ? { mes: verEsc.mes } : {});
    if (meu !== pedidoEscala) return;
    if (r.ok) {
      escalaDados = { r, quando: Date.now() };
      if (!r.mes) gravarJson(CH_ESCALA, escalaDados);   // sem internet, abre nos próximos 14 dias
    } else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoEscala) avisar(escalaDados ? 'Sem conexão: mostrando a última escala guardada.' : 'Sem conexão. Tente de novo.', 5);
  }
  if (meu === pedidoEscala && telaAtual === 'tela-escala' && !$('tela-escala').querySelector('form')) desenharEscala();
}

const ICONE_TURNO = { Diurno: '☀️', Noturno: '🌙', Atendimento: '🩺' };
const dataIso = (dataBR) => dataBR.split('/').reverse().join('-');

function desenharEscala() {
  if (!estado) return;
  const tela = $('tela-escala');
  const r = escalaDados && escalaDados.r;
  const agora = r ? r.agora : estado.plantao;
  const pendentes = fila().filter((f) => f.acao.startsWith('escala_')).length;
  const topo = [
    el('h2', { class: 'titulo-secao' }, 'Escala'),
    el('div', { class: 'cartao' }, el('strong', {}, `Agora (${agora.turno.toLowerCase()}): `),
      agora.pessoas.length ? agora.pessoas.map((x) => x.nome).join(', ') : 'ninguém na escala'),
    r && r.pode_editar ? el('button', { class: 'btn-grande btn-secundario espaco-acima', type: 'button', onclick: () => abrirNovoEscala(r) },
      '+ Novo plantão ou atendimento') : null,
    pendentes ? el('p', { class: 'etiqueta-envio' }, `⬆ ${pendentes} mudança(s) na escala a caminho da planilha.`) : null,
    el('p', { class: 'nota' }, escalaDados ? `Atualizado às ${horaDe(escalaDados.quando)}. ` : 'Carregando… ',
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarEscala(); } }, 'Atualizar')),
  ];
  if (!r) return preencher(tela, topo);
  const periodoCerto = (r.mes || '') === verEsc.mes;
  preencher(tela, topo, ferramentasEscala(r),
    !periodoCerto ? el('p', { class: 'nota' }, 'Carregando…')
      : verEsc.modo === 'grade' ? gradeEscala(r) : listaEscala(r));
  if (verEsc.alvo) {   // veio de um toque na grade: leva ao dia
    const alvo = tela.querySelector(`[data-chave="${verEsc.alvo}"]`);
    verEsc.alvo = '';
    if (alvo) alvo.scrollIntoView({ block: 'start' });
  }
}

const passaEsc = (p) => (verEsc.pessoa === 'Todos' || p.nome === verEsc.pessoa)
  && (verEsc.turno === 'Todos' || p.turno === verEsc.turno);

/** Período, lista ou grade, filtros (pessoa, turno) e ordem. */
function ferramentasEscala(r) {
  const trocarPeriodo = (mes) => { verEsc.mes = mes; desenharEscala(); carregarEscala(); };
  const nomes = [...new Set([...r.equipe_plantao, ...r.equipe_atendimento].map((e) => e.nome)
    .concat(r.dias.flatMap((d) => [...d.Diurno, ...d.Noturno, ...d.Atendimento].map((p) => p.nome))))]
    .sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const seletor = (rotulo, chave, opcoes) => el('label', { class: 'campo-mini' }, rotulo,
    el('select', { onchange: (ev) => { verEsc[chave] = ev.target.value; desenharEscala(); } },
      opcoes.map((o) => el('option', { value: o, selected: o === verEsc[chave] }, o))));
  const filtrando = verEsc.pessoa !== 'Todos' || verEsc.turno !== 'Todos';
  return el('div', {},
    el('div', { class: 'chips' },
      el('button', { type: 'button', class: 'chip' + (verEsc.modo === 'lista' ? ' ativo' : ''),
        onclick: () => { verEsc.modo = 'lista'; desenharEscala(); } }, '☰ Lista'),
      el('button', { type: 'button', class: 'chip' + (verEsc.modo === 'grade' ? ' ativo' : ''), onclick: () => {
        verEsc.modo = 'grade';
        if (!verEsc.mes) trocarPeriodo(mesAtual()); else desenharEscala();   // a grade é sempre de um mês
      } }, '▦ Grade do mês')),
    el('details', { class: 'cartao cad-ferramentas', open: filtrando || window.innerWidth >= 768 },
      el('summary', {}, 'Período e filtros' + (verEsc.mes ? ` · ${textoMes(verEsc.mes)}` : ' · próximos 14 dias')
        + (filtrando ? ' · filtrando' : '')),
      el('div', { class: 'cad-filtros' },
        verEsc.modo === 'lista' ? el('div', { class: 'campo-mini sentido' }, el('button', {
          class: 'chip' + (!verEsc.mes ? ' ativo' : ''), type: 'button', onclick: () => trocarPeriodo(''),
        }, 'Próximos 14 dias')) : null,
        el('label', { class: 'campo-mini' }, 'Mês',
          el('input', { type: 'month', value: verEsc.mes || mesAtual(),
            onchange: (ev) => { if (ev.target.value) trocarPeriodo(ev.target.value); } })),
        seletor('Pessoa', 'pessoa', ['Todos', ...nomes]),
        seletor('Turno', 'turno', ['Todos', 'Diurno', 'Noturno', 'Atendimento']),
        verEsc.modo === 'lista' ? el('div', { class: 'campo-mini sentido' }, el('button', { class: 'chip', type: 'button',
          onclick: () => { verEsc.desc = !verEsc.desc; desenharEscala(); } },
        '⇅ ' + (verEsc.desc ? 'Mais distante primeiro' : 'Mais próximo primeiro'))) : null)));
}

/**
 * Lista por dia, em duas abas (como as doses): "Hoje e próximos" e "Já passaram". "Mais próximo primeiro" = mais perto
 * de hoje (no passado, o mais recente). Sem filtro de pessoa, mostra o turno vazio ("ninguém escalado"); com, só os dias dela.
 */
function listaEscala(r) {
  const atual = diaPlantaoAgora();
  const passados = r.dias.filter((d) => d.chave < atual);
  const proximos = r.dias.filter((d) => d.chave >= atual);
  if (!passados.length) verEsc.parte = 'proximos';
  const daParte = verEsc.parte === 'passados' ? [...passados].reverse() : proximos;
  const dias = verEsc.desc ? [...daParte].reverse() : daParte;
  const abas = passados.length ? el('div', { class: 'chips hoje-abas duas', role: 'tablist' },
    [['passados', 'Já passaram', passados.length], ['proximos', 'Hoje e próximos', proximos.length]].map(([k, t, n]) =>
      el('button', { type: 'button', role: 'tab', class: 'chip' + (verEsc.parte === k ? ' ativo' : ''),
        'aria-selected': verEsc.parte === k ? 'true' : 'false', onclick: () => { verEsc.parte = k; desenharEscala(); } },
      `${t} (${n})`))) : null;
  const cartoes = dias.map((d) => {
    const partes = ['Diurno', 'Noturno', 'Atendimento'].filter((t) => verEsc.turno === 'Todos' || verEsc.turno === t)
      .flatMap((t) => {
        const ps = d[t].filter(passaEsc);
        if (ps.length) return ps.map((p) => itemEscala(p, d, r));
        return t !== 'Atendimento' && verEsc.pessoa === 'Todos' && !d[t].length
          ? [el('div', { class: 'escala-item vazio' }, `${ICONE_TURNO[t]} ${t}: ninguém escalado`)] : [];
      });
    return partes.length ? el('div', { class: 'cartao linha-escala', 'data-chave': d.chave }, el('strong', {}, rotuloDia(d)), partes) : null;
  }).filter(Boolean);
  return el('div', {}, abas, cartoes.length ? el('div', { class: 'lista' }, cartoes)
    : el('p', { class: 'nota' }, verEsc.parte === 'passados' ? 'Nenhum dia passado com esse filtro.' : 'Nada daqui para frente com esse filtro.'));
}

/** Grade do mês, como a escala impressa: domingo na 1ª coluna; em cima o diurno, embaixo o noturno; tocar abre o dia. */
function gradeEscala(r) {
  const hoje = diaPlantaoAgora();
  const antes = DIAS_SEMANA.indexOf(r.dias[0].dia_semana);
  const turnos = ['Diurno', 'Noturno'].filter((t) => verEsc.turno === 'Todos' || verEsc.turno === t);
  const comAtend = verEsc.turno === 'Todos' || verEsc.turno === 'Atendimento';
  const celula = (d) => {
    const linhas = turnos.map((t) => {
      const ps = d[t].filter(passaEsc);
      const falta = !d[t].length;
      return el('span', { class: 'grade-turno ' + t.toLowerCase() + (falta ? ' falta' : '') },
        falta ? '—' : ps.map((p) => p.nome.split(' ')[0]).join(', '));
    });
    const at = comAtend ? d.Atendimento.filter(passaEsc) : [];
    const choque = at.some((p) => choquesDoDia(d).has(p.id));
    return el('button', { type: 'button', class: 'grade-dia' + (d.chave === hoje ? ' hoje' : d.chave < hoje ? ' passou' : '')
      + (choque ? ' choque' : ''),
      'aria-label': rotuloDia(d), onclick: () => {
        verEsc.modo = 'lista'; verEsc.alvo = d.chave; verEsc.parte = d.chave < hoje ? 'passados' : 'proximos'; desenharEscala();
      } },
    el('span', { class: 'grade-num' }, d.data.slice(0, 2)), linhas,
    at.length ? el('span', { class: 'grade-turno' + (choque ? ' choque' : '') }, `🩺 ${at.length}` + (choque ? ' ⚠' : '')) : null);
  };
  return el('div', {},
    el('div', { class: 'grade-mes' },
      ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'].map((s) => el('div', { class: 'grade-cab' }, s)),
      Array.from({ length: antes }, () => el('div', { class: 'grade-dia fora' })),
      r.dias.map(celula)),
    el('p', { class: 'nota' }, 'Em cima: diurno (07h–19h). Embaixo, em azul: noturno (19h–07h). — = ninguém escalado. '
      + '🩺 = atendimentos; em vermelho com ⚠ = atendimentos com horário batendo. Apagados: dias que já passaram (o dia vira às 07h). Toque num dia para ver os detalhes e trocar.'));
}

function itemEscala(p, d, r) {
  const atend = p.turno === 'Atendimento';
  const texto = atend
    ? `${p.hora_inicio}–${p.hora_fim} · ${p.especialidade || 'Atendimento'} · ${p.nome} · ${p.local}`
      + (p.local_descricao ? ` (${p.local_descricao})` : '')
    : `${p.turno}: ${p.nome}`;
  const mudando = fila().some((f) => f.acao.startsWith('escala_') && f.dados.id === p.id);
  const choque = atend && choquesDoDia(d).has(p.id);
  const origem = [p.no_lugar_de ? `no lugar de ${p.no_lugar_de}` : '', p.remarcado_de ? `remarcado de ${p.remarcado_de}` : '']
    .filter(Boolean).join(' · ');
  return el('div', { class: 'escala-item' + (choque ? ' choque' : '') },
    el('div', {}, `${ICONE_TURNO[p.turno]} ${texto}`,
      choque ? el('div', { class: 'aviso-choque' }, '⚠ Horário batendo com outro atendimento') : null,
      origem ? el('div', { class: 'nota' }, origem + (p.motivo ? ` · ${p.motivo}` : '')) : null,
      mudando ? el('div', { class: 'etiqueta-envio' }, '⬆ mudança a caminho') : null),
    r.pode_editar && !mudando ? el('div', { class: 'escala-acoes' },
      atend ? el('button', { class: 'btn-link', type: 'button', onclick: () => abrirAlterar(p, d, r) }, 'Mudar')
        : el('button', { class: 'btn-link', type: 'button', onclick: () => abrirTroca(p, d, r) }, 'Trocar'),
      el('button', { class: 'btn-link', type: 'button', onclick: () => abrirCancelar(p, d) }, 'Cancelar')) : null);
}

/** "HH:mm" → minutos. */
const minutos = (h) => Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5));
/** Dois horários se sobrepõem (um começa antes do outro terminar)? */
const batem = (a, b) => minutos(a.hora_inicio) < minutos(b.hora_fim) && minutos(b.hora_inicio) < minutos(a.hora_fim);

/** Ids dos atendimentos do dia com horário batendo com outro (médicos e terapeutas; enfermagem não entra). */
function choquesDoDia(d) {
  const ids = new Set();
  const at = d.Atendimento.filter((p) => p.hora_inicio && p.hora_fim);
  at.forEach((a, i) => at.slice(i + 1).forEach((b) => { if (batem(a, b)) { ids.add(a.id); ids.add(b.id); } }));
  return ids;
}

/**
 * Atendimento novo ou mudado bate com outro já na escala carregada? Avisa e deixa a pessoa decidir (a rotina muda:
 * quem resolve o choque é quem administra). Devolve true para seguir.
 */
async function conferirChoque(r, dados, ignorarId) {
  const dia = r.dias.find((x) => x.chave === dados.data.replace(/-/g, ''));
  if (!dia || !dados.hora_inicio || !dados.hora_fim) return true;
  const batendo = dia.Atendimento.filter((p) => p.id !== ignorarId && p.hora_inicio && p.hora_fim && batem(p, dados));
  if (!batendo.length) return true;
  return perguntar({
    titulo: 'Horário batendo',
    texto: 'Você está marcando atendimentos no mesmo horário: '
      + batendo.map((p) => `${p.hora_inicio}–${p.hora_fim} ${p.nome} (${p.local})`).join('; ')
      + '. Tem certeza que quer salvar? Os dois ficam em vermelho na escala até alguém resolver.',
    sim: 'Salvar mesmo assim', nao: 'Voltar',
  });
}

/** Local + onde (texto livre, só fora de casa), início e fim: campos comuns de atendimento. */
const camposAtendimento = (rotuloSo = '') => [
  { nome: 'local', rotulo: 'Local' + rotuloSo, tipo: 'botoes', opcoes: ['Em casa', 'Fora de casa'] },
  { nome: 'local_descricao', rotulo: 'Onde', tipo: 'text', se: 'local=Fora de casa',
    exemplo: 'Ex.: Laboratório X, Clínica Y', ajuda: 'Só o nome do lugar (laboratório, clínica, hospital…)' },
  { nome: 'hora_inicio', rotulo: 'Início' + rotuloSo, tipo: 'time', meia: true },
  { nome: 'hora_fim', rotulo: 'Fim' + rotuloSo, tipo: 'time', meia: true },
];

/** Confere local, onde, início e fim de um atendimento; devolve o texto do erro ou ''. */
function erroAtendimento(d) {
  if (!d.local) return 'Marque o local.';
  if (d.local === 'Fora de casa' && !d.local_descricao) return 'Fora de casa: escreva onde (laboratório, clínica…).';
  if (!d.hora_inicio || !d.hora_fim || d.hora_fim <= d.hora_inicio) return 'Informe o início e o fim (fim depois do início).';
  return '';
}

function opcoesPessoas(lista) {
  return lista.map((e) => ({ valor: e.id, texto: `${e.nome} — ${e.especialidade || e.funcao}` }));
}

function formEscala(spec, inicial = null) {
  preencher($('tela-escala'), formulario({ acao: 'escala', ...spec }, () => desenharEscala(), inicial));
  window.scrollTo(0, 0);
}

function abrirNovoEscala(r) {
  const pessoas = [...r.equipe_plantao, ...r.equipe_atendimento];
  formEscala({
    titulo: 'Novo plantão ou atendimento',
    campos: [
      { nome: 'data', rotulo: 'Dia', tipo: 'date', valor: dataIso(r.dias[0].data), ajuda: 'Noturno: o dia em que o plantão começa (19h)' },
      { nome: 'turno', rotulo: 'Turno', tipo: 'botoes', opcoes: ['Diurno', 'Noturno', 'Atendimento'] },
      { nome: 'profissional_id', rotulo: 'Quem', tipo: 'lista', opcoes: opcoesPessoas(pessoas) },
      ...camposAtendimento(' (só atendimento)'),
      { nome: 'motivo', rotulo: 'Observação', tipo: 'area' },
    ],
    salvar: async (form, erro, voltar) => {
      const d = dadosDoForm(form);
      if (!d.data) return erro('Escolha o dia.');
      if (!d.turno) return erro('Marque o turno.');
      if (!d.profissional_id) return erro('Escolha quem.');
      const p = pessoas.find((x) => x.id === d.profissional_id);
      const deAtendimento = r.equipe_atendimento.some((x) => x.id === d.profissional_id);
      if ((d.turno === 'Atendimento') !== deAtendimento) {
        return erro(d.turno === 'Atendimento' ? 'Atendimento é de médico(a) ou terapeuta.' : 'Plantão é de técnico(a), enfermeiro(a) ou cuidador(a).');
      }
      if (d.turno === 'Atendimento') {
        const problema = erroAtendimento(d);
        if (problema) return erro(problema);
        if (!(await conferirChoque(r, d, ''))) return;
      } else {
        delete d.local; delete d.local_descricao; delete d.hora_inicio; delete d.hora_fim;
      }
      enfileirar('escala_novo', d, `Escala: ${d.turno} ${d.data.split('-').reverse().join('/')} · ${p.nome}`);
      voltar();
    },
  });
}

function abrirTroca(p, d, r) {
  const grupo = p.turno === 'Atendimento' ? r.equipe_atendimento : r.equipe_plantao;
  formEscala({
    titulo: `Trocar: ${p.nome}`,
    nota: `${p.turno} de ${d.data}. Fica registrado quem saiu, quem entrou e o motivo (nada é apagado).`,
    campos: [
      { nome: 'profissional_id', rotulo: 'Quem vem no lugar', tipo: 'lista', opcoes: opcoesPessoas(grupo.filter((x) => x.id !== p.profissional_id)) },
      { nome: 'motivo', rotulo: 'Motivo (obrigatório)', tipo: 'area' },
    ],
    salvar: (form, erro, voltar) => {
      const dados = dadosDoForm(form);
      if (!dados.profissional_id) return erro('Escolha quem vem no lugar.');
      if (!dados.motivo) return erro('Escreva o motivo da troca.');
      const novo = grupo.find((x) => x.id === dados.profissional_id);
      enfileirar('escala_trocar', { ...dados, id: p.id }, `Troca: ${p.turno} ${d.data} · ${p.nome} → ${novo.nome}`);
      voltar();
    },
  });
}

/** Atendimento (médico ou terapeuta): o admin muda tudo de uma vez — dia, horário, profissional e local. */
function abrirAlterar(p, d, r) {
  formEscala({
    titulo: `Mudar atendimento: ${p.nome}`,
    nota: `${d.data}, ${p.hora_inicio}–${p.hora_fim}, ${p.local}. Mude o que precisar. Fica registrado como era, `
      + 'como ficou e o motivo (nada é apagado). Para desmarcar, use Cancelar.',
    campos: [
      { nome: 'data', rotulo: 'Dia', tipo: 'date', valor: dataIso(d.data) },
      { nome: 'profissional_id', rotulo: 'Profissional', tipo: 'lista', opcoes: opcoesPessoas(r.equipe_atendimento) },
      ...camposAtendimento(),
      { nome: 'motivo', rotulo: 'Motivo (obrigatório)', tipo: 'area' },
    ],
    salvar: async (form, erro, voltar) => {
      const dados = dadosDoForm(form);
      if (!dados.data) return erro('Escolha o dia.');
      if (!dados.profissional_id) return erro('Escolha o profissional.');
      const problema = erroAtendimento(dados);
      if (problema) return erro(problema);
      if (!dados.motivo) return erro('Escreva o motivo da mudança.');
      if (dados.data === dataIso(d.data) && dados.profissional_id === p.profissional_id && dados.local === p.local
        && (dados.local_descricao || '') === p.local_descricao && dados.hora_inicio === p.hora_inicio
        && dados.hora_fim === p.hora_fim) return erro('Nada mudou.');
      if (!(await conferirChoque(r, dados, p.id))) return;
      const novo = r.equipe_atendimento.find((x) => x.id === dados.profissional_id) || p;
      enfileirar('escala_alterar', { ...dados, id: p.id },
        `Atendimento mudado: ${d.data} ${p.hora_inicio} ${p.nome} → ${dados.data.split('-').reverse().join('/')} `
        + `${dados.hora_inicio} ${novo.nome}`);
      voltar();
    },
  }, { profissional_id: p.profissional_id, local: p.local, local_descricao: p.local_descricao || '',
    hora_inicio: p.hora_inicio, hora_fim: p.hora_fim });
}

function abrirCancelar(p, d) {
  formEscala({
    titulo: `Cancelar: ${p.nome}`,
    nota: `${p.turno} de ${d.data}` + (p.hora_inicio ? `, ${p.hora_inicio}–${p.hora_fim}` : '') + '. A linha fica na planilha como Cancelada.',
    campos: [{ nome: 'motivo', rotulo: 'Motivo (obrigatório)', tipo: 'area' }],
    salvar: (form, erro, voltar) => {
      const dados = dadosDoForm(form);
      if (!dados.motivo) return erro('Escreva o motivo do cancelamento.');
      enfileirar('escala_cancelar', { ...dados, id: p.id }, `Cancelamento: ${p.turno} ${d.data} · ${p.nome}`);
      voltar();
    },
  });
}

// ---------------------------------------------------------------- Gráficos: relatório de evacuação (0.21.0)

// Chart.js só é baixado quando a tela abre; versão fixa e conferida (integrity): o navegador recusa outro arquivo.
const CHARTJS = { src: 'https://cdn.jsdelivr.net/npm/chart.js@4.4.7/dist/chart.umd.js',
  integrity: 'sha384-zYPBGXwO4633CABX/5Spf6emCKUJCfoOkhOMYyxMsatqQZPnDblmmOewfjsIVWCM' };
let carregandoChart = null;
function carregarChartJs() {
  if (window.Chart) return Promise.resolve();
  if (!carregandoChart) {
    carregandoChart = new Promise((pronto, falhou) => document.head.append(el('script', {
      src: CHARTJS.src, integrity: CHARTJS.integrity, crossorigin: 'anonymous',
      onload: pronto, onerror: () => { carregandoChart = null; falhou(new Error('Chart.js')); },
    })));
  }
  return carregandoChart;
}

let relatorio = lerJson(CH_RELATORIO, null);   // { r, quando }
let diasRel = (relatorio && relatorio.r.dias) || 30;
let pedidoRel = 0;
const graficos = [];
const MEDIAS = [3, 5, 7, 10];
const INTENSIDADES = ['Pouco', 'Médio', 'Muito'];

async function carregarRelatorio() {
  if (abaRel === 'hidrico') return carregarHidrico();
  const meu = ++pedidoRel;
  try {
    const r = await chamar('relatorio_evacuacao', { dias: diasRel });
    if (meu !== pedidoRel) return;
    if (r.ok) {
      relatorio = { r, quando: Date.now() };
      gravarJson(CH_RELATORIO, relatorio);
    } else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoRel) avisar(relatorio ? 'Sem conexão: mostrando os últimos gráficos guardados.' : 'Sem conexão. Tente de novo.', 5);
  }
  if (meu === pedidoRel && telaAtual === 'tela-relatorios') desenharGraficos();
}

const somaDias = (iso, n) => { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const diaMes = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const maior = (a, b) => (a > b ? a : b);

/**
 * Contas do relatório (dia = 00h–24h). Média móvel de N dias = gramas dos N dias até o dia ÷ N, com dia sem
 * evacuação = 0; vazia enquanto não há N dias desde o 1º registro. Gases: os últimos 10 dias, por intensidade.
 */
function contasEvacuacao(r) {
  const porDia = {};
  for (const e of r.eventos) {
    const k = e.data_hora.slice(0, 10);
    const d = porDia[k] || (porDia[k] = { g: 0, evac: 0, gases: 0, Pouco: 0, 'Médio': 0, Muito: 0 });
    if (e.quantidade) d.g += e.quantidade;
    if (e.bristol) d.evac++;
    if (e.gases) { d.gases++; if (d[e.gases] !== undefined) d[e.gases]++; }
  }
  const nada = { g: 0, evac: 0, gases: 0, Pouco: 0, 'Médio': 0, Muito: 0 };
  const dia = (k) => porDia[k] || nada;
  const inicio = r.inicio;
  const desde = (n) => maior(somaDias(r.hoje, -(n - 1)), inicio);
  const sequencia = (de) => { const s = []; for (let k = de; k <= r.hoje; k = somaDias(k, 1)) s.push(k); return s; };
  const media = (k, n) => {
    const de = somaDias(k, -(n - 1));
    if (de < inicio) return null;
    let soma = 0;
    for (let x = de; x <= k; x = somaDias(x, 1)) soma += dia(x).g;
    return Math.round(soma / n);
  };
  const primeiro = desde(r.dias);
  const linhas = sequencia(primeiro).map((k) => ({ dia: k, ...dia(k), medias: MEDIAS.map((n) => media(k, n)) }));
  const gases10 = sequencia(desde(10)).map((k) => ({ dia: k, ...dia(k) }));
  const bristol = r.eventos.filter((e) => e.bristol && e.data_hora.slice(0, 10) >= primeiro);
  return { linhas, gases10, bristol, primeiro, diasDeRegistro: linhas.length };
}

/**
 * Cards "dias sem…" (0.22.0): dias completos seguidos, de ontem para trás, sem o evento. Hoje ainda está acontecendo
 * e não entra (o servidor manda o último episódio de antes de hoje). Último foi ontem = 0.
 */
function diasSem(ultimo, hoje) {
  if (!ultimo) return null;
  const dias = Math.round((Date.parse(hoje + 'T12:00Z') - Date.parse(ultimo.slice(0, 10) + 'T12:00Z')) / 864e5) - 1;
  return Math.max(0, dias);
}

function cardDiasSem(titulo, ultimo, hoje, oQue) {
  const n = diasSem(ultimo, hoje);
  return el('div', { class: 'cartao destaque-numero' },
    el('span', { class: 'nota' }, titulo),
    el('strong', {}, n === null ? '—' : String(n)),
    el('span', { class: 'nota' }, n === null ? `Nenhum registro de ${oQue} antes de hoje.`
      : `${n === 1 ? 'dia' : 'dias'} · último: ${diaMes(ultimo)} às ${ultimo.slice(11, 16)}`));
}

/** Cores dos gráficos: categóricas validadas (claro/escuro) para as médias; escala de um azul para a intensidade. */
function coresGraficos() {
  const escuro = matchMedia('(prefers-color-scheme: dark)').matches;
  const css = getComputedStyle(document.documentElement);
  const v = (n) => css.getPropertyValue(n).trim();
  return {
    texto: v('--texto'), suave: v('--suave'), grade: v('--borda'), fundo: v('--cartao'),
    barra: escuro ? '#5b6670' : '#c3cad1',
    medias: escuro ? ['#338ced', '#e76624', '#00a888', '#d28e05'] : ['#257de0', '#f47230', '#00b894', '#f2a600'],
    ponto: escuro ? '#338ced' : '#257de0',
    gases: escuro ? ['#1757ac', '#519ced', '#b6d5f8'] : ['#84b9f3', '#2370cd', '#0e3d7e'],
  };
}

function opcoesBase(cor, extra = {}) {
  return {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { position: 'bottom', labels: { color: cor.texto, usePointStyle: true, boxWidth: 8, padding: 14 } },
      tooltip: { backgroundColor: cor.fundo, titleColor: cor.texto, bodyColor: cor.texto, footerColor: cor.texto, borderColor: cor.grade,
        borderWidth: 1, padding: 10, usePointStyle: true },
    },
    scales: {
      x: { ticks: { color: cor.suave, maxRotation: 0, autoSkipPadding: 8 }, grid: { display: false } },
      y: { beginAtZero: true, ticks: { color: cor.suave, precision: 0 }, grid: { color: cor.grade }, border: { display: false } },
    },
    ...extra,
  };
}

function desenharGraficos() {
  if (!estado) return;
  const tela = $('tela-relatorios');
  graficos.splice(0).forEach((g) => g.destroy());
  if (abaRel === 'hidrico') return desenharHidrico();
  const r = relatorio && relatorio.r;
  const topo = topoRelatorio();
  if (!r) return preencher(tela, topo, el('p', { class: 'nota' }, 'Carregando…'));
  if (!r.inicio) return preencher(tela, topo, el('p', { class: 'nota' }, 'Nenhuma evacuação registrada ainda.'));

  const c = contasEvacuacao(r);
  const canvas = () => el('div', { class: 'grafico' }, el('canvas', { role: 'img' }));
  const g1 = canvas(), g2 = canvas(), g3 = canvas();
  const faltam = MEDIAS.filter((n) => n > c.diasDeRegistro);
  const tabela = el('details', { class: 'cartao tabela-rel' },
    el('summary', {}, 'Ver os números em tabela'),
    el('div', { class: 'rolagem' }, el('table', {},
      el('thead', {}, el('tr', {}, ['Dia', 'Fezes (g)', 'Evacuações', 'Gases', ...MEDIAS.map((n) => `Média ${n} d`)].map((t) => el('th', {}, t)))),
      el('tbody', {}, [...c.linhas].reverse().map((l) => el('tr', {},
        el('td', {}, diaMes(l.dia)), el('td', {}, String(l.g)), el('td', {}, String(l.evac)), el('td', {}, String(l.gases)),
        l.medias.map((m) => el('td', {}, m === null ? '—' : String(m)))))))));

  preencher(tela, topo,
    el('p', { class: 'nota' }, `Atualizado às ${horaDe(relatorio.quando)}. `,
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarRelatorio(); } }, 'Atualizar')),
    el('div', { class: 'cards-dias' },
      cardDiasSem('Dias sem evacuar', r.ultima_fezes, r.hoje, 'evacuação com fezes'),
      cardDiasSem('Dias sem gases', r.ultimos_gases, r.hoje, 'gases')),
    el('p', { class: 'nota nota-cards' }, 'Contam só dias completos, até ontem: hoje ainda está acontecendo. Nos gráficos, hoje aparece.'),
    el('section', { class: 'cartao cartao-grafico' },
      el('h3', {}, 'Fezes por dia e médias móveis'),
      el('p', { class: 'nota' }, 'Colunas: gramas no dia. Linhas: média dos últimos 3, 5, 7 e 10 dias (dia sem evacuação conta 0).'
        + (faltam.length ? ` A média de ${faltam.join(', ')} dias aparece quando houver esse número de dias de registro.` : '')),
      g1),
    el('section', { class: 'cartao cartao-grafico' },
      el('h3', {}, 'Escala de Bristol por evacuação'),
      el('p', { class: 'nota' }, '1–2 duras · 3–4 formato normal · 5–7 moles a líquidas. Cada ponto é uma evacuação com fezes.'),
      g2),
    el('section', { class: 'cartao cartao-grafico' },
      el('h3', {}, 'Gases nos últimos 10 dias'),
      el('p', { class: 'nota' }, 'Episódios com gases por dia, pela intensidade marcada.'),
      g3),
    secaoMedicamentosRel({ relatorio: 'Evacuação' }),
    tabela,
    secaoMedicamentosRel({ escolher: true }));

  const meu = pedidoRel;
  carregarChartJs().then(() => {
    if (meu !== pedidoRel || telaAtual !== 'tela-relatorios' || !g1.isConnected) return;
    const cor = coresGraficos();
    const rotulos = c.linhas.map((l) => diaMes(l.dia));
    graficos.push(new Chart(g1.firstChild, {
      data: { labels: rotulos, datasets: [
        { type: 'bar', label: 'Fezes no dia (g)', data: c.linhas.map((l) => l.g), backgroundColor: cor.barra,
          borderRadius: 4, borderSkipped: 'start', maxBarThickness: 32, order: 2 },
        ...MEDIAS.map((n, k) => ({ type: 'line', label: `Média ${n} dias`, data: c.linhas.map((l) => l.medias[k]),
          borderColor: cor.medias[k], backgroundColor: cor.medias[k], borderWidth: 2, pointRadius: 2.5,
          pointHoverRadius: 5, tension: 0, spanGaps: false, order: 1 })),
      ] },
      options: opcoesBase(cor, { plugins: { ...opcoesBase(cor).plugins,
        tooltip: { ...opcoesBase(cor).plugins.tooltip, filter: (x) => x.raw !== null,
          callbacks: { label: (x) => `${x.dataset.label}: ${x.raw} g` } } } }),
    }));
    const inicioMs = new Date(c.primeiro + 'T00:00').getTime();
    const fimMs = new Date(somaDias(r.hoje, 1) + 'T00:00').getTime();
    graficos.push(new Chart(g2.firstChild, {
      type: 'scatter',
      data: { datasets: [{ label: 'Bristol', data: c.bristol.map((e) => ({ x: new Date(e.data_hora).getTime(), y: e.bristol, g: e.quantidade, t: e.data_hora })),
        backgroundColor: cor.ponto, borderColor: cor.fundo, borderWidth: 2, pointRadius: 6, pointHoverRadius: 8 }] },
      options: opcoesBase(cor, {
        interaction: { mode: 'nearest', intersect: true },
        plugins: { legend: { display: false }, tooltip: { ...opcoesBase(cor).plugins.tooltip, callbacks: {
          title: () => '', label: (x) => `${diaMes(x.raw.t)} ${x.raw.t.slice(11, 16)} · Bristol ${x.raw.y}${x.raw.g ? ` · ${x.raw.g} g` : ''}` } } },
        scales: {
          x: { type: 'linear', min: inicioMs, max: fimMs, grid: { display: false },
            afterBuildTicks: (eixo) => { eixo.ticks = c.linhas.map((l) => ({ value: new Date(l.dia + 'T00:00').getTime() })); },
            ticks: { color: cor.suave, maxRotation: 0, autoSkipPadding: 12,
              callback: (v) => diaMes(new Date(v).toLocaleDateString('sv-SE')) } },
          y: { min: 0.5, max: 7.5, grid: { color: cor.grade }, border: { display: false },
            afterBuildTicks: (eixo) => { eixo.ticks = [1, 2, 3, 4, 5, 6, 7].map((value) => ({ value })); },
            ticks: { color: cor.suave } },
        },
      }),
    }));
    graficos.push(new Chart(g3.firstChild, {
      type: 'bar',
      data: { labels: c.gases10.map((d) => diaMes(d.dia)), datasets: INTENSIDADES.map((i, k) => ({
        label: i, data: c.gases10.map((d) => d[i]), backgroundColor: cor.gases[k],
        borderColor: cor.fundo, borderWidth: { top: 2 }, borderSkipped: 'start', maxBarThickness: 40 })) },
      options: opcoesBase(cor, { scales: {
        x: { stacked: true, ticks: { color: cor.suave, maxRotation: 0 }, grid: { display: false } },
        y: { stacked: true, beginAtZero: true, ticks: { color: cor.suave, precision: 0 }, grid: { color: cor.grade }, border: { display: false } },
      } }),
    }));
  }).catch(() => {
    if (!g1.isConnected) return;
    for (const g of [g1, g2, g3]) preencher(g, el('p', { class: 'nota' }, 'Não deu para carregar o desenho do gráfico (sem internet?). Os números estão na tabela abaixo.'));
    tabela.open = true;
  });
}

// ---------------------------------------------------------------- Relatório: abas Evacuação | Hídrico

const ABAS_REL = [['evacuacao', '🚽 Evacuação'], ['hidrico', '💧 Hídrico']];
let abaRel = lerJson(CH_ABA_REL, 'evacuacao') === 'hidrico' ? 'hidrico' : 'evacuacao';
let relHidrico = lerJson(CH_REL_HIDRICO, null);   // { r, quando }

/** Título, abas (Evacuação | Hídrico) e período; o período vale para as duas abas. */
function topoRelatorio() {
  return [
    el('h2', {}, 'Relatório'),
    el('div', { class: 'chips hoje-abas duas', role: 'tablist' }, ABAS_REL.map(([k, rotulo]) => el('button', {
      type: 'button', role: 'tab', 'aria-selected': String(k === abaRel), class: 'chip' + (k === abaRel ? ' ativo' : ''),
      onclick: () => { if (k === abaRel) return; abaRel = k; gravarJson(CH_ABA_REL, k); desenharGraficos(); carregarRelatorio(); },
    }, rotulo))),
    el('div', { class: 'chips' }, [14, 30, 90].map((n) => el('button', {
      type: 'button', class: 'chip' + (n === diasRel ? ' ativo' : ''),
      onclick: () => { diasRel = n; avisar('Buscando…', 2); desenharGraficos(); carregarRelatorio(); },
    }, `${n} dias`))),
  ];
}

async function carregarHidrico() {
  const meu = ++pedidoRel;
  try {
    const r = await chamar('relatorio_hidrico', { dias: diasRel });
    if (meu !== pedidoRel) return;
    if (r.ok) {
      relHidrico = { r, quando: Date.now() };
      gravarJson(CH_REL_HIDRICO, relHidrico);
    } else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoRel) avisar(relHidrico ? 'Sem conexão: mostrando os últimos gráficos guardados.' : 'Sem conexão. Tente de novo.', 5);
  }
  if (meu === pedidoRel && telaAtual === 'tela-relatorios' && abaRel === 'hidrico') desenharGraficos();
}

const TURNOS_REL = ['00h–06h', '06h–12h', '12h–18h', '18h–24h'];
/** Saídas que contam como urina (xixi), pelo nome do tipo em Cadastros → Auxiliares → Tipos do hídrico. */
const ehUrina = (tipo) => /urina|xixi|papagaio|sonda|fralda|diurese|comadre/i.test(tipo);
const comSinal = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toLocaleString('pt-BR');
const ml = (n) => `${Math.round(n).toLocaleString('pt-BR')} ml`;
const vezes = (n) => `${n} ${n === 1 ? 'vez' : 'vezes'}`;
/** Média de vezes, com até uma casa decimal: "1,2 vez", "3,4 vezes" (abaixo de 2 fica no singular). */
const vezesMedia = (n) => { const x = Math.round(n * 10) / 10; return `${x.toLocaleString('pt-BR')} ${x < 2 ? 'vez' : 'vezes'}`; };
/** Quartis (25%, 50% = mediana, 75%) de uma lista de números, com interpolação entre vizinhos; lista vazia devolve null. */
function quartis(lista) {
  if (!lista.length) return null;
  const v = [...lista].sort((a, b) => a - b);
  return [0.25, 0.5, 0.75].map((p) => { const i = p * (v.length - 1), b = Math.floor(i); return v[b] + (i - b) * ((v[b + 1] ?? v[b]) - v[b]); });
}

/**
 * Contas do balanço hídrico (dia = 00h–24h; turnos de 6 h pela hora do registro). Médias por turno: só dias
 * completos (hoje fica de fora enquanto houver outro dia), dia sem registro conta 0.
 */
function contasHidrico(r) {
  const primeiro = maior(somaDias(r.hoje, -(r.dias - 1)), r.inicio);
  const dias = [];
  for (let k = primeiro; k <= r.hoje; k = somaDias(k, 1)) dias.push(k);
  const porDia = {};
  for (const k of dias) porDia[k] = { dia: k, entrada: 0, saida: 0, urina: 0, vezesUrina: 0,
    turnosUrina: [0, 0, 0, 0], turnosVezesUrina: [0, 0, 0, 0], turnosEntrada: [0, 0, 0, 0],
    horasUrina: Array(24).fill(0), horasVezesUrina: Array(24).fill(0) };
  const tipos = { 'Entrada': {}, 'Saída': {} };
  const nomesUrina = new Set();
  const eventos = r.eventos.filter((e) => porDia[e.data_hora.slice(0, 10)] && tipos[e.sentido]);
  for (const e of eventos) {
    const d = porDia[e.data_hora.slice(0, 10)];
    const h = Number(e.data_hora.slice(11, 13));
    const t = Math.min(3, Math.floor(h / 6));
    const v = e.volume_ml || 0;
    const tp = tipos[e.sentido][e.tipo] || (tipos[e.sentido][e.tipo] = { ml: 0, n: 0 });
    tp.ml += v; tp.n++;
    if (e.sentido === 'Entrada') { d.entrada += v; d.turnosEntrada[t] += v; }
    else {
      d.saida += v;
      if (ehUrina(e.tipo)) {   // cada registro de urina = 1 vez
        d.urina += v; d.turnosUrina[t] += v;
        d.vezesUrina++; d.turnosVezesUrina[t]++;
        d.horasUrina[h] += v; d.horasVezesUrina[h]++;
        nomesUrina.add(e.tipo);
      }
    }
  }
  const linhas = dias.map((k) => ({ ...porDia[k], saldo: porDia[k].entrada - porDia[k].saida }));
  const completos = linhas.length > 1 ? linhas.slice(0, -1) : linhas;
  const mediaTurno = (campo) => [0, 1, 2, 3].map((i) => Math.round(completos.reduce((s, l) => s + l[campo][i], 0) / completos.length));
  // urina hora a hora (24) e por turno (4), nos dias completos: total de ml, total de vezes e em quantos dias aconteceu
  const somarUrina = (campoMl, campoVezes, n) => Array.from({ length: n }, (_, i) => completos.reduce((s, l) => (
    { ml: s.ml + l[campoMl][i], n: s.n + l[campoVezes][i], dias: s.dias + (l[campoVezes][i] ? 1 : 0) }), { ml: 0, n: 0, dias: 0 }));
  // cada xixi dos dias completos: hora do dia (0 a 24) × ml; e os quartis do volume em cada turno
  const ultimo = completos[completos.length - 1].dia;
  const pontosUrina = eventos.filter((e) => e.sentido === 'Saída' && ehUrina(e.tipo) && e.data_hora.slice(0, 10) <= ultimo)
    .map((e) => ({ x: Number(e.data_hora.slice(11, 13)) + Number(e.data_hora.slice(14, 16)) / 60, y: e.volume_ml || 0, t: e.data_hora }));
  const quartisUrina = [0, 1, 2, 3].map((i) => quartis(pontosUrina.filter((p) => Math.floor(p.x / 6) === i).map((p) => p.y)));
  const ordenar = (o) => Object.entries(o).map(([nome, v]) => ({ nome, ...v })).sort((a, b) => b.ml - a.ml);
  return {
    primeiro, linhas, diasCompletos: completos.length,
    urina: eventos.filter((e) => e.sentido === 'Saída' && ehUrina(e.tipo)),
    entradas: eventos.filter((e) => e.sentido === 'Entrada'),
    nomesUrina: [...nomesUrina],
    urinaPorHora: somarUrina('horasUrina', 'horasVezesUrina', 24), urinaPorTurno: somarUrina('turnosUrina', 'turnosVezesUrina', 4),
    pontosUrina, quartisUrina, mediaEntrada: mediaTurno('turnosEntrada'),
    tiposSaida: ordenar(tipos['Saída']), tiposEntrada: ordenar(tipos['Entrada']),
  };
}

/** Cores do hídrico: entrada azul e saída laranja (1º e 2º categóricos); turnos numa escala de um azul (claro → escuro). */
function coresHidrico() {
  const cor = coresGraficos();
  const escuro = matchMedia('(prefers-color-scheme: dark)').matches;
  return { ...cor, entrada: cor.medias[0], saida: cor.medias[1],
    turnos: escuro ? ['#1757ac', '#2370cd', '#519ced', '#b6d5f8'] : ['#84b9f3', '#338ced', '#1b64be', '#0e3d7e'],
    acima: escuro ? 'rgba(51,140,237,0.22)' : 'rgba(37,125,224,0.16)',
    abaixo: escuro ? 'rgba(231,102,36,0.26)' : 'rgba(244,114,48,0.2)' };
}

function cardNumero(titulo, valor, nota) {
  return el('div', { class: 'cartao destaque-numero' }, el('span', { class: 'nota' }, titulo), el('strong', {}, valor),
    el('span', { class: 'nota' }, nota));
}

function desenharHidrico() {
  const tela = $('tela-relatorios');
  const r = relHidrico && relHidrico.r;
  const topo = topoRelatorio();
  if (!r) return preencher(tela, topo, el('p', { class: 'nota' }, 'Carregando…'));
  if (!r.inicio) return preencher(tela, topo, el('p', { class: 'nota' }, 'Nenhuma entrada ou saída hídrica registrada ainda.'));

  const c = contasHidrico(r);
  const hoje = c.linhas[c.linhas.length - 1];
  const canvas = () => el('div', { class: 'grafico' }, el('canvas', { role: 'img' }));
  const canvasBaixo = (n) => el('div', { class: 'grafico', style: `height:${Math.max(140, 56 + n * 40)}px` }, el('canvas', { role: 'img' }));
  const g = { saldo: canvas(), urina: canvas(), urinaDia: canvas(), urinaHoraMl: canvas(), urinaHoraVezes: canvas(), urinaPontos: canvas(), tiposSaida: canvasBaixo(c.tiposSaida.length),
    entrada: canvas(), entradaDia: canvas(), entradaMedia: canvas(), tiposEntrada: canvasBaixo(c.tiposEntrada.length) };
  const secao = (titulo, nota, grafico) => el('section', { class: 'cartao cartao-grafico' }, el('h3', {}, titulo), el('p', { class: 'nota' }, nota), grafico);
  const semDados = (texto) => el('p', { class: 'nota' }, texto);
  const notaMedia = c.diasCompletos === c.linhas.length
    ? `Média de ${c.diasCompletos} ${c.diasCompletos === 1 ? 'dia' : 'dias'}.`
    : `Média dos ${c.diasCompletos} ${c.diasCompletos === 1 ? 'dia completo' : 'dias completos'} (hoje fica de fora até acabar); dia sem registro conta 0.`;
  // urina hora a hora: em cima o resumo de cada turno (caixa de 6 horas), alinhado com as colunas dos dois gráficos
  g.urinaHoraVezes.classList.add('grafico-vezes');
  const urinaHoras = el('div', { class: 'urina-horas' },
    el('div', { class: 'urina-caixas' }, c.urinaPorTurno.map((t, i) => el('div', {},
      el('strong', {}, TURNOS_REL[i]), el('span', {}, ml(t.ml / c.diasCompletos)),
      el('span', {}, vezesMedia(t.n / c.diasCompletos)), t.n ? el('span', { class: 'suave' }, `${ml(t.ml / t.n)}/vez`) : null))),
    el('p', { class: 'nota' }, 'Volume: ml em cada hora, por dia'), g.urinaHoraMl,
    el('p', { class: 'nota' }, 'Frequência: vezes em cada hora, por dia'), g.urinaHoraVezes);
  // cada xixi é um ponto: escala de 100 em 100 ml, e a altura cresce com o maior volume para as linhas não se apertarem
  const topoPontos = 100 * (Math.floor(Math.max(0, ...c.pontosUrina.map((p) => p.y)) / 100) + 1);
  g.urinaPontos.style.height = `${Math.min(780, Math.max(300, 40 + 0.32 * topoPontos))}px`;
  // em cima, a mediana do volume e a média de vezes por dia em cada turno
  const urinaPontos = el('div', { class: 'urina-horas' },
    el('div', { class: 'urina-caixas' }, c.quartisUrina.map((q, i) => el('div', {}, el('strong', {}, TURNOS_REL[i]),
      el('span', {}, el('span', { class: 'rotulo' }, 'mediana '), q ? ml(q[1]) : '–'),
      el('span', {}, el('span', { class: 'rotulo' }, 'média '), vezesMedia(c.urinaPorTurno[i].n / c.diasCompletos))))),
    g.urinaPontos);
  const tabela = el('details', { class: 'cartao tabela-rel' },
    el('summary', {}, 'Ver os números em tabela'),
    el('div', { class: 'rolagem' }, el('table', {},
      el('thead', {}, el('tr', {}, ['Dia', 'Entrada (ml)', 'Saída (ml)', 'Urina (ml)', 'Urina (vezes)', 'Saldo (ml)', ...TURNOS_REL.map((t) => `Urina ${t}`)].map((t) => el('th', {}, t)))),
      el('tbody', {}, [...c.linhas].reverse().map((l) => el('tr', {},
        el('td', {}, diaMes(l.dia)), el('td', {}, String(l.entrada)), el('td', {}, String(l.saida)), el('td', {}, String(l.urina)), el('td', {}, String(l.vezesUrina)),
        el('td', {}, comSinal(l.saldo)), l.turnosUrina.map((v) => el('td', {}, String(v)))))))));

  preencher(tela, topo,
    el('p', { class: 'nota' }, `Atualizado às ${horaDe(relHidrico.quando)}. `,
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarRelatorio(); } }, 'Atualizar')),
    el('div', { class: 'cards-tres' },
      cardNumero('Entrada hoje', ml(hoje.entrada), 'até agora'),
      cardNumero('Saída hoje', ml(hoje.saida), hoje.urina ? `urina: ${ml(hoje.urina)}` : 'até agora'),
      cardNumero('Saldo hoje', `${comSinal(hoje.saldo)} ml`, hoje.saldo > 0 ? 'positivo: entrou mais' : hoje.saldo < 0 ? 'negativo: saiu mais' : 'empatado')),

    el('h3', { class: 'titulo-secao' }, 'Balanço'),
    secao('Saldo do dia: entrada − saída', 'Acima de zero: entrou mais do que saiu (positivo). Abaixo: saiu mais (negativo). Hoje ainda está acontecendo.', g.saldo),

    el('h3', { class: 'titulo-secao' }, 'Urina'),
    secao('Quantas vezes fez xixi por dia', (c.nomesUrina.length ? `A altura da coluna é o número de vezes no dia; cada registro de urina conta 1 vez (tipos: ${c.nomesUrina.join(', ')}). Hoje ainda está acontecendo.`
      : 'Nenhuma saída de urina no período.') + ' Conta como urina a saída cujo tipo tem urina, xixi, papagaio, sonda, fralda, diurese ou comadre no nome.',
    c.urina.length ? g.urina : semDados('Sem dados para desenhar.')),
    secao('Urina por turno, dia a dia', 'Soma dos ml de cada turno de 6 horas. A altura da coluna é o total de urina do dia. Toque na coluna para ver os ml e quantas vezes em cada turno.',
      c.urina.length ? g.urinaDia : semDados('Sem dados para desenhar.')),
    secao('Xixi hora a hora, em cada turno', `Quanto e quantas vezes, dentro de cada turno de 6 horas. ${notaMedia} Toque numa coluna para ver os números da hora.`,
      c.urinaPorTurno.some((t) => t.n) ? urinaHoras : semDados('Sem dados para desenhar.')),
    secao('Cada xixi é um ponto', 'Quanto mais alto o ponto, maior o volume (ml). Faixa sombreada: metade dos xixis do turno fica ali dentro; o risco é a mediana. A média é de vezes por dia, nos mesmos dias do gráfico de cima. Toque num ponto para ver a hora e os ml.',
      c.pontosUrina.length ? urinaPontos : semDados('Sem dados para desenhar.')),
    secao('Saídas por tipo', 'Total no período, em ml, por onde saiu (papagaio, sonda de alívio, drenagem, vômito…).',
      c.tiposSaida.length ? g.tiposSaida : semDados('Nenhuma saída no período.')),

    el('h3', { class: 'titulo-secao' }, 'Entrada'),
    secao('Quanto líquido entrou por dia', 'A altura da coluna é o total de entrada no dia, em ml (água, dieta, soro…). Hoje ainda está acontecendo.',
      c.entradas.length ? g.entrada : semDados('Nenhuma entrada no período.')),
    secao('Entrada por turno, dia a dia', 'Soma dos ml de cada turno de 6 horas. A altura da coluna é o total que entrou no dia.',
      c.entradas.length ? g.entradaDia : semDados('Sem dados para desenhar.')),
    secao('Em que turno entra mais líquido', `Entrada por turno, em ml por dia. ${notaMedia}`, c.entradas.length ? g.entradaMedia : semDados('Sem dados para desenhar.')),
    secao('Entradas por tipo', 'Total no período, em ml, pelo que entrou.', c.tiposEntrada.length ? g.tiposEntrada : semDados('Nenhuma entrada no período.')),
    secaoMedicamentosRel({ relatorio: 'Hídrico' }),
    tabela);

  const meu = pedidoRel;
  carregarChartJs().then(() => {
    if (meu !== pedidoRel || telaAtual !== 'tela-relatorios' || abaRel !== 'hidrico' || !g.saldo.isConnected) return;
    const cor = coresHidrico();
    const base = opcoesBase(cor);
    const dica = (extra) => ({ ...base.plugins.tooltip, ...extra });
    const rotulos = c.linhas.map((l) => diaMes(l.dia));
    const novo = (alvo, config) => { if (alvo.isConnected && alvo.firstChild) graficos.push(new Chart(alvo.firstChild, config)); };

    // saldo: uma linha; a área acima de zero em azul, abaixo em laranja
    novo(g.saldo, {
      type: 'line',
      data: { labels: rotulos, datasets: [{ label: 'Saldo', data: c.linhas.map((l) => l.saldo), borderColor: cor.texto,
        backgroundColor: cor.texto, borderWidth: 2, pointRadius: 3, pointHoverRadius: 6, tension: 0,
        fill: { target: 'origin', above: cor.acima, below: cor.abaixo } }] },
      options: opcoesBase(cor, {
        plugins: { legend: { display: false }, tooltip: dica({ callbacks: {
          label: (x) => `Saldo: ${comSinal(x.raw)} ml`,
          afterLabel: (x) => { const l = c.linhas[x.dataIndex]; return `Entrada: ${ml(l.entrada)}\nSaída: ${ml(l.saida)}`; } } }) },
        scales: { x: base.scales.x, y: { ...base.scales.y, beginAtZero: false, suggestedMin: 0, suggestedMax: 0, grace: '10%',
          grid: { color: (ctx) => (ctx.tick.value === 0 ? cor.suave : cor.grade), lineWidth: (ctx) => (ctx.tick.value === 0 ? 1.5 : 1) },
          ticks: { ...base.scales.y.ticks, callback: (v) => comSinal(v) } } },
      }),
    });

    // frequência: quantas vezes fez xixi em cada dia
    novo(g.urina, {
      type: 'bar',
      data: { labels: rotulos, datasets: [{ label: 'Xixi', data: c.linhas.map((l) => l.vezesUrina), backgroundColor: cor.saida,
        borderRadius: 4, borderSkipped: 'start', maxBarThickness: 32 }] },
      options: opcoesBase(cor, {
        plugins: { legend: { display: false }, tooltip: dica({ callbacks: { label: (x) => `Xixi: ${vezes(x.raw)}` } }) },
        scales: { x: base.scales.x, y: { ...base.scales.y, title: { display: true, text: 'vezes', color: cor.suave } } },
      }),
    });

    // total de entrada em cada dia
    novo(g.entrada, {
      type: 'bar',
      data: { labels: rotulos, datasets: [{ label: 'Entrada', data: c.linhas.map((l) => l.entrada), backgroundColor: cor.entrada,
        borderRadius: 4, borderSkipped: 'start', maxBarThickness: 32 }] },
      options: opcoesBase(cor, {
        plugins: { legend: { display: false }, tooltip: dica({ callbacks: { label: (x) => `Entrada: ${ml(x.raw)}` } }) },
        scales: { x: base.scales.x, y: { ...base.scales.y, title: { display: true, text: 'ml', color: cor.suave } } },
      }),
    });

    // por turno, dia a dia: colunas empilhadas, um tom de azul por turno; com campoVezes, a dica diz também quantas vezes
    const porTurnoDia = (alvo, campo, campoVezes) => novo(alvo, {
      type: 'bar',
      data: { labels: rotulos, datasets: TURNOS_REL.map((t, i) => ({ label: t, data: c.linhas.map((l) => l[campo][i]),
        backgroundColor: cor.turnos[i], borderColor: cor.fundo, borderWidth: { top: 2 }, borderSkipped: 'start', maxBarThickness: 32 })) },
      options: opcoesBase(cor, {
        plugins: { ...base.plugins, tooltip: dica({ filter: (x) => x.raw > 0, callbacks: {
          label: (x) => `${x.dataset.label}: ${ml(x.raw)}${campoVezes ? ` · ${vezes(c.linhas[x.dataIndex][campoVezes][x.datasetIndex])}` : ''}`,
          footer: (itens) => {
            if (!itens.length) return '';
            const l = c.linhas[itens[0].dataIndex];
            const soma = (k) => l[k].reduce((a, b) => a + b, 0);
            return `Total do dia: ${ml(soma(campo))}${campoVezes ? ` · ${vezes(soma(campoVezes))}` : ''}`;
          } } }) },
        scales: { x: { ...base.scales.x, stacked: true }, y: { ...base.scales.y, stacked: true } },
      }),
    });
    porTurnoDia(g.urinaDia, 'turnosUrina', 'turnosVezesUrina');
    porTurnoDia(g.entradaDia, 'turnosEntrada');

    // urina hora a hora: 24 colunas no tom do turno, com um risco entre os turnos; o eixo tem largura fixa para alinhar com o resumo
    const riscoTurnos = (posicao) => ({ id: 'riscoTurnos', beforeDatasetsDraw: ({ ctx, chartArea: a, scales: { x } }) => {
      ctx.save(); ctx.strokeStyle = cor.suave; ctx.globalAlpha = 0.6; ctx.lineWidth = 1;
      for (const h of [6, 12, 18]) {
        const px = Math.round(posicao(x, h)) + 0.5;
        ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
      }
      ctx.restore();
    } });
    const eixoAlinhado = { ...base.scales.y, ticks: { ...base.scales.y.ticks, maxTicksLimit: 6 }, afterFit: (eixo) => { eixo.width = 44; } };
    const porHora = (alvo, valores) => novo(alvo, {
      type: 'bar', plugins: [riscoTurnos((x, h) => (x.getPixelForValue(h - 1) + x.getPixelForValue(h)) / 2)],
      data: { labels: valores.map((_, h) => `${h}h`), datasets: [{ label: 'Urina', data: valores, backgroundColor: valores.map((_, h) => cor.turnos[Math.floor(h / 6)]),
        borderRadius: 3, borderSkipped: 'start', categoryPercentage: 1, barPercentage: 0.78 }] },
      options: opcoesBase(cor, {
        plugins: { legend: { display: false }, tooltip: dica({ displayColors: false, callbacks: {
          title: (x) => { const h = x[0].dataIndex; return `Das ${h}h às ${h + 1}h`; },
          label: (x) => { const u = c.urinaPorHora[x.dataIndex];
            return u.n ? [`${ml(u.ml / c.diasCompletos)} por dia, em média`, `${vezesMedia(u.n / c.diasCompletos)} por dia, ${ml(u.ml / u.n)} cada`,
              `Aconteceu em ${u.dias} de ${c.diasCompletos} ${c.diasCompletos === 1 ? 'dia' : 'dias'}`] : 'Nenhum registro'; } } }) },
        scales: { x: { ...base.scales.x, ticks: { ...base.scales.x.ticks, autoSkip: false, callback: (_, h) => (h % 3 ? '' : `${h}h`) } },
          y: eixoAlinhado },
      }),
    });
    porHora(g.urinaHoraMl, c.urinaPorHora.map((u) => u.ml / c.diasCompletos));
    porHora(g.urinaHoraVezes, c.urinaPorHora.map((u) => u.n / c.diasCompletos));

    // cada xixi é um ponto; atrás, a faixa entre os quartis de cada turno; por cima (com contorno), o risco da mediana
    const porTurno = ({ ctx, scales: { x, y } }, desenhar) => {
      ctx.save();
      c.quartisUrina.forEach((q, i) => {
        const esq = x.getPixelForValue(6 * i) + 2;
        if (q) desenhar(ctx, q.map((v) => y.getPixelForValue(v)), esq, x.getPixelForValue(6 * i + 6) - 1 - esq);
      });
      ctx.restore();
    };
    const caixaVolume = { id: 'caixaVolume',
      beforeDatasetsDraw: (g1) => porTurno(g1, (ctx, [q1, , q3], esq, largura) => {
        ctx.globalAlpha = 0.13; ctx.fillStyle = cor.texto; ctx.fillRect(esq, q3, largura, q1 - q3);
      }),
      afterDatasetsDraw: (g1) => porTurno(g1, (ctx, [, mediana], esq, largura) => {
        ctx.fillStyle = cor.fundo; ctx.fillRect(esq, mediana - 2, largura, 4);
        ctx.fillStyle = cor.texto; ctx.fillRect(esq, mediana - 1, largura, 2);
      }) };
    const raio = c.pontosUrina.length > 400 || g.urinaPontos.clientWidth < 480 ? 3 : 4.5;   // menor no celular e em 90 dias (mais de mil pontos)
    novo(g.urinaPontos, {
      type: 'scatter', plugins: [riscoTurnos((x, h) => x.getPixelForValue(h)), caixaVolume],
      data: { datasets: [{ label: 'Urina', data: c.pontosUrina, backgroundColor: c.pontosUrina.map((p) => cor.turnos[Math.floor(p.x / 6)]),
        borderColor: cor.fundo, borderWidth: 1, pointRadius: raio, pointHoverRadius: raio + 3, clip: 8 }] },
      options: opcoesBase(cor, {
        layout: { autoPadding: false },   // sem folga à direita (aqui e no afterFit), para alinhar com o resumo
        interaction: { mode: 'nearest', intersect: false, axis: 'xy' },
        plugins: { legend: { display: false }, tooltip: dica({ displayColors: false, callbacks: {
          title: () => '', label: (x) => `${diaMes(x.raw.t)} às ${x.raw.t.slice(11, 16)} · ${ml(x.raw.y)}` } }) },
        scales: { x: { type: 'linear', min: 0, max: 24, grid: { display: false }, afterFit: (eixo) => { eixo.paddingRight = 0; },
          ticks: { color: cor.suave, stepSize: 3, maxRotation: 0, autoSkip: false, callback: (h) => (h === 24 ? '' : `${h}h`) } },
          y: { ...eixoAlinhado, max: topoPontos, ticks: { ...base.scales.y.ticks, stepSize: 100 } } },
      }),
    });

    // média por turno: quatro colunas, nos mesmos tons dos turnos
    const mediaTurno = (alvo, medias, oQue) => novo(alvo, {
      type: 'bar',
      data: { labels: TURNOS_REL, datasets: [{ label: oQue, data: medias, backgroundColor: cor.turnos, borderRadius: 4,
        borderSkipped: 'start', maxBarThickness: 64 }] },
      options: opcoesBase(cor, { plugins: { legend: { display: false },
        tooltip: dica({ callbacks: { label: (x) => `${oQue}: ${ml(x.raw)} por dia, em média` } }) } }),
    });
    mediaTurno(g.entradaMedia, c.mediaEntrada, 'Entrada');

    // por tipo: barras deitadas, do maior para o menor
    const porTipo = (alvo, lista, cr) => {
      const total = lista.reduce((s, t) => s + t.ml, 0) || 1;
      novo(alvo, {
        type: 'bar',
        data: { labels: lista.map((t) => t.nome), datasets: [{ label: 'ml', data: lista.map((t) => t.ml), backgroundColor: cr,
          borderRadius: 4, borderSkipped: 'start', maxBarThickness: 28 }] },
        options: opcoesBase(cor, {
          indexAxis: 'y',
          interaction: { mode: 'index', intersect: false, axis: 'y' },
          plugins: { legend: { display: false }, tooltip: dica({ callbacks: {
            label: (x) => { const t = lista[x.dataIndex]; return `${ml(t.ml)} · ${vezes(t.n)} · ${Math.round(100 * t.ml / total)}%`; } } }) },
          scales: {
            x: { beginAtZero: true, ticks: { color: cor.suave, precision: 0 }, grid: { color: cor.grade }, border: { display: false } },
            y: { ticks: { color: cor.texto }, grid: { display: false } },
          },
        }),
      });
    };
    porTipo(g.tiposSaida, c.tiposSaida, cor.saida);
    porTipo(g.tiposEntrada, c.tiposEntrada, cor.entrada);
  }).catch(() => {
    if (!g.saldo.isConnected) return;
    for (const x of Object.values(g)) preencher(x, el('p', { class: 'nota' }, 'Não deu para carregar o desenho do gráfico (sem internet?). Os números estão na tabela abaixo.'));
    tabela.open = true;
  });
}

// ---------------------------------------------------------------- Estoque de medicação (0.23.0)

const CH_ESTOQUE = 'saudepai.estoque';
let estoqueDados = lerJson(CH_ESTOQUE, null);   // { r, quando }
let pedidoEstoque = 0;
const numBr = (n) => String(Math.round(Number(n) * 100) / 100).replace('.', ',');

async function carregarEstoque() {
  const meu = ++pedidoEstoque;
  try {
    const r = await chamar('estoque');
    if (meu !== pedidoEstoque) return;
    if (r.ok) {
      estoqueDados = { r, quando: Date.now() };
      gravarJson(CH_ESTOQUE, estoqueDados);
    } else if (!r.sair) avisar(r.erro, 6);
  } catch (err) {
    if (meu === pedidoEstoque) avisar(estoqueDados ? 'Sem conexão: mostrando o último estoque guardado.' : 'Sem conexão. Tente de novo.', 5);
  }
  if (meu === pedidoEstoque && telaAtual === 'tela-estoque' && !$('tela-estoque').querySelector('form')) desenharEstoque();
}

function desenharEstoque() {
  if (!estado) return;
  const tela = $('tela-estoque');
  const r = estoqueDados && estoqueDados.r;
  const topo = [el('h2', { class: 'titulo-secao' }, 'Estoque de medicação')];
  if (!r) return preencher(tela, topo, el('p', { class: 'nota' }, 'Carregando…'));
  const avisos = r.itens.filter((i) => i.situacao !== 'OK');
  preencher(tela, topo,
    el('p', { class: 'nota' }, `Atualizado às ${horaDe(estoqueDados.quando)}. `,
      el('button', { class: 'btn-link', type: 'button', onclick: () => { avisar('Atualizando…', 2); carregarEstoque(); } }, 'Atualizar')),
    avisos.length ? el('p', { class: 'aviso-estoque' }, '⚠️ ', avisos.map((i) => `${i.nome}: ${i.situacao.toLowerCase()}`).join(' · ')) : null,
    r.itens.length ? el('div', { class: 'estoque-lista' }, r.itens.map((i) => cartaoEstoque(i, r)))
      : el('p', { class: 'nota' }, 'Nenhum medicamento com estoque controlado ainda.'),
    el('details', { class: 'cartao estoque-ajuda' },
      el('summary', {}, 'Como funciona'),
      el('p', {}, 'Para controlar um medicamento, o admin preenche “Estoque contado em” no cadastro dele (Cadastros → Medicamentos).'),
      el('p', {}, 'Contado na mesma unidade da dose (comprimido, cápsula, sachê): cada dose marcada como administrada tira do estoque '
        + 'sozinha; corrigir ou apagar a dose devolve. Gotas e líquidos: conte em frasco e lance uma saída quando acabar um frasco.'),
      el('p', {}, 'Baixa de medicação (Registrar → Baixa de medicação): quem dá o remédio escolhe o medicamento e diz quanto deu, '
        + 'na unidade do estoque; sai do estoque na hora. Fica no Histórico (aba Baixas), onde o admin corrige ou apaga — e o estoque acompanha.'),
      el('p', {}, 'Saída manual: perda, caiu no chão, veio aberto, acabou o frasco. Entrada (compra) e contagem: só o admin. '
        + 'Contagem = “contei e tem N”: o saldo passa a ser N.'),
      r.sem_controle.length ? el('p', { class: 'nota' }, 'Sem estoque controlado: ' + r.sem_controle.join(', ') + '.') : null));
}

function cartaoEstoque(i, r) {
  const unidade = (n) => doseTexto(numBr(n), i.unidade);
  return el('div', { class: 'cartao estoque-cartao' + (i.situacao === 'OK' ? '' : ' alerta') },
    el('div', { class: 'cad-cartao-topo' }, el('strong', {}, i.nome),
      i.situacao !== 'OK' ? el('span', { class: 'etiqueta-estoque' }, i.situacao) : null),
    el('div', { class: 'estoque-saldo' }, el('strong', {}, numBr(i.saldo)), ' ', doseTexto(i.saldo, i.unidade).replace(/^\S+\s/, '')),
    el('p', { class: 'nota' }, [
      i.minimo ? `mínimo ${unidade(i.minimo)}` : '',
      i.consumo_dia ? `gasta ~${unidade(i.consumo_dia)}/dia` : '',
      i.dias_restantes !== null ? `dá para ~${i.dias_restantes} ${i.dias_restantes === 1 ? 'dia' : 'dias'}` : '',
      i.baixa_automatica ? 'baixa sozinha a cada dose' : 'baixa manual (ex.: acabou um frasco)',
    ].filter(Boolean).join(' · ')),
    r.tipos.length ? el('div', { class: 'cad-acoes' }, r.tipos.map((t) => el('button', {
      class: 'btn-link', type: 'button', onclick: () => abrirLancamento(i, t),
    }, { 'Entrada': '+ Entrada', 'Saída': '− Saída', 'Contagem': '🔢 Contagem' }[t]))) : null,
    i.movimentos.length ? el('details', { class: 'estoque-movs' },
      el('summary', {}, 'Últimos movimentos'),
      el('ul', {}, i.movimentos.map((m) => el('li', {},
        el('span', {}, `${m.data_hora.slice(0, 5)} ${m.data_hora.slice(11, 16)}`),
        el('strong', { class: m.quantidade < 0 ? 'sai' : 'entra' }, (m.quantidade > 0 ? '+' : '') + numBr(m.quantidade)),
        el('span', {}, `${m.tipo}${m.motivo ? ' — ' + m.motivo : ''} · ${m.usuario}`))))) : null);
}

/** Entrada, saída ou contagem: vai direto ao servidor (precisa de internet), como os cadastros. */
function abrirLancamento(i, tipo) {
  const uid = novoUid();   // o mesmo em cada tentativa: reenviar não lança duas vezes
  const spec = {
    titulo: `${tipo}: ${i.nome}`,
    acao: 'estoque_lancar',
    nota: `Saldo agora: ${doseTexto(numBr(i.saldo), i.unidade)}.`,
    campos: [
      { nome: 'quantidade', rotulo: tipo === 'Contagem' ? 'Quantos tem agora' : 'Quantidade', tipo: 'numero', unidade: i.unidade, min: 0,
        valor: tipo === 'Saída' && i.unidade === 'frasco' ? '1' : '' },
      { nome: 'motivo', rotulo: tipo === 'Entrada' ? 'Observação (opcional)' : 'Motivo', tipo: 'area',
        ajuda: { 'Entrada': 'Ex.: compra na farmácia, doação.', 'Saída': 'Ex.: acabou um frasco, caiu no chão, veio aberto.',
          'Contagem': 'Ex.: contagem do mês, conferência do plantão.' }[tipo] },
    ],
    salvar: async (form, erro, voltar) => {
      const d = dadosDoForm(form);
      const n = Number(String(d.quantidade).replace(',', '.'));
      if (d.quantidade === '' || isNaN(n) || n < 0 || (tipo !== 'Contagem' && n === 0)) return erro('Informe a quantidade.');
      if (tipo !== 'Entrada' && !d.motivo) return erro('Escreva o motivo.');
      const botao = form.querySelector('button[type=submit]');
      botao.disabled = true;
      botao.textContent = 'Salvando…';
      try {
        const r = await chamar('estoque_lancar', { medicamento_id: i.medicamento_id, tipo, quantidade: String(n), motivo: d.motivo, uid });
        if (r.repetido) { voltar(); carregarEstoque(); return; }
        if (!r.ok) return erro(r.erro);
        estoqueDados = { r, quando: Date.now() };
        gravarJson(CH_ESTOQUE, estoqueDados);
        avisar(r.mensagem || 'Lançado ✓', 4);
        voltar();
      } catch (err) {
        erro('Sem conexão: não foi lançado. Tente de novo.');
      } finally {
        botao.disabled = false;
        botao.textContent = 'Salvar';
      }
    },
  };
  preencher($('tela-estoque'), formulario(spec, () => desenharEstoque()));
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- Relatório: medicamentos ligados (0.23.0)
//
// Cada função de medicamento pode estar ligada a um relatório (Evacuação, Hídrico, Sinais vitais). O bloco
// secaoMedicamentosRel({ relatorio }) mostra, dentro desse relatório, as doses administradas dos remédios com essas
// funções; secaoMedicamentosRel({ escolher: true }) deixa escolher qualquer função. Use nos outros relatórios também.

const CH_REL_MED = 'saudepai.relatorio_med';
let relMed = lerJson(CH_REL_MED, null);   // { r, quando }
let pedidoRelMed = 0;
let funcaoRelMed = '';
let tentativaRelMed = { dias: 0, quando: 0 };   // sem conexão, não tenta de novo a cada desenho

async function carregarRelMed() {
  const meu = ++pedidoRelMed;
  const dias = diasRel;
  tentativaRelMed = { dias, quando: Date.now() };
  try {
    const r = await chamar('relatorio_medicamentos', { dias });
    if (meu !== pedidoRelMed) return;
    if (r.ok) {
      relMed = { r, quando: Date.now() };
      gravarJson(CH_REL_MED, relMed);
    }
  } catch (err) { /* sem conexão: fica o guardado */ }
  if (meu === pedidoRelMed && telaAtual === 'tela-relatorios') desenharGraficos();
}

/** Doses do período agrupadas por remédio e por dia, só dos remédios com uma das funções. */
function contasRelMed(r, funcoes) {
  const porRemedio = {};
  const porDia = {};
  for (const d of r.doses) {
    const m = r.medicamentos[d.m];
    if (!m || !m.funcoes.some((f) => funcoes.includes(f))) continue;
    const x = porRemedio[d.m] || (porRemedio[d.m] = { id: d.m, nome: m.nome, doses: 0, esporadicas: 0, total: {} });
    x.doses++;
    if (d.e) x.esporadicas++;
    if (d.q) x.total[d.u] = (x.total[d.u] || 0) + d.q;
    const k = d.d.slice(0, 10);
    (porDia[k] = porDia[k] || {})[d.m] = (porDia[k][d.m] || 0) + 1;
  }
  const remedios = Object.values(porRemedio).sort((a, b) => b.doses - a.doses);
  const dias = [];
  for (let k = somaDias(r.hoje, -(r.dias - 1)); k <= r.hoje; k = somaDias(k, 1)) dias.push(k);
  return { remedios, dias, porDia };
}

function secaoMedicamentosRel({ relatorio = '', escolher = false } = {}) {
  const fresco = relMed && relMed.r.dias === diasRel && Date.now() - relMed.quando < 120000;
  if (!fresco && (tentativaRelMed.dias !== diasRel || Date.now() - tentativaRelMed.quando > 120000)) {
    tentativaRelMed = { dias: diasRel, quando: Date.now() };
    setTimeout(() => carregarRelMed(), 0);
  }
  const r = relMed && relMed.r;
  const caixa = el('section', { class: 'cartao cartao-grafico' });
  const encher = (...filhos) => { preencher(caixa, ...filhos); return caixa; };
  const titulo = escolher ? 'Medicamentos por função'
    : `Medicamentos ligados ${({ 'Hídrico': 'ao hídrico', 'Sinais vitais': 'aos sinais vitais' })[relatorio] || 'à ' + relatorio.toLowerCase()}`;
  if (!r) return encher( el('h3', {}, titulo), el('p', { class: 'nota' }, 'Carregando…'));
  let funcoes;
  let seletor = null;
  if (escolher) {
    const nomes = r.funcoes.map((f) => f.nome);
    if (!nomes.includes(funcaoRelMed)) funcaoRelMed = nomes[0] || '';
    funcoes = funcaoRelMed ? [funcaoRelMed] : [];
    seletor = el('label', { class: 'campo-mini' }, 'Função',
      el('select', { onchange: (ev) => { funcaoRelMed = ev.target.value; desenharGraficos(); } },
        nomes.map((n) => el('option', { value: n, selected: n === funcaoRelMed }, n))));
  } else {
    funcoes = r.funcoes.filter((f) => f.relatorio === relatorio).map((f) => f.nome);
  }
  const nota = escolher ? `Doses administradas nos últimos ${r.dias} dias dos remédios com a função escolhida.`
    : funcoes.length ? `Doses administradas nos últimos ${r.dias} dias dos remédios com função ${funcoes.join(', ')}.`
      : 'Nenhuma função ligada a este relatório. Ligue em Cadastros → Auxiliares → Funções.';
  if (!funcoes.length) return encher( el('h3', {}, titulo), seletor, el('p', { class: 'nota' }, nota));
  const c = contasRelMed(r, funcoes);
  if (!c.remedios.length) {
    return encher( el('h3', {}, titulo), seletor, el('p', { class: 'nota' }, nota),
      el('p', { class: 'nota' }, 'Nenhuma dose administrada no período. (O remédio precisa ter a função marcada no cadastro.)'));
  }
  const g = el('div', { class: 'grafico grafico-baixo' }, el('canvas', { role: 'img' }));
  preencher(caixa, el('h3', {}, titulo), seletor, el('p', { class: 'nota' }, nota),
    el('div', { class: 'rolagem' }, el('table', { class: 'tabela-med' },
      el('thead', {}, el('tr', {}, ['Medicamento', 'Doses', 'Se nec.', 'Total'].map((t) => el('th', {}, t)))),
      el('tbody', {}, c.remedios.map((x) => el('tr', {},
        el('td', {}, x.nome), el('td', {}, String(x.doses)), el('td', {}, String(x.esporadicas)),
        el('td', {}, Object.entries(x.total).map(([u, q]) => doseTexto(numBr(q), u)).join(' + ') || '—')))))),
    g);
  const meu = pedidoRel;
  carregarChartJs().then(() => {
    if (meu !== pedidoRel || !g.isConnected) return;
    const cor = coresGraficos();
    graficos.push(new Chart(g.firstChild, {
      type: 'bar',
      data: { labels: c.dias.map(diaMes), datasets: c.remedios.map((x, k) => ({
        label: x.nome, data: c.dias.map((d) => (c.porDia[d] || {})[x.id] || 0),
        backgroundColor: cor.medias[k % cor.medias.length], borderColor: cor.fundo, borderWidth: { top: 2 },
        borderSkipped: 'start', maxBarThickness: 32 })) },
      options: opcoesBase(cor, { scales: {
        x: { stacked: true, ticks: { color: cor.suave, maxRotation: 0, autoSkipPadding: 8 }, grid: { display: false } },
        y: { stacked: true, beginAtZero: true, ticks: { color: cor.suave, precision: 0 }, grid: { color: cor.grade }, border: { display: false } },
      } }),
    }));
  }).catch(() => { if (g.isConnected) preencher(g, el('p', { class: 'nota' }, 'Sem o desenho do gráfico (sem internet?). Os números estão na tabela.')); });
  return caixa;
}

// ---------------------------------------------------------------- início

(async function iniciar() {
  if (!lerSessao()) return mostrarLogin();
  const pedida = telaDoEndereco() || 'tela-hoje';   // abriu por um endereço (…#escala): vai direto para ela
  const guardado = lerJson(CH_HOJE, null);
  if (guardado) {           // mostra na hora a última lista guardada e atualiza por trás
    estado = guardado.r;
    mostrarUsuario(estado.usuario);
    mostrarTela(pedida);
  }
  if (guardado && fila().length) await processarFila();   // primeiro o que ficou preso da última vez
  const r = await carregarHoje(!!guardado);
  if (!guardado) {
    if (!r) return mostrarLogin('Sem conexão com o servidor. Tente de novo.');
    if (!r.ok && !r.sair) return mostrarLogin(r.erro);
    if (r.ok && pedida !== 'tela-hoje') mostrarTela(pedida);
  }
  processarFila();
})();
