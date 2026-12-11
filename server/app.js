import express from 'express';
import { processosDiarios } from './resumo.js';
import { UNIDADES_PRAZO, avisosIniciais, ehLembreteDePrazo, enriquecerPrazo, prazoDoLembrete, sincronizarLembretePrazo } from './prazos_processuais.js';
import { mascararLink, normalizarLinkCalendario, sincronizarCalendario, sincronizarCalendarios } from './calendario_ics.js';
import { TIPOS_DEMANDA, preencherTipoDemanda } from './tipos_demanda.js';
import { calcularProximaConsulta, ehLembreteDeConsulta, processoDoLembrete, registrarConsulta, sincronizarConsulta } from './consulta.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, setConfig, agoraIso } from './db.js';
import { cnjValido, siglaTribunal, somenteDigitos } from './cnj.js';
import { buscarProcessoDataJud, testarConexoes } from './fontes.js';
import { buscarProcessoPjeTjmg, ehTjmg } from './pje_tjmg.js';
import { buscarProcessoEproc, eprocDisponivel, testarEproc } from './eproc_mni.js';
import { textoClasse } from './classes_cnj.js';
import { SITUACOES_CUMPRIMENTO, calcularPrazo, sincronizarCumprimento } from './cumprimento.js';
import { dataBrasilia, isoBrasilia } from './prazos.js';
import { ANTECEDENCIAS_AUDIENCIA, removerLembreteAudiencia, sincronizarLembreteAudiencia } from './audiencia.js';
import { chavesVapid, configEmail, enviarEmail, enviarPush } from './notificador.js';
import { executarCiclo, verificarAvisosEproc, verificarProcesso, verificarComRecursos, TIPOS_RECURSO, verificarTudo } from './monitor.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const COOKIE = 'jurify_sessao';
const SESSAO_DIAS = 30;
const SERVERLESS = !!process.env.VERCEL;
// Na Vercel cada execução dura no máximo 60 s: o monitoramento para antes disso
// e continua na próxima chamada.
const PRAZO_MS = SERVERLESS ? 25_000 : Infinity; // o cron-job.org grátis espera no máximo 30 s

// ───────────── senha / sessão ─────────────
function hashSenha(senha, sal = crypto.randomBytes(16).toString('hex')) {
  const h = crypto.scryptSync(senha, sal, 64).toString('hex');
  return `${sal}:${h}`;
}
function conferirSenha(senha, armazenado) {
  if (!armazenado) return false;
  const [sal, h] = armazenado.split(':');
  const calc = crypto.scryptSync(senha, sal, 64);
  const ref = Buffer.from(h, 'hex');
  return ref.length === calc.length && crypto.timingSafeEqual(ref, calc);
}
function lerCookie(req, nome) {
  const c = req.headers.cookie || '';
  for (const parte of c.split(';')) {
    const [k, ...v] = parte.trim().split('=');
    if (k === nome) return decodeURIComponent(v.join('='));
  }
  return null;
}
function iguaisSeguro(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ───────────── validação ─────────────
const TIPOS_LEMBRETE = ['lembrete', 'prazo', 'audiencia', 'reuniao', 'outro'];
const STATUS_PROC = ['ativo', 'suspenso', 'encerrado'];
const LIMINAR = ['deferida', 'indeferida', 'nao_analisada', 'nao_requerida'];
const CATEGORIAS_PROVIDENCIA = ['envio', 'solicitacao', 'cumprimento', 'audiencia', 'reuniao', 'peticao', 'outro'];
const ROTULO_CATEGORIA = {
  envio: 'Envio a setor',
  solicitacao: 'Solicitação/ofício',
  cumprimento: 'Cumprimento de decisão',
  audiencia: 'Audiência',
  reuniao: 'Reunião',
  peticao: 'Petição/manifestação',
  outro: 'Providência',
};

function texto(v, max = 5000) {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
}
function erro(res, status, mensagem) {
  return res.status(status).json({ erro: mensagem });
}
function isoValido(v) {
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
/** Data AAAA-MM-DD que existe no calendário (recusa 2026-02-31, 2026-13-01...). */
function dataValida(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return false;
  const d = new Date(`${v}T12:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}
/** Hora HH:MM entre 00:00 e 23:59. */
function horaValida(v) {
  const m = String(v).match(/^(\d{2}):(\d{2})$/);
  return !!m && Number(m[1]) <= 23 && Number(m[2]) <= 59;
}
/** Traduz os erros mais comuns de SMTP para uma orientação em português. */
function explicarErroEmail(e) {
  const m = String(e?.message || e);
  if (/535|Username and Password not accepted|BadCredentials|Invalid login|authentication failed/i.test(m)) {
    return 'O servidor de e-mail recusou o usuário ou a senha. No Gmail: use o endereço completo no "Usuário" e a SENHA DE APP de 16 letras no "Senha" (não a senha normal); a verificação em duas etapas precisa estar ativa. Depois de digitar a senha, clique em Salvar e teste de novo.';
  }
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|getaddrinfo/i.test(m)) return 'Não foi possível conectar ao servidor de e-mail. Confira o "Servidor SMTP" e a "Porta" (Gmail: smtp.gmail.com, porta 587, SSL desmarcado).';
  if (/wrong version number|SSL routines|ssl3/i.test(m)) return 'Configuração de segurança incompatível: com a porta 587, deixe "Conexão SSL direta" desmarcada; com a porta 465, marque.';
  return `Falha no envio: ${m}`;
}

/** Converte o :id da URL em inteiro positivo (ou null). */
function idNum(v) {
  return /^\d{1,9}$/.test(String(v)) ? Number(v) : null;
}
/** Express 4 não captura erros de funções assíncronas: este invólucro repassa para o tratador de erros. */
const a = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Mantém uma tarefa rodando depois da resposta (na Vercel, usa waitUntil). */
async function emSegundoPlano(promessa) {
  const p = promessa.catch((e) => console.error('[segundo plano]', e));
  if (SERVERLESS) {
    try {
      const { waitUntil } = await import('@vercel/functions');
      waitUntil(p);
    } catch {
      /* fora da Vercel: a promessa segue normalmente */
    }
  }
}

/**
 * Cria o app Express.
 * @param {object|() => Promise<object>} banco o banco já aberto, ou uma função que o abre (Vercel: conexão sob demanda)
 */
export function criarApp(banco, { fetchFn = fetch } = {}) {
  const obterDb = typeof banco === 'function' ? banco : async () => banco;
  const obterDbManutencao = obterDb;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '200kb' }));
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/api/saude', (req, res) => res.json({ ok: true }));

  // Abre (ou reaproveita) a conexão com o banco para as rotas da API.
  app.use(
    '/api',
    a(async (req, res, next) => {
      req.db = await obterDb();
      next();
    }),
  );

  // ───────────── agendador (cron-job.org / Vercel Cron) ─────────────
  // Protegido pela variável CRON_SECRET: aceita "Authorization: Bearer <segredo>" ou "?chave=<segredo>".
  app.all(
    '/api/cron',
    a(async (req, res) => {
      const segredo = process.env.CRON_SECRET;
      if (!segredo) return erro(res, 503, 'Defina a variável CRON_SECRET para ativar o agendador.');
      const enviado = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || String(req.query.chave || '');
      if (!iguaisSeguro(enviado, segredo)) return erro(res, 401, 'Chave do agendador inválida.');
      const r = await executarCiclo(req.db, { fetchFn, prazoMs: PRAZO_MS });
      res.json(r);
    }),
  );

  // ───────────── manutenção do banco (protegida pelo CRON_SECRET) ─────────────
  // /api/manutencao?chave=...            → mostra sessões e travas no banco
  // /api/manutencao?chave=...&liberar=1  → encerra sessões presas e configura tempo-limite para o futuro
  app.get(
    '/api/manutencao',
    a(async (req, res) => {
      const segredo = process.env.CRON_SECRET;
      if (!segredo) return erro(res, 503, 'Defina a variável CRON_SECRET.');
      if (!iguaisSeguro(String(req.query.chave || ''), segredo)) return erro(res, 401, 'Chave inválida.');
      const db = await obterDbManutencao();
      const sessoes = await db.all(
        `SELECT pid, usename AS usuario, state AS estado, wait_event_type AS espera_tipo, wait_event AS espera,
                to_char(now() - xact_start, 'HH24:MI:SS') AS transacao_ha,
                to_char(now() - query_start, 'HH24:MI:SS') AS consulta_ha,
                pg_blocking_pids(pid) AS bloqueada_por,
                left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS consulta
         FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
         ORDER BY xact_start NULLS LAST`,
      );
      const resultado = { sessoes };
      if (req.query.liberar === '1') {
        const presas = await db.all(
          `SELECT pid, pg_terminate_backend(pid) AS encerrada
           FROM pg_stat_activity
           WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
             AND (state IN ('idle in transaction', 'idle in transaction (aborted)')
                  OR (state = 'active' AND now() - query_start > interval '30 seconds')
                  OR pid IN (SELECT unnest(pg_blocking_pids(pid)) FROM pg_stat_activity))`,
        );
        resultado.encerradas = presas;
        resultado.ajustes = [];
        for (const cmd of [
          "ALTER ROLE CURRENT_USER SET idle_in_transaction_session_timeout = '60s'",
          "ALTER ROLE CURRENT_USER SET statement_timeout = '45s'",
        ]) {
          try {
            await db.run(cmd);
            resultado.ajustes.push({ cmd, ok: true });
          } catch (e) {
            resultado.ajustes.push({ cmd, ok: false, erro: e.message });
          }
        }
      }
      res.json(resultado);
    }),
  );

  // ───────────── autenticação ─────────────
  const tentativas = new Map(); // ip -> { n, ate }
  async function sessaoValida(req) {
    const token = lerCookie(req, COOKIE);
    if (!token) return false;
    const s = await req.db.get('SELECT expira_em FROM sessoes WHERE token = ?', token);
    return !!s && s.expira_em > agoraIso();
  }
  async function criarSessao(req, res) {
    const token = crypto.randomBytes(32).toString('hex');
    const expira = new Date(Date.now() + SESSAO_DIAS * 86_400_000).toISOString();
    await req.db.run('DELETE FROM sessoes WHERE expira_em < ?', agoraIso());
    await req.db.run('INSERT INTO sessoes (token, expira_em) VALUES (?, ?)', token, expira);
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      maxAge: SESSAO_DIAS * 86_400_000,
      path: '/',
    });
  }

  app.get(
    '/api/auth/estado',
    a(async (req, res) => {
      res.json({ configurado: !!(await getConfig(req.db, 'senha_hash')), autenticado: await sessaoValida(req) });
    }),
  );

  app.post(
    '/api/auth/configurar',
    a(async (req, res) => {
      if (await getConfig(req.db, 'senha_hash')) return erro(res, 409, 'Senha já configurada.');
      const senha = String(req.body?.senha || '');
      if (senha.length < 8) return erro(res, 400, 'A senha precisa ter pelo menos 8 caracteres.');
      await setConfig(req.db, 'senha_hash', hashSenha(senha));
      await criarSessao(req, res);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/auth/entrar',
    a(async (req, res) => {
      const ip = req.ip;
      const t = tentativas.get(ip);
      if (t && t.n >= 5 && t.ate > Date.now()) return erro(res, 429, 'Muitas tentativas. Aguarde alguns minutos.');
      if (!conferirSenha(String(req.body?.senha || ''), await getConfig(req.db, 'senha_hash'))) {
        const n = t && t.ate > Date.now() ? t.n + 1 : 1;
        tentativas.set(ip, { n, ate: Date.now() + 10 * 60_000 });
        return erro(res, 401, 'Senha incorreta.');
      }
      tentativas.delete(ip);
      await criarSessao(req, res);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/auth/sair',
    a(async (req, res) => {
      const token = lerCookie(req, COOKIE);
      if (token) await req.db.run('DELETE FROM sessoes WHERE token = ?', token);
      res.clearCookie(COOKIE, { path: '/' });
      res.json({ ok: true });
    }),
  );

  app.use(
    '/api',
    a(async (req, res, next) => ((await sessaoValida(req)) ? next() : erro(res, 401, 'Não autenticado.'))),
  );

  app.post(
    '/api/auth/trocar-senha',
    a(async (req, res) => {
      const { atual, nova } = req.body || {};
      if (!conferirSenha(String(atual || ''), await getConfig(req.db, 'senha_hash'))) return erro(res, 400, 'Senha atual incorreta.');
      if (String(nova || '').length < 8) return erro(res, 400, 'A nova senha precisa ter pelo menos 8 caracteres.');
      await setConfig(req.db, 'senha_hash', hashSenha(String(nova)));
      await req.db.run('DELETE FROM sessoes');
      await criarSessao(req, res);
      res.json({ ok: true });
    }),
  );

  // ───────────── painel ─────────────
  app.get(
    '/api/painel',
    a(async (req, res) => {
      const db = req.db;
      const agora = agoraIso();
      const em7 = new Date(Date.now() + 7 * 86_400_000).toISOString();
      const [ativos, monitorados, pubNaoLidas, andNaoLidos, atrasados, proximos, publicacoes, ultima, avisosEproc, liminares, audiencias, andamentosNovos, diario] = await Promise.all([
        db.valor("SELECT COUNT(*)::int FROM processos WHERE status = 'ativo'"),
        db.valor("SELECT COUNT(*)::int FROM processos WHERE monitorar = 1 AND status <> 'encerrado'"),
        db.valor('SELECT COUNT(*)::int FROM publicacoes WHERE lida = 0'),
        db.valor('SELECT COUNT(*)::int FROM andamentos WHERE lida = 0'),
        db.valor('SELECT COUNT(*)::int FROM lembretes WHERE concluido = 0 AND data_hora < ?', agora),
        db.all(
          `SELECT l.*, p.numero AS processo_numero FROM lembretes l LEFT JOIN processos p ON p.id = l.processo_id
           WHERE l.concluido = 0 AND l.data_hora <= ? ORDER BY l.data_hora LIMIT 15`,
          em7,
        ),
        db.all(
          `SELECT pu.id, pu.processo_id, pu.numero_processo, pu.data_disponibilizacao, pu.tribunal, pu.tipo,
                  substr(pu.texto, 1, 300) AS texto, p.titulo AS processo_titulo
           FROM publicacoes pu LEFT JOIN processos p ON p.id = pu.processo_id
           WHERE pu.lida = 0 ORDER BY pu.data_disponibilizacao DESC, pu.id DESC LIMIT 10`,
        ),
        getConfig(db, 'ultima_verificacao_geral'),
        db.all(
          `SELECT a.*, p.id AS processo_id, p.titulo AS processo_titulo
           FROM avisos_eproc a LEFT JOIN processos p ON p.numero = a.numero_processo
           ORDER BY a.disponibilizado_em DESC NULLS LAST LIMIT 30`,
        ),
        db.all(
          `SELECT id, numero, titulo, cliente, cumprimento_situacao, cumprimento_prazo, cumprimento_responsavel, cumprimento_multa,
                  (SELECT MAX(pr.data) FROM providencias pr WHERE pr.processo_id = processos.id) AS ultima_providencia
           FROM processos
           WHERE liminar = 'deferida' AND cumprimento_situacao IN ('pendente', 'andamento', 'parcial')
           ORDER BY cumprimento_prazo NULLS LAST, id`,
        ),
        db.all(
          `SELECT a.*, p.id AS processo_id, p.titulo AS processo_titulo
           FROM audiencias a LEFT JOIN processos p ON p.numero = a.numero_processo
           WHERE a.data >= ? AND a.data <= ?
           ORDER BY a.data, a.hora NULLS LAST`,
          dataBrasilia(agora),
          dataBrasilia(new Date(Date.now() + 30 * 86_400_000).toISOString()),
        ),
        db.all(
          // Agrupado por processo: quantidade de andamentos novos + o mais recente.
          `SELECT * FROM (
             SELECT p.id AS processo_id, p.titulo AS processo_titulo, p.numero AS processo_numero, COUNT(*)::int AS total,
               (SELECT u.nome FROM andamentos u WHERE u.processo_id = p.id AND u.lida = 0 ORDER BY u.data DESC NULLS LAST, u.id DESC LIMIT 1) AS ultimo_nome,
               (SELECT u.data FROM andamentos u WHERE u.processo_id = p.id AND u.lida = 0 ORDER BY u.data DESC NULLS LAST, u.id DESC LIMIT 1) AS ultima_data,
               (SELECT u.fonte FROM andamentos u WHERE u.processo_id = p.id AND u.lida = 0 ORDER BY u.data DESC NULLS LAST, u.id DESC LIMIT 1) AS fonte
             FROM andamentos an JOIN processos p ON p.id = an.processo_id
             WHERE an.lida = 0
             GROUP BY p.id, p.titulo, p.numero
           ) t ORDER BY ultima_data DESC NULLS LAST, processo_id DESC LIMIT 10`,
        ),
        processosDiarios(db),
      ]);
      res.json({
        processosAtivos: ativos,
        processosMonitorados: monitorados,
        publicacoesNaoLidas: pubNaoLidas,
        andamentosNaoLidos: andNaoLidos,
        andamentosNovos,
        lembretesAtrasados: atrasados,
        proximos,
        publicacoes,
        ultimaVerificacao: ultima,
        avisosEproc,
        liminares,
        audiencias,
        diario,
        prazos: (
          await db.all(
            `SELECT pz.*, pr.titulo AS processo_titulo, pr.numero AS processo_numero
               FROM prazos pz JOIN processos pr ON pr.id = pz.processo_id
              WHERE pz.situacao = 'aberto' ORDER BY pz.vencimento, pz.id LIMIT 12`,
          )
        ).map((x) => enriquecerPrazo(x)),
        prazosAbertos: await db.valor("SELECT COUNT(*)::int FROM prazos WHERE situacao = 'aberto'"),
      });
    }),
  );

  // ───────────── processos ─────────────
  function dadosProcesso(body, parcial = false) {
    const out = {};
    if (!parcial || body.numero !== undefined) {
      const numero = somenteDigitos(body.numero);
      if (numero.length !== 20) throw new Error('Número do processo deve ter 20 dígitos (padrão CNJ).');
      if (!cnjValido(numero)) throw new Error('Número do processo inválido (dígito verificador não confere).');
      out.numero = numero;
    }
    for (const k of ['titulo', 'cliente', 'parte_contraria', 'tribunal', 'orgao', 'classe', 'assunto', 'observacoes']) {
      if (!parcial || body[k] !== undefined) out[k] = texto(body[k]);
    }
    if (!parcial || body.status !== undefined) {
      out.status = STATUS_PROC.includes(body.status) ? body.status : 'ativo';
    }
    if (!parcial || body.monitorar !== undefined) out.monitorar = body.monitorar === false || body.monitorar === 0 ? 0 : 1;
    // Acompanhamento diário implica monitoramento; deixar de monitorar tira do acompanhamento diário.
    if (!parcial || body.acompanhamento_diario !== undefined) {
      out.acompanhamento_diario = body.acompanhamento_diario === true || body.acompanhamento_diario === 1 ? 1 : 0;
    }
    if (out.acompanhamento_diario === 1) out.monitorar = 1;
    else if (out.monitorar === 0) out.acompanhamento_diario = 0;
    if (!parcial || body.proximo_passo !== undefined) out.proximo_passo = texto(body.proximo_passo, 500);
    if (!parcial || body.tipo_demanda !== undefined) {
      if (body.tipo_demanda && !TIPOS_DEMANDA[body.tipo_demanda]) throw new Error('Tipo de demanda inválido.');
      out.tipo_demanda = body.tipo_demanda || null;
    }
    if (!parcial || body.proxima_consulta !== undefined) {
      const v = body.proxima_consulta ? String(body.proxima_consulta).slice(0, 10) : null;
      if (v && !dataValida(v)) throw new Error('Data da próxima consulta inválida.');
      out.proxima_consulta = v;
    }
    if (body.consulta_intervalo !== undefined && body.consulta_intervalo !== null && body.consulta_intervalo !== '') {
      out.consulta_intervalo = Math.max(1, Math.min(Math.round(Number(body.consulta_intervalo)) || 7, 90));
    }
    if (!parcial || body.sei !== undefined) {
      const sei = texto(body.sei, 60);
      if (sei && !/^[0-9][0-9.\-\/ ]*[0-9]$/.test(sei)) throw new Error('Número SEI inválido (use só números, pontos, barra e hífen).');
      out.sei = sei;
    }
    if (!parcial || body.liminar !== undefined) {
      if (body.liminar && !LIMINAR.includes(body.liminar)) throw new Error('Situação da liminar inválida.');
      out.liminar = body.liminar || null;
    }
    if (!parcial || body.cumprimento_situacao !== undefined) {
      if (body.cumprimento_situacao && !SITUACOES_CUMPRIMENTO.includes(body.cumprimento_situacao)) {
        throw new Error('Situação do cumprimento inválida.');
      }
      out.cumprimento_situacao = body.cumprimento_situacao || null;
    }
    for (const k of ['cumprimento_prazo', 'cumprimento_data']) {
      if (!parcial || body[k] !== undefined) {
        const v = body[k] ? String(body[k]).slice(0, 10) : null;
        if (v && !dataValida(v)) throw new Error('Data inválida no cumprimento da liminar.');
        out[k] = v;
      }
    }
    for (const k of ['cumprimento_responsavel', 'cumprimento_multa']) {
      if (!parcial || body[k] !== undefined) out[k] = texto(body[k], 300);
    }
    if (body.cumprimento_cobranca_dias !== undefined && body.cumprimento_cobranca_dias !== null && body.cumprimento_cobranca_dias !== '') {
      out.cumprimento_cobranca_dias = Math.max(1, Math.min(Number(body.cumprimento_cobranca_dias) || 3, 30));
    }
    if (out.numero && !out.tribunal && !parcial) out.tribunal = siglaTribunal(out.numero);
    return out;
  }

  /** Regras do cumprimento: liminar deferida começa "pendente"; ao marcar "cumprida", registra a data. */
  function ajustarCumprimento(d, atual = {}) {
    const final = { ...atual, ...d };
    if (final.liminar === 'deferida' && !final.cumprimento_situacao) d.cumprimento_situacao = 'pendente';
    if (final.cumprimento_situacao === 'cumprida' && !final.cumprimento_data) d.cumprimento_data = dataBrasilia(agoraIso());
    return d;
  }

  /** Em acompanhamento diário sem data marcada → agenda a 1ª consulta pelo intervalo; depois sincroniza o lembrete. */
  async function prepararConsulta(db, id) {
    const p = await db.get('SELECT id, acompanhamento_diario, proxima_consulta, consulta_intervalo FROM processos WHERE id = ?', id);
    if (p?.acompanhamento_diario && !p.proxima_consulta) {
      await db.run('UPDATE processos SET proxima_consulta = ? WHERE id = ?', calcularProximaConsulta(dataBrasilia(agoraIso()), p.consulta_intervalo), id);
    }
    await sincronizarConsulta(db, id);
  }

  app.post(
    '/api/processos/:id/consultei',
    a(async (req, res) => {
      const atual = await processoPorId(req.db, req.params.id);
      if (!atual) return erro(res, 404, 'Processo não encontrado.');
      res.json(await registrarConsulta(req.db, atual.id));
    }),
  );

  async function processoPorId(db, id) {
    const n = idNum(id);
    return n ? db.get('SELECT * FROM processos WHERE id = ?', n) : undefined;
  }

  app.get(
    '/api/processos',
    a(async (req, res) => {
      const where = [];
      const params = [];
      if (STATUS_PROC.includes(req.query.status)) {
        where.push('p.status = ?');
        params.push(req.query.status);
      }
      if (LIMINAR.includes(req.query.liminar)) {
        where.push('p.liminar = ?');
        params.push(req.query.liminar);
      } else if (req.query.liminar === 'sem_info') {
        where.push('p.liminar IS NULL');
      }
      if (TIPOS_DEMANDA[req.query.tipo]) {
        where.push('p.tipo_demanda = ?');
        params.push(req.query.tipo);
      } else if (req.query.tipo === 'sem') {
        where.push('p.tipo_demanda IS NULL');
      }
      if (req.query.grupo === 'diario') where.push('p.acompanhamento_diario = 1');
      else if (req.query.grupo === 'monitorados') where.push('p.monitorar = 1 AND p.acompanhamento_diario = 0');
      else if (req.query.grupo === 'arquivados') where.push('p.monitorar = 0 AND p.acompanhamento_diario = 0');
      if (req.query.cumprimento === 'pendente') {
        where.push("p.liminar = 'deferida' AND p.cumprimento_situacao IN ('pendente', 'andamento', 'parcial')");
      } else if (req.query.cumprimento === 'cumprida') {
        where.push("p.liminar = 'deferida' AND p.cumprimento_situacao = 'cumprida'");
      }
      if (req.query.q) {
        const q = `%${String(req.query.q).trim()}%`;
        const qd = somenteDigitos(req.query.q);
        where.push(
          "(p.titulo ILIKE ? OR p.cliente ILIKE ? OR p.parte_contraria ILIKE ? OR p.numero LIKE ? OR regexp_replace(COALESCE(p.sei, ''), '[^0-9]', '', 'g') LIKE ? OR EXISTS (SELECT 1 FROM recursos rc WHERE rc.processo_id = p.id AND rc.numero LIKE ?))",
        );
        params.push(q, q, q, qd ? `%${qd}%` : q, qd ? `%${qd}%` : '#', qd ? `%${qd}%` : '#');
      }
      const rows = await req.db.all(
        `SELECT * FROM (
           SELECT p.*,
             (SELECT COUNT(*)::int FROM publicacoes pu WHERE pu.processo_id = p.id AND pu.lida = 0) AS pub_nao_lidas,
             (SELECT COUNT(*)::int FROM andamentos an WHERE an.processo_id = p.id AND an.lida = 0) AS and_nao_lidos,
             (SELECT COUNT(*)::int FROM recursos rc WHERE rc.processo_id = p.id) AS total_recursos,
             (SELECT pz.descricao FROM prazos pz WHERE pz.processo_id = p.id AND pz.situacao = 'aberto' ORDER BY pz.vencimento, pz.id LIMIT 1) AS proximo_prazo_desc,
             (SELECT pz.vencimento FROM prazos pz WHERE pz.processo_id = p.id AND pz.situacao = 'aberto' ORDER BY pz.vencimento, pz.id LIMIT 1) AS proximo_prazo_venc,
             (SELECT COUNT(*)::int FROM prazos pz WHERE pz.processo_id = p.id AND pz.situacao = 'aberto') AS prazos_abertos,
             (SELECT MIN(l.data_hora) FROM lembretes l WHERE l.processo_id = p.id AND l.concluido = 0) AS proximo_lembrete,
             (SELECT a.data || COALESCE(' ' || a.hora, '') FROM audiencias a WHERE a.numero_processo = p.numero AND a.data >= ? ORDER BY a.data, a.hora NULLS LAST LIMIT 1) AS proxima_audiencia
           FROM processos p ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ) t
         ORDER BY (pub_nao_lidas + and_nao_lidos) > 0 DESC, atualizado_em DESC`,
        dataBrasilia(agoraIso()),
        ...params,
      );
      const hojeLista = dataBrasilia(agoraIso());
      res.json(
        rows.map((r) => {
          if (!r.proximo_prazo_venc) return r;
          const f = enriquecerPrazo({ vencimento: r.proximo_prazo_venc }, hojeLista);
          return { ...r, proximo_prazo_dias_corridos: f.dias_corridos, proximo_prazo_dias_uteis: f.dias_uteis };
        }),
      );
    }),
  );

  // Quantos processos há em cada tipo de demanda (menu lateral).
  app.get(
    '/api/processos-tipos',
    a(async (req, res) => {
      const linhas = await req.db.all('SELECT tipo_demanda, COUNT(*)::int AS total FROM processos GROUP BY tipo_demanda');
      const por = Object.fromEntries(Object.keys(TIPOS_DEMANDA).map((k) => [k, 0]));
      let sem = 0;
      for (const l of linhas) {
        if (l.tipo_demanda && por[l.tipo_demanda] !== undefined) por[l.tipo_demanda] = l.total;
        else sem += l.total;
      }
      res.json({ tipos: TIPOS_DEMANDA, por, sem, todos: linhas.reduce((s, l) => s + l.total, 0) });
    }),
  );

  app.get(
    '/api/processos-grupos',
    a(async (req, res) => {
      const filtroTipo = TIPOS_DEMANDA[req.query.tipo] ? 'WHERE tipo_demanda = ?' : req.query.tipo === 'sem' ? 'WHERE tipo_demanda IS NULL' : '';
      const r = await req.db.get(
        `SELECT COUNT(*) FILTER (WHERE acompanhamento_diario = 1)::int AS diario,
                COUNT(*) FILTER (WHERE monitorar = 1 AND acompanhamento_diario = 0)::int AS monitorados,
                COUNT(*) FILTER (WHERE monitorar = 0 AND acompanhamento_diario = 0)::int AS arquivados,
                COUNT(*)::int AS todos
         FROM processos ${filtroTipo}`,
        ...(TIPOS_DEMANDA[req.query.tipo] ? [req.query.tipo] : []),
      );
      res.json(r);
    }),
  );

  app.post(
    '/api/processos/consultar',
    a(async (req, res) => {
      const numero = somenteDigitos(req.body?.numero);
      if (numero.length !== 20 || !cnjValido(numero)) return erro(res, 400, 'Número do processo inválido.');
      // TJMG: tenta primeiro a Consulta Pública do PJe (rápida e direto do tribunal).
      if (ehTjmg(numero) && process.env.PJE_TJMG !== '0') {
        try {
          const pje = await buscarProcessoPjeTjmg(numero, { fetchFn });
          if (pje) return res.json({ ...pje, fonte: 'PJe TJMG', movimentos: pje.movimentos.slice(0, 5) });
        } catch (err) {
          console.warn('[pje-tjmg]', err.message);
        }
      }
      if (eprocDisponivel(numero)) {
        try {
          const ep = await buscarProcessoEproc(numero, { fetchFn });
          if (ep) {
            const classe = await textoClasse(req.db, ep.classeCodigo, { fetchFn });
            return res.json({ ...ep, classe, fonte: 'eproc TJMG', movimentos: ep.movimentos.slice(0, 5) });
          }
        } catch (err) {
          console.warn('[eproc]', err.message);
        }
      }
      try {
        const dj = await buscarProcessoDataJud(numero, { fetchFn });
        if (!dj) return erro(res, 404, 'Processo não encontrado no DataJud (pode estar em segredo de justiça ou ainda não indexado).');
        res.json({ ...dj, fonte: 'DataJud', movimentos: dj.movimentos.slice(0, 5) });
      } catch (err) {
        erro(
          res,
          502,
          err.temporario
            ? 'O DataJud (CNJ) está instável no momento. Pode salvar o processo assim mesmo: tribunal, vara, classe e andamentos serão preenchidos automaticamente quando ele voltar.'
            : err.message,
        );
      }
    }),
  );

  app.get(
    '/api/processos/:id',
    a(async (req, res) => {
      const p = await processoPorId(req.db, req.params.id);
      if (!p) return erro(res, 404, 'Processo não encontrado.');
      p.audiencias = await req.db.all('SELECT * FROM audiencias WHERE numero_processo = ? ORDER BY data DESC, hora DESC NULLS LAST', p.numero);
      p.recursos = await req.db.all('SELECT * FROM recursos WHERE processo_id = ? ORDER BY id', p.id);
      const hojePz = dataBrasilia(agoraIso());
      p.prazos = (await req.db.all("SELECT * FROM prazos WHERE processo_id = ? ORDER BY CASE WHEN situacao = 'aberto' THEN 0 ELSE 1 END, vencimento", p.id)).map((x) => enriquecerPrazo(x, hojePz));
      [p.publicacoes, p.andamentos, p.lembretes, p.providencias] = await Promise.all([
        req.db.all('SELECT * FROM publicacoes WHERE processo_id = ? ORDER BY data_disponibilizacao DESC, id DESC LIMIT 200', p.id),
        req.db.all('SELECT * FROM andamentos WHERE processo_id = ? ORDER BY data DESC LIMIT 300', p.id),
        req.db.all('SELECT * FROM lembretes WHERE processo_id = ? ORDER BY concluido, data_hora', p.id),
        req.db.all(
          `SELECT pr.*, l.id AS lembrete_id, l.data_hora AS lembrete_data_hora
           FROM providencias pr LEFT JOIN lembretes l ON l.origem = 'providencia|' || pr.id
           WHERE pr.processo_id = ? ORDER BY pr.data DESC, pr.hora DESC NULLS LAST, pr.id DESC`,
          p.id,
        ),
      ]);
      res.json(p);
    }),
  );

  app.post(
    '/api/processos',
    a(async (req, res) => {
      let d;
      try {
        d = ajustarCumprimento(dadosProcesso(req.body || {}));
      } catch (e) {
        return erro(res, 400, e.message);
      }
      if (await req.db.get('SELECT 1 FROM processos WHERE numero = ?', d.numero)) {
        return erro(res, 409, 'Este processo já está cadastrado.');
      }
      const cols = Object.keys(d);
      const novo = await req.db.get(
        `INSERT INTO processos (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) RETURNING *`,
        ...cols.map((c) => d[c]),
      );
      await sincronizarCumprimento(req.db, novo.id);
      await prepararConsulta(req.db, novo.id);
      if (req.body?.tipo_demanda === undefined) await preencherTipoDemanda(req.db, novo.id);
      res.status(201).json(await req.db.get('SELECT * FROM processos WHERE id = ?', novo.id));
      // Primeira verificação em segundo plano (cria a linha de base, sem avisos).
      if (novo.monitorar) emSegundoPlano(verificarProcesso(req.db, novo, { fetchFn }));
    }),
  );

  app.put(
    '/api/processos/:id',
    a(async (req, res) => {
      const atual = await processoPorId(req.db, req.params.id);
      if (!atual) return erro(res, 404, 'Processo não encontrado.');
      let d;
      try {
        d = ajustarCumprimento(dadosProcesso(req.body || {}, true), atual);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      if (d.numero && d.numero !== atual.numero) {
        if (await req.db.get('SELECT 1 FROM processos WHERE numero = ? AND id <> ?', d.numero, atual.id)) {
          return erro(res, 409, 'Outro processo já usa este número.');
        }
        d.ultima_verificacao = null; // novo número → nova linha de base
      }
      const cols = Object.keys(d);
      if (cols.length) {
        await req.db.run(
          `UPDATE processos SET ${cols.map((c) => `${c} = ?`).join(', ')}, atualizado_em = ? WHERE id = ?`,
          ...cols.map((c) => d[c]),
          agoraIso(),
          atual.id,
        );
      }
      await sincronizarCumprimento(req.db, atual.id);
      await prepararConsulta(req.db, atual.id);
      res.json(await req.db.get('SELECT * FROM processos WHERE id = ?', atual.id));
    }),
  );

  // ───────────── providências (tudo o que foi feito no processo) ─────────────
  function dadosProvidencia(body, atual = {}) {
    const b = { ...atual, ...body };
    const data = String(b.data || dataBrasilia(agoraIso())).slice(0, 10);
    if (!dataValida(data)) throw new Error('Data inválida.');
    const hora = b.hora ? String(b.hora).slice(0, 5) : null;
    if (hora && !horaValida(hora)) throw new Error('Hora inválida.');
    const categoria = CATEGORIAS_PROVIDENCIA.includes(b.categoria) ? b.categoria : 'outro';
    const descricao = texto(b.descricao, 2000);
    if (!descricao) throw new Error('Descreva a providência.');
    return { data, hora, categoria, descricao };
  }

  /** Cria, atualiza ou remove o lembrete ligado a uma providência ("lembrar nesta data"). */
  async function sincronizarLembreteProvidencia(db, pr, lembrar) {
    const origem = `providencia|${pr.id}`;
    const existente = await db.get('SELECT * FROM lembretes WHERE origem = ?', origem);
    if (!lembrar) {
      if (existente) await db.run('DELETE FROM lembretes WHERE id = ?', existente.id);
      return;
    }
    const tipo = { audiencia: 'audiencia', reuniao: 'reuniao' }[pr.categoria] || 'lembrete';
    const dataHora = isoBrasilia(pr.data, pr.hora || '09:00');
    const titulo = `${ROTULO_CATEGORIA[pr.categoria] || 'Providência'}: ${pr.descricao.slice(0, 120)}`;
    if (existente) {
      await db.run(
        `UPDATE lembretes SET titulo = ?, descricao = ?, tipo = ?, data_hora = ?${existente.data_hora !== dataHora ? ', notificado_em = NULL' : ''} WHERE id = ?`,
        titulo,
        pr.descricao,
        tipo,
        dataHora,
        existente.id,
      );
    } else {
      await db.run(
        `INSERT INTO lembretes (titulo, descricao, tipo, data_hora, antecedencia_min, processo_id, origem)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        titulo,
        pr.descricao,
        tipo,
        dataHora,
        tipo === 'audiencia' ? 1440 : 60,
        pr.processo_id,
        origem,
      );
    }
  }

  async function comLembrete(db, pr) {
    const l = await db.get('SELECT id, data_hora, concluido FROM lembretes WHERE origem = ?', `providencia|${pr.id}`);
    return { ...pr, lembrete: l || null };
  }

  app.post(
    '/api/processos/:id/providencias',
    a(async (req, res) => {
      const p = await processoPorId(req.db, req.params.id);
      if (!p) return erro(res, 404, 'Processo não encontrado.');
      let d;
      try {
        d = dadosProvidencia(req.body || {});
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const nova = await req.db.get(
        'INSERT INTO providencias (processo_id, data, hora, categoria, descricao) VALUES (?, ?, ?, ?, ?) RETURNING *',
        p.id,
        d.data,
        d.hora,
        d.categoria,
        d.descricao,
      );
      await sincronizarLembreteProvidencia(req.db, nova, !!req.body?.lembrar);
      res.status(201).json(await comLembrete(req.db, nova));
    }),
  );

  app.put(
    '/api/providencias/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const atual = id ? await req.db.get('SELECT * FROM providencias WHERE id = ?', id) : undefined;
      if (!atual) return erro(res, 404, 'Providência não encontrada.');
      let d;
      try {
        d = dadosProvidencia(req.body || {}, atual);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const pr = await req.db.get(
        'UPDATE providencias SET data = ?, hora = ?, categoria = ?, descricao = ? WHERE id = ? RETURNING *',
        d.data,
        d.hora,
        d.categoria,
        d.descricao,
        id,
      );
      if (req.body?.lembrar !== undefined) await sincronizarLembreteProvidencia(req.db, pr, !!req.body.lembrar);
      else if (await req.db.get('SELECT 1 FROM lembretes WHERE origem = ?', `providencia|${id}`)) {
        await sincronizarLembreteProvidencia(req.db, pr, true); // mantém o lembrete em dia com a nova data
      }
      res.json(await comLembrete(req.db, pr));
    }),
  );

  app.delete(
    '/api/providencias/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const r = id ? await req.db.run('DELETE FROM providencias WHERE id = ?', id) : { rowCount: 0 };
      if (!r.rowCount) return erro(res, 404, 'Providência não encontrada.');
      await req.db.run('DELETE FROM lembretes WHERE origem = ?', `providencia|${id}`);
      res.json({ ok: true });
    }),
  );

  // Calculadora de prazo (sugestão para preencher a data-limite).
  app.post(
    '/api/prazos/calcular',
    a(async (req, res) => {
      try {
        res.json(calcularPrazo(req.body || {}));
      } catch (e) {
        erro(res, 400, e.message);
      }
    }),
  );

  app.delete(
    '/api/processos/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const r = id ? await req.db.run('DELETE FROM processos WHERE id = ?', id) : { rowCount: 0 };
      if (!r.rowCount) return erro(res, 404, 'Processo não encontrado.');
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/processos/:id/verificar',
    a(async (req, res) => {
      const p = await processoPorId(req.db, req.params.id);
      if (!p) return erro(res, 404, 'Processo não encontrado.');
      res.json(await verificarComRecursos(req.db, p, { fetchFn }));
    }),
  );

  app.post(
    '/api/processos/:id/marcar-lido',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      if (id) {
        await req.db.run('UPDATE publicacoes SET lida = 1 WHERE processo_id = ?', id);
        await req.db.run('UPDATE andamentos SET lida = 1 WHERE processo_id = ?', id);
      }
      res.json({ ok: true });
    }),
  );

  // ───────────── recursos vinculados ao processo ─────────────
  function dadosRecurso(body, atual = {}) {
    const out = {};
    if (body.tipo !== undefined || !atual.id) {
      if (body.tipo && !TIPOS_RECURSO[body.tipo]) throw new Error('Tipo de recurso inválido.');
      out.tipo = body.tipo || 'outro';
    }
    if (body.observacao !== undefined) out.observacao = texto(body.observacao, 500);
    return out;
  }

  app.post(
    '/api/processos/:id/recursos',
    a(async (req, res) => {
      const proc = await processoPorId(req.db, req.params.id);
      if (!proc) return erro(res, 404, 'Processo não encontrado.');
      const numero = somenteDigitos(req.body?.numero);
      if (numero.length !== 20 || !cnjValido(numero)) return erro(res, 400, 'Número do recurso inválido (padrão CNJ, 20 dígitos).');
      if (numero === proc.numero) {
        return erro(res, 400, 'Este é o número do próprio processo. Recursos que tramitam com o mesmo número (ex.: apelação no eproc) já são acompanhados pelo processo.');
      }
      if (await req.db.get('SELECT 1 FROM recursos WHERE processo_id = ? AND numero = ?', proc.id, numero)) {
        return erro(res, 409, 'Este recurso já está vinculado ao processo.');
      }
      let d;
      try {
        d = dadosRecurso(req.body || {});
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const novo = await req.db.get(
        'INSERT INTO recursos (processo_id, numero, tipo, observacao, tribunal) VALUES (?, ?, ?, ?, ?) RETURNING *',
        proc.id,
        numero,
        d.tipo,
        d.observacao ?? null,
        siglaTribunal(numero),
      );
      res.status(201).json(novo);
      // 1ª consulta em segundo plano: guarda o histórico como linha de base (sem avisos).
      if (proc.monitorar) emSegundoPlano(verificarProcesso(req.db, proc, { fetchFn, recurso: novo }));
    }),
  );

  app.put(
    '/api/recursos/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const atual = id ? await req.db.get('SELECT * FROM recursos WHERE id = ?', id) : undefined;
      if (!atual) return erro(res, 404, 'Recurso não encontrado.');
      let d;
      try {
        d = dadosRecurso(req.body || {}, atual);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const cols = Object.keys(d);
      if (cols.length) {
        await req.db.run(`UPDATE recursos SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...cols.map((c) => d[c]), id);
      }
      res.json(await req.db.get('SELECT * FROM recursos WHERE id = ?', id));
    }),
  );

  app.delete(
    '/api/recursos/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      if (!id || !(await req.db.get('SELECT 1 FROM recursos WHERE id = ?', id))) return erro(res, 404, 'Recurso não encontrado.');
      await req.db.run('DELETE FROM andamentos WHERE recurso_id = ?', id);
      await req.db.run('DELETE FROM publicacoes WHERE recurso_id = ?', id);
      await req.db.run('DELETE FROM recursos WHERE id = ?', id);
      res.json({ ok: true });
    }),
  );

  // ───────────── publicações ─────────────
  app.get(
    '/api/publicacoes',
    a(async (req, res) => {
      const where = [];
      const params = [];
      if (req.query.lida === '0' || req.query.lida === '1') {
        where.push('pu.lida = ?');
        params.push(Number(req.query.lida));
      }
      if (idNum(req.query.processo_id)) {
        where.push('pu.processo_id = ?');
        params.push(idNum(req.query.processo_id));
      }
      if (req.query.q) {
        const q = `%${String(req.query.q).trim()}%`;
        where.push('(pu.texto ILIKE ? OR pu.numero_processo LIKE ? OR pu.orgao ILIKE ?)');
        params.push(q, `%${somenteDigitos(req.query.q) || '#'}%`, q);
      }
      const limite = Math.min(Number(req.query.limite) || 50, 200);
      const offset = Math.max(Number(req.query.offset) || 0, 0);
      const rows = await req.db.all(
        `SELECT pu.*, p.titulo AS processo_titulo, p.cliente AS processo_cliente
         FROM publicacoes pu LEFT JOIN processos p ON p.id = pu.processo_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY pu.data_disponibilizacao DESC, pu.id DESC LIMIT ? OFFSET ?`,
        ...params,
        limite + 1,
        offset,
      );
      res.json({ itens: rows.slice(0, limite), temMais: rows.length > limite });
    }),
  );

  app.put(
    '/api/publicacoes/:id/lida',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      if (id) await req.db.run('UPDATE publicacoes SET lida = ? WHERE id = ?', req.body?.lida === false ? 0 : 1, id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/andamentos/marcar-todos',
    a(async (req, res) => {
      await req.db.run('UPDATE andamentos SET lida = 1 WHERE lida = 0');
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/publicacoes/marcar-todas',
    a(async (req, res) => {
      await req.db.run('UPDATE publicacoes SET lida = 1 WHERE lida = 0');
      res.json({ ok: true });
    }),
  );

  // ───────────── lembretes / agenda ─────────────
  async function dadosLembrete(db, body) {
    const titulo = texto(body.titulo, 300);
    if (!titulo) throw new Error('Informe o título.');
    const data = isoValido(body.data_hora);
    if (!data) throw new Error('Data/hora inválida.');
    const processoId = body.processo_id ? idNum(body.processo_id) : null;
    if (body.processo_id && (!processoId || !(await db.get('SELECT 1 FROM processos WHERE id = ?', processoId)))) {
      throw new Error('Processo vinculado não existe.');
    }
    return {
      titulo,
      descricao: texto(body.descricao),
      tipo: TIPOS_LEMBRETE.includes(body.tipo) ? body.tipo : 'lembrete',
      data_hora: data,
      antecedencia_min: Math.max(0, Math.min(Number(body.antecedencia_min ?? 60) || 0, 60 * 24 * 30)),
      processo_id: processoId,
      concluido: body.concluido ? 1 : 0,
      sugerido: body.sugerido === true || body.sugerido === 1 ? 1 : 0,
      cor: /^#[0-9a-f]{6}$/i.test(String(body.cor || '')) ? String(body.cor).toLowerCase() : null,
    };
  }

  app.get(
    '/api/lembretes',
    a(async (req, res) => {
      const where = [];
      const params = [];
      if (req.query.de) {
        where.push('l.data_hora >= ?');
        params.push(isoValido(req.query.de) || '');
      }
      if (req.query.ate) {
        where.push('l.data_hora < ?');
        params.push(isoValido(req.query.ate) || '9999');
      }
      if (req.query.concluido === '0' || req.query.concluido === '1') {
        where.push('l.concluido = ?');
        params.push(Number(req.query.concluido));
      }
      res.json(
        await req.db.all(
          `SELECT l.*, p.numero AS processo_numero, p.titulo AS processo_titulo
           FROM lembretes l LEFT JOIN processos p ON p.id = l.processo_id
           ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
           ORDER BY l.data_hora LIMIT 1000`,
          ...params,
        ),
      );
    }),
  );

  app.post(
    '/api/lembretes',
    a(async (req, res) => {
      let d;
      try {
        d = await dadosLembrete(req.db, req.body || {});
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const cols = Object.keys(d);
      const novo = await req.db.get(
        `INSERT INTO lembretes (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) RETURNING *`,
        ...cols.map((c) => d[c]),
      );
      res.status(201).json(novo);
    }),
  );

  app.put(
    '/api/lembretes/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const atual = id ? await req.db.get('SELECT * FROM lembretes WHERE id = ?', id) : undefined;
      if (!atual) return erro(res, 404, 'Lembrete não encontrado.');
      let d;
      try {
        d = await dadosLembrete(req.db, { ...atual, ...req.body });
      } catch (e) {
        return erro(res, 400, e.message);
      }
      // Mudou a data ou a antecedência → volta a avisar.
      const reagendar = !ehLembreteDePrazo(atual) && (d.data_hora !== atual.data_hora || d.antecedencia_min !== atual.antecedencia_min);
      const cols = Object.keys(d);
      await req.db.run(
        `UPDATE lembretes SET ${cols.map((c) => `${c} = ?`).join(', ')}${reagendar ? ', notificado_em = NULL' : ''} WHERE id = ?`,
        ...cols.map((c) => d[c]),
        atual.id,
      );
      // Concluir o lembrete de consulta aos autos = "consultei": agenda a próxima.
      if (ehLembreteDeConsulta(atual) && d.concluido && !atual.concluido) await registrarConsulta(req.db, processoDoLembrete(atual));
      // Concluir/reabrir o lembrete de um prazo = marcar o prazo como cumprido/aberto.
      if (ehLembreteDePrazo(atual) && d.concluido !== atual.concluido) {
        const pz = await req.db.get('SELECT * FROM prazos WHERE id = ?', prazoDoLembrete(atual));
        if (pz) {
          const cumprido = !!d.concluido;
          await req.db.run(
            'UPDATE prazos SET situacao = ?, cumprido_em = ?, avisos_enviados = ?, atualizado_em = ? WHERE id = ?',
            cumprido ? 'cumprido' : 'aberto',
            cumprido ? dataBrasilia(agoraIso()) : null,
            cumprido ? pz.avisos_enviados : avisosIniciais(pz.vencimento),
            agoraIso(),
            pz.id,
          );
        }
      }
      res.json(await req.db.get('SELECT * FROM lembretes WHERE id = ?', atual.id));
    }),
  );

  app.delete(
    '/api/lembretes/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const r = id ? await req.db.run('DELETE FROM lembretes WHERE id = ?', id) : { rowCount: 0 };
      if (!r.rowCount) return erro(res, 404, 'Lembrete não encontrado.');
      res.json({ ok: true });
    }),
  );

  // ───────────── números SEI (todos os cadastrados, em um só lugar) ─────────────
  app.get(
    '/api/sei',
    a(async (req, res) => {
      const linhas = await req.db.all(
        `SELECT sei, 'processo' AS origem, id, COALESCE(titulo, cliente, numero) AS nome, numero AS numero_processo, atualizado_em AS data
           FROM processos WHERE sei IS NOT NULL AND sei <> ''
         UNION ALL
         SELECT sei, 'anotacao', id, titulo, numero_processo, atualizado_em FROM anotacoes WHERE sei IS NOT NULL AND sei <> ''
         UNION ALL
         SELECT sei, 'audiencia', id, COALESCE(titulo, 'Audiência de ' || data), numero_processo, data FROM audiencias WHERE sei IS NOT NULL AND sei <> ''`,
      );
      // Agrupa por número SEI (o mesmo SEI pode estar num processo, numa anotação e numa audiência).
      const mapa = new Map();
      for (const l of linhas) {
        const chave = l.sei.replace(/\D/g, '');
        if (!mapa.has(chave)) mapa.set(chave, { sei: l.sei, vinculos: [] });
        mapa.get(chave).vinculos.push({ origem: l.origem, id: l.id, nome: l.nome, numero_processo: l.numero_processo });
      }
      res.json([...mapa.values()].sort((x, y) => x.sei.localeCompare(y.sei, 'pt-BR', { numeric: true })));
    }),
  );

  // ───────────── audiências (menu próprio) ─────────────
  function dadosAudiencia(body, atual = {}) {
    const b = { ...atual, ...body };
    const numero = somenteDigitos(b.numero_processo);
    if (numero && (numero.length !== 20 || !cnjValido(numero))) throw new Error('Número do processo inválido (padrão CNJ, 20 dígitos).');
    const sei = texto(b.sei, 60);
    if (sei && !/^[0-9][0-9.\-\/ ]*[0-9]$/.test(sei)) throw new Error('Número SEI inválido (use só números, pontos, barra e hífen).');
    const data = b.data ? String(b.data).slice(0, 10) : '';
    if (!dataValida(data)) throw new Error('Informe a data da audiência.');
    const hora = b.hora ? String(b.hora).slice(0, 5) : null;
    if (hora && !horaValida(hora)) throw new Error('Hora inválida.');
    const antecedencia = Number(b.antecedencia_min ?? 1440);
    if (!ANTECEDENCIAS_AUDIENCIA.includes(antecedencia)) throw new Error('Antecedência do aviso inválida.');
    if (!numero && !sei && !texto(b.titulo)) throw new Error('Informe o número do processo, o SEI ou um nome para a audiência.');
    return {
      numero_processo: numero || null,
      sei,
      titulo: texto(b.titulo, 200),
      data,
      hora,
      descricao: texto(b.descricao, 500),
      observacoes: texto(b.observacoes, 5000),
      antecedencia_min: antecedencia,
    };
  }

  app.get(
    '/api/audiencias',
    a(async (req, res) => {
      res.json(
        await req.db.all(
          `SELECT a.*, p.id AS processo_id, p.titulo AS processo_titulo, l.notificado_em AS aviso_enviado_em
           FROM audiencias a
           LEFT JOIN processos p ON p.numero = a.numero_processo
           LEFT JOIN lembretes l ON l.origem = 'aud|' || a.id
           ORDER BY a.data DESC, a.hora DESC NULLS LAST LIMIT 1000`,
        ),
      );
    }),
  );

  app.post(
    '/api/audiencias',
    a(async (req, res) => {
      let d;
      try {
        d = dadosAudiencia(req.body || {});
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const cols = Object.keys(d);
      const nova = await req.db.get(
        `INSERT INTO audiencias (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) RETURNING *`,
        ...cols.map((c) => d[c]),
      );
      await sincronizarLembreteAudiencia(req.db, nova.id);
      res.status(201).json(nova);
    }),
  );

  app.put(
    '/api/audiencias/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const atual = id ? await req.db.get('SELECT * FROM audiencias WHERE id = ?', id) : undefined;
      if (!atual) return erro(res, 404, 'Audiência não encontrada.');
      let d;
      try {
        d = dadosAudiencia(req.body || {}, atual);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const cols = Object.keys(d);
      const salva = await req.db.get(
        `UPDATE audiencias SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? RETURNING *`,
        ...cols.map((c) => d[c]),
        id,
      );
      await sincronizarLembreteAudiencia(req.db, id);
      res.json(salva);
    }),
  );

  app.delete(
    '/api/audiencias/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const r = id ? await req.db.run('DELETE FROM audiencias WHERE id = ?', id) : { rowCount: 0 };
      if (!r.rowCount) return erro(res, 404, 'Audiência não encontrada.');
      await removerLembreteAudiencia(req.db, id);
      res.json({ ok: true });
    }),
  );

  // ───────────── anotações gerais (sem monitoramento) ─────────────
  /** "  mandado  de segurança " → "Mandado de segurança" (espaços limpos, 1ª letra maiúscula). */
  function normalizarCategoria(v) {
    const t = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return t ? t[0].toLocaleUpperCase('pt-BR') + t.slice(1) : null;
  }

  function dadosAnotacao(body, atual = {}) {
    const b = { ...atual, ...body };
    const titulo = texto(b.titulo, 300);
    if (!titulo) throw new Error('Informe um título.');
    let numero = somenteDigitos(b.numero_processo);
    if (numero && (numero.length !== 20 || !cnjValido(numero))) throw new Error('Número do processo inválido (padrão CNJ, 20 dígitos).');
    const sei = texto(b.sei, 60);
    if (sei && !/^[0-9][0-9.\-\/ ]*[0-9]$/.test(sei)) throw new Error('Número SEI inválido (use só números, pontos, barra e hífen).');
    const etiquetas = [...new Set(String(b.etiquetas || '').split(',').map((e) => e.trim()).filter(Boolean))].slice(0, 15).join(', ');
    return {
      titulo,
      numero_processo: numero || null,
      sei,
      etiquetas: etiquetas || null,
      texto: texto(b.texto, 20000),
      fixada: b.fixada === true || b.fixada === 1 ? 1 : 0,
      categoria: normalizarCategoria(b.categoria),
    };
  }

  app.get(
    '/api/anotacoes',
    a(async (req, res) => {
      const where = [];
      const params = [];
      if (req.query.q) {
        const q = `%${String(req.query.q).trim()}%`;
        const qd = somenteDigitos(req.query.q);
        where.push(
          "(titulo ILIKE ? OR texto ILIKE ? OR etiquetas ILIKE ? OR numero_processo LIKE ? OR regexp_replace(COALESCE(sei, ''), '[^0-9]', '', 'g') LIKE ?)",
        );
        params.push(q, q, q, qd ? `%${qd}%` : '#', qd ? `%${qd}%` : '#');
      }
      if (req.query.categoria === '__sem') {
        where.push('categoria IS NULL');
      } else if (req.query.categoria) {
        where.push('LOWER(categoria) = LOWER(?)');
        params.push(String(req.query.categoria));
      }
      if (req.query.etiqueta) {
        where.push("(', ' || COALESCE(etiquetas, '') || ',') ILIKE ?");
        params.push(`%, ${String(req.query.etiqueta).trim()},%`);
      }
      res.json(
        await req.db.all(
          `SELECT * FROM anotacoes ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
           ORDER BY fixada DESC, atualizado_em DESC LIMIT 500`,
          ...params,
        ),
      );
    }),
  );

  app.post(
    '/api/anotacoes',
    a(async (req, res) => {
      let d;
      try {
        d = dadosAnotacao(req.body || {});
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const cols = Object.keys(d);
      res.status(201).json(
        await req.db.get(
          `INSERT INTO anotacoes (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) RETURNING *`,
          ...cols.map((c) => d[c]),
        ),
      );
    }),
  );

  app.put(
    '/api/anotacoes/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const atual = id ? await req.db.get('SELECT * FROM anotacoes WHERE id = ?', id) : undefined;
      if (!atual) return erro(res, 404, 'Anotação não encontrada.');
      let d;
      try {
        d = dadosAnotacao(req.body || {}, atual);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const cols = Object.keys(d);
      res.json(
        await req.db.get(
          `UPDATE anotacoes SET ${cols.map((c) => `${c} = ?`).join(', ')}, atualizado_em = ? WHERE id = ? RETURNING *`,
          ...cols.map((c) => d[c]),
          agoraIso(),
          id,
        ),
      );
    }),
  );

  app.delete(
    '/api/anotacoes/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const r = id ? await req.db.run('DELETE FROM anotacoes WHERE id = ?', id) : { rowCount: 0 };
      if (!r.rowCount) return erro(res, 404, 'Anotação não encontrada.');
      res.json({ ok: true });
    }),
  );

  // Tipos (subdivisões) com a quantidade de anotações em cada um.
  app.get(
    '/api/anotacoes-categorias',
    a(async (req, res) => {
      const linhas = await req.db.all(
        `SELECT categoria, COUNT(*)::int AS total FROM anotacoes GROUP BY categoria ORDER BY categoria NULLS LAST`,
      );
      res.json({
        categorias: linhas.filter((l) => l.categoria).map((l) => ({ nome: l.categoria, total: l.total })),
        semCategoria: linhas.find((l) => !l.categoria)?.total || 0,
        total: linhas.reduce((s, l) => s + l.total, 0),
      });
    }),
  );

  // Renomear um tipo (também serve para juntar dois tipos) ou removê-lo (para = vazio → "sem tipo").
  app.post(
    '/api/anotacoes-categorias/renomear',
    a(async (req, res) => {
      const de = String(req.body?.de || '').trim();
      if (!de) return erro(res, 400, 'Informe o tipo atual.');
      const para = normalizarCategoria(req.body?.para);
      const r = await req.db.run(
        'UPDATE anotacoes SET categoria = ?, atualizado_em = ? WHERE LOWER(categoria) = LOWER(?)',
        para,
        agoraIso(),
        de,
      );
      res.json({ alteradas: r.rowCount, para });
    }),
  );

  // Transforma a anotação em processo monitorado (o texto vai para as observações).
  app.post(
    '/api/anotacoes/:id/acompanhar',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const n = id ? await req.db.get('SELECT * FROM anotacoes WHERE id = ?', id) : undefined;
      if (!n) return erro(res, 404, 'Anotação não encontrada.');
      if (!n.numero_processo) return erro(res, 400, 'Informe o número do processo na anotação antes de passar a acompanhá-lo.');
      const existente = await req.db.get('SELECT id FROM processos WHERE numero = ?', n.numero_processo);
      if (existente) return erro(res, 409, 'Este processo já está cadastrado em Processos.');
      const obs =
        [n.texto, n.categoria ? `Tipo/assunto: ${n.categoria}` : null, n.etiquetas ? `Etiquetas: ${n.etiquetas}` : null]
          .filter(Boolean)
          .join('\n\n') || null;
      const novo = await req.db.get(
        `INSERT INTO processos (numero, titulo, sei, observacoes, tribunal, monitorar) VALUES (?, ?, ?, ?, ?, 1) RETURNING *`,
        n.numero_processo,
        n.titulo,
        n.sei,
        obs,
        siglaTribunal(n.numero_processo),
      );
      await req.db.run('DELETE FROM anotacoes WHERE id = ?', n.id);
      res.status(201).json(novo);
      emSegundoPlano(verificarProcesso(req.db, novo, { fetchFn }));
    }),
  );

  // ───────────── fluxos e orientações de trabalho ─────────────
  function dadosFluxo(body, atual = {}) {
    const b = { ...atual, ...body };
    const titulo = texto(b.titulo, 300);
    if (!titulo) throw new Error('Informe um título.');
    const passos = String(b.passos ?? '')
      .split('\n')
      .map((l) => l.replace(/^\s*(?:\d{1,3}[.)]\s+|[-*•]\s+)/, '').trim())
      .filter(Boolean)
      .slice(0, 200)
      .join('\n');
    return {
      titulo,
      categoria: normalizarCategoria(b.categoria),
      passos: texto(passos, 30000),
      texto: texto(b.texto, 30000),
      referencias: texto(b.referencias, 10000),
      favorito: b.favorito === true || b.favorito === 1 || b.favorito === '1' ? 1 : 0,
    };
  }

  // ───────────── calendários do iPhone (link público .ics, somente leitura) ─────────────
  const calendarioPublico = (c) => ({ ...c, url: undefined, link: mascararLink(c.url) });
  const corValida = (c) => (/^#[0-9a-f]{6}$/i.test(String(c || '')) ? c : '#16a085'); // padrão: verde (pessoal)

  app.get(
    '/api/calendarios',
    a(async (req, res) => {
      res.json((await req.db.all('SELECT * FROM calendarios_externos ORDER BY id')).map(calendarioPublico));
    }),
  );

  app.post(
    '/api/calendarios',
    a(async (req, res) => {
      let url;
      try {
        url = normalizarLinkCalendario(req.body?.link);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      if (await req.db.get('SELECT id FROM calendarios_externos WHERE url = ?', url)) return erro(res, 409, 'Esse calendário já foi adicionado.');
      const nome = String(req.body?.nome || '').trim().slice(0, 80) || 'iPhone';
      const cal = await req.db.get(
        'INSERT INTO calendarios_externos (nome, url, cor) VALUES (?, ?, ?) RETURNING *',
        nome,
        url,
        corValida(req.body?.cor),
      );
      const r = await sincronizarCalendario(req.db, cal, { fetchFn });
      if (!r.ok) {
        await req.db.run('DELETE FROM calendarios_externos WHERE id = ?', cal.id);
        return erro(res, 400, `Não consegui ler esse calendário: ${r.erro}`);
      }
      res.status(201).json(calendarioPublico(await req.db.get('SELECT * FROM calendarios_externos WHERE id = ?', cal.id)));
    }),
  );

  app.put(
    '/api/calendarios/:id',
    a(async (req, res) => {
      const atual = await req.db.get('SELECT * FROM calendarios_externos WHERE id = ?', req.params.id);
      if (!atual) return erro(res, 404, 'Calendário não encontrado.');
      const b = req.body || {};
      await req.db.run(
        'UPDATE calendarios_externos SET nome = ?, cor = ?, ativo = ? WHERE id = ?',
        b.nome !== undefined ? String(b.nome).trim().slice(0, 80) || atual.nome : atual.nome,
        b.cor !== undefined ? corValida(b.cor) : atual.cor,
        b.ativo !== undefined ? (b.ativo ? 1 : 0) : atual.ativo,
        atual.id,
      );
      res.json(calendarioPublico(await req.db.get('SELECT * FROM calendarios_externos WHERE id = ?', atual.id)));
    }),
  );

  app.delete(
    '/api/calendarios/:id',
    a(async (req, res) => {
      await req.db.run('DELETE FROM calendarios_externos WHERE id = ?', req.params.id);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/calendarios/sincronizar',
    a(async (req, res) => {
      res.json(await sincronizarCalendarios(req.db, { fetchFn, forcar: true }));
    }),
  );

  /** Eventos dos calendários ativos no período (?de=&ate= em ISO). Atualiza antes se estiverem velhos. */
  app.get(
    '/api/eventos-externos',
    a(async (req, res) => {
      const de = new Date(String(req.query.de || ''));
      const ate = new Date(String(req.query.ate || ''));
      if (isNaN(de) || isNaN(ate)) return erro(res, 400, 'Período inválido.');
      // Se o agendador estiver parado, atualiza aqui (calendários com mais de 30 min).
      try {
        await sincronizarCalendarios(req.db, { fetchFn, minutos: 30 });
      } catch {
        /* mostra o que já tem */
      }
      const linhas = await req.db.all(
        `SELECT e.id, e.inicio, e.fim, e.dia_inteiro, e.titulo, e.local, c.nome AS calendario, c.cor
           FROM eventos_externos e JOIN calendarios_externos c ON c.id = e.calendario_id
          WHERE c.ativo = 1 AND e.fim >= ? AND e.inicio < ?
          ORDER BY e.inicio`,
        de.toISOString().slice(0, 10),
        ate.toISOString(),
      );
      // Eventos com hora: confere o período com precisão (a consulta acima é larga por causa dos de dia inteiro).
      res.json(linhas.filter((e) => e.dia_inteiro || (new Date(e.fim) >= de && new Date(e.inicio) < ate)));
    }),
  );

  // ───────────── prazos processuais ─────────────
  async function dadosPrazo(body, atual = {}) {
    const b = { ...atual, ...body };
    const descricao = texto(b.descricao, 200);
    if (!descricao) throw new Error('Informe o ato/prazo (ex.: Contestação).');
    // data real (rejeita 31/02 etc.): ida e volta tem de dar a mesma data
    const dataOk = (v) => {
      if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return null;
      const d = new Date(`${v}T12:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === String(v) ? String(v) : null;
    };
    const unidade = UNIDADES_PRAZO[b.unidade] ? b.unidade : 'uteis';
    const quantidade = b.quantidade === '' || b.quantidade == null ? null : Math.round(Number(b.quantidade));
    if (quantidade != null && !(quantidade >= 1 && quantidade <= 3650)) throw new Error('Prazo em dias inválido.');
    const data_inicio = dataOk(b.data_inicio);
    if (b.data_inicio && !data_inicio) throw new Error('Data da intimação inválida.');
    let vencimento = dataOk(b.vencimento);
    if (b.vencimento && !vencimento) throw new Error('Data de vencimento inválida.');
    // Sem vencimento informado: calcula pela intimação + prazo.
    if (!vencimento && data_inicio && quantidade) vencimento = calcularPrazo({ data: data_inicio, quantidade, unidade, prorrogar: true }).data;
    if (!vencimento) throw new Error('Informe o vencimento ou a data da intimação e o prazo.');
    const situacao = b.situacao === 'cumprido' ? 'cumprido' : 'aberto';
    return {
      descricao,
      data_inicio,
      quantidade,
      unidade,
      vencimento,
      observacao: texto(b.observacao, 2000),
      situacao,
      cumprido_em: situacao === 'cumprido' ? (atual.situacao === 'cumprido' ? atual.cumprido_em : dataBrasilia(agoraIso())) : null,
    };
  }

  const SELECT_PRAZOS = `SELECT pz.*, pr.titulo AS processo_titulo, pr.numero AS processo_numero, pr.cliente AS processo_cliente
                           FROM prazos pz JOIN processos pr ON pr.id = pz.processo_id`;

  app.get(
    '/api/prazos',
    a(async (req, res) => {
      const where = [];
      const params = [];
      if (req.query.situacao === 'aberto' || req.query.situacao === 'cumprido') {
        where.push('pz.situacao = ?');
        params.push(req.query.situacao);
      }
      if (req.query.processo_id) {
        where.push('pz.processo_id = ?');
        params.push(idNum(req.query.processo_id) || 0);
      }
      const ordem = req.query.situacao === 'cumprido' ? 'pz.vencimento DESC, pz.id DESC' : 'pz.situacao, pz.vencimento, pz.id';
      const linhas = await req.db.all(`${SELECT_PRAZOS} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${ordem} LIMIT 500`, ...params);
      const hoje = dataBrasilia(agoraIso());
      res.json(linhas.map((p) => enriquecerPrazo(p, hoje)));
    }),
  );

  app.get(
    '/api/prazos/contagem',
    a(async (req, res) => {
      const hoje = dataBrasilia(agoraIso());
      const r = await req.db.get(
        `SELECT COUNT(*) FILTER (WHERE situacao = 'aberto')::int AS abertos,
                COUNT(*) FILTER (WHERE situacao = 'aberto' AND vencimento < ?)::int AS vencidos,
                COUNT(*) FILTER (WHERE situacao = 'cumprido')::int AS cumpridos,
                COUNT(*)::int AS todos
           FROM prazos`,
        hoje,
      );
      res.json(r);
    }),
  );

  app.get(
    '/api/prazos/:id',
    a(async (req, res) => {
      const p = await req.db.get(`${SELECT_PRAZOS} WHERE pz.id = ?`, idNum(req.params.id) || 0);
      if (!p) return erro(res, 404, 'Prazo não encontrado.');
      res.json(enriquecerPrazo(p));
    }),
  );

  app.post(
    '/api/processos/:id/prazos',
    a(async (req, res) => {
      const proc = await processoPorId(req.db, req.params.id);
      if (!proc) return erro(res, 404, 'Processo não encontrado.');
      let d;
      try {
        d = await dadosPrazo(req.body || {});
      } catch (e) {
        return erro(res, 400, e.message);
      }
      d.avisos_enviados = avisosIniciais(d.vencimento);
      const cols = Object.keys(d);
      const novo = await req.db.get(
        `INSERT INTO prazos (processo_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')}) RETURNING id`,
        proc.id,
        ...cols.map((c) => d[c]),
      );
      await sincronizarLembretePrazo(req.db, novo.id);
      res.status(201).json(enriquecerPrazo(await req.db.get(`${SELECT_PRAZOS} WHERE pz.id = ?`, novo.id)));
    }),
  );

  app.put(
    '/api/prazos/:id',
    a(async (req, res) => {
      const atual = await req.db.get('SELECT * FROM prazos WHERE id = ?', idNum(req.params.id) || 0);
      if (!atual) return erro(res, 404, 'Prazo não encontrado.');
      // Mudou a intimação ou o prazo e não mandou vencimento novo → recalcula.
      const corpo = { ...(req.body || {}) };
      const mudouBase = ['data_inicio', 'quantidade', 'unidade'].some((k) => corpo[k] !== undefined && String(corpo[k] ?? '') !== String(atual[k] ?? ''));
      if (mudouBase && corpo.vencimento === undefined) corpo.vencimento = null;
      let d;
      try {
        d = await dadosPrazo(corpo, atual);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      // Novo vencimento (ou prazo reaberto) → avisos recomeçam a partir de agora.
      if (d.vencimento !== atual.vencimento || (d.situacao === 'aberto' && atual.situacao === 'cumprido')) d.avisos_enviados = avisosIniciais(d.vencimento);
      const cols = Object.keys(d);
      await req.db.run(
        `UPDATE prazos SET ${cols.map((c) => `${c} = ?`).join(', ')}, atualizado_em = ? WHERE id = ?`,
        ...cols.map((c) => d[c]),
        agoraIso(),
        atual.id,
      );
      await sincronizarLembretePrazo(req.db, atual.id);
      res.json(enriquecerPrazo(await req.db.get(`${SELECT_PRAZOS} WHERE pz.id = ?`, atual.id)));
    }),
  );

  app.delete(
    '/api/prazos/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id) || 0;
      const r = await req.db.run('DELETE FROM prazos WHERE id = ?', id);
      if (!r.rowCount) return erro(res, 404, 'Prazo não encontrado.');
      await sincronizarLembretePrazo(req.db, id); // remove o lembrete
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/fluxos',
    a(async (req, res) => {
      const where = [];
      const params = [];
      if (req.query.q) {
        const q = `%${String(req.query.q).trim()}%`;
        where.push('(titulo ILIKE ? OR passos ILIKE ? OR texto ILIKE ? OR referencias ILIKE ? OR categoria ILIKE ?)');
        params.push(q, q, q, q, q);
      }
      if (req.query.categoria === '__sem') {
        where.push('categoria IS NULL');
      } else if (req.query.categoria) {
        where.push('LOWER(categoria) = LOWER(?)');
        params.push(String(req.query.categoria));
      }
      res.json(
        await req.db.all(
          `SELECT * FROM fluxos ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
           ORDER BY favorito DESC, LOWER(titulo) LIMIT 500`,
          ...params,
        ),
      );
    }),
  );

  app.post(
    '/api/fluxos',
    a(async (req, res) => {
      let d;
      try {
        d = dadosFluxo(req.body || {});
      } catch (e) {
        return erro(res, 400, e.message);
      }
      const cols = Object.keys(d);
      res.status(201).json(
        await req.db.get(
          `INSERT INTO fluxos (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')}) RETURNING *`,
          ...cols.map((c) => d[c]),
        ),
      );
    }),
  );

  app.put(
    '/api/fluxos/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const atual = id ? await req.db.get('SELECT * FROM fluxos WHERE id = ?', id) : undefined;
      if (!atual) return erro(res, 404, 'Fluxo não encontrado.');
      let d;
      try {
        d = dadosFluxo(req.body || {}, atual);
      } catch (e) {
        return erro(res, 400, e.message);
      }
      // Marcar/desmarcar favorito não conta como atualização do conteúdo.
      const soFavorito = Object.keys(req.body || {}).every((k) => k === 'favorito');
      const cols = Object.keys(d);
      res.json(
        await req.db.get(
          `UPDATE fluxos SET ${cols.map((c) => `${c} = ?`).join(', ')}, atualizado_em = ? WHERE id = ? RETURNING *`,
          ...cols.map((c) => d[c]),
          soFavorito ? atual.atualizado_em : agoraIso(),
          id,
        ),
      );
    }),
  );

  app.delete(
    '/api/fluxos/:id',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const r = id ? await req.db.run('DELETE FROM fluxos WHERE id = ?', id) : { rowCount: 0 };
      if (!r.rowCount) return erro(res, 404, 'Fluxo não encontrado.');
      res.json({ ok: true });
    }),
  );

  app.get(
    '/api/fluxos-categorias',
    a(async (req, res) => {
      const linhas = await req.db.all(
        `SELECT categoria, COUNT(*)::int AS total FROM fluxos GROUP BY categoria ORDER BY categoria NULLS LAST`,
      );
      res.json({
        categorias: linhas.filter((l) => l.categoria).map((l) => ({ nome: l.categoria, total: l.total })),
        semCategoria: linhas.find((l) => !l.categoria)?.total || 0,
        total: linhas.reduce((s, l) => s + l.total, 0),
      });
    }),
  );

  app.post(
    '/api/fluxos-categorias/renomear',
    a(async (req, res) => {
      const de = String(req.body?.de || '').trim();
      if (!de) return erro(res, 400, 'Informe o assunto atual.');
      const para = normalizarCategoria(req.body?.para);
      const r = await req.db.run(
        'UPDATE fluxos SET categoria = ?, atualizado_em = atualizado_em WHERE LOWER(categoria) = LOWER(?)',
        para,
        de,
      );
      res.json({ alteradas: r.rowCount, para });
    }),
  );

  // ───────────── avisos (sininho) ─────────────
  app.get(
    '/api/notificacoes',
    a(async (req, res) => {
      const [naoLidas, itens] = await Promise.all([
        req.db.valor('SELECT COUNT(*)::int FROM notificacoes WHERE lida = 0'),
        req.db.all('SELECT * FROM notificacoes ORDER BY id DESC LIMIT 50'),
      ]);
      res.json({ naoLidas, itens });
    }),
  );
  // Clicou no aviso (sininho) → marca só ele como lido.
  app.post(
    '/api/notificacoes/:id/lida',
    a(async (req, res) => {
      const id = idNum(req.params.id);
      const r = id ? await req.db.run('UPDATE notificacoes SET lida = 1 WHERE id = ? AND lida = 0', id) : { rowCount: 0 };
      res.json({ marcadas: r.rowCount });
    }),
  );
  // Abriu uma página (ex.: pela notificação do celular) → marca como lidos os avisos que apontam para ela.
  app.post(
    '/api/notificacoes/lidas-por-pagina',
    a(async (req, res) => {
      const rota = String(req.body?.rota || '').split('?')[0].replace(/\/+$/, '');
      if (!/^\/[a-z0-9/_-]+$/i.test(rota)) return res.json({ marcadas: 0 });
      const link = `/#${rota}`;
      const r = await req.db.run(
        'UPDATE notificacoes SET lida = 1 WHERE lida = 0 AND (link = ? OR left(link, ?) = ?)',
        link,
        link.length + 1,
        `${link}?`,
      );
      res.json({ marcadas: r.rowCount });
    }),
  );
  app.post(
    '/api/notificacoes/marcar-lidas',
    a(async (req, res) => {
      await req.db.run('UPDATE notificacoes SET lida = 1 WHERE lida = 0');
      res.json({ ok: true });
    }),
  );

  // ───────────── configurações ─────────────
  const CHAVES_CONFIG = [
    'oab_numero', 'oab_uf', 'intervalo_horas', 'email_ativo', 'email_destino',
    'smtp_host', 'smtp_port', 'smtp_seguro', 'smtp_usuario', 'smtp_remetente',
  ];
  app.get(
    '/api/config',
    a(async (req, res) => {
      const out = {};
      for (const k of CHAVES_CONFIG) out[k] = await getConfig(req.db, k, '');
      out.intervalo_horas ||= '4';
      out.smtp_senha_definida = !!(await configEmail(req.db)).pass;
      out.email_via_env = !!process.env.SMTP_HOST;
      out.push_inscricoes = await req.db.valor('SELECT COUNT(*)::int FROM push_subscriptions');
      out.ultima_verificacao_geral = await getConfig(req.db, 'ultima_verificacao_geral');
      out.ultimo_ciclo = await getConfig(req.db, 'ultimo_ciclo');
      out.serverless = SERVERLESS;
      out.agendador_configurado = !!process.env.CRON_SECRET;
      out.eproc_configurado = !!(process.env.EPROC_USUARIO && process.env.EPROC_SENHA);
      res.json(out);
    }),
  );

  app.put(
    '/api/config',
    a(async (req, res) => {
      const b = req.body || {};
      for (const k of CHAVES_CONFIG) {
        if (b[k] === undefined) continue;
        let v = String(b[k] ?? '').trim().slice(0, 300);
        if (k === 'oab_numero') v = somenteDigitos(v);
        if (k === 'oab_uf') v = v.toUpperCase().slice(0, 2);
        if (k === 'intervalo_horas') v = String(Math.max(1, Math.min(Number(v) || 4, 24)));
        if (k === 'email_ativo' || k === 'smtp_seguro') v = v === '1' || v === 'true' ? '1' : '0';
        await setConfig(req.db, k, v);
      }
      if (typeof b.smtp_senha === 'string' && b.smtp_senha) await setConfig(req.db, 'smtp_senha', b.smtp_senha);
      res.json({ ok: true });
    }),
  );

  app.post(
    '/api/config/testar-email',
    a(async (req, res) => {
      try {
        const r = await enviarEmail(req.db, 'Teste de e-mail', 'Se você recebeu esta mensagem, os avisos por e-mail estão funcionando. ✅', {
          forcar: true,
        });
        if (!r.enviado) return erro(res, 400, `E-mail não enviado: ${r.motivo}.`);
        res.json({ ok: true });
      } catch (e) {
        erro(res, 502, explicarErroEmail(e));
      }
    }),
  );

  app.post(
    '/api/diagnostico',
    a(async (req, res) => {
      const numero = somenteDigitos(req.body?.numero);
      const [cnj, pje] = await Promise.all([
        testarConexoes(numero.length === 20 && cnjValido(numero) ? numero : undefined, { fetchFn }),
        (async () => {
          if (process.env.PJE_TJMG === '0') return null;
          try {
            // Processo público de exemplo do PJe do TJMG (só para testar a conexão).
            const r = await buscarProcessoPjeTjmg('50014287820248130251', { fetchFn });
            return { fonte: 'PJe TJMG (andamentos)', ok: true, mensagem: r ? `Conectado — ${r.movimentos.length} movimentação(ões) lidas no processo de teste.` : 'Conectado — processo de teste não encontrado.' };
          } catch (e) {
            return { fonte: 'PJe TJMG (andamentos)', ok: false, mensagem: e.message };
          }
        })(),
      ]);
      const eproc = process.env.EPROC_TJMG === '0' ? null : await testarEproc({ fetchFn });
      res.json([...cnj, ...(pje ? [pje] : []), ...(eproc ? [eproc] : [])]);
    }),
  );

  app.post(
    '/api/verificar-agora',
    a(async (req, res) => {
      const r = await verificarTudo(req.db, { fetchFn, prazoMs: PRAZO_MS, pausaMs: SERVERLESS ? 300 : 1500 });
      if (r.emAndamento) return erro(res, 409, 'Já existe uma verificação em andamento.');
      try {
        r.avisosEproc = (await verificarAvisosEproc(req.db, { fetchFn, forcar: true })).novos;
      } catch (e) {
        r.erros.push(`eproc (avisos): ${e.message}`);
      }
      res.json(r);
    }),
  );

  // ───────────── push ─────────────
  app.get(
    '/api/push/chave',
    a(async (req, res) => res.json({ publicKey: (await chavesVapid(req.db)).publicKey })),
  );
  app.post(
    '/api/push/inscrever',
    a(async (req, res) => {
      const sub = req.body;
      if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) {
        return erro(res, 400, 'Inscrição inválida.');
      }
      await req.db.run(
        'INSERT INTO push_subscriptions (endpoint, dados) VALUES (?, ?) ON CONFLICT (endpoint) DO UPDATE SET dados = excluded.dados',
        sub.endpoint,
        JSON.stringify({ endpoint: sub.endpoint, keys: sub.keys }),
      );
      res.json({ ok: true });
    }),
  );
  app.post(
    '/api/push/cancelar',
    a(async (req, res) => {
      await req.db.run('DELETE FROM push_subscriptions WHERE endpoint = ?', String(req.body?.endpoint || ''));
      res.json({ ok: true });
    }),
  );
  app.post(
    '/api/push/testar',
    a(async (req, res) => {
      res.json(await enviarPush(req.db, 'RodJuris — teste', 'As notificações no celular estão funcionando. ✅', '/#/'));
    }),
  );

  // ───────────── arquivos estáticos (PWA) ─────────────
  app.use(express.static(PUBLIC_DIR, { index: 'index.html', maxAge: 0 }));
  app.use('/api', (req, res) => erro(res, 404, 'Rota não encontrada.'));
  app.use((err, req, res, _next) => {
    console.error(err);
    erro(res, 500, err?.publico ? err.message : 'Erro interno.');
  });

  return app;
}
