// Calendários do iPhone (iCloud) e de outros serviços, por link público .ics (somente leitura).
// O app baixa o calendário periodicamente, expande as repetições e guarda os eventos em eventos_externos.

import { agoraIso } from './db.js';

const FUSO_PADRAO = 'America/Sao_Paulo';
const JANELA_ANTES_DIAS = 90;
const JANELA_DEPOIS_DIAS = 400;
const MAX_BYTES = 5 * 1024 * 1024;
export const SINCRONIZAR_A_CADA_MIN = 15;

// Só serviços de calendário conhecidos (evita usar o servidor para buscar endereços arbitrários).
const HOSTS_PERMITIDOS = [/(^|\.)icloud\.com$/i, /^calendar\.google\.com$/i, /^outlook\.(office365|live)\.com$/i];

/** Aceita webcal:// ou https://; devolve a URL https normalizada ou lança erro com mensagem amigável. */
export function normalizarLinkCalendario(link) {
  let s = String(link || '').trim();
  if (!s) throw new Error('Cole o link do calendário.');
  s = s.replace(/^webcals?:\/\//i, 'https://');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('Link inválido. No iPhone: Calendário → Calendários → ⓘ → Calendário Público → Compartilhar Link.');
  }
  if (u.protocol !== 'https:') u.protocol = 'https:';
  if (!HOSTS_PERMITIDOS.some((r) => r.test(u.hostname))) throw new Error('Use o link de calendário público do iCloud (começa com webcal://…icloud.com).');
  return u.toString();
}

/** Mostra só o começo e o fim do link (ele dá acesso ao calendário). */
export function mascararLink(url) {
  try {
    const u = new URL(url);
    return `${u.hostname}/…${u.pathname.slice(-6)}`;
  } catch {
    return '…';
  }
}

// ───────── leitura do .ics ─────────

function desdobrar(texto) {
  return String(texto).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}

function lerLinha(linha) {
  // NOME;PARAM=V;PARAM2="V:X":valor
  let i = 0;
  let aspas = false;
  for (; i < linha.length; i++) {
    const ch = linha[i];
    if (ch === '"') aspas = !aspas;
    else if (ch === ':' && !aspas) break;
  }
  if (i >= linha.length) return null;
  const [nome, ...ps] = linha.slice(0, i).split(';');
  const params = {};
  for (const p of ps) {
    const k = p.indexOf('=');
    if (k > 0) params[p.slice(0, k).toUpperCase()] = p.slice(k + 1).replace(/^"|"$/g, '');
  }
  return { nome: nome.toUpperCase(), params, valor: linha.slice(i + 1) };
}

const desescapar = (s) => String(s || '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1').trim();

/** Lê os VEVENT de um .ics (ignora alarmes e fusos internos). */
export function lerEventosIcs(texto) {
  const eventos = [];
  let atual = null;
  let aninhado = 0;
  for (const linha of desdobrar(texto)) {
    const l = lerLinha(linha);
    if (!l) continue;
    if (l.nome === 'BEGIN') {
      if (l.valor.toUpperCase() === 'VEVENT' && !atual) atual = { props: {}, exdates: [] };
      else if (atual) aninhado++;
      continue;
    }
    if (l.nome === 'END') {
      if (atual && aninhado) aninhado--;
      else if (atual && l.valor.toUpperCase() === 'VEVENT') {
        eventos.push(atual);
        atual = null;
      }
      continue;
    }
    if (!atual || aninhado) continue;
    if (l.nome === 'EXDATE') atual.exdates.push(l);
    else if (!atual.props[l.nome]) atual.props[l.nome] = l;
  }
  return eventos;
}

// ───────── datas e fusos ─────────

function fusoValido(tz) {
  if (!tz) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

const formatadores = new Map();
function deslocamentoMs(tz, utcMs) {
  let f = formatadores.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
    formatadores.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - utcMs;
}

/** Hora "de relógio" num fuso → instante UTC (ms). */
function relogioParaUtc(c, tz) {
  const base = Date.UTC(c.a, c.m - 1, c.d, c.h, c.min, c.s);
  let utc = base - deslocamentoMs(tz, base);
  utc = base - deslocamentoMs(tz, utc);
  return utc;
}

/** Lê DTSTART/DTEND/RECURRENCE-ID/EXDATE (um valor). */
function lerData(valor, params = {}) {
  const v = String(valor).trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const c = { a: +m[1], m: +m[2], d: +m[3], h: +(m[4] || 0), min: +(m[5] || 0), s: +(m[6] || 0) };
  if (params.VALUE === 'DATE' || !m[4]) return { diaInteiro: true, c };
  const tz = m[7] ? 'UTC' : fusoValido(params.TZID) || FUSO_PADRAO;
  return { diaInteiro: false, c, tz };
}

const ymd = (c) => `${c.a}-${String(c.m).padStart(2, '0')}-${String(c.d).padStart(2, '0')}`;
/** Aritmética de calendário usando Date em UTC só como "calculadora". */
const comoUtc = (c) => new Date(Date.UTC(c.a, c.m - 1, c.d, c.h || 0, c.min || 0, c.s || 0));
const deUtc = (d) => ({ a: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), min: d.getUTCMinutes(), s: d.getUTCSeconds() });
const somarDias = (c, n) => {
  const d = comoUtc(c);
  d.setUTCDate(d.getUTCDate() + n);
  return deUtc(d);
};
const diasNoMes = (a, m) => new Date(Date.UTC(a, m, 0)).getUTCDate();

function duracaoMs(txt) {
  const m = String(txt || '').match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return null;
  const ms = ((+m[2] || 0) * 7 * 86400 + (+m[3] || 0) * 86400 + (+m[4] || 0) * 3600 + (+m[5] || 0) * 60 + (+m[6] || 0)) * 1000;
  return m[1] === '-' ? -ms : ms;
}

// ───────── repetições (RRULE) ─────────

const DIAS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function lerRrule(txt) {
  const r = {};
  for (const par of String(txt).split(';')) {
    const [k, v] = par.split('=');
    if (k && v) r[k.toUpperCase()] = v.toUpperCase();
  }
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(r.FREQ)) return null;
  return {
    freq: r.FREQ,
    intervalo: Math.max(1, +r.INTERVAL || 1),
    contagem: r.COUNT ? +r.COUNT : null,
    ate: r.UNTIL ? lerData(r.UNTIL) : null,
    porDia: r.BYDAY ? r.BYDAY.split(',').map((x) => { const m = x.match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/); return m ? { n: m[1] ? +m[1] : null, dia: DIAS[m[2]] } : null; }).filter(Boolean) : null,
    porDiaMes: r.BYMONTHDAY ? r.BYMONTHDAY.split(',').map(Number).filter(Boolean) : null,
    porMes: r.BYMONTH ? r.BYMONTH.split(',').map(Number).filter((n) => n >= 1 && n <= 12) : null,
  };
}

/** Dias do mês que batem com BYDAY (ex.: 2MO = 2ª segunda; -1FR = última sexta; MO = todas as segundas). */
function diasDoMesPorDia(a, m, porDia) {
  const total = diasNoMes(a, m);
  const out = [];
  for (const { n, dia } of porDia) {
    const lista = [];
    for (let d = 1; d <= total; d++) if (new Date(Date.UTC(a, m - 1, d)).getUTCDay() === dia) lista.push(d);
    if (n == null) out.push(...lista);
    else {
      const d = n > 0 ? lista[n - 1] : lista[lista.length + n];
      if (d) out.push(d);
    }
  }
  return out;
}

function diasDoMes(a, m, regra, diaInicial) {
  if (regra.porDia) return diasDoMesPorDia(a, m, regra.porDia);
  const total = diasNoMes(a, m);
  if (regra.porDiaMes) return regra.porDiaMes.map((d) => (d < 0 ? total + d + 1 : d)).filter((d) => d >= 1 && d <= total);
  return diaInicial <= total ? [diaInicial] : [];
}

/**
 * Gera os inícios (componentes de relógio) das ocorrências, em ordem, a partir de DTSTART.
 * `parar(c)` devolve true quando a ocorrência já passou do fim da janela.
 */
function* ocorrencias(inicio, regra, parar) {
  let emitidas = 0;
  const hora = { h: inicio.h, min: inicio.min, s: inicio.s };
  const inicioMs = comoUtc(inicio).getTime();
  for (let periodo = 0; periodo < 5000; periodo++) {
    let candidatos = [];
    if (regra.freq === 'DAILY') {
      candidatos = [somarDias(inicio, periodo * regra.intervalo)];
    } else if (regra.freq === 'WEEKLY') {
      // semana começando na segunda-feira (WKST padrão)
      const dow = (comoUtc(inicio).getUTCDay() + 6) % 7;
      const segunda = somarDias(inicio, -dow + periodo * 7 * regra.intervalo);
      const dias = regra.porDia ? regra.porDia.map((x) => (x.dia + 6) % 7) : [dow];
      candidatos = [...new Set(dias)].sort((a, b) => a - b).map((k) => somarDias(segunda, k));
    } else if (regra.freq === 'MONTHLY') {
      const base = new Date(Date.UTC(inicio.a, inicio.m - 1 + periodo * regra.intervalo, 1));
      const a = base.getUTCFullYear();
      const m = base.getUTCMonth() + 1;
      candidatos = diasDoMes(a, m, regra, inicio.d).sort((x, y) => x - y).map((d) => ({ a, m, d, ...hora }));
    } else {
      const a = inicio.a + periodo * regra.intervalo;
      const meses = regra.porMes || [inicio.m];
      for (const m of meses.sort((x, y) => x - y)) {
        const r = regra.porDia || regra.porDiaMes ? regra : { ...regra, porDia: null, porDiaMes: null };
        candidatos.push(...diasDoMes(a, m, r, inicio.d).sort((x, y) => x - y).map((d) => ({ a, m, d, ...hora })));
      }
    }
    for (const c0 of candidatos) {
      const c = { ...c0, ...hora };
      if (comoUtc(c).getTime() < inicioMs) continue;
      if (regra.passouDoFim?.(c)) return;
      if (parar(c)) return;
      yield c;
      emitidas++;
      if (regra.contagem && emitidas >= regra.contagem) return;
    }
  }
}

// ───────── expansão na janela ─────────

/**
 * Transforma os VEVENT em ocorrências concretas dentro da janela.
 * Cada item: { uid, inicio, fim, dia_inteiro, titulo, local }.
 * Eventos de dia inteiro usam datas 'AAAA-MM-DD' (fim exclusivo); os demais, ISO em UTC.
 */
export function expandirEventos(vevents, { agora = new Date(), antesDias = JANELA_ANTES_DIAS, depoisDias = JANELA_DEPOIS_DIAS } = {}) {
  const deMs = agora.getTime() - antesDias * 86400000;
  const ateMs = agora.getTime() + depoisDias * 86400000;
  const deStr = new Date(deMs).toISOString().slice(0, 10);
  const ateStr = new Date(ateMs).toISOString().slice(0, 10);

  // Ocorrências alteradas individualmente (RECURRENCE-ID) substituem a original.
  const substituidas = new Set();
  for (const ev of vevents) {
    const rid = ev.props['RECURRENCE-ID'];
    const uid = ev.props.UID?.valor;
    if (!rid || !uid) continue;
    const d = lerData(rid.valor, rid.params);
    if (d) substituidas.add(`${uid}|${chaveOcorrencia(d)}`);
  }

  const saida = [];
  for (const ev of vevents) {
    const p = ev.props;
    if (!p.DTSTART) continue;
    if (String(p.STATUS?.valor || '').toUpperCase() === 'CANCELLED') continue;
    const uid = p.UID?.valor || `sem-uid-${saida.length}`;
    const ini = lerData(p.DTSTART.valor, p.DTSTART.params);
    if (!ini) continue;
    const titulo = desescapar(p.SUMMARY?.valor) || '(sem título)';
    const local = desescapar(p.LOCATION?.valor) || null;

    // duração
    let durMs;
    if (p.DTEND) {
      const fim = lerData(p.DTEND.valor, p.DTEND.params);
      if (fim) durMs = ini.diaInteiro ? comoUtc(fim.c) - comoUtc(ini.c) : relogioParaUtc(fim.c, fim.tz || ini.tz) - relogioParaUtc(ini.c, ini.tz);
    }
    if (durMs == null && p.DURATION) durMs = duracaoMs(p.DURATION.valor);
    if (durMs == null || durMs < 0) durMs = ini.diaInteiro ? 86400000 : 0;
    if (ini.diaInteiro) durMs = Math.max(86400000, Math.round(durMs / 86400000) * 86400000);

    const excluidas = new Set();
    for (const ex of ev.exdates) {
      for (const v of ex.valor.split(',')) {
        const d = lerData(v, { ...ex.params, TZID: ex.params.TZID || (ini.diaInteiro ? undefined : ini.tz) });
        if (d) excluidas.add(chaveOcorrencia(d.diaInteiro || !ini.diaInteiro ? d : { diaInteiro: true, c: d.c }));
      }
    }

    const emitir = (c) => {
      if (ini.diaInteiro) {
        const inicio = ymd(c);
        const fim = ymd(deUtc(new Date(comoUtc(c).getTime() + durMs)));
        if (fim <= deStr || inicio > ateStr) return;
        saida.push({ uid, inicio, fim, dia_inteiro: 1, titulo, local });
      } else {
        const ms = relogioParaUtc(c, ini.tz);
        if (ms + durMs < deMs || ms > ateMs) return;
        saida.push({ uid, inicio: new Date(ms).toISOString(), fim: new Date(ms + durMs).toISOString(), dia_inteiro: 0, titulo, local });
      }
    };

    const regra = p.RRULE && !p['RECURRENCE-ID'] ? lerRrule(p.RRULE.valor) : null;
    if (!regra) {
      emitir(ini.c);
      continue;
    }
    // UNTIL: só data → compara datas; com hora → compara instantes em UTC.
    if (regra.ate) {
      const ate = regra.ate;
      if (ate.diaInteiro || ini.diaInteiro) regra.passouDoFim = (c) => ymd(c) > ymd(ate.c);
      else {
        const ateUtc = relogioParaUtc(ate.c, ate.tz);
        regra.passouDoFim = (c) => relogioParaUtc(c, ini.tz) > ateUtc;
      }
    }
    const parar = (c) => (ini.diaInteiro ? ymd(c) > ateStr : relogioParaUtc(c, ini.tz) > ateMs);
    for (const c of ocorrencias(ini.c, regra, parar)) {
      const chave = chaveOcorrencia(ini.diaInteiro ? { diaInteiro: true, c } : { diaInteiro: false, c, tz: ini.tz });
      if (excluidas.has(chave) || substituidas.has(`${uid}|${chave}`)) continue;
      emitir(c);
    }
  }
  saida.sort((a, b) => (a.inicio < b.inicio ? -1 : a.inicio > b.inicio ? 1 : 0));
  return saida;
}

/** Identifica uma ocorrência: data para dia inteiro; instante UTC para os demais. */
function chaveOcorrencia(d) {
  return d.diaInteiro ? ymd(d.c) : String(relogioParaUtc(d.c, d.tz));
}

// ───────── sincronização ─────────

export async function baixarIcs(url, { fetchFn = fetch } = {}) {
  const res = await fetchFn(url, { headers: { Accept: 'text/calendar, */*' }, signal: AbortSignal.timeout(20000) });
  if (res.status === 404 || res.status === 403) throw new Error('O calendário não foi encontrado. Confira se o “Calendário Público” continua ativado no iPhone.');
  if (!res.ok) throw new Error(`O serviço de calendário respondeu ${res.status}.`);
  const texto = await res.text();
  if (texto.length > MAX_BYTES) throw new Error('Calendário grande demais.');
  if (!/BEGIN:VCALENDAR/i.test(texto)) throw new Error('O link não devolveu um calendário (.ics).');
  return texto;
}

/** Baixa um calendário e substitui os eventos guardados dele. */
export async function sincronizarCalendario(db, cal, { fetchFn = fetch, agora = new Date() } = {}) {
  try {
    const eventos = expandirEventos(lerEventosIcs(await baixarIcs(cal.url, { fetchFn })), { agora });
    await db.run('DELETE FROM eventos_externos WHERE calendario_id = ?', cal.id);
    for (let i = 0; i < eventos.length; i += 150) {
      const lote = eventos.slice(i, i + 150);
      const params = [];
      for (const e of lote) params.push(cal.id, e.uid.slice(0, 500), e.inicio, e.fim, e.dia_inteiro, e.titulo.slice(0, 500), e.local ? e.local.slice(0, 500) : null);
      await db.run(
        `INSERT INTO eventos_externos (calendario_id, uid, inicio, fim, dia_inteiro, titulo, local) VALUES ${lote.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        ...params,
      );
    }
    await db.run('UPDATE calendarios_externos SET ultima_sync = ?, erro = NULL, total_eventos = ? WHERE id = ?', agoraIso(), eventos.length, cal.id);
    return { ok: true, eventos: eventos.length };
  } catch (e) {
    const msg = e.name === 'TimeoutError' ? 'O serviço de calendário demorou demais para responder.' : e.message;
    await db.run('UPDATE calendarios_externos SET ultima_sync = ?, erro = ? WHERE id = ?', agoraIso(), String(msg).slice(0, 300), cal.id);
    return { ok: false, erro: msg };
  }
}

/** Sincroniza os calendários ativos que estão desatualizados (ou todos, com `forcar`). */
export async function sincronizarCalendarios(db, { fetchFn = fetch, forcar = false, minutos = SINCRONIZAR_A_CADA_MIN } = {}) {
  const limite = new Date(Date.now() - minutos * 60000).toISOString();
  const cals = await db.all(
    `SELECT * FROM calendarios_externos WHERE ativo = 1 ${forcar ? '' : 'AND (ultima_sync IS NULL OR ultima_sync < ?)'} ORDER BY id`,
    ...(forcar ? [] : [limite]),
  );
  let eventos = 0;
  for (const cal of cals) {
    const r = await sincronizarCalendario(db, cal, { fetchFn });
    eventos += r.eventos || 0;
  }
  return { calendarios: cals.length, eventos };
}
