import { agoraIso, getConfig, setConfig } from './db.js';
import { formatarCnj, somenteDigitos } from './cnj.js';
import { buscarProcessoDataJud, buscarPublicacoesDjen } from './fontes.js';
import { buscarProcessoPjeTjmg, ehTjmg } from './pje_tjmg.js';
import { buscarProcessoEproc, eprocDisponivel, listarAvisosPendentesEproc } from './eproc_mni.js';
import { textoClasse } from './classes_cnj.js';
import { agendarCobrancas } from './cumprimento.js';
import { agendarConsultasPendentes } from './consulta.js';
import { preencherTipoDemanda } from './tipos_demanda.js';
import { sincronizarCalendarios } from './calendario_ics.js';
import { verificarAvisosPrazos } from './prazos_processuais.js';
import { dataBrasilia, isoBrasilia, lerIntimacaoComPrazo, parteEhCliente, somarDiasCorridos, vencimentoDiasUteis } from './prazos.js';
import { formatarDataHora, notificar } from './notificador.js';

const DIA = 86_400_000;
// Na primeira verificação de um processo, busca publicações deste período para trás
// e as guarda como "já lidas" (linha de base), sem disparar avisos.
const DIAS_LINHA_DE_BASE = 180;
// Nas verificações seguintes, volta alguns dias para pegar publicações disponibilizadas com atraso.
const DIAS_MARGEM = 7;

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

function resumo(texto, max = 1500) {
  const t = String(texto || '').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export async function intervaloHoras(db) {
  return Math.max(1, Math.min(Number(await getConfig(db, 'intervalo_horas', '4')) || 4, 24));
}

/** Grava publicações novas; devolve apenas as que ainda não existiam. */
async function gravarPublicacoes(db, itens, { processoId = null, recursoId = null, linhaDeBase = false } = {}) {
  const novas = [];
  for (const p of itens) {
    let pid = processoId;
    let rid = recursoId;
    if (pid == null) {
      pid = (await db.get('SELECT id FROM processos WHERE numero = ?', p.numero_processo))?.id ?? null;
      if (pid == null) {
        const rec = await db.get('SELECT id, processo_id FROM recursos WHERE numero = ? ORDER BY id LIMIT 1', p.numero_processo);
        if (rec) [pid, rid] = [rec.processo_id, rec.id];
      }
    }
    const r = await db.run(
      `INSERT INTO publicacoes (processo_id, recurso_id, origem, external_id, numero_processo, data_disponibilizacao, tribunal, orgao, tipo, texto, link, lida)
       VALUES (?, ?, 'djen', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (origem, external_id) DO NOTHING`,
      pid,
      rid,
      p.external_id,
      p.numero_processo,
      p.data_disponibilizacao,
      p.tribunal,
      p.orgao,
      p.tipo,
      p.texto,
      p.link,
      linhaDeBase ? 1 : 0,
    );
    if (r.rowCount > 0) novas.push({ ...p, processo_id: pid });
    else if (pid) {
      await db.run(
        "UPDATE publicacoes SET processo_id = ?, recurso_id = ? WHERE origem = 'djen' AND external_id = ? AND processo_id IS NULL",
        pid,
        rid,
        p.external_id,
      );
    }
  }
  return novas;
}

async function gravarAndamentos(db, processoId, movimentos, { linhaDeBase = false, fonte = 'datajud', recursoId = null } = {}) {
  const novos = [];
  for (const original of movimentos) {
    // Andamentos de recurso ficam no processo principal, com chave própria (não colidem com os do processo).
    const m = recursoId ? { ...original, external_key: `rec${recursoId}|${original.external_key}` } : original;
    const r = await db.run(
      `INSERT INTO andamentos (processo_id, recurso_id, external_key, data, nome, complemento, lida, fonte)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (processo_id, external_key) DO NOTHING`,
      processoId,
      recursoId,
      m.external_key,
      m.data,
      m.nome,
      m.complemento,
      linhaDeBase ? 1 : 0,
      fonte,
    );
    if (r.rowCount > 0) novos.push(m);
  }
  return novos;
}

function textoEmailPublicacoes(cabecalho, pubs) {
  const blocos = pubs.map(
    (p) =>
      `Processo: ${formatarCnj(p.numero_processo)}\nData: ${p.data_disponibilizacao || '-'} | ${p.tribunal || ''} ${p.orgao ? '— ' + p.orgao : ''}\nTipo: ${p.tipo || '-'}\n${p.link ? 'Link: ' + p.link + '\n' : ''}\n${resumo(p.texto)}`,
  );
  return `${cabecalho}\n\n${blocos.join('\n\n────────────────────────\n\n')}`;
}

// Quando o DataJud (CNJ) está sobrecarregado, pausa as consultas por um tempo para não piorar a fila.
const PAUSA_DATAJUD_MIN = 10;
// Processos cujo DataJud falhou são tentados de novo neste intervalo.
const RETENTATIVA_DATAJUD_MIN = 20;

async function dataJudPausado(db) {
  const ate = await getConfig(db, 'datajud_pausa_ate');
  return !!ate && ate > agoraIso();
}
async function pausarDataJud(db) {
  await setConfig(db, 'datajud_pausa_ate', new Date(Date.now() + PAUSA_DATAJUD_MIN * 60_000).toISOString());
}

const DIAS_RECHECAR_PJE_AUSENTE = 7;

/** O processo deve ser consultado no PJe do TJMG nesta verificação? */
function deveConsultarPje(processo) {
  if (process.env.PJE_TJMG === '0' || !ehTjmg(processo.numero)) return false;
  if (processo.pje_situacao === 'migrado') return false;
  if (processo.pje_situacao === 'ausente') {
    // Processos que não estão no PJe são reconferidos de vez em quando.
    return !processo.pje_verificado_em || Date.now() - new Date(processo.pje_verificado_em).getTime() > DIAS_RECHECAR_PJE_AUSENTE * DIA;
  }
  return true;
}

/**
 * Sugere lembretes de prazo a partir de intimações com prazo em aberto nos andamentos (eproc).
 * Só sugere quando a parte intimada corresponde ao cliente cadastrado (ou se o cliente não foi informado).
 * A data é a MAIS CEDO possível (ciência no próprio dia da expedição) e sempre precisa ser confirmada.
 */
export async function sugerirPrazosDeAndamentos(db, processo, andamentos) {
  let criados = 0;
  for (const a of andamentos) {
    const intimacao = lerIntimacaoComPrazo(a);
    if (!intimacao || !a.data) continue;
    const semCliente = !processo.cliente;
    if (!semCliente && intimacao.parte && !parteEhCliente(intimacao.parte, processo.cliente)) continue;
    const ciencia = dataBrasilia(a.data);
    const vencimento = vencimentoDiasUteis(ciencia, intimacao.dias);
    const descricao = [
      `Sugestão automática a partir do andamento de ${formatarDataHora(a.data)}: "${a.nome}".`,
      intimacao.parte ? `Parte intimada: ${intimacao.parte}.` : null,
      semCliente ? '⚠️ O cliente não está cadastrado neste processo: verifique se a intimação é para o seu cliente.' : null,
      `Estimativa: ${intimacao.dias} dias úteis contados como se a ciência fosse no mesmo dia (${ciencia.split('-').reverse().join('/')}). Se a ciência ocorrer depois, o prazo final também será mais tarde.`,
      'Não considera feriados locais, suspensões do tribunal nem prazos em dobro (Fazenda Pública, Defensoria etc.). Confira e ajuste a data.',
    ]
      .filter(Boolean)
      .join('\n');
    const r = await db.run(
      `INSERT INTO lembretes (titulo, descricao, tipo, data_hora, antecedencia_min, processo_id, sugerido, origem)
       VALUES (?, ?, 'prazo', ?, 2880, ?, 1, ?) ON CONFLICT (origem) DO NOTHING`,
      `Prazo de ${intimacao.dias} dias — ${processo.titulo || formatarCnj(processo.numero)}`,
      descricao,
      isoBrasilia(vencimento, '18:00'),
      processo.id,
      `andamento|${processo.id}|${a.external_key}`,
    );
    if (r.rowCount > 0) criados++;
  }
  if (criados > 0) {
    await notificar(db, {
      tipo: 'lembrete',
      titulo: `${criados} sugestão(ões) de prazo — ${processo.titulo || formatarCnj(processo.numero)}`,
      mensagem: 'Confira a data e confirme em Lembretes.',
      link: '/#/lembretes',
      emailTexto: `O RodJuris identificou intimação com prazo em aberto no processo ${formatarCnj(processo.numero)} e criou ${criados} sugestão(ões) de lembrete de prazo.\n\nAs datas são estimativas: confira e confirme em Lembretes.`,
    });
  }
  return criados;
}

function deveConsultarEproc(processo) {
  if (processo.eproc_situacao !== 'ausente') return true;
  return !processo.eproc_verificado_em || Date.now() - new Date(processo.eproc_verificado_em).getTime() > DIAS_RECHECAR_PJE_AUSENTE * DIA;
}

async function preencherCadastro(db, processoId, dados, tabela = 'processos') {
  await db.run(
    `UPDATE ${tabela} SET
       tribunal = COALESCE(NULLIF(tribunal, ''), ?),
       classe   = CASE WHEN classe IS NULL OR classe = '' OR classe LIKE 'Classe CNJ %' THEN COALESCE(?, classe) ELSE classe END,
       orgao    = COALESCE(NULLIF(orgao, ''), ?),
       assunto  = COALESCE(NULLIF(assunto, ''), ?)
     WHERE id = ?`,
    dados.tribunal ?? null,
    dados.classe ?? null,
    dados.orgao ?? null,
    dados.assunto ?? null,
    processoId,
  );
  if (tabela === 'processos') await preencherTipoDemanda(db, processoId);
}

/**
 * Verifica um processo:
 * - publicações no DJEN;
 * - andamentos no PJe do TJMG (se o processo estiver lá) ou, senão, no DataJud.
 * Opções djen/datajud/pje permitem consultar só algumas fontes (ex.: nova tentativa só do DataJud).
 */
export async function verificarProcesso(
  db,
  processo,
  { fetchFn = fetch, avisar = true, djen: usarDjen = true, datajud: usarDatajud = true, pje: usarPje = true, eproc: usarEproc = true, recurso = null } = {},
) {
  // Recurso vinculado: consulta o número do recurso e guarda tudo no processo principal.
  const alvo = recurso || processo;
  const tabela = recurso ? 'recursos' : 'processos';
  const linhaDeBase = !alvo.ultima_verificacao; // publicações
  const desde = linhaDeBase
    ? new Date(Date.now() - DIAS_LINHA_DE_BASE * DIA)
    : new Date(new Date(alvo.ultima_verificacao).getTime() - DIAS_MARGEM * DIA);
  const erros = [];
  const avisosAndamentos = []; // andamentos novos (fora da linha de base) para avisar
  const agora = agoraIso();

  const promessaDjen = usarDjen
    ? buscarPublicacoesDjen({ numeroProcesso: alvo.numero }, desde, { fetchFn }).then(
        (v) => ({ ok: true, v }),
        (e) => ({ ok: false, e }),
      )
    : null;

  // 1) PJe do TJMG (rápido e direto do tribunal), quando aplicável.
  let pjeAtivo = false;
  let migrouAgora = null;
  if (usarPje && deveConsultarPje(alvo)) {
    try {
      const pje = await buscarProcessoPjeTjmg(alvo.numero, { fetchFn });
      if (!pje) {
        await db.run(`UPDATE ${tabela} SET pje_situacao = 'ausente', pje_verificado_em = ? WHERE id = ?`, agora, alvo.id);
      } else {
        const baseDoPje = !alvo.pje_em;
        const novos = await gravarAndamentos(db, processo.id, pje.movimentos, { recursoId: recurso?.id ?? null, linhaDeBase: baseDoPje, fonte: 'pje' });
        if (!baseDoPje) avisosAndamentos.push(...novos);
        await preencherCadastro(db, alvo.id, pje, tabela);
        const situacao = pje.migrado ? 'migrado' : 'ativo';
        if (pje.migrado && alvo.pje_situacao !== 'migrado') migrouAgora = pje.migrado;
        await db.run(
          `UPDATE ${tabela} SET pje_situacao = ?, pje_em = COALESCE(pje_em, ?), pje_verificado_em = ? WHERE id = ?`,
          situacao,
          agora,
          agora,
          alvo.id,
        );
        pjeAtivo = situacao === 'ativo';
      }
    } catch (e) {
      if (!e?.temporario) erros.push(`PJe TJMG: ${e?.message || e}`);
      pjeAtivo = alvo.pje_situacao === 'ativo'; // instabilidade: não cai para o DataJud nesta rodada
    }
  }

  // 2) eproc do TJMG pelo webservice oficial (MNI), com o login do advogado.
  let eprocAtivo = false;
  if (!pjeAtivo && usarEproc && eprocDisponivel(alvo.numero) && deveConsultarEproc(alvo)) {
    try {
      const ep = await buscarProcessoEproc(alvo.numero, { fetchFn });
      if (!ep) {
        await db.run(`UPDATE ${tabela} SET eproc_situacao = 'ausente', eproc_verificado_em = ? WHERE id = ?`, agora, alvo.id);
      } else {
        const baseDoEproc = !alvo.eproc_em;
        const novos = await gravarAndamentos(db, processo.id, ep.movimentos, { recursoId: recurso?.id ?? null, linhaDeBase: baseDoEproc, fonte: 'eproc' });
        if (!baseDoEproc) {
          avisosAndamentos.push(...novos);
          if (avisar) await sugerirPrazosDeAndamentos(db, processo, novos);
        }
        await preencherCadastro(db, alvo.id, { ...ep, classe: await textoClasse(db, ep.classeCodigo, { fetchFn }) }, tabela);
        await db.run(
          `UPDATE ${tabela} SET eproc_situacao = 'ativo', eproc_em = COALESCE(eproc_em, ?), eproc_verificado_em = ? WHERE id = ?`,
          agora,
          agora,
          alvo.id,
        );
        eprocAtivo = true;
      }
    } catch (e) {
      if (!e?.temporario) erros.push(e?.message || String(e));
      eprocAtivo = alvo.eproc_situacao === 'ativo' && !!e?.temporario; // instabilidade: não cai para o DataJud
    }
  }

  // 3) DataJud, só se o processo não estiver sendo acompanhado pelo PJe nem pelo eproc.
  let datajudPendente = Number(alvo.datajud_pendente || 0);
  if (usarDatajud && (pjeAtivo || eprocAtivo)) {
    datajudPendente = 0;
    await db.run(`UPDATE ${tabela} SET datajud_pendente = 0 WHERE id = ?`, alvo.id);
  } else if (usarDatajud) {
    const linhaDeBaseDJ = !alvo.datajud_em; // só a 1ª resposta bem-sucedida do DataJud
    if (await dataJudPausado(db)) {
      datajudPendente = 1;
    } else {
      try {
        const dj = await buscarProcessoDataJud(alvo.numero, { fetchFn });
        datajudPendente = 0;
        if (dj) {
          const novos = await gravarAndamentos(db, processo.id, dj.movimentos, { recursoId: recurso?.id ?? null, linhaDeBase: linhaDeBaseDJ, fonte: 'datajud' });
          if (!linhaDeBaseDJ) avisosAndamentos.push(...novos);
          await preencherCadastro(db, alvo.id, dj, tabela);
        }
        await db.run(`UPDATE ${tabela} SET datajud_em = ? WHERE id = ?`, agora, alvo.id);
      } catch (e) {
        if (e?.temporario) {
          datajudPendente = 1; // instabilidade do CNJ: tenta de novo em breve, sem tratar como erro
          if (e.status === 429 || !e.status) await pausarDataJud(db);
        } else {
          erros.push(`DataJud: ${e?.message || e}`);
        }
      }
    }
    await db.run(`UPDATE ${tabela} SET datajud_pendente = ?, datajud_tentativa = ? WHERE id = ?`, datajudPendente, agora, alvo.id);
  }

  // 4) Publicações do DJEN.
  let novasPubs = [];
  if (promessaDjen) {
    const r = await promessaDjen;
    if (r.ok) novasPubs = await gravarPublicacoes(db, r.v, { processoId: processo.id, recursoId: recurso?.id ?? null, linhaDeBase });
    else erros.push(`DJEN: ${r.e?.message || r.e}`);
    await db.run(
      `UPDATE ${tabela} SET ultima_verificacao = ?, erro_verificacao = ? WHERE id = ?`,
      agoraIso(),
      erros.length ? erros.join(' | ') : null,
      alvo.id,
    );
  }

  const nome = `${recurso ? `${rotuloRecurso(recurso)} — ` : ''}${processo.titulo || processo.cliente || formatarCnj(processo.numero)}`;
  if (avisar && !linhaDeBase && novasPubs.length > 0) {
    await notificar(db, {
      tipo: 'publicacao',
      titulo: `${novasPubs.length} nova(s) publicação(ões) — ${nome}`,
      mensagem: `${formatarCnj(alvo.numero)}: ${resumo(novasPubs[0].tipo || novasPubs[0].texto, 140)}`,
      link: `/#/processos/${processo.id}?aba=publicacoes`,
      emailTexto: textoEmailPublicacoes(
        `Novas publicações no DJEN para o processo ${formatarCnj(alvo.numero)} (${nome}).`,
        novasPubs,
      ),
    });
  }
  if (avisar && avisosAndamentos.length > 0) {
    const linhas = avisosAndamentos
      .map((m) => `• ${formatarDataHora(m.data)} — ${m.nome}${m.complemento ? ` (${m.complemento})` : ''}`)
      .join('\n');
    await notificar(db, {
      tipo: 'andamento',
      titulo: `${avisosAndamentos.length} novo(s) andamento(s) — ${nome}`,
      mensagem: `${avisosAndamentos[0].nome}`,
      link: `/#/processos/${processo.id}?aba=andamentos`,
      emailTexto: `Novas movimentações no processo ${formatarCnj(alvo.numero)} (${nome}):\n\n${linhas}`,
    });
  }
  if (avisar && migrouAgora && alvo.pje_em) {
    await notificar(db, {
      tipo: 'andamento',
      titulo: `Processo migrado do PJe para o eproc — ${nome}`,
      mensagem: `${formatarCnj(alvo.numero)}: os andamentos passam a vir do DataJud.`,
      link: `/#/processos/${processo.id}?aba=andamentos`,
      emailTexto: `O processo ${formatarCnj(alvo.numero)} (${nome}) foi migrado do PJe para o eproc no TJMG (${formatarDataHora(migrouAgora.data)}).\nA partir de agora, os andamentos serão acompanhados pelo DataJud e as publicações continuam pelo DJEN.`,
    });
  }

  return {
    publicacoes: novasPubs.length,
    andamentos: avisosAndamentos.length,
    erros,
    linhaDeBase,
    datajudPendente: !!datajudPendente,
    pje: pjeAtivo,
    eproc: eprocAtivo,
  };
}

export const TIPOS_RECURSO = {
  agravo_instrumento: 'Agravo de instrumento',
  apelacao: 'Apelação',
  agravo_interno: 'Agravo interno',
  embargos_declaracao: 'Embargos de declaração',
  recurso_especial: 'Recurso especial',
  recurso_extraordinario: 'Recurso extraordinário',
  agravo_resp_re: 'Agravo em REsp/RE',
  outro: 'Recurso',
};
export const rotuloRecurso = (r) => `${TIPOS_RECURSO[r.tipo] || 'Recurso'} ${formatarCnj(r.numero)}`;

/** Verifica o processo e, em seguida, cada recurso vinculado a ele. */
export async function verificarComRecursos(db, processo, opcoes = {}) {
  const total = await verificarProcesso(db, processo, opcoes);
  const recursos = await db.all('SELECT * FROM recursos WHERE processo_id = ? ORDER BY id', processo.id);
  for (const rec of recursos) {
    const r = await verificarProcesso(db, processo, { ...opcoes, recurso: rec });
    total.publicacoes += r.publicacoes;
    total.andamentos += r.andamentos;
    total.erros.push(...r.erros.map((e) => `Recurso ${formatarCnj(rec.numero)}: ${e}`));
  }
  return total;
}

/** Nova tentativa só no DataJud para os processos que ficaram pendentes (respeitando a pausa e o prazo). */
export async function retentarDataJud(db, { fetchFn = fetch, prazoMs = Infinity, inicio = Date.now() } = {}) {
  const r = { processos: 0, andamentos: 0 };
  if (await dataJudPausado(db)) return r;
  const limite = new Date(Date.now() - RETENTATIVA_DATAJUD_MIN * 60_000).toISOString();
  const lista = await db.all(
    `SELECT * FROM processos
     WHERE monitorar = 1 AND status <> 'encerrado' AND datajud_pendente = 1
       AND (datajud_tentativa IS NULL OR datajud_tentativa < ?)
     ORDER BY datajud_tentativa NULLS FIRST`,
    limite,
  );
  for (const p of lista) {
    if (Date.now() - inicio > prazoMs) break;
    const v = await verificarProcesso(db, p, { fetchFn, djen: false, pje: false, eproc: false });
    r.processos++;
    r.andamentos += v.andamentos;
    if (v.datajudPendente) return r; // continua instável: tenta de novo no próximo ciclo
  }
  const recursos = await db.all(
    `SELECT r.* FROM recursos r JOIN processos p ON p.id = r.processo_id
     WHERE p.monitorar = 1 AND p.status <> 'encerrado' AND r.datajud_pendente = 1
       AND (r.datajud_tentativa IS NULL OR r.datajud_tentativa < ?)
     ORDER BY r.datajud_tentativa NULLS FIRST`,
    limite,
  );
  for (const rec of recursos) {
    if (Date.now() - inicio > prazoMs) break;
    const p = await db.get('SELECT * FROM processos WHERE id = ?', rec.processo_id);
    const v = await verificarProcesso(db, p, { fetchFn, djen: false, pje: false, eproc: false, recurso: rec });
    r.processos++;
    r.andamentos += v.andamentos;
    if (v.datajudPendente) break;
  }
  return r;
}

/** Monitora tudo que sai no DJEN em nome do advogado (número da OAB), se configurado. */
export async function verificarOab(db, { fetchFn = fetch, avisar = true, forcar = true } = {}) {
  const numero = somenteDigitos(await getConfig(db, 'oab_numero', ''));
  const uf = String((await getConfig(db, 'oab_uf', '')) || '').toUpperCase();
  if (!numero || !uf) return { publicacoes: 0, ignorado: true };

  const chaveUlt = `oab_ultima_verificacao_${numero}_${uf}`;
  const ultima = await getConfig(db, chaveUlt);
  if (!forcar && ultima && Date.now() - new Date(ultima).getTime() < (await intervaloHoras(db)) * 3_600_000) {
    return { publicacoes: 0, ignorado: true };
  }
  const linhaDeBase = !ultima;
  const desde = linhaDeBase ? new Date(Date.now() - 30 * DIA) : new Date(new Date(ultima).getTime() - DIAS_MARGEM * DIA);

  const itens = await buscarPublicacoesDjen({ numeroOab: numero, ufOab: uf }, desde, { fetchFn });
  const novas = await gravarPublicacoes(db, itens, { linhaDeBase });
  await setConfig(db, chaveUlt, agoraIso());

  if (avisar && !linhaDeBase && novas.length > 0) {
    await notificar(db, {
      tipo: 'publicacao',
      titulo: `${novas.length} nova(s) publicação(ões) em nome da OAB ${numero}/${uf}`,
      mensagem: novas
        .slice(0, 3)
        .map((p) => formatarCnj(p.numero_processo))
        .join(', '),
      link: '/#/publicacoes',
      emailTexto: textoEmailPublicacoes(`Novas publicações no DJEN em nome da OAB ${numero}/${uf}.`, novas),
    });
  }
  return { publicacoes: novas.length, linhaDeBase };
}

let verificando = false;

/**
 * Verifica os processos monitorados + a OAB.
 * - forcar=true (botão "Verificar agora"): todos os processos.
 * - forcar=false (agendador): só os que não foram verificados dentro do intervalo configurado.
 * - prazoMs: para antes de estourar o tempo (na Vercel cada execução tem no máximo 60 s);
 *   o que sobrar fica para a próxima execução.
 */
export async function verificarTudo(db, { fetchFn = fetch, pausaMs = 1500, forcar = true, prazoMs = Infinity } = {}) {
  if (verificando) return { emAndamento: true };
  verificando = true;
  const inicio = Date.now();
  const resultado = { processos: 0, publicacoes: 0, andamentos: 0, erros: [], pendentes: 0 };
  try {
    const limite = new Date(Date.now() - (await intervaloHoras(db)) * 3_600_000).toISOString();
    const lista = await db.all(
      `SELECT * FROM processos
       WHERE monitorar = 1 AND status <> 'encerrado'
         ${forcar ? '' : 'AND (ultima_verificacao IS NULL OR ultima_verificacao < ?)'}
       ORDER BY ultima_verificacao IS NOT NULL, ultima_verificacao`,
      ...(forcar ? [] : [limite]),
    );
    for (const [i, p] of lista.entries()) {
      if (Date.now() - inicio > prazoMs) {
        resultado.pendentes = lista.length - i;
        break;
      }
      const r = await verificarComRecursos(db, p, { fetchFn });
      resultado.processos++;
      resultado.publicacoes += r.publicacoes;
      resultado.andamentos += r.andamentos;
      if (r.erros.length) resultado.erros.push(`${formatarCnj(p.numero)}: ${r.erros.join(' | ')}`);
      if (pausaMs && i < lista.length - 1) await esperar(pausaMs); // respeita os servidores do CNJ
    }
    if (Date.now() - inicio <= prazoMs) {
      try {
        const o = await verificarOab(db, { fetchFn, forcar });
        resultado.publicacoes += o.publicacoes || 0;
      } catch (err) {
        resultado.erros.push(`OAB: ${err.message}`);
      }
    }
    if (!resultado.pendentes) await setConfig(db, 'ultima_verificacao_geral', agoraIso());
  } finally {
    verificando = false;
  }
  return resultado;
}

/** Dispara os lembretes cujo horário de aviso já chegou. */
export async function verificarLembretes(db, agora = new Date()) {
  const pendentes = await db.all(
    `SELECT l.*, p.numero AS processo_numero, p.titulo AS processo_titulo
     FROM lembretes l LEFT JOIN processos p ON p.id = l.processo_id
     WHERE l.concluido = 0 AND l.notificado_em IS NULL`,
  );
  let disparados = 0;
  for (const l of pendentes) {
    const evento = new Date(l.data_hora).getTime();
    const aviso = evento - Number(l.antecedencia_min || 0) * 60_000;
    if (agora.getTime() < aviso) continue;
    // Marca antes de avisar: se duas execuções rodarem juntas, só uma avisa.
    const r = await db.run('UPDATE lembretes SET notificado_em = ? WHERE id = ? AND notificado_em IS NULL', agora.toISOString(), l.id);
    if (r.rowCount === 0) continue;
    // Lembretes cadastrados já muito no passado não geram aviso.
    if (agora.getTime() - evento > DIA) continue;
    const rotulo = { prazo: 'Prazo', audiencia: 'Audiência', reuniao: 'Reunião', lembrete: 'Lembrete', outro: 'Lembrete' }[l.tipo] || 'Lembrete';
    const proc = l.processo_numero ? `\nProcesso: ${formatarCnj(l.processo_numero)}${l.processo_titulo ? ` (${l.processo_titulo})` : ''}` : '';
    await notificar(db, {
      tipo: 'lembrete',
      titulo: `${rotulo}: ${l.titulo}`,
      mensagem: `${formatarDataHora(l.data_hora)}${l.descricao ? ' — ' + l.descricao : ''}`,
      link: String(l.origem || '').startsWith('consulta|') && l.processo_id ? `/#/processos/${l.processo_id}` : '/#/lembretes',
      emailTexto: `${rotulo}: ${l.titulo}\nQuando: ${formatarDataHora(l.data_hora)}${proc}\n\n${l.descricao || ''}`,
    });
    disparados++;
  }
  return disparados;
}

const MINUTOS_AVISOS_EPROC = 60;

/**
 * Lista as intimações/citações pendentes no eproc (MNI) e avisa as novas.
 * Só LISTA: não abre o teor, então não registra ciência nem inicia prazo.
 */
export async function verificarAvisosEproc(db, { fetchFn = fetch, forcar = false, env = process.env } = {}) {
  if (env.EPROC_TJMG === '0' || !env.EPROC_USUARIO || !env.EPROC_SENHA) return { ignorado: true, novos: 0 };
  const ultima = await getConfig(db, 'eproc_avisos_em');
  if (!forcar && ultima && Date.now() - new Date(ultima).getTime() < MINUTOS_AVISOS_EPROC * 60_000) return { ignorado: true, novos: 0 };
  const avisos = await listarAvisosPendentesEproc({ fetchFn, env });
  const linhaDeBase = !ultima;
  const novos = [];
  for (const a of avisos) {
    const r = await db.run(
      'INSERT INTO avisos_eproc (id, numero_processo, tipo, disponibilizado_em) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING',
      a.id,
      a.numero_processo,
      a.tipo,
      a.disponibilizado_em,
    );
    if (r.rowCount > 0) novos.push(a);
  }
  // Os que não estão mais pendentes (você já abriu no eproc) saem da lista.
  const atuais = new Set(avisos.map((a) => a.id));
  for (const { id } of await db.all('SELECT id FROM avisos_eproc')) {
    if (!atuais.has(id)) {
      await db.run('DELETE FROM avisos_eproc WHERE id = ?', id);
      // Ciência registrada no eproc: conclui o lembrete "Tomar ciência" correspondente.
      await db.run('UPDATE lembretes SET concluido = 1 WHERE origem = ? AND concluido = 0', `aviso|${id}`);
    }
  }
  await setConfig(db, 'eproc_avisos_em', agoraIso());

  {
    for (const a of novos) {
      const proc = await db.get('SELECT id, titulo, cliente FROM processos WHERE numero = ?', a.numero_processo);
      const nome = proc ? proc.titulo || proc.cliente || formatarCnj(a.numero_processo) : formatarCnj(a.numero_processo);
      const tipo = { I: 'Intimação', C: 'Citação', N: 'Notificação', V: 'Vista' }[a.tipo] || 'Comunicação';
      if (a.disponibilizado_em) {
        // Ciência tácita: 10 dias corridos após a disponibilização (Lei 11.419/2006, art. 5º, §3º).
        const limite = somarDiasCorridos(dataBrasilia(a.disponibilizado_em), 10);
        await db.run(
          `INSERT INTO lembretes (titulo, descricao, tipo, data_hora, antecedencia_min, processo_id, sugerido, origem)
           VALUES (?, ?, 'prazo', ?, 1440, ?, 1, ?) ON CONFLICT (origem) DO NOTHING`,
          `Tomar ciência: ${tipo.toLowerCase()} no eproc — ${nome}`,
          `${tipo} disponibilizada no eproc em ${formatarDataHora(a.disponibilizado_em)}.\nSe você não abrir antes, a ciência é considerada automaticamente ao fim de 10 dias corridos (Lei 11.419/2006, art. 5º, §3º) — e o prazo começa a contar.\nSugestão automática: confira e confirme.`,
          isoBrasilia(limite, '09:00'),
          proc?.id ?? null,
          `aviso|${a.id}`,
        );
      }
      if (linhaDeBase) continue; // pendências que já existiam: só a sugestão, sem aviso
      await notificar(db, {
        tipo: 'publicacao',
        titulo: `${tipo} pendente no eproc — ${nome}`,
        mensagem: `${formatarCnj(a.numero_processo)}${a.disponibilizado_em ? ` · disponibilizada em ${formatarDataHora(a.disponibilizado_em)}` : ''}. Abra no eproc para tomar ciência.`,
        link: proc ? `/#/processos/${proc.id}` : '/#/',
        emailTexto: `Há uma nova ${tipo.toLowerCase()} pendente no eproc (TJMG).\n\nProcesso: ${formatarCnj(a.numero_processo)} (${nome})${a.disponibilizado_em ? `\nDisponibilizada em: ${formatarDataHora(a.disponibilizado_em)}` : ''}\n\nO RodJuris apenas avisa: a ciência só é registrada quando você abrir a comunicação no eproc.`,
      });
    }
  }
  return { novos: linhaDeBase ? 0 : novos.length, pendentes: avisos.length, linhaDeBase };
}

/**
 * Um "ciclo" do agendador: lembretes + monitoramento do que estiver vencido.
 * Chamado pelo cron-job.org (Vercel) ou pelo relógio interno (servidor comum).
 */
export async function executarCiclo(db, { fetchFn = fetch, prazoMs = Infinity, pausaMs = 1500 } = {}) {
  const inicio = Date.now();
  await agendarCobrancas(db); // próxima cobrança das liminares pendentes de cumprimento
  await agendarConsultasPendentes(db); // processos em acompanhamento diário ainda sem consulta agendada
  const lembretes = await verificarLembretes(db);
  let prazos = 0;
  try {
    prazos = await verificarAvisosPrazos(db); // 5, 2 e 1 dia útil antes e no dia, às 8h
  } catch (e) {
    console.warn('[prazos]', e.message);
  }
  const monitor = await verificarTudo(db, { fetchFn, forcar: false, prazoMs, pausaMs });
  let avisosEproc = { novos: 0 };
  try {
    avisosEproc = await verificarAvisosEproc(db, { fetchFn });
  } catch (e) {
    console.warn('[eproc avisos]', e.message);
    avisosEproc = { novos: 0, erro: e.message };
  }
  let calendarios = { calendarios: 0 };
  try {
    calendarios = await sincronizarCalendarios(db, { fetchFn }); // agenda do iPhone (só os desatualizados)
  } catch (e) {
    console.warn('[calendários]', e.message);
  }
  const retentativa = monitor.emAndamento ? { processos: 0, andamentos: 0 } : await retentarDataJud(db, { fetchFn, prazoMs, inicio });
  await setConfig(db, 'ultimo_ciclo', agoraIso());
  return {
    lembretes,
    ...monitor,
    avisosEproc: avisosEproc.novos,
    calendarios: calendarios.calendarios,
    avisosPrazos: prazos,
    datajudRetentativas: retentativa.processos,
    andamentos: (monitor.andamentos || 0) + retentativa.andamentos,
  };
}
