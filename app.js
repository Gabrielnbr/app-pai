'use strict';

// URL da implantação "App da Web" do Apps Script da planilha (termina em /exec).
const API_URL = 'https://script.google.com/macros/s/AKfycbwusPKwehmZHspB8FGywRpucv6mZGKdxtUoqbhUTZeIZA9L1bJ2MeYp3v-p_i1CJtNPqg/exec';

const CHAVE_SESSAO = 'saudepai.sessao';
const CHAVE_RESPONSAVEL = 'saudepai.responsavel';
const $ = (id) => document.getElementById(id);

let estado = null; // última resposta da ação "hoje"

// ---------------------------------------------------------------- comunicação com o servidor

/** Chama uma ação do servidor. Sem cabeçalhos extras para o navegador não fazer pré-verificação (CORS). */
async function chamar(acao, dados = {}) {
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

function lembrar(chave, valor) {
  try { localStorage.setItem(chave, valor); } catch (e) { /* sem armazenamento */ }
}

function lembrado(chave) {
  try { return localStorage.getItem(chave); } catch (e) { return null; }
}

// ---------------------------------------------------------------- utilidades de tela

function mostrar(idTela) {
  for (const t of document.querySelectorAll('main > section')) t.hidden = t.id !== idTela;
}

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
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const f of filhos) if (f !== null && f !== undefined && f !== '') e.append(f);
  return e;
}

/** "aaaa-MM-ddTHH:mm" do horário local, para o campo datetime-local. */
function agoraLocal() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

// ---------------------------------------------------------------- login

function mostrarLogin(mensagem = '') {
  $('quem').hidden = true;
  $('login-erro').textContent = mensagem;
  mostrar('tela-login');
  $('login-usuario').focus();
}

function mostrarUsuario(u) {
  $('quem-nome').textContent = u.nome;
  $('quem').hidden = false;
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
    guardarSessao(r.sessao);
    $('login-senha').value = '';
    mostrarUsuario(r.usuario);
    await carregarHoje();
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
  estado = null;
  mostrarLogin();
});

// ---------------------------------------------------------------- tela Hoje

async function carregarHoje() {
  avisar('Carregando…');
  try {
    const r = await chamar('hoje');
    if (r.ok) desenharHoje(r);
    else if (!r.sair) avisar(r.erro, 6);
    return r;
  } catch (err) {
    avisar('Sem conexão. Tente de novo.', 6);
  } finally {
    if ($('aviso').textContent === 'Carregando…') avisar('');
  }
}

function desenharHoje(r) {
  estado = r;
  mostrarUsuario(r.usuario);

  const p = r.plantao;
  $('plantao').textContent = p.pessoas.length
    ? `Plantão ${p.turno.toLowerCase()}: ${p.pessoas.map((x) => x.nome).join(', ')}`
    : `Plantão ${p.turno.toLowerCase()}: ninguém na escala`;

  $('hoje-data').textContent = r.data;
  $('bloco-atrasadas').hidden = !r.atrasadas.length;
  $('lista-atrasadas').replaceChildren(...r.atrasadas.map((d) => cartaoDose(d, true)));
  $('lista-hoje').replaceChildren(
    ...(r.hoje.length ? r.hoje.map((d) => cartaoDose(d, false)) : [el('p', { class: 'nota' }, 'Nenhuma dose para hoje.')]),
  );
  $('btn-esporadica').hidden = !(r.pode_registrar && r.esporadicas.length);
  mostrar('tela-hoje');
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

$('btn-atualizar').addEventListener('click', carregarHoje);
$('btn-esporadica').addEventListener('click', () => abrirDose('esporadica'));

// ---------------------------------------------------------------- formulário da dose

let modoDose = null; // { tipo: 'dei' | 'naodei' | 'esporadica', dose? }

function sugerirResponsavel() {
  const ultimo = lembrado(CHAVE_RESPONSAVEL);
  const noPlantao = estado.plantao.pessoas.map((p) => p.id);
  const naEquipe = (id) => estado.equipe.some((e) => e.id === id);
  if (ultimo && noPlantao.includes(ultimo)) return ultimo;
  if (noPlantao.length && naEquipe(noPlantao[0])) return noPlantao[0];
  if (ultimo && naEquipe(ultimo)) return ultimo;
  return '';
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

  $('dose-responsavel').replaceChildren(
    el('option', { value: '' }, 'Escolha…'),
    ...estado.equipe.map((e) => el('option', { value: e.id }, e.nome)),
  );
  $('dose-responsavel').value = sugerirResponsavel();

  $('dose-hora').value = agoraLocal();
  $('dose-hora').max = agoraLocal();
  $('dose-obs').value = '';
  $('dose-obs-rotulo').textContent = tipo === 'dei' ? 'Observação (opcional)' : 'Motivo (obrigatório)';
  $('dose-erro').textContent = '';
  $('dose-confirmar').disabled = false;
  $('dose-confirmar').textContent = 'Confirmar';
  $('dlg-dose').showModal();
}

$('dose-cancelar').addEventListener('click', () => $('dlg-dose').close());

$('dose-prescricao').addEventListener('change', () => {
  const p = estado.esporadicas.find((x) => x.id === $('dose-prescricao').value);
  $('dose-detalhe').textContent = p && p.posologia ? 'Orientação: ' + p.posologia : 'Remédio “se necessário”. Escreva o motivo.';
});

$('form-dose').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const { tipo, dose } = modoDose;
  const erro = (t) => { $('dose-erro').textContent = t; };
  const dados = {
    responsavel_id: $('dose-responsavel').value,
    data_hora: $('dose-hora').value,
    observacao: $('dose-obs').value.trim(),
  };

  if (tipo === 'esporadica') {
    dados.prescricao_id = $('dose-prescricao').value;
    if (!dados.prescricao_id) return erro('Escolha o remédio.');
  } else {
    dados.id = dose.id;
    if (tipo === 'dei') dados.status = 'Administrado';
    else {
      const marcado = document.querySelector('input[name="situacao"]:checked');
      if (!marcado) return erro('Marque o que aconteceu.');
      dados.status = marcado.value;
    }
  }
  if (!dados.responsavel_id) return erro('Escolha o responsável.');
  if (tipo !== 'dei' && !dados.observacao) return erro('Escreva o motivo.');

  const botao = $('dose-confirmar');
  botao.disabled = true;
  botao.textContent = 'Salvando…';
  erro('');
  try {
    const r = await chamar(tipo === 'esporadica' ? 'dose_esporadica' : 'registrar_dose', dados);
    if (!r.ok) {
      if (r.sair) return $('dlg-dose').close();
      return erro(r.erro);
    }
    lembrar(CHAVE_RESPONSAVEL, dados.responsavel_id);
    $('dlg-dose').close();
    desenharHoje(r);
    avisar('Registrado ✓', 3);
  } catch (err) {
    erro('A conexão falhou antes da resposta. Toque em Cancelar e em Atualizar para conferir se salvou antes de repetir.');
  } finally {
    botao.disabled = false;
    botao.textContent = 'Confirmar';
  }
});

// ---------------------------------------------------------------- início

(async function iniciar() {
  if (!lerSessao()) return mostrarLogin();
  const r = await carregarHoje();
  if (!r) mostrarLogin('Sem conexão com o servidor. Tente de novo.');
  else if (!r.ok && !r.sair) mostrarLogin(r.erro);
})();
