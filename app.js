'use strict';

// URL da implantação "App da Web" do Apps Script da planilha (termina em /exec).
const API_URL = 'https://script.google.com/macros/s/AKfycbwusPKwehmZHspB8FGywRpucv6mZGKdxtUoqbhUTZeIZA9L1bJ2MeYp3v-p_i1CJtNPqg/exec';

const CHAVE_SESSAO = 'saudepai.sessao';
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- comunicação com o servidor

/** Chama uma ação do servidor. Sem cabeçalhos extras para o navegador não fazer pré-verificação (CORS). */
async function chamar(acao, dados = {}) {
  if (API_URL.startsWith('COLE_')) throw new Error('Falta configurar a URL do servidor em app.js.');
  const resp = await fetch(API_URL, {
    method: 'POST',
    body: JSON.stringify({ acao, dados, sessao: lerSessao() }),
  });
  if (!resp.ok) throw new Error('Servidor respondeu ' + resp.status);
  const r = await resp.json();
  if (!r.ok && r.sair) {
    guardarSessao(null);
    mostrarLogin(r.erro);
  }
  return r;
}

function lerSessao() {
  try { return localStorage.getItem(CHAVE_SESSAO); } catch (e) { return null; }
}

function guardarSessao(valor) {
  try {
    if (valor) localStorage.setItem(CHAVE_SESSAO, valor);
    else localStorage.removeItem(CHAVE_SESSAO);
  } catch (e) { /* navegador sem armazenamento: o login vale só até fechar a aba */ }
}

// ---------------------------------------------------------------- telas

function mostrar(idTela) {
  for (const t of document.querySelectorAll('main > section')) t.hidden = t.id !== idTela;
}

function mostrarLogin(mensagem = '') {
  $('quem').hidden = true;
  $('login-erro').textContent = mensagem;
  mostrar('tela-login');
  $('login-usuario').focus();
}

function mostrarInicio(u) {
  $('quem-nome').textContent = u.nome;
  $('quem').hidden = false;
  $('inicio-nome').textContent = u.nome;
  $('inicio-perfil').textContent = u.perfil;
  mostrar('tela-inicio');
}

function avisar(texto) {
  const el = $('aviso');
  el.textContent = texto;
  el.hidden = !texto;
}

// ---------------------------------------------------------------- eventos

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
    guardarSessao(r.sessao);
    $('login-senha').value = '';
    mostrarInicio(r.usuario);
  } catch (err) {
    $('login-erro').textContent = 'Sem conexão com o servidor. ' + err.message;
  } finally {
    botao.disabled = false;
    botao.textContent = 'Entrar';
  }
});

$('btn-sair').addEventListener('click', async () => {
  try { await chamar('sair'); } catch (e) { /* sai do aparelho mesmo sem internet */ }
  guardarSessao(null);
  mostrarLogin();
});

// ---------------------------------------------------------------- início

(async function iniciar() {
  if (!lerSessao()) return mostrarLogin();
  avisar('Carregando…');
  try {
    const r = await chamar('eu');
    if (r.ok) mostrarInicio(r.usuario);
    else if (!r.sair) mostrarLogin(r.erro);
  } catch (err) {
    mostrarLogin('Sem conexão com o servidor. ' + err.message);
  } finally {
    avisar('');
  }
})();
