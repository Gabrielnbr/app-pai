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

const VERSAO = '0.1.0';
const ABA_ACESSO = 'acesso';
const COLUNAS_ACESSO = ['usuario', 'nome', 'perfil', 'ativo', 'senha_hash', 'sal'];
const PERFIS = ['admin', 'enfermagem', 'leitura'];
const SESSAO_DIAS = 30;
const MAX_TENTATIVAS = 5;
const BLOQUEIO_MIN = 15;

// ---------------------------------------------------------------- entrada HTTP

function doGet() {
  return json_({ ok: true, app: 'app-pai', versao: VERSAO });
}

function doPost(e) {
  let pedido;
  try {
    pedido = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, erro: 'Pedido inválido.' });
  }
  try {
    if (pedido.acao === 'entrar') return json_(entrar_(pedido.dados || {}));

    const usuario = usuarioDaSessao_(pedido.sessao);
    if (!usuario) return json_({ ok: false, erro: 'Sessão expirada. Entre de novo.', sair: true });

    const acao = ACOES_[pedido.acao];
    if (!acao) return json_({ ok: false, erro: 'Ação desconhecida.' });
    return json_(acao(usuario, pedido.dados || {}, pedido.sessao));
  } catch (err) {
    console.error(err);
    return json_({ ok: false, erro: 'Erro no servidor: ' + (err.message || err) });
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
};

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
  return { usuario: u.usuario, nome: u.nome, perfil: u.perfil };
}

// ---------------------------------------------------------------- aba acesso

function abaAcesso_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let aba = ss.getSheetByName(ABA_ACESSO);
  if (!aba) {
    aba = ss.insertSheet(ABA_ACESSO);
    aba.getRange(1, 1, 1, COLUNAS_ACESSO.length).setValues([COLUNAS_ACESSO]).setFontWeight('bold');
    aba.setFrozenRows(1);
  }
  return aba;
}

function lerAcesso_() {
  const aba = abaAcesso_();
  const valores = aba.getDataRange().getValues();
  const cab = valores[0].map(String);
  const idx = {};
  COLUNAS_ACESSO.forEach(function (c) {
    idx[c] = cab.indexOf(c);
    if (idx[c] < 0) throw new Error('A aba "acesso" não tem a coluna ' + c);
  });
  const linhas = valores.slice(1).map(function (v, i) {
    return {
      linha: i + 2,
      usuario: String(v[idx.usuario]).trim().toLowerCase(),
      nome: String(v[idx.nome]).trim(),
      perfil: String(v[idx.perfil]).trim().toLowerCase(),
      ativo: v[idx.ativo] === true || String(v[idx.ativo]).toUpperCase() === 'TRUE',
      senha_hash: String(v[idx.senha_hash]),
      sal: String(v[idx.sal]),
    };
  });
  return { aba: aba, idx: idx, linhas: linhas };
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
    const senha = perguntar((existente ? 'Nova senha' : 'Senha') + ' para "' + login + '" (mínimo 6 caracteres):');
    if (senha.length < 6) return ui.alert('Senha curta demais (mínimo 6).');

    const sal = Utilities.getUuid();
    const linha = {
      usuario: login, nome: nome, perfil: perfil, ativo: true, senha_hash: hash_(sal, senha), sal: sal,
    };
    const numLinha = existente ? existente.linha : dados.aba.getLastRow() + 1;
    COLUNAS_ACESSO.forEach(function (c) {
      dados.aba.getRange(numLinha, dados.idx[c] + 1).setValue(linha[c]);
    });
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

// ---------------------------------------------------------------- utilidades

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
