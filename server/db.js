// Camada de banco de dados (PostgreSQL).
//
// - Com DATABASE_URL (ou POSTGRES_URL) definida: conecta a um Postgres de verdade
//   (Supabase, Neon, Postgres próprio...). É o modo usado na Vercel.
// - Sem ela: usa o PGlite, um Postgres embutido que grava em arquivo (./dados/pg).
//   É o modo usado no computador local ou numa VPS, sem precisar instalar nada.
//
// Todas as funções são assíncronas e usam "?" como marcador de parâmetro.

import fs from 'node:fs';

const AGORA_SQL = `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS processos (
  id SERIAL PRIMARY KEY,
  numero TEXT NOT NULL UNIQUE,
  titulo TEXT,
  cliente TEXT,
  parte_contraria TEXT,
  tribunal TEXT,
  orgao TEXT,
  classe TEXT,
  assunto TEXT,
  status TEXT NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','suspenso','encerrado')),
  observacoes TEXT,
  sei TEXT,                                -- número do processo no SEI (ex.: SEI MG)
  tipo_demanda TEXT,                       -- mandado_seguranca, acao_sindicato, acao_civil_publica, acao_popular, acao_comum
  acompanhamento_diario INTEGER NOT NULL DEFAULT 0, -- processos que pedem atenção diária (sempre monitorados)
  proximo_passo TEXT,                      -- o que fazer/observar a seguir
  proxima_consulta TEXT,                   -- AAAA-MM-DD: dia de consultar os autos (aviso às 8h)
  consulta_intervalo INTEGER NOT NULL DEFAULT 7, -- dias entre uma consulta e outra
  ultima_consulta TEXT,
  audiencia_data TEXT,                     -- AAAA-MM-DD (próxima audiência)
  audiencia_hora TEXT,                     -- HH:MM
  audiencia_descricao TEXT,                -- tipo/local/link
  audiencia_antecedencia_min INTEGER NOT NULL DEFAULT 1440,
  liminar TEXT CHECK (liminar IN ('deferida','indeferida','nao_analisada','nao_requerida')),
  cumprimento_situacao TEXT CHECK (cumprimento_situacao IN ('pendente','andamento','parcial','cumprida')),
  cumprimento_prazo TEXT,                  -- AAAA-MM-DD (data-limite fixada na decisão)
  cumprimento_responsavel TEXT,            -- setor/pessoa a cobrar
  cumprimento_multa TEXT,
  cumprimento_data TEXT,                   -- AAAA-MM-DD (quando foi cumprida)
  cumprimento_cobranca_dias INTEGER NOT NULL DEFAULT 3, -- cobrar a cada N dias úteis
  monitorar INTEGER NOT NULL DEFAULT 1,
  ultima_verificacao TEXT,
  erro_verificacao TEXT,
  datajud_em TEXT,                         -- última consulta bem-sucedida ao DataJud
  datajud_pendente INTEGER NOT NULL DEFAULT 0, -- 1 = DataJud falhou, tentar de novo
  datajud_tentativa TEXT,                  -- última tentativa no DataJud
  pje_situacao TEXT,                       -- PJe TJMG: null (não verificado), 'ativo', 'ausente', 'migrado'
  pje_em TEXT,                             -- primeira leitura bem-sucedida no PJe (linha de base)
  pje_verificado_em TEXT,
  eproc_situacao TEXT,                     -- eproc TJMG (MNI): null, 'ativo', 'ausente'
  eproc_em TEXT,                           -- primeira leitura bem-sucedida no eproc (linha de base)
  eproc_verificado_em TEXT,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  atualizado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);

CREATE TABLE IF NOT EXISTS publicacoes (
  id SERIAL PRIMARY KEY,
  recurso_id INTEGER,                      -- publicação de um recurso vinculado
  processo_id INTEGER REFERENCES processos(id) ON DELETE SET NULL,
  origem TEXT NOT NULL DEFAULT 'djen',
  external_id TEXT NOT NULL,
  numero_processo TEXT,
  data_disponibilizacao TEXT,
  tribunal TEXT,
  orgao TEXT,
  tipo TEXT,
  texto TEXT,
  link TEXT,
  lida INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  UNIQUE (origem, external_id)
);
CREATE INDEX IF NOT EXISTS ix_publicacoes_data ON publicacoes(data_disponibilizacao DESC);
CREATE INDEX IF NOT EXISTS ix_publicacoes_processo ON publicacoes(processo_id);

CREATE TABLE IF NOT EXISTS andamentos (
  id SERIAL PRIMARY KEY,
  recurso_id INTEGER,                      -- andamento de um recurso vinculado (null = do próprio processo)
  processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  external_key TEXT NOT NULL,
  data TEXT,
  nome TEXT,
  complemento TEXT,
  fonte TEXT,                              -- 'datajud' ou 'pje'
  lida INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  UNIQUE (processo_id, external_key)
);
CREATE INDEX IF NOT EXISTS ix_andamentos_processo ON andamentos(processo_id, data DESC);

CREATE TABLE IF NOT EXISTS providencias (
  id SERIAL PRIMARY KEY,
  processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  data TEXT NOT NULL,                      -- AAAA-MM-DD
  hora TEXT,                               -- HH:MM (opcional; usada no lembrete)
  categoria TEXT,                          -- envio, solicitacao, cumprimento, audiencia, reuniao, peticao, outro
  descricao TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);
CREATE INDEX IF NOT EXISTS ix_providencias_processo ON providencias(processo_id, data DESC);

CREATE TABLE IF NOT EXISTS avisos_eproc (
  id TEXT PRIMARY KEY,                     -- "<grau>|<idAviso>"
  numero_processo TEXT,
  tipo TEXT,
  disponibilizado_em TEXT,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);

CREATE TABLE IF NOT EXISTS lembretes (
  id SERIAL PRIMARY KEY,
  titulo TEXT NOT NULL,
  descricao TEXT,
  tipo TEXT NOT NULL DEFAULT 'lembrete' CHECK (tipo IN ('lembrete','prazo','audiencia','reuniao','outro')),
  data_hora TEXT NOT NULL,
  antecedencia_min INTEGER NOT NULL DEFAULT 60,
  processo_id INTEGER REFERENCES processos(id) ON DELETE SET NULL,
  concluido INTEGER NOT NULL DEFAULT 0,
  notificado_em TEXT,
  sugerido INTEGER NOT NULL DEFAULT 0,     -- 1 = criado automaticamente, aguardando sua confirmação
  origem TEXT,                             -- de onde veio a sugestão (evita duplicar)
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  cor TEXT                                 -- cor na Agenda (vazio = azul, padrão do app)
);
CREATE INDEX IF NOT EXISTS ix_lembretes_data ON lembretes(data_hora);
CREATE UNIQUE INDEX IF NOT EXISTS ux_lembretes_origem ON lembretes(origem);

CREATE TABLE IF NOT EXISTS notificacoes (
  id SERIAL PRIMARY KEY,
  tipo TEXT NOT NULL,
  titulo TEXT NOT NULL,
  mensagem TEXT,
  link TEXT,
  lida INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);

CREATE TABLE IF NOT EXISTS audiencias (
  id SERIAL PRIMARY KEY,
  numero_processo TEXT,                    -- 20 dígitos (opcional)
  sei TEXT,
  titulo TEXT,                             -- partes / apelido
  data TEXT NOT NULL,                      -- AAAA-MM-DD
  hora TEXT,                               -- HH:MM
  descricao TEXT,                          -- tipo / local / link
  observacoes TEXT,
  antecedencia_min INTEGER NOT NULL DEFAULT 1440,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);
CREATE INDEX IF NOT EXISTS ix_audiencias_data ON audiencias(data);

CREATE TABLE IF NOT EXISTS anotacoes (
  id SERIAL PRIMARY KEY,
  titulo TEXT NOT NULL,
  numero_processo TEXT,                    -- 20 dígitos (opcional)
  sei TEXT,
  categoria TEXT,                          -- tipo de ação / assunto (subdivisão)
  etiquetas TEXT,                          -- separadas por vírgula
  texto TEXT,
  fixada INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  atualizado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);

CREATE TABLE IF NOT EXISTS fluxos (
  id SERIAL PRIMARY KEY,
  titulo TEXT NOT NULL,
  categoria TEXT,                          -- assunto (subdivisão)
  passos TEXT,                             -- um passo por linha
  texto TEXT,                              -- regras, observações, exceções
  referencias TEXT,                        -- base legal, normativos, links, SEI modelo
  favorito INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  atualizado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);

CREATE TABLE IF NOT EXISTS calendarios_externos (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  url TEXT NOT NULL,
  cor TEXT NOT NULL DEFAULT '#16a085',
  ativo INTEGER NOT NULL DEFAULT 1,
  ultima_sync TEXT,
  erro TEXT,
  total_eventos INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);

CREATE TABLE IF NOT EXISTS eventos_externos (
  id SERIAL PRIMARY KEY,
  calendario_id INTEGER NOT NULL REFERENCES calendarios_externos(id) ON DELETE CASCADE,
  uid TEXT,
  inicio TEXT NOT NULL,          -- ISO UTC, ou AAAA-MM-DD quando é de dia inteiro
  fim TEXT NOT NULL,             -- idem (dia inteiro: exclusivo)
  dia_inteiro INTEGER NOT NULL DEFAULT 0,
  titulo TEXT NOT NULL,
  local TEXT
);
CREATE INDEX IF NOT EXISTS idx_eventos_externos_inicio ON eventos_externos (inicio);

CREATE TABLE IF NOT EXISTS prazos (
  id SERIAL PRIMARY KEY,
  processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,               -- ato a praticar (ex.: Contestação, Informações, Contrarrazões)
  data_inicio TEXT,                      -- data da intimação/ciência (AAAA-MM-DD)
  quantidade INTEGER,                    -- prazo em dias (já com eventual dobro)
  unidade TEXT NOT NULL DEFAULT 'uteis', -- uteis | corridos
  vencimento TEXT NOT NULL,              -- último dia (AAAA-MM-DD)
  observacao TEXT,
  situacao TEXT NOT NULL DEFAULT 'aberto', -- aberto | cumprido
  cumprido_em TEXT,
  avisos_enviados TEXT NOT NULL DEFAULT '', -- ex.: '5,2' (dias úteis antes já avisados)
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  atualizado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);
CREATE INDEX IF NOT EXISTS ix_prazos_vencimento ON prazos (situacao, vencimento);
CREATE INDEX IF NOT EXISTS ix_prazos_processo ON prazos (processo_id);

CREATE TABLE IF NOT EXISTS recursos (
  id SERIAL PRIMARY KEY,
  processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  numero TEXT NOT NULL,                    -- 20 dígitos (CNJ)
  tipo TEXT,                               -- agravo_instrumento, apelacao, ...
  observacao TEXT,
  tribunal TEXT, orgao TEXT, classe TEXT, assunto TEXT,
  ultima_verificacao TEXT, erro_verificacao TEXT,
  pje_situacao TEXT, pje_em TEXT, pje_verificado_em TEXT,
  eproc_situacao TEXT, eproc_em TEXT, eproc_verificado_em TEXT,
  datajud_em TEXT, datajud_pendente INTEGER NOT NULL DEFAULT 0, datajud_tentativa TEXT,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  UNIQUE (processo_id, numero)
);
CREATE INDEX IF NOT EXISTS ix_recursos_numero ON recursos(numero);

CREATE TABLE IF NOT EXISTS config (
  chave TEXT PRIMARY KEY,
  valor TEXT
);

CREATE TABLE IF NOT EXISTS sessoes (
  token TEXT PRIMARY KEY,
  expira_em TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  dados TEXT NOT NULL,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);
`;

// Migrações para bancos criados por versões anteriores (cada item roda uma única vez).
const MIGRACOES = [
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS datajud_em TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS datajud_pendente INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS datajud_tentativa TEXT;
   UPDATE processos SET datajud_em = ultima_verificacao
     WHERE datajud_em IS NULL AND EXISTS (SELECT 1 FROM andamentos an WHERE an.processo_id = processos.id);`,
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS pje_situacao TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS pje_em TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS pje_verificado_em TEXT;
   ALTER TABLE andamentos ADD COLUMN IF NOT EXISTS fonte TEXT;
   UPDATE andamentos SET fonte = 'datajud' WHERE fonte IS NULL;`,
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS eproc_situacao TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS eproc_em TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS eproc_verificado_em TEXT;
   CREATE TABLE IF NOT EXISTS avisos_eproc (
     id TEXT PRIMARY KEY, numero_processo TEXT, tipo TEXT, disponibilizado_em TEXT,
     criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL});`,
  `ALTER TABLE lembretes ADD COLUMN IF NOT EXISTS sugerido INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE lembretes ADD COLUMN IF NOT EXISTS origem TEXT;
   CREATE UNIQUE INDEX IF NOT EXISTS ux_lembretes_origem ON lembretes(origem);`,
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS liminar TEXT
     CHECK (liminar IN ('deferida','indeferida','nao_analisada','nao_requerida'));`,
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS cumprimento_situacao TEXT
     CHECK (cumprimento_situacao IN ('pendente','andamento','parcial','cumprida'));
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS cumprimento_prazo TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS cumprimento_responsavel TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS cumprimento_multa TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS cumprimento_data TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS cumprimento_cobranca_dias INTEGER NOT NULL DEFAULT 3;
   UPDATE processos SET cumprimento_situacao = 'pendente' WHERE liminar = 'deferida' AND cumprimento_situacao IS NULL;
   CREATE TABLE IF NOT EXISTS providencias (
     id SERIAL PRIMARY KEY,
     processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
     data TEXT NOT NULL, descricao TEXT NOT NULL,
     criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL});
   CREATE INDEX IF NOT EXISTS ix_providencias_processo ON providencias(processo_id, data DESC);`,
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS sei TEXT;
   ALTER TABLE providencias ADD COLUMN IF NOT EXISTS hora TEXT;
   ALTER TABLE providencias ADD COLUMN IF NOT EXISTS categoria TEXT;
   UPDATE providencias SET categoria = 'cumprimento' WHERE categoria IS NULL;`,
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS audiencia_data TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS audiencia_hora TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS audiencia_descricao TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS audiencia_antecedencia_min INTEGER NOT NULL DEFAULT 1440;`,
  `CREATE TABLE IF NOT EXISTS anotacoes (
     id SERIAL PRIMARY KEY, titulo TEXT NOT NULL, numero_processo TEXT, sei TEXT, etiquetas TEXT, texto TEXT,
     fixada INTEGER NOT NULL DEFAULT 0,
     criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
     atualizado_em TEXT NOT NULL DEFAULT ${AGORA_SQL});`,
  `ALTER TABLE anotacoes ADD COLUMN IF NOT EXISTS categoria TEXT;`,
  // Audiências passam a ter menu próprio: transfere as que estavam no cadastro do processo (com o lembrete).
  `CREATE TABLE IF NOT EXISTS audiencias (
     id SERIAL PRIMARY KEY, numero_processo TEXT, sei TEXT, titulo TEXT, data TEXT NOT NULL, hora TEXT,
     descricao TEXT, observacoes TEXT, antecedencia_min INTEGER NOT NULL DEFAULT 1440,
     criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL});
   CREATE INDEX IF NOT EXISTS ix_audiencias_data ON audiencias(data);
   ALTER TABLE audiencias ADD COLUMN IF NOT EXISTS processo_antigo INTEGER;
   INSERT INTO audiencias (numero_processo, sei, titulo, data, hora, descricao, antecedencia_min, processo_antigo)
     SELECT numero, sei, titulo, audiencia_data, audiencia_hora, audiencia_descricao, audiencia_antecedencia_min, id
     FROM processos WHERE audiencia_data IS NOT NULL;
   UPDATE lembretes SET origem = 'aud|' || a.id
     FROM audiencias a WHERE a.processo_antigo IS NOT NULL AND lembretes.origem = 'audiencia|' || a.processo_antigo;
   UPDATE processos SET audiencia_data = NULL, audiencia_hora = NULL, audiencia_descricao = NULL WHERE audiencia_data IS NOT NULL;`,
  // Fluxos e orientações de trabalho.
  `CREATE TABLE IF NOT EXISTS fluxos (
  id SERIAL PRIMARY KEY,
  titulo TEXT NOT NULL,
  categoria TEXT,                          -- assunto (subdivisão)
  passos TEXT,                             -- um passo por linha
  texto TEXT,                              -- regras, observações, exceções
  referencias TEXT,                        -- base legal, normativos, links, SEI modelo
  favorito INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  atualizado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);`,
  // Acompanhamento diário e "próximo passo".
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS acompanhamento_diario INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS proximo_passo TEXT;`,
  // Consulta periódica aos autos (substitui o resumo diário).
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS proxima_consulta TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS consulta_intervalo INTEGER NOT NULL DEFAULT 7;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS ultima_consulta TEXT;`,
  // Recursos vinculados ao processo (monitorados junto com ele).
  `CREATE TABLE IF NOT EXISTS recursos (
  id SERIAL PRIMARY KEY,
  processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  numero TEXT NOT NULL,                    -- 20 dígitos (CNJ)
  tipo TEXT,                               -- agravo_instrumento, apelacao, ...
  observacao TEXT,
  tribunal TEXT, orgao TEXT, classe TEXT, assunto TEXT,
  ultima_verificacao TEXT, erro_verificacao TEXT,
  pje_situacao TEXT, pje_em TEXT, pje_verificado_em TEXT,
  eproc_situacao TEXT, eproc_em TEXT, eproc_verificado_em TEXT,
  datajud_em TEXT, datajud_pendente INTEGER NOT NULL DEFAULT 0, datajud_tentativa TEXT,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  UNIQUE (processo_id, numero)
);
CREATE INDEX IF NOT EXISTS ix_recursos_numero ON recursos(numero);
   ALTER TABLE andamentos ADD COLUMN IF NOT EXISTS recurso_id INTEGER;
   ALTER TABLE publicacoes ADD COLUMN IF NOT EXISTS recurso_id INTEGER;`,
  // Tipo de demanda (classificação no menu). O preenchimento pela classe é feito no código.
  `ALTER TABLE processos ADD COLUMN IF NOT EXISTS tipo_demanda TEXT;
   ALTER TABLE processos ADD COLUMN IF NOT EXISTS classe TEXT;
   UPDATE processos SET tipo_demanda = CASE
       WHEN translate(lower(classe), 'áàãâéêíóôõúç', 'aaaaeeiooouc') LIKE '%mandado de seguranca%' THEN 'mandado_seguranca'
       WHEN translate(lower(classe), 'áàãâéêíóôõúç', 'aaaaeeiooouc') LIKE '%acao civil publica%' THEN 'acao_civil_publica'
       WHEN translate(lower(classe), 'áàãâéêíóôõúç', 'aaaaeeiooouc') LIKE '%acao popular%' THEN 'acao_popular'
       WHEN translate(lower(classe), 'áàãâéêíóôõúç', 'aaaaeeiooouc') LIKE '%procedimento comum%' THEN 'acao_comum'
     END
   WHERE tipo_demanda IS NULL AND classe IS NOT NULL;`,
  // Calendários do iPhone (link público .ics), somente leitura.
  `CREATE TABLE IF NOT EXISTS calendarios_externos (
  id SERIAL PRIMARY KEY,
  nome TEXT NOT NULL,
  url TEXT NOT NULL,
  cor TEXT NOT NULL DEFAULT '#8e44ad',
  ativo INTEGER NOT NULL DEFAULT 1,
  ultima_sync TEXT,
  erro TEXT,
  total_eventos INTEGER NOT NULL DEFAULT 0,
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);

CREATE TABLE IF NOT EXISTS eventos_externos (
  id SERIAL PRIMARY KEY,
  calendario_id INTEGER NOT NULL REFERENCES calendarios_externos(id) ON DELETE CASCADE,
  uid TEXT,
  inicio TEXT NOT NULL,          -- ISO UTC, ou AAAA-MM-DD quando é de dia inteiro
  fim TEXT NOT NULL,             -- idem (dia inteiro: exclusivo)
  dia_inteiro INTEGER NOT NULL DEFAULT 0,
  titulo TEXT NOT NULL,
  local TEXT
);
CREATE INDEX IF NOT EXISTS idx_eventos_externos_inicio ON eventos_externos (inicio);`,
  // Cor dos compromissos (azul = trabalho, padrão) e calendários do iPhone em verde (pessoais).
  `ALTER TABLE lembretes ADD COLUMN IF NOT EXISTS cor TEXT;
   UPDATE calendarios_externos SET cor = '#16a085';`,
  // Prazos processuais registrados nos processos (com avisos 5, 2 e 1 dia útil antes e no dia).
  `CREATE TABLE IF NOT EXISTS prazos (
  id SERIAL PRIMARY KEY,
  processo_id INTEGER NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  descricao TEXT NOT NULL,               -- ato a praticar (ex.: Contestação, Informações, Contrarrazões)
  data_inicio TEXT,                      -- data da intimação/ciência (AAAA-MM-DD)
  quantidade INTEGER,                    -- prazo em dias (já com eventual dobro)
  unidade TEXT NOT NULL DEFAULT 'uteis', -- uteis | corridos
  vencimento TEXT NOT NULL,              -- último dia (AAAA-MM-DD)
  observacao TEXT,
  situacao TEXT NOT NULL DEFAULT 'aberto', -- aberto | cumprido
  cumprido_em TEXT,
  avisos_enviados TEXT NOT NULL DEFAULT '', -- ex.: '5,2' (dias úteis antes já avisados)
  criado_em TEXT NOT NULL DEFAULT ${AGORA_SQL},
  atualizado_em TEXT NOT NULL DEFAULT ${AGORA_SQL}
);
CREATE INDEX IF NOT EXISTS ix_prazos_vencimento ON prazos (situacao, vencimento);
CREATE INDEX IF NOT EXISTS ix_prazos_processo ON prazos (processo_id);`,
];

/** Cria as tabelas (se preciso) e aplica as migrações pendentes. `exec` roda SQL sem parâmetros. */
async function prepararEsquema(exec, consultar, tabelasExistem) {
  if (!tabelasExistem) {
    await exec(SCHEMA);
    await exec(`INSERT INTO config (chave, valor) VALUES ('schema_versao', '${MIGRACOES.length}') ON CONFLICT (chave) DO NOTHING`);
    return;
  }
  const linhas = await consultar("SELECT valor FROM config WHERE chave = 'schema_versao'");
  const versao = Number(linhas[0]?.valor || 0);
  for (let i = versao; i < MIGRACOES.length; i++) {
    await exec(MIGRACOES[i]);
    await exec(
      `INSERT INTO config (chave, valor) VALUES ('schema_versao', '${i + 1}') ON CONFLICT (chave) DO UPDATE SET valor = excluded.valor`,
    );
  }
}

/** Troca os marcadores "?" por $1, $2... (o SQL do app não usa "?" dentro de textos). */
function converter(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

function normalizarParametros(params) {
  return params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));
}

function criarApi(executar, fechar) {
  const api = {
    /** Executa e devolve { rows, rowCount }. */
    run: (sql, ...params) => executar(converter(sql), normalizarParametros(params)),
    /** Devolve todas as linhas. */
    all: async (sql, ...params) => (await api.run(sql, ...params)).rows,
    /** Devolve a primeira linha (ou undefined). */
    get: async (sql, ...params) => (await api.run(sql, ...params)).rows[0],
    /** Devolve o primeiro valor da primeira linha. */
    valor: async (sql, ...params) => {
      const linha = await api.get(sql, ...params);
      return linha ? Object.values(linha)[0] : undefined;
    },
    close: fechar,
  };
  return api;
}

export function urlDoBanco(env = process.env) {
  if (env.DATABASE_URL || env.POSTGRES_URL) return env.DATABASE_URL || env.POSTGRES_URL;
  // Integrações da Vercel podem usar um prefixo (ex.: STORAGE_POSTGRES_URL).
  const chave = Object.keys(env).find((k) => /(^|_)(POSTGRES_URL|DATABASE_URL)$/.test(k) && env[k]);
  return chave ? env[chave] : '';
}

/** Remove parâmetros extras da URL (ex.: "supa=..." da integração Supabase), mantendo só o sslmode. */
export function limparUrl(url) {
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) if (k !== 'sslmode') u.searchParams.delete(k);
  return u.toString();
}

async function abrirPostgres(urlOriginal) {
  const url = limparUrl(urlOriginal);
  const { default: postgres } = await import('postgres');
  const sql = postgres(url, {
    prepare: false, // compatível com poolers (Supabase/Neon em modo transação)
    // Uma consulta por vez em cada conexão: o pooler do Supabase (modo transação)
    // pode travar quando várias consultas são enviadas em sequência na mesma conexão.
    max_pipeline: 1,
    max: Number(process.env.DB_MAX_CONEXOES || 5),
    idle_timeout: 20,
    connect_timeout: 15,
    onnotice: () => {},
    ssl: /localhost|127\.0\.0\.1/.test(url) || /sslmode=disable/.test(url) ? false : 'require',
  });
  // Cria as tabelas só na primeira vez (deixa as partidas a frio da Vercel mais rápidas).
  const [{ existe }] = await sql.unsafe("SELECT to_regclass('public.push_subscriptions') IS NOT NULL AS existe");
  await prepararEsquema((t) => sql.unsafe(t), async (t) => [...(await sql.unsafe(t))], existe);
  return criarApi(
    async (texto, params) => {
      const r = await sql.unsafe(texto, params);
      return { rows: [...r], rowCount: r.count ?? r.length };
    },
    () => sql.end({ timeout: 5 }),
  );
}

async function abrirPglite(pasta) {
  const { PGlite } = await import('@electric-sql/pglite');
  if (pasta && pasta !== ':memory:') fs.mkdirSync(pasta, { recursive: true });
  const pg = pasta && pasta !== ':memory:' ? new PGlite(pasta) : new PGlite();
  const { rows } = await pg.query("SELECT to_regclass('public.push_subscriptions') IS NOT NULL AS existe");
  await prepararEsquema((t) => pg.exec(t), async (t) => (await pg.query(t)).rows, rows[0].existe);
  // O PGlite atende uma consulta por vez: enfileira para evitar disputas.
  let fila = Promise.resolve();
  return criarApi(
    (texto, params) => {
      const p = fila.then(async () => {
        const r = await pg.query(texto, params);
        return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
      });
      fila = p.catch(() => {});
      return p;
    },
    () => pg.close(),
  );
}

/**
 * Abre o banco. `destino` pode ser uma URL postgres://..., ':memory:' (testes) ou uma pasta (PGlite).
 * Sem argumento: usa DATABASE_URL/POSTGRES_URL se houver; senão, PGlite em DB_DIR (padrão ./dados/pg).
 */
export async function openDb(destino) {
  if (destino === undefined && !urlDoBanco() && process.env.VERCEL) {
    const err = new Error('Banco de dados não configurado: conecte um banco Postgres ao projeto na Vercel (aba Storage).');
    err.publico = true;
    throw err;
  }
  const alvo = destino ?? (urlDoBanco() || process.env.DB_DIR || './dados/pg');
  if (/^postgres(ql)?:\/\//.test(alvo)) return abrirPostgres(alvo);
  return abrirPglite(alvo);
}

export async function getConfig(db, chave, padrao = null) {
  const row = await db.get('SELECT valor FROM config WHERE chave = ?', chave);
  return row ? row.valor : padrao;
}

export async function setConfig(db, chave, valor) {
  await db.run(
    'INSERT INTO config (chave, valor) VALUES (?, ?) ON CONFLICT (chave) DO UPDATE SET valor = excluded.valor',
    chave,
    valor == null ? null : String(valor),
  );
}

export function agoraIso() {
  return new Date().toISOString();
}
