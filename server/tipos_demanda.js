// Tipo de demanda do processo (classificação própria do usuário, usada no menu e nos filtros).

export const TIPOS_DEMANDA = {
  mandado_seguranca: 'Mandado de Segurança',
  acao_sindicato: 'Ação Sindicato',
  acao_civil_publica: 'Ação Civil Pública',
  acao_popular: 'Ação Popular',
  acao_comum: 'Ação Comum',
};

function semAcento(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

/** Sugere o tipo a partir da classe processual (ex.: "Mandado de Segurança Cível"). "Ação Sindicato" não dá para deduzir. */
export function inferirTipoDemanda(classe) {
  const c = semAcento(classe);
  if (!c) return null;
  if (c.includes('mandado de seguranca')) return 'mandado_seguranca';
  if (c.includes('acao civil publica')) return 'acao_civil_publica';
  if (c.includes('acao popular')) return 'acao_popular';
  if (c.includes('procedimento comum')) return 'acao_comum';
  return null;
}

/** Preenche o tipo de demanda pela classe, só quando ainda não foi escolhido. */
export async function preencherTipoDemanda(db, processoId) {
  const p = await db.get('SELECT tipo_demanda, classe FROM processos WHERE id = ?', processoId);
  if (!p || p.tipo_demanda) return;
  const tipo = inferirTipoDemanda(p.classe);
  if (tipo) await db.run('UPDATE processos SET tipo_demanda = ? WHERE id = ? AND tipo_demanda IS NULL', tipo, processoId);
}
