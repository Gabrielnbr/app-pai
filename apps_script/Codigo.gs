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

const VERSAO = '0.3.0';
const ABA_ACESSO = 'acesso';
const COLUNAS_ACESSO = ['usuario', 'nome', 'perfil', 'ativo', 'senha_hash', 'sal'];
const PERFIS = ['admin', 'enfermagem', 'leitura'];
const PODE_REGISTRAR = ['admin', 'enfermagem'];
const SESSAO_DIAS = 30;
const MAX_TENTATIVAS = 5;
const BLOQUEIO_MIN = 15;

// Regras da medicação (modelo v3, decisões D2–D4)
const STATUS_DOSE = ['Pendente', 'Administrado', 'Recusado', 'Não administrado', 'Cancelado'];
const TOLERANCIA_MIN = 30;      // D2: Pendente passa a "atrasada" 30 min depois do previsto
const RETROATIVO_HORAS = 48;    // D3: enfermagem lança até 48 h para trás; mais que isso, só admin
const ATRASO_OBS_MIN = 60;      // D4: lançado mais de 1 h depois de dado exige observação
const FUNCOES_FORA_DA_DOSE = ['Médico(a)', 'Terapeuta'];

// Velocidade: cada leitura de aba custa ~0,5 s. As abas de cadastro ficam guardadas no cache do Apps Script e são
// relidas quando alguém as edita na planilha (onEdit) ou quando o app grava nelas; no máximo a cada CACHE_MIN.
// A aba administracao é sempre lida da planilha.
const ABAS_EM_CACHE = ['acesso', 'paciente', 'equipe', 'medicamento', 'prescricao', 'prescricao_horario', 'escala'];
const CACHE_MIN = 30;
let MEMO_ = {};       // tabelas já lidas nesta execução
let PLANILHA_ = null;

// ---------------------------------------------------------------- entrada HTTP

function doGet() {
  return json_({ ok: true, app: 'app-pai', versao: VERSAO });
}

function doPost(e) {
  MEMO_ = {};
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
    return json_(executarUmaVez_(acao, usuario, pedido.dados || {}, pedido.sessao, pedido.acao));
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
  hoje: function (u) {
    const cache = CacheService.getScriptCache();
    const chaveHoje = Utilities.formatDate(new Date(), fuso_(), 'yyyyMMdd');
    if (cache.get('doses_geradas') !== chaveHoje) {   // gera uma vez por dia (ou de novo se a prescrição mudar)
      gerarDosesDoDia_(u);
      cache.put('doses_geradas', chaveHoje, 6 * 3600);
    }
    return montarHoje_(u);
  },
  registrar_dose: registrarDose_,
  dose_esporadica: doseEsporadica_,
  registrar_sinais: registrarSinais_,
  registrar_hidrico: registrarHidrico_,
  registrar_evacuacao: registrarEvacuacao_,
};

/** Ações que gravam: rodam uma de cada vez (trava) e no máximo uma vez por `uid`. */
const ACOES_QUE_GRAVAM = ['registrar_dose', 'dose_esporadica', 'registrar_sinais', 'registrar_hidrico', 'registrar_evacuacao'];

/**
 * Envio repetido (o aparelho reenvia quando a conexão cai antes da resposta): se o mesmo `uid` já foi gravado nas
 * últimas 6 h, não grava de novo e responde { ok: true, repetido: true }.
 */
function executarUmaVez_(acao, usuario, dados, sessao, nomeAcao) {
  if (ACOES_QUE_GRAVAM.indexOf(nomeAcao) < 0) return acao(usuario, dados, sessao);
  const uid = typeof dados.uid === 'string' && /^[\w-]{8,64}$/.test(dados.uid) ? dados.uid : null;
  const cache = CacheService.getScriptCache();
  const trava = LockService.getScriptLock();
  trava.waitLock(20000);
  let r;
  try {
    if (uid && cache.get('uid_' + uid)) return { ok: true, repetido: true };
    r = acao(usuario, dados, sessao);
    if (uid && r && r.ok) cache.put('uid_' + uid, '1', 6 * 3600);
  } finally {
    trava.releaseLock();
  }
  return r && r.ok && r.recarregar ? montarHoje_(usuario) : r;
}

// ---------------------------------------------------------------- tela Hoje

/**
 * Cria as linhas Pendente de hoje que ainda não existem (id determinístico ADM-AAAAMMDD-PRH-NNN, então rodar
 * de novo não duplica) e cancela as Pendentes ainda futuras cuja prescrição ou horário deixou de valer.
 * Substitui o gatilho das 00h05: roda sempre que alguém abre a tela Hoje.
 */
function gerarDosesDoDia_(u) {
  const trava = LockService.getScriptLock();
  trava.waitLock(20000);
  try {
    const tz = fuso_();
    const agora = new Date();
    const dia = Utilities.formatDate(agora, tz, 'dd/MM/yyyy');
    const chaveHoje = chaveDia_(dia);
    const prescricoes = indexar_(tabela_('prescricao').linhas);
    const horarios = tabela_('prescricao_horario').linhas;
    const horariosIdx = indexar_(horarios);
    const adm = tabela_('administracao');
    const existentes = {};
    adm.linhas.forEach(function (a) { existentes[a.id] = true; });

    const valeHoje = function (h) {
      const p = h && prescricoes[h.prescricao_id];
      return !!(h && ativo_(h.ativo) && p && ativo_(p.ativo) && p.tipo === 'Regular' &&
        (!p.data_inicio || chaveDia_(p.data_inicio) <= chaveHoje) &&
        (!p.data_fim || chaveDia_(p.data_fim) >= chaveHoje));
    };

    const novas = [];
    horarios.forEach(function (h) {
      if (!valeHoje(h)) return;
      const hm = lerHorario_(h.horario);
      const id = 'ADM-' + chaveHoje + '-' + h.id;
      if (!hm || existentes[id]) return;
      const p = prescricoes[h.prescricao_id];
      novas.push({
        id: id, paciente_id: p.paciente_id, prescricao_id: p.id, horario_id: h.id, medicamento_id: p.medicamento_id,
        data_hora_prevista: dia + ' ' + hm, dose: p.dose, unidade: p.unidade, status: 'Pendente', origem: 'Script',
        registrado_por: u.usuario, registrado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm'),
      });
    });

    adm.linhas.forEach(function (a) {
      if (a.status !== 'Pendente' || a.origem !== 'Script') return;
      const prevista = lerData_(a.data_hora_prevista, tz);
      if (!prevista || prevista <= agora || valeHoje(horariosIdx[a.horario_id])) return;
      gravarCampos_(adm, a._linha, {
        status: 'Cancelado',
        observacao: 'Prescrição alterada em ' + dia,
        editado_por: u.usuario,
        editado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm'),
      });
    });

    if (novas.length) inserirLinhas_(adm, novas);
  } finally {
    trava.releaseLock();
  }
}

/** Tudo o que a tela Hoje mostra, numa resposta só. */
function montarHoje_(u) {
  const tz = fuso_();
  const agora = new Date();
  const dia = Utilities.formatDate(agora, tz, 'dd/MM/yyyy');
  const chaveHoje = chaveDia_(dia);
  const meds = indexar_(tabela_('medicamento').linhas);
  const prescricoes = tabela_('prescricao').linhas;
  const prescIdx = indexar_(prescricoes);
  const equipe = tabela_('equipe').linhas;
  const equipeIdx = indexar_(equipe);
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  const pacIdx = indexar_(pacientes);

  const nomeRemedio = function (m) {
    if (!m) return '';
    const conc = m.concentracao_valor ? ' ' + m.concentracao_valor + ' ' + m.concentracao_unidade : '';
    return m.nome + conc;
  };

  const doses = tabela_('administracao').linhas
    .filter(function (a) { return STATUS_DOSE.indexOf(a.status) >= 0; })
    .map(function (a) {
      const prevista = lerData_(a.data_hora_prevista, tz);
      const dada = lerData_(a.data_hora, tz);
      const p = prescIdx[a.prescricao_id] || {};
      const pac = pacIdx[a.paciente_id];
      const ref = prevista || dada;
      return {
        id: a.id,
        chave: ref ? Utilities.formatDate(ref, tz, 'yyyyMMdd') : '',
        ordem: ref ? ref.getTime() : 0,
        dados: {
          id: a.id,
          paciente: pac ? pac.nome : '',
          remedio: nomeRemedio(meds[a.medicamento_id]) || a.medicamento_id,
          dose: (a.dose + ' ' + a.unidade).trim(),
          via: p.via || '',
          posologia: p.posologia || '',
          esporadica: !a.horario_id,
          prevista: prevista ? Utilities.formatDate(prevista, tz, 'HH:mm') : '',
          prevista_dia: prevista ? Utilities.formatDate(prevista, tz, 'dd/MM') : '',
          dada: dada ? Utilities.formatDate(dada, tz, chaveDiaDe_(dada, tz) === chaveHoje ? 'HH:mm' : 'dd/MM HH:mm') : '',
          status: a.status,
          atrasada: a.status === 'Pendente' && !!prevista && agora - prevista > TOLERANCIA_MIN * 60000,
          responsavel: (equipeIdx[a.responsavel_id] || {}).nome || '',
          observacao: a.observacao || '',
        },
      };
    });

  const porHorario = function (x, y) { return x.ordem - y.ordem; };
  const hoje = doses.filter(function (d) { return d.chave === chaveHoje && d.dados.status !== 'Cancelado'; });
  const atrasadas = doses.filter(function (d) {
    return d.dados.status === 'Pendente' && d.chave && d.chave < chaveHoje;
  });

  const esporadicas = prescricoes
    .filter(function (p) {
      return p.tipo === 'Esporádica' && ativo_(p.ativo) && pacIdx[p.paciente_id] &&
        (!p.data_fim || chaveDia_(p.data_fim) >= chaveHoje);
    })
    .map(function (p) {
      return {
        id: p.id,
        paciente: pacIdx[p.paciente_id].nome,
        texto: (nomeRemedio(meds[p.medicamento_id]) || p.medicamento_id) + ' — ' + p.dose + ' ' + p.unidade +
          (p.via ? ' · ' + p.via : ''),
        posologia: p.posologia || '',
      };
    });

  return {
    ok: true,
    usuario: publico_(u),
    data: dia,
    pode_registrar: PODE_REGISTRAR.indexOf(u.perfil) >= 0,
    varios_pacientes: pacientes.length > 1,
    pacientes: pacientes.map(function (p) { return { id: p.id, nome: p.nome }; }),
    plantao: plantaoAgora_(agora, tz, equipeIdx),
    atrasadas: atrasadas.sort(porHorario).map(function (d) { return d.dados; }),
    hoje: hoje.sort(porHorario).map(function (d) { return d.dados; }),
    equipe: equipe
      .filter(function (e) { return ativo_(e.ativo) && FUNCOES_FORA_DA_DOSE.indexOf(e.funcao) < 0; })
      .map(function (e) { return { id: e.id, nome: e.nome }; }),
    esporadicas: esporadicas,
  };
}

/** Quem está de plantão agora (Diurno 07h–19h; Noturno 19h–07h, que pertence ao dia em que começou). */
function plantaoAgora_(agora, tz, equipeIdx) {
  const hora = Number(Utilities.formatDate(agora, tz, 'H'));
  const turno = hora >= 7 && hora < 19 ? 'Diurno' : 'Noturno';
  const inicio = hora < 7 ? new Date(agora.getTime() - 864e5) : agora;
  const chave = Utilities.formatDate(inicio, tz, 'yyyyMMdd');
  const pessoas = tabela_('escala').linhas
    .filter(function (e) { return e.situacao === 'Prevista' && e.turno === turno && chaveDia_(e.data) === chave; })
    .map(function (e) { return { id: e.profissional_id, nome: (equipeIdx[e.profissional_id] || {}).nome || e.profissional_id }; });
  return { turno: turno, pessoas: pessoas };
}

/** Dei / Não dei numa dose Pendente. dados: { id, status, responsavel_id, data_hora?, observacao? } */
function registrarDose_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  if (['Administrado', 'Recusado', 'Não administrado'].indexOf(dados.status) < 0) {
    return { ok: false, erro: 'Situação inválida.' };
  }
  const tz = fuso_();
  const agora = new Date();
  const adm = tabela_('administracao');
  const a = adm.linhas.filter(function (x) { return x.id === dados.id; })[0];
  if (!a) return { ok: false, erro: 'Dose não encontrada. Atualize a tela.' };
  if (a.status !== 'Pendente') {
    return { ok: false, erro: 'Esta dose já foi registrada (' + a.status + '). Atualize a tela.' };
  }
  const comum = validarRegistro_(u, dados, agora, tz);
  if (comum.erro) return { ok: false, erro: comum.erro };
  if (dados.status !== 'Administrado' && !comum.observacao) {
    return { ok: false, erro: 'Escreva o motivo (ex.: paciente recusou, vomitou).' };
  }
  gravarCampos_(adm, a._linha, {
    data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    status: dados.status,
    responsavel_id: comum.responsavel.id,
    observacao: textoLivre_(comum.observacao),
    editado_por: u.usuario,
    editado_em: Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm'),
  });
  return { ok: true, recarregar: true };
}

/** Dose esporádica (se necessário): cria a linha já Administrado. dados: { prescricao_id, responsavel_id, data_hora?, observacao } */
function doseEsporadica_(u, dados) {
  if (semPermissao_(u)) return semPermissao_(u);
  const tz = fuso_();
  const agora = new Date();
  const p = indexar_(tabela_('prescricao').linhas)[dados.prescricao_id];
  if (!p || p.tipo !== 'Esporádica' || !ativo_(p.ativo)) {
    return { ok: false, erro: 'Escolha um remédio da lista.' };
  }
  const comum = validarRegistro_(u, dados, agora, tz);
  if (comum.erro) return { ok: false, erro: comum.erro };
  if (!comum.observacao) return { ok: false, erro: 'Escreva o motivo da dose (ex.: febre 38 °C, dor 6/10).' };
  const agoraTxt = Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm');
  inserirLinhas_(tabela_('administracao'), [{
    id: 'ADM-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10),
    paciente_id: p.paciente_id, prescricao_id: p.id, horario_id: '', medicamento_id: p.medicamento_id,
    data_hora_prevista: '', data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    dose: p.dose, unidade: p.unidade, status: 'Administrado', responsavel_id: comum.responsavel.id,
    observacao: textoLivre_(comum.observacao), origem: 'Manual',
    registrado_por: u.usuario, registrado_em: agoraTxt, editado_por: u.usuario, editado_em: agoraTxt,
  }]);
  return { ok: true, recarregar: true };
}

/** Regras comuns a todo registro de dose: responsável válido, hora não futura, limite retroativo, atraso com motivo. */
function validarRegistro_(u, dados, agora, tz, exigirMotivoAtraso) {
  const responsavel = indexar_(tabela_('equipe').linhas)[dados.responsavel_id];
  if (!responsavel || !ativo_(responsavel.ativo)) return { erro: 'Escolha quem foi o responsável.' };

  let quando = agora;
  if (dados.data_hora) {
    const m = String(dados.data_hora).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
    if (!m) return { erro: 'Hora inválida.' };
    quando = Utilities.parseDate(m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5], tz, 'yyyy-MM-dd HH:mm');
  }
  if (quando - agora > 5 * 60000) return { erro: 'A hora não pode estar no futuro.' };
  if (agora - quando > RETROATIVO_HORAS * 3600000 && u.perfil !== 'admin') {
    return { erro: 'Mais de ' + RETROATIVO_HORAS + ' h atrás: só um admin pode lançar.' };
  }
  const observacao = String(dados.observacao || '').trim().slice(0, 500);
  if (exigirMotivoAtraso !== false && agora - quando > ATRASO_OBS_MIN * 60000 && !observacao) {
    return { erro: 'Lançado mais de 1 h depois: escreva o motivo do atraso na observação.' };
  }
  return { responsavel: responsavel, quando: quando, observacao: observacao };
}

// ---------------------------------------------------------------- Registrar: sinais vitais, hídrico, evacuação

/** Faixas aceitas (fora disso é quase certamente erro de digitação). */
const FAIXAS_SINAIS = {
  pa_sistolica: ['PA sistólica', 50, 260], pa_diastolica: ['PA diastólica', 20, 160], fc: ['Freq. cardíaca', 20, 250],
  fr: ['Freq. respiratória', 4, 60], temperatura: ['Temperatura', 30, 43], spo2: ['Saturação', 50, 100],
  glicemia: ['Glicemia', 10, 700], dor: ['Dor', 0, 10],
};
const LISTAS_REGISTRO = {
  sentido: ['Entrada', 'Saída'],
  tipo_hidrico: ['Água', 'Suco', 'Leite', 'Sopa/Alimento líquido', 'Soro/Hidratação EV', 'Dieta enteral', 'Urina', 'Vômito',
    'Drenagem', 'Outro'],
  quantidade: ['Pequena', 'Média', 'Grande'],
  cor: ['Marrom', 'Amarelada', 'Esverdeada', 'Escura/Preta', 'Clara/Esbranquiçada', 'Com sangue'],
};

function numero_(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(String(v).trim().replace(',', '.'));
  return isNaN(n) ? NaN : n;
}

function registrarSinais_(u, dados) {
  const valores = {};
  for (const c in FAIXAS_SINAIS) {
    const n = numero_(dados[c]);
    if (n === null) continue;
    const f = FAIXAS_SINAIS[c];
    if (isNaN(n) || n < f[1] || n > f[2]) return { ok: false, erro: f[0] + ': valor fora da faixa (' + f[1] + ' a ' + f[2] + ').' };
    valores[c] = c === 'temperatura' ? Math.round(n * 10) / 10 : Math.round(n);
  }
  if (!Object.keys(valores).length) return { ok: false, erro: 'Preencha pelo menos uma medida.' };
  if ((valores.pa_sistolica === undefined) !== (valores.pa_diastolica === undefined)) {
    return { ok: false, erro: 'Pressão: preencha a sistólica e a diastólica.' };
  }
  if (valores.pa_sistolica !== undefined && valores.pa_sistolica <= valores.pa_diastolica) {
    return { ok: false, erro: 'Pressão: a sistólica deve ser maior que a diastólica.' };
  }
  return gravarRegistro_(u, dados, 'sinais_vitais', 'SV', valores);
}

function registrarHidrico_(u, dados) {
  if (LISTAS_REGISTRO.sentido.indexOf(dados.sentido) < 0) return { ok: false, erro: 'Marque Entrada ou Saída.' };
  if (LISTAS_REGISTRO.tipo_hidrico.indexOf(dados.tipo) < 0) return { ok: false, erro: 'Escolha o tipo.' };
  const volume = numero_(dados.volume_ml);
  if (volume === null || isNaN(volume) || volume <= 0 || volume > 5000) {
    return { ok: false, erro: 'Volume: informe em ml (1 a 5000).' };
  }
  return gravarRegistro_(u, dados, 'hidrico', 'HID', { sentido: dados.sentido, tipo: dados.tipo, volume_ml: Math.round(volume) });
}

function registrarEvacuacao_(u, dados) {
  const bristol = numero_(dados.bristol);
  if (bristol === null || isNaN(bristol) || bristol < 1 || bristol > 7 || bristol % 1) {
    return { ok: false, erro: 'Marque a escala de Bristol (1 a 7).' };
  }
  if (LISTAS_REGISTRO.quantidade.indexOf(dados.quantidade) < 0) return { ok: false, erro: 'Marque a quantidade.' };
  if (dados.cor && LISTAS_REGISTRO.cor.indexOf(dados.cor) < 0) return { ok: false, erro: 'Cor inválida.' };
  return gravarRegistro_(u, dados, 'evacuacao', 'EVA', { bristol: bristol, quantidade: dados.quantidade, cor: dados.cor || '' });
}

/** Parte comum: permissão, paciente, responsável, hora e log. Nada é apagado; correção vem depois (Histórico). */
function gravarRegistro_(u, dados, aba, prefixo, valores) {
  if (semPermissao_(u)) return semPermissao_(u);
  const pacientes = tabela_('paciente').linhas.filter(function (p) { return ativo_(p.ativo); });
  let paciente = pacientes.filter(function (p) { return p.id === dados.paciente_id; })[0];
  if (!paciente && !dados.paciente_id && pacientes.length === 1) paciente = pacientes[0];
  if (!paciente) return { ok: false, erro: 'Escolha o paciente.' };

  const tz = fuso_();
  const agora = new Date();
  const comum = validarRegistro_(u, dados, agora, tz, false);
  if (comum.erro) return { ok: false, erro: comum.erro };

  const id = prefixo + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  const agoraTxt = Utilities.formatDate(agora, tz, 'dd/MM/yyyy HH:mm');
  const linha = {
    id: id, paciente_id: paciente.id, data_hora: Utilities.formatDate(comum.quando, tz, 'dd/MM/yyyy HH:mm'),
    responsavel_id: comum.responsavel.id, observacao: textoLivre_(comum.observacao),
    registrado_por: u.usuario, registrado_em: agoraTxt, editado_por: u.usuario, editado_em: agoraTxt,
  };
  Object.keys(valores).forEach(function (k) { linha[k] = valores[k]; });
  inserirLinhas_(tabela_(aba), [linha]);
  return { ok: true, id: id };
}

function semPermissao_(u) {
  return PODE_REGISTRAR.indexOf(u.perfil) < 0 ? { ok: false, erro: 'Seu perfil só pode ver, não registrar.' } : null;
}

// ---------------------------------------------------------------- leitura e gravação das abas de dados

/** Lê uma aba como lista de objetos { coluna: texto }, usando o texto que aparece na célula. */
function tabela_(nome) {
  if (MEMO_[nome]) return MEMO_[nome];
  const valores = valoresAba_(nome);
  const cab = valores[0].map(function (c) { return String(c).trim(); });
  const linhas = [];
  valores.slice(1).forEach(function (v, i) {
    const o = { _linha: i + 2 };
    cab.forEach(function (c, j) { if (c) o[c] = String(v[j] == null ? '' : v[j]).trim(); });
    if (o.id) linhas.push(o);
  });
  const t = { nome: nome, cab: cab, linhas: linhas };
  Object.defineProperty(t, 'aba', { get: function () { return abaObrigatoria_(nome); } });
  MEMO_[nome] = t;
  return t;
}

/** Valores (como aparecem na tela) de uma aba; as abas de cadastro vêm do cache quando possível. */
function valoresAba_(nome) {
  const emCache = ABAS_EM_CACHE.indexOf(nome) >= 0;
  const cache = CacheService.getScriptCache();
  if (emCache) {
    if (!MEMO_._cache) MEMO_._cache = cache.getAll(ABAS_EM_CACHE.map(function (n) { return 'aba_' + n; }));
    const guardado = MEMO_._cache['aba_' + nome];
    if (guardado) return JSON.parse(guardado);
  }
  const valores = abaObrigatoria_(nome).getDataRange().getDisplayValues();
  if (emCache) {
    try { cache.put('aba_' + nome, JSON.stringify(valores), CACHE_MIN * 60); } catch (e) { /* aba grande demais: sem cache */ }
  }
  return valores;
}

function abaObrigatoria_(nome) {
  const aba = planilha_().getSheetByName(nome);
  if (!aba) throw new Error('Falta a aba "' + nome + '" na planilha.');
  return aba;
}

function planilha_() {
  if (!PLANILHA_) PLANILHA_ = SpreadsheetApp.getActiveSpreadsheet();
  return PLANILHA_;
}

/** Esquece o que está guardado de uma aba (nesta execução e no cache). */
function esquecerAba_(nome) {
  delete MEMO_[nome];
  if (MEMO_._cache) delete MEMO_._cache['aba_' + nome];
  if (ABAS_EM_CACHE.indexOf(nome) >= 0) CacheService.getScriptCache().remove('aba_' + nome);
  if (nome === 'prescricao' || nome === 'prescricao_horario') CacheService.getScriptCache().remove('doses_geradas');
}

/** Gatilho simples: editar uma aba de cadastro na planilha faz o app reler essa aba. */
function onEdit(e) {
  try {
    if (e && e.range) esquecerAba_(e.range.getSheet().getName());
  } catch (err) { /* nunca atrapalhar quem está editando */ }
}

function indexar_(linhas) {
  const idx = {};
  linhas.forEach(function (l) { idx[l.id] = l; });
  return idx;
}

/** Grava as colunas indicadas numa linha existente (célula por célula; não mexe nas outras). */
function gravarCampos_(t, numLinha, campos) {
  Object.keys(campos).forEach(function (c) {
    const j = t.cab.indexOf(c);
    if (j < 0) throw new Error('A aba "' + t.aba.getName() + '" não tem a coluna ' + c);
    t.aba.getRange(numLinha, j + 1).setValue(campos[c]);
  });
  const o = t.linhas.filter(function (l) { return l._linha === numLinha; })[0];
  if (o) Object.keys(campos).forEach(function (c) { o[c] = String(campos[c]); });
  if (ABAS_EM_CACHE.indexOf(t.nome) >= 0) esquecerAba_(t.nome);
}

/** Acrescenta linhas no fim da aba, cada valor na coluna do mesmo nome. */
function inserirLinhas_(t, objetos) {
  const matriz = objetos.map(function (o) {
    return t.cab.map(function (c) { return o[c] === undefined || o[c] === null ? '' : o[c]; });
  });
  const aba = t.aba;
  const primeira = aba.getLastRow() + 1;
  aba.getRange(primeira, 1, matriz.length, t.cab.length).setValues(matriz);
  objetos.forEach(function (o, i) {
    const l = { _linha: primeira + i };
    t.cab.forEach(function (c) { if (c) l[c] = o[c] === undefined || o[c] === null ? '' : String(o[c]); });
    t.linhas.push(l);
  });
  if (ABAS_EM_CACHE.indexOf(t.nome) >= 0) esquecerAba_(t.nome);
}

function fuso_() {
  if (!MEMO_._fuso) MEMO_._fuso = planilha_().getSpreadsheetTimeZone();
  return MEMO_._fuso;
}

function ativo_(v) {
  return ['TRUE', 'VERDADEIRO', 'SIM', 'S', '1', 'Y'].indexOf(String(v).trim().toUpperCase()) >= 0;
}

/** "dd/MM/aaaa[ HH:mm[:ss]]" → "aaaaMMdd" (ou '' se não for data). */
function chaveDia_(texto) {
  const m = String(texto || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? m[3] + ('0' + m[2]).slice(-2) + ('0' + m[1]).slice(-2) : '';
}

function chaveDiaDe_(data, tz) {
  return Utilities.formatDate(data, tz, 'yyyyMMdd');
}

/** "dd/MM/aaaa HH:mm[:ss]" no fuso da planilha → Date (ou null). */
function lerData_(texto, tz) {
  const m = String(texto || '').match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (!m) return null;
  const doisDig = function (n) { return ('0' + (n || '0')).slice(-2); };
  return Utilities.parseDate(
    m[3] + '-' + doisDig(m[2]) + '-' + doisDig(m[1]) + ' ' + doisDig(m[4]) + ':' + doisDig(m[5]) + ':' + doisDig(m[6]),
    tz, 'yyyy-MM-dd HH:mm:ss');
}

/** "8:00" / "08:00" / "08:00:00" → "08:00" (ou null). */
function lerHorario_(texto) {
  const m = String(texto || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? ('0' + m[1]).slice(-2) + ':' + m[2] : null;
}

/** Texto digitado pela pessoa: impede que vire fórmula na planilha. */
function textoLivre_(s) {
  return /^[=+\-@]/.test(s) ? "'" + s : s;
}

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
  const ss = planilha_();
  let aba = ss.getSheetByName(ABA_ACESSO);
  if (!aba) {
    aba = ss.insertSheet(ABA_ACESSO);
    aba.getRange(1, 1, 1, COLUNAS_ACESSO.length).setValues([COLUNAS_ACESSO]).setFontWeight('bold');
    aba.setFrozenRows(1);
  }
  return aba;
}

function lerAcesso_() {
  let valores;
  try {
    valores = valoresAba_(ABA_ACESSO);
  } catch (e) {          // primeira vez: a aba ainda não existe
    abaAcesso_();
    valores = valoresAba_(ABA_ACESSO);
  }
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
      ativo: ativo_(v[idx.ativo]),
      senha_hash: String(v[idx.senha_hash]),
      sal: String(v[idx.sal]),
    };
  });
  const r = { idx: idx, linhas: linhas };
  Object.defineProperty(r, 'aba', { get: abaAcesso_ });
  return r;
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
    esquecerAba_(ABA_ACESSO);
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
