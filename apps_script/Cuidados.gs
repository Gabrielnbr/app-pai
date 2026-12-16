/**
 * App Saúde do Pai — orientações médicas e documentos (0.23.0).
 *
 * Arquivo à parte do Codigo.gs (no editor do Apps Script: + → Script → "Cuidados"). Os arquivos .gs do mesmo projeto
 * dividem o mesmo espaço: daqui se usam tabela_, gravarCampos_, logCadastro_ etc. do Codigo.gs, e as ações daqui
 * estão listadas no ACOES_ de lá. Nada é rodado ao carregar o arquivo (só declarações), então a ordem dos arquivos
 * no editor não importa.
 *
 * - Orientações médicas: o que cada profissional (neurologista, fisioterapeuta, fonoaudiólogo…) orientou sobre o
 *   cuidado. Todo mundo que entra no app vê; só admin escreve.
 * - Documentos: exames, laudos, relatórios médicos, receitas, pastas… guardados no Google Drive. O app guarda o
 *   link (não o arquivo) e liga o documento ao atendimento (linha da escala) e à prescrição.
 *
 * Nada é apagado: "arquivar" = ativo FALSE, e dá para voltar. Cada mudança vai para o log_cadastros.
 */

const ABAS_CUIDADOS_ = {
  orientacao_medica: ['id', 'data', 'especialidade_id', 'profissional_id', 'atendimento_id', 'titulo', 'texto', 'valida_ate',
    'ativo', 'registrado_por', 'registrado_em', 'editado_por', 'editado_em'],
  documento: ['id', 'data', 'tipo', 'titulo', 'link', 'especialidade_id', 'profissional_id', 'atendimento_id', 'prescricao_id',
    'observacao', 'ativo', 'registrado_por', 'registrado_em', 'editado_por', 'editado_em'],
};

const TIPOS_DOCUMENTO = ['Exame', 'Laudo', 'Relatório médico', 'Receita / prescrição', 'Pedido de exame', 'Pasta', 'Outro'];
const TEXTO_ORIENTACAO_MAX = 4000;
const ATENDIMENTOS_PASSADOS_DIAS = 400;   // atendimentos que aparecem para ligar: ~13 meses para trás…
const ATENDIMENTOS_FUTUROS_DIAS = 60;     // …e 2 meses para frente

/** Campos de cada tabela: tipo (como no lerCampoCad_ do Codigo.gs) e rótulo. ! = obrigatório. */
const CUIDADOS_ = {
  orientacao: {
    aba: 'orientacao_medica', prefixo: 'ORI', nome: 'orientação',
    campos: {
      data: ['data!', 'Data'], especialidade_id: ['especialidade!', 'Especialidade'], profissional_id: ['profissional', 'Profissional'],
      atendimento_id: ['atendimento', 'Atendimento'], titulo: ['curto!', 'Título'], texto: ['longo!', 'Orientação'],
      valida_ate: ['data', 'Vale até'],
    },
  },
  documento: {
    aba: 'documento', prefixo: 'DOC', nome: 'documento',
    campos: {
      data: ['data!', 'Data'], tipo: ['tipo!', 'Tipo'], titulo: ['curto!', 'Nome'], link: ['link!', 'Link'],
      especialidade_id: ['especialidade', 'Especialidade'], profissional_id: ['profissional', 'Profissional'],
      atendimento_id: ['atendimento', 'Atendimento'], prescricao_id: ['prescricao', 'Prescrição'], observacao: ['curto', 'Observação'],
    },
  },
};

/** Cria as abas (e colunas) que faltarem, usando o abaAutomatica_ do Codigo.gs. */
function garantirAbasCuidados_() {
  Object.keys(ABAS_CUIDADOS_).forEach(function (nome) {
    ABAS_AUTOMATICAS_[nome] = ABAS_CUIDADOS_[nome];
    abaAutomatica_(nome);
  });
}

/** Tudo o que as telas Orientações e Documentos mostram. Qualquer perfil vê; leitura e enfermagem só as ativas. */
function cuidados_(u) {
  garantirAbasCuidados_();
  const tz = fuso_();
  const admin = u.perfil === 'admin';
  const hoje = chaveDiaDe_(new Date(), tz);
  const equipe = tabela_('equipe').linhas;
  const equipeIdx = indexar_(equipe);
  const espIdx = indexar_(tabela_('especialidade').linhas);
  const atendimentos = atendimentosParaLigar_(tz);
  const atIdx = indexar_(atendimentos);
  const prescricoes = prescricoesParaLigar_();
  const preIdx = indexar_(prescricoes);
  const nomeEsp = function (id) { return (espIdx[id] || {}).nome || ''; };
  const nomePessoa = function (id) { return (equipeIdx[id] || {}).nome || ''; };
  const comum = function (l) {
    return {
      id: l.id, data: l.data, chave: chaveDia_(l.data), ativo: ativo_(l.ativo),
      especialidade_id: l.especialidade_id || '', especialidade: nomeEsp(l.especialidade_id),
      profissional_id: l.profissional_id || '', profissional: nomePessoa(l.profissional_id),
      atendimento_id: l.atendimento_id || '', atendimento: atIdx[l.atendimento_id] ? atIdx[l.atendimento_id].texto : (l.atendimento_id || ''),
      registrado_por: l.registrado_por || '', registrado_em: l.registrado_em || '',
      editado_por: l.editado_por || '', editado_em: l.editado_em || '',
    };
  };
  const visivel = function (l) { return admin || ativo_(l.ativo); };
  const maisNovo = function (a, b) { return a.chave < b.chave ? 1 : a.chave > b.chave ? -1 : a.id < b.id ? 1 : -1; };

  const orientacoes = tabela_('orientacao_medica').linhas.filter(visivel).map(function (l) {
    const o = comum(l);
    o.titulo = l.titulo || '';
    o.texto = l.texto || '';
    o.valida_ate = l.valida_ate || '';
    o.vencida = !!l.valida_ate && chaveDia_(l.valida_ate) < hoje;
    return o;
  }).sort(maisNovo);
  const documentos = tabela_('documento').linhas.filter(visivel).map(function (l) {
    const o = comum(l);
    o.tipo = l.tipo || '';
    o.titulo = l.titulo || '';
    o.link = linkSeguro_(l.link);
    o.prescricao_id = l.prescricao_id || '';
    o.prescricao = preIdx[l.prescricao_id] ? preIdx[l.prescricao_id].texto : (l.prescricao_id || '');
    o.observacao = l.observacao || '';
    return o;
  }).sort(maisNovo);

  return {
    ok: true,
    pode_editar: admin,
    hoje: hoje,
    orientacoes: orientacoes,
    documentos: documentos,
    tipos_documento: TIPOS_DOCUMENTO,
    especialidades: tabela_('especialidade').linhas.filter(function (e) { return ativo_(e.ativo); })
      .map(function (e) { return { id: e.id, nome: e.nome }; })
      .sort(function (a, b) { return a.nome.localeCompare(b.nome, 'pt-BR'); }),
    profissionais: equipe.filter(function (e) { return ativo_(e.ativo) && FUNCOES_ATENDIMENTO.indexOf(e.funcao) >= 0; })
      .map(function (e) { return { id: e.id, nome: e.nome, especialidade_id: e.especialidade_id || '', especialidade: nomeEsp(e.especialidade_id) }; })
      .sort(function (a, b) { return a.nome.localeCompare(b.nome, 'pt-BR'); }),
    atendimentos: atendimentos.map(function (a) {
      return { id: a.id, texto: a.texto, chave: a.chave, profissional_id: a.profissional_id, especialidade_id: a.especialidade_id };
    }),
    prescricoes: prescricoes,
  };
}

/**
 * Atendimentos (linhas da escala com turno Atendimento) que dá para ligar a um documento ou orientação: os que
 * estão valendo (Prevista), de ATENDIMENTOS_PASSADOS_DIAS atrás a ATENDIMENTOS_FUTUROS_DIAS à frente, do mais novo
 * para o mais antigo. Texto: "15/12/2026 14:00 · Dra. Ana (Neurologia) · Fora de casa (Laboratório X)".
 * Um documento já ligado a uma linha que depois foi trocada ou cancelada continua mostrando essa linha.
 */
function atendimentosParaLigar_(tz) {
  const equipeIdx = indexar_(tabela_('equipe').linhas);
  const espIdx = indexar_(tabela_('especialidade').linhas);
  const agora = new Date();
  const de = chaveDiaDe_(new Date(agora.getTime() - ATENDIMENTOS_PASSADOS_DIAS * 864e5), tz);
  const ate = chaveDiaDe_(new Date(agora.getTime() + ATENDIMENTOS_FUTUROS_DIAS * 864e5), tz);
  return tabela_('escala').linhas.filter(function (e) { return e.turno === 'Atendimento'; }).map(function (e) {
    const p = equipeIdx[e.profissional_id] || {};
    const esp = (espIdx[p.especialidade_id] || {}).nome || '';
    const hora = lerHorario_(e.hora_inicio) || '';
    const situacao = e.situacao && e.situacao !== 'Prevista' ? ' · ' + e.situacao : '';
    const local = e.local && e.local_descricao ? e.local + ' (' + e.local_descricao + ')' : e.local;   // "Onde" da Escala (0.23)
    return {
      id: e.id, chave: chaveDia_(e.data) + hora, dia: chaveDia_(e.data), situacao: e.situacao,
      profissional_id: e.profissional_id || '', especialidade_id: p.especialidade_id || '',
      texto: [String(e.data).slice(0, 10) + (hora ? ' ' + hora : ''), (p.nome || e.profissional_id) + (esp ? ' (' + esp + ')' : ''), local]
        .filter(Boolean).join(' · ') + situacao,
    };
  }).filter(function (a) {
    return a.situacao === 'Prevista' ? a.dia >= de && a.dia <= ate : true;   // as outras só para mostrar o que já está ligado
  }).sort(function (a, b) { return a.chave < b.chave ? 1 : a.chave > b.chave ? -1 : 0; });
}

/** Prescrições (ativas primeiro): "Losartana 50 mg — 1 comprimido, Oral · Regular · desde 01/12/2026". */
function prescricoesParaLigar_() {
  const medIdx = indexar_(tabela_('medicamento').linhas);
  return tabela_('prescricao').linhas.map(function (p) {
    const periodo = p.data_inicio ? (p.data_fim ? p.data_inicio + ' a ' + p.data_fim : 'desde ' + p.data_inicio) : '';
    return {
      id: p.id, ativo: ativo_(p.ativo), chave: chaveDia_(p.data_inicio),
      texto: [nomeRemedio_(medIdx[p.medicamento_id]) || p.medicamento_id,
        [doseTexto_(p.dose, p.unidade), p.via].filter(Boolean).join(', ')].filter(Boolean).join(' — ')
        + [p.tipo, periodo].filter(Boolean).map(function (x) { return ' · ' + x; }).join('')
        + (ativo_(p.ativo) ? '' : ' · inativa'),
    };
  }).sort(function (a, b) {
    if (a.ativo !== b.ativo) return a.ativo ? -1 : 1;
    return a.chave < b.chave ? 1 : a.chave > b.chave ? -1 : 0;
  }).map(function (p) { return { id: p.id, texto: p.texto, ativo: p.ativo }; });
}

/** Só endereços https:// (o link vira botão na tela; outro esquema, como javascript:, nunca). */
function linkSeguro_(s) {
  s = String(s || '').trim();
  return /^https:\/\/[^\s<>"]+$/i.test(s) ? s : '';
}

/** Confere um campo. Devolve { valor } (vazio = '') ou { erro }. */
function lerCampoCuidado_(tipo, bruto, extra) {
  const s = String(bruto == null ? '' : bruto).trim();
  if (!s) return { valor: '' };
  if (tipo === 'data') { const d = dataBr_(s); return d ? { valor: d } : { erro: 'data inválida' }; }
  if (tipo === 'curto') return { valor: s.slice(0, 500) };
  if (tipo === 'longo') {
    return s.length > TEXTO_ORIENTACAO_MAX ? { erro: 'texto longo demais (até ' + TEXTO_ORIENTACAO_MAX + ' letras)' } : { valor: s };
  }
  if (tipo === 'tipo') return TIPOS_DOCUMENTO.indexOf(s) >= 0 ? { valor: s } : { erro: 'opção inválida' };
  if (tipo === 'link') {
    const l = linkSeguro_(s);
    return l ? { valor: l } : { erro: 'cole o endereço completo, começando com https:// (no Drive: Compartilhar → Copiar link)' };
  }
  const igualAoAntigo = extra.antigo && extra.antigo[extra.campo] === s;   // ligação a algo que saiu da lista: fica
  if (tipo === 'especialidade') {
    const e = indexar_(tabela_('especialidade').linhas)[s];
    return e && (ativo_(e.ativo) || igualAoAntigo) ? { valor: s } : { erro: 'escolha uma especialidade da lista' };
  }
  if (tipo === 'profissional') {
    const p = indexar_(tabela_('equipe').linhas)[s];
    return p && (ativo_(p.ativo) || igualAoAntigo) ? { valor: s } : { erro: 'escolha um profissional da lista' };
  }
  if (tipo === 'atendimento') {
    const a = indexar_(tabela_('escala').linhas)[s];
    return a && a.turno === 'Atendimento' ? { valor: s } : { erro: 'escolha um atendimento da lista' };
  }
  if (tipo === 'prescricao') {
    return indexar_(tabela_('prescricao').linhas)[s] ? { valor: s } : { erro: 'escolha uma prescrição da lista' };
  }
  return { erro: 'tipo desconhecido' };
}

function soAdminCuidados_(u) {
  return u.perfil !== 'admin' ? { ok: false, erro: 'Só um admin escreve orientações e documentos.' } : null;
}

/**
 * Novo ou edição. dados: { tabela: 'orientacao'|'documento', id?, campos: { coluna: valor } } (datas aaaa-MM-dd ou
 * dd/MM/aaaa). Responde com tudo de novo (cuidados_), para a tela já mostrar o resultado.
 */
function cuidadoSalvar_(u, dados) {
  if (soAdminCuidados_(u)) return soAdminCuidados_(u);
  garantirAbasCuidados_();
  const def = CUIDADOS_[dados.tabela];
  if (!def) return { ok: false, erro: 'Tipo desconhecido.' };
  const t = tabela_(def.aba);
  let antigo = null;
  if (dados.id) {
    antigo = t.linhas.filter(function (l) { return l.id === dados.id; })[0];
    if (!antigo) return { ok: false, erro: 'Não achei esse item. Atualize a tela.' };
    if (!ativo_(antigo.ativo)) return { ok: false, erro: 'Está arquivado: desarquive antes de editar.' };
  }
  const campos = Object.assign({}, dados.campos || {});
  // profissional escolhido sem especialidade: usa a dele
  if (campos.profissional_id && !String(campos.especialidade_id || '').trim()) {
    campos.especialidade_id = (indexar_(tabela_('equipe').linhas)[String(campos.profissional_id).trim()] || {}).especialidade_id || '';
  }
  const v = {};
  for (const k of Object.keys(def.campos)) {
    const tipo = def.campos[k][0].replace('!', '');
    const r = lerCampoCuidado_(tipo, campos[k], { antigo: antigo, campo: k });
    if (r.erro) return { ok: false, erro: def.campos[k][1] + ': ' + r.erro + '.' };
    if (/!$/.test(def.campos[k][0]) && r.valor === '') return { ok: false, erro: 'Preencha: ' + def.campos[k][1] + '.' };
    v[k] = r.valor;
  }
  if (v.valida_ate && chaveDia_(v.valida_ate) < chaveDia_(v.data)) return { ok: false, erro: '"Vale até" vem antes da data.' };

  const tz = fuso_();
  const agoraTxt = Utilities.formatDate(new Date(), tz, 'dd/MM/yyyy HH:mm');
  const planilha = function (k) {   // como fica na célula: data como texto, texto sem virar fórmula
    const tipo = def.campos[k][0].replace('!', '');
    if (v[k] === '') return '';
    return tipo === 'data' ? "'" + v[k] : textoLivre_(v[k]);
  };
  const rotulos = function (ks) {
    return ks.map(function (k) { return def.campos[k][1] + ': ' + (k === 'texto' ? v[k].slice(0, 200) : v[k]); }).join('; ');
  };

  if (!antigo) {
    const id = def.prefixo + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase();
    const linha = { id: id, ativo: true, registrado_por: u.usuario, registrado_em: "'" + agoraTxt, editado_por: '', editado_em: '' };
    Object.keys(def.campos).forEach(function (k) { linha[k] = planilha(k); });
    inserirLinhas_(t, [linha]);
    esquecerAba_(def.aba);   // relê da planilha: a cópia em memória tem as datas com o apóstrofo da gravação
    logCadastro_(u.usuario, def.aba, id, 'Novo', rotulos(Object.keys(def.campos).filter(function (k) { return v[k] !== ''; })));
    return Object.assign(cuidados_(u), { id: id, mensagem: 'Salvo ✓' });
  }

  const comoAntes = function (k) {
    const r = lerCampoCuidado_(def.campos[k][0].replace('!', ''), antigo[k], { antigo: antigo, campo: k });
    return r.erro ? String(antigo[k] || '') : r.valor;
  };
  const mudou = Object.keys(def.campos).filter(function (k) { return String(comoAntes(k)) !== String(v[k]); });
  if (!mudou.length) return { ok: false, erro: 'Nada foi alterado.' };
  const novos = { editado_por: u.usuario, editado_em: "'" + agoraTxt };
  mudou.forEach(function (k) { novos[k] = planilha(k); });
  const curto = function (x) { x = String(x || ''); return x.length > 200 ? x.slice(0, 200) + '…' : x || '(vazio)'; };
  const mudancas = mudou.map(function (k) { return def.campos[k][1] + ': ' + curto(comoAntes(k)) + ' → ' + curto(v[k]); }).join('; ');
  gravarCampos_(t, antigo._linha, novos);   // (gravarCampos_ também muda o `antigo` em memória: o log é montado antes)
  esquecerAba_(def.aba);
  logCadastro_(u.usuario, def.aba, antigo.id, 'Editado', mudancas);
  return Object.assign(cuidados_(u), { id: antigo.id, mensagem: 'Alterado ✓' });
}

/** Arquivar ou desarquivar. dados: { tabela, id, ativo: true|false } */
function cuidadoAtivo_(u, dados) {
  if (soAdminCuidados_(u)) return soAdminCuidados_(u);
  garantirAbasCuidados_();
  const def = CUIDADOS_[dados.tabela];
  if (!def) return { ok: false, erro: 'Tipo desconhecido.' };
  const t = tabela_(def.aba);
  const l = t.linhas.filter(function (x) { return x.id === dados.id; })[0];
  if (!l) return { ok: false, erro: 'Não achei esse item. Atualize a tela.' };
  const ativar = dados.ativo === true;
  if (ativo_(l.ativo) !== ativar) {
    gravarCampos_(t, l._linha, { ativo: ativar, editado_por: u.usuario,
      editado_em: "'" + Utilities.formatDate(new Date(), fuso_(), 'dd/MM/yyyy HH:mm') });
    esquecerAba_(def.aba);
    logCadastro_(u.usuario, def.aba, l.id, ativar ? 'Desarquivado' : 'Arquivado', '');
  }
  return Object.assign(cuidados_(u), { id: l.id, mensagem: ativar ? 'Desarquivado ✓' : 'Arquivado (fica na planilha).' });
}
