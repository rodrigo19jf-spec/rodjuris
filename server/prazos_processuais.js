// Prazos processuais registrados pelo usuário em cada processo (ex.: contestação, informações, contrarrazões).
//
// Cada prazo tem um vencimento (calculado pela calculadora ou digitado) e:
//  • aparece na Agenda e no quadro "Hoje" por meio de um lembrete (origem 'prazo|id', tipo 'prazo');
//  • avisa no celular/e-mail 5, 2 e 1 dia útil antes e no dia do vencimento, às 8h.
// O lembrete não avisa sozinho (os avisos são os daqui), para não duplicar.

import { agoraIso } from './db.js';
import { formatarCnj } from './cnj.js';
import { dataBrasilia, ehDiaUtil, feriadosNacionais, isoBrasilia, somarDiasCorridos } from './prazos.js';
import { notificar } from './notificador.js';

export const UNIDADES_PRAZO = { uteis: 'dias úteis', corridos: 'dias corridos' };
export const AVISOS_PRAZO = [5, 2, 1, 0]; // dias úteis antes do vencimento (0 = no dia)
export const HORA_AVISO_PRAZO = '08:00';
const HORA_LEMBRETE_PRAZO = '18:00';

const origemPrazo = (id) => `prazo|${id}`;
export const ehLembreteDePrazo = (l) => String(l?.origem || '').startsWith('prazo|');
export const prazoDoLembrete = (l) => Number(String(l.origem).split('|')[1]);

/** Dia de expediente para os avisos: segunda a sexta, fora dos feriados nacionais. */
function diaDeTrabalho(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  const sem = d.getUTCDay();
  return sem !== 0 && sem !== 6 && !feriadosNacionais(d.getUTCFullYear()).has(ymd);
}

/** Volta `n` dias de expediente a partir de `ymd` (n = 0 → o próprio dia). */
export function voltarDiasDeTrabalho(ymd, n) {
  let d = ymd;
  for (let contados = 0, i = 0; contados < n && i < 60; i++) {
    d = somarDiasCorridos(d, -1);
    if (diaDeTrabalho(d)) contados++;
  }
  return d;
}

/** Momentos (ISO) em que cada aviso do prazo deve sair. */
export function momentosAviso(vencimento) {
  return AVISOS_PRAZO.map((n) => ({ n, quando: isoBrasilia(voltarDiasDeTrabalho(vencimento, n), HORA_AVISO_PRAZO) }));
}

/**
 * Quanto falta para o vencimento, contado a partir de `hoje` (AAAA-MM-DD):
 * dias úteis (CPC: exclui fins de semana, feriados nacionais e o recesso de 20/12 a 20/1) e dias corridos.
 */
export function quantoFalta(vencimento, hoje) {
  const corridos = Math.round((new Date(`${vencimento}T12:00:00Z`) - new Date(`${hoje}T12:00:00Z`)) / 86_400_000);
  let uteis = 0;
  if (corridos > 0) {
    for (let d = hoje; d < vencimento; ) {
      d = somarDiasCorridos(d, 1);
      if (ehDiaUtil(new Date(`${d}T12:00:00Z`))) uteis++;
    }
  }
  return { corridos, uteis };
}

/** Acrescenta ao prazo o que a tela precisa (quanto falta e dados do processo). */
export function enriquecerPrazo(p, hoje = dataBrasilia(agoraIso())) {
  const f = quantoFalta(p.vencimento, hoje);
  return { ...p, dias_corridos: f.corridos, dias_uteis: f.uteis };
}

/** Avisos cujo momento já passou (não serão enviados atrasados). */
function avisosJaPassados(vencimento, agora) {
  return momentosAviso(vencimento)
    .filter((m) => m.quando <= agora)
    .map((m) => m.n);
}

/** Ao criar o prazo ou mudar o vencimento: marca como "já enviados" os avisos que ficaram no passado. */
export function avisosIniciais(vencimento, agora = agoraIso()) {
  return avisosJaPassados(vencimento, agora).join(',');
}

/** Cria/atualiza o lembrete do prazo (Agenda, quadro "Hoje", Lembretes). */
export async function sincronizarLembretePrazo(db, prazoId) {
  const p = await db.get(
    `SELECT pz.*, pr.titulo AS processo_titulo, pr.numero AS processo_numero
       FROM prazos pz JOIN processos pr ON pr.id = pz.processo_id WHERE pz.id = ?`,
    prazoId,
  );
  const origem = origemPrazo(prazoId);
  if (!p) {
    await db.run('DELETE FROM lembretes WHERE origem = ?', origem);
    return;
  }
  const titulo = `Prazo: ${p.descricao}`;
  const descricao = [
    p.quantidade ? `${p.quantidade} ${UNIDADES_PRAZO[p.unidade] || 'dias'}${p.data_inicio ? ` a partir de ${p.data_inicio.split('-').reverse().join('/')}` : ''}` : null,
    p.observacao,
  ]
    .filter(Boolean)
    .join('\n');
  const dataHora = isoBrasilia(p.vencimento, HORA_LEMBRETE_PRAZO);
  const concluido = p.situacao === 'cumprido' ? 1 : 0;
  const existente = await db.get('SELECT id FROM lembretes WHERE origem = ?', origem);
  if (existente) {
    await db.run(
      `UPDATE lembretes SET titulo = ?, descricao = ?, tipo = 'prazo', data_hora = ?, antecedencia_min = 0, processo_id = ?,
              concluido = ?, sugerido = 0, notificado_em = COALESCE(notificado_em, ?) WHERE id = ?`,
      titulo,
      descricao || null,
      dataHora,
      p.processo_id,
      concluido,
      agoraIso(),
      existente.id,
    );
  } else {
    // notificado_em preenchido: quem avisa é verificarAvisosPrazos (5, 2, 1 dia útil antes e no dia)
    await db.run(
      `INSERT INTO lembretes (titulo, descricao, tipo, data_hora, antecedencia_min, processo_id, concluido, notificado_em, origem)
       VALUES (?, ?, 'prazo', ?, 0, ?, ?, ?, ?)`,
      titulo,
      descricao || null,
      dataHora,
      p.processo_id,
      concluido,
      agoraIso(),
      origem,
    );
  }
}

function textoFalta(n, vencimento) {
  const data = vencimento.split('-').reverse().slice(0, 2).join('/');
  if (n <= 0) return `vence HOJE (${data})`;
  if (n === 1) return `vence no próximo dia útil (${data})`;
  return `vence em ${n} dias úteis (${data})`;
}

/** Envia os avisos de prazo que chegaram na hora (chamado pelo agendador a cada 5 min). */
export async function verificarAvisosPrazos(db, agora = new Date()) {
  const agoraTxt = agora.toISOString();
  const hoje = dataBrasilia(agoraTxt);
  const abertos = await db.all(
    `SELECT pz.*, pr.titulo AS processo_titulo, pr.numero AS processo_numero
       FROM prazos pz JOIN processos pr ON pr.id = pz.processo_id
      WHERE pz.situacao = 'aberto' AND pz.vencimento >= ?`,
    hoje,
  );
  let enviados = 0;
  for (const p of abertos) {
    const ja = new Set(String(p.avisos_enviados || '').split(',').filter(Boolean).map(Number));
    const devidos = momentosAviso(p.vencimento).filter((m) => m.quando <= agoraTxt && !ja.has(m.n));
    if (!devidos.length) continue;
    const novos = [...ja, ...devidos.map((m) => m.n)].sort((a, b) => b - a).join(',');
    // Marca antes de avisar: se duas execuções rodarem juntas, só uma avisa.
    const r = await db.run(
      'UPDATE prazos SET avisos_enviados = ? WHERE id = ? AND COALESCE(avisos_enviados, ?) = ?',
      novos,
      p.id,
      '',
      p.avisos_enviados || '',
    );
    if (!r.rowCount) continue;
    // Quanto falta de verdade, em dias de expediente (mesma régua dos avisos).
    let n = 0;
    for (let d = hoje; d < p.vencimento && n < 60; ) {
      d = somarDiasCorridos(d, 1);
      if (diaDeTrabalho(d)) n++;
    }
    const proc = p.processo_titulo || formatarCnj(p.processo_numero);
    const titulo = `⏳ Prazo ${textoFalta(n, p.vencimento)}: ${p.descricao}`;
    await notificar(db, {
      tipo: 'prazo',
      titulo,
      mensagem: `${proc} — ${formatarCnj(p.processo_numero)}`,
      link: `/#/processos/${p.processo_id}?aba=lembretes`,
      emailTexto: `${titulo}\n\nProcesso: ${formatarCnj(p.processo_numero)}${p.processo_titulo ? ` (${p.processo_titulo})` : ''}\nVencimento: ${p.vencimento.split('-').reverse().join('/')}${p.observacao ? `\n\n${p.observacao}` : ''}`,
    });
    enviados++;
  }
  return enviados;
}
