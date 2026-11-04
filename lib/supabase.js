const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUCKET = 'planilhas';

let client = null;

function getClient() {
  if (!client && SUPABASE_URL && SUPABASE_KEY) {
    client = createClient(SUPABASE_URL, SUPABASE_KEY);
  }
  return client;
}

function isConfigured() {
  return !!(SUPABASE_URL && SUPABASE_KEY);
}

async function initBucket() {
  const sb = getClient();
  if (!sb) return;
  const { error } = await sb.storage.createBucket(BUCKET, { public: false });
  if (error && !error.message.includes('already exists')) {
    console.warn('[supabase] bucket error:', error.message);
  }
}

// O Storage entrega os downloads por CDN, e o upload grava cache-control de 1 hora
// por padrao: logo depois de gravar, download() devolvia a versao ANTERIOR. O import
// do ciclo 11 "conferiu" as metas do ciclo 10; o do 16 leu um historico sem o ciclo
// 15 recem-corrigido e herdaria o IAF errado — e um boot do Render logo apos um
// import podia restaurar o cadastro velho e regrava-lo no primeiro save do admin.
// Por isso: grava sem cache (SEM_CACHE) e le por URL assinada nova a cada leitura,
// que nunca bate no cache. Devolve { buf } ou { naoExiste: true }; erro real lanca.
const SEM_CACHE = '0';
const ehNaoEncontrado = (error) =>
  error && (String(error.statusCode) === '404' || /not found/i.test(error.message || ''));

async function baixarSemCache(key) {
  const sb = getClient();
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(key, 60);
  if (error || !data || !data.signedUrl) {
    if (ehNaoEncontrado(error)) return { naoExiste: true };
    throw error || new Error(`URL assinada vazia para ${key}`);
  }
  const res = await fetch(`${data.signedUrl}&t=${Date.now()}`);
  if (res.status === 404) return { naoExiste: true };
  if (!res.ok) throw new Error(`HTTP ${res.status} lendo ${key}`);
  return { buf: Buffer.from(await res.arrayBuffer()) };
}

async function uploadFile(key, bytes, meta) {
  const sb = getClient();
  if (!sb) return;
  const { error } = await sb.storage
    .from(BUCKET)
    .upload(key, bytes, {
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      upsert: true,
      cacheControl: SEM_CACHE,
    });
  if (error) throw error;
  const current = await loadJson('_files_meta.json') || {};
  current[key] = meta;
  await saveJson('_files_meta.json', current);
}

async function downloadFile(key) {
  const sb = getClient();
  if (!sb) return null;
  try {
    const r = await baixarSemCache(key);
    return r.buf || null;
  } catch (e) {
    return null;
  }
}

async function getFilesMeta() {
  return (await loadJson('_files_meta.json')) || {};
}

async function deleteAllFiles(keys) {
  const sb = getClient();
  if (!sb) return;
  const toRemove = [...keys, '_files_meta.json'];
  const { error } = await sb.storage.from(BUCKET).remove(toRemove);
  if (error) console.warn('[supabase] delete error:', error.message);
}

async function getMetas(defaults) {
  const stored = await loadJson('_metas.json');
  return stored || defaults;
}

async function saveMetas(metas) {
  await saveJson('_metas.json', metas);
}

async function loadJson(filename) {
  const sb = getClient();
  if (!sb) return null;
  let r;
  try {
    r = await baixarSemCache(filename);
  } catch (error) {
    // "Object not found" = arquivo legitimamente ausente (1a vez) -> null silencioso.
    // Qualquer OUTRO erro (rede/timeout/5xx) NAO pode ser tratado como "sem dados", senao o
    // caller carrega defaults e pode sobrescrever metas reais no Supabase. Loga alto e propaga.
    console.error(`[supabase] ERRO REAL lendo ${filename} (nao e "nao encontrado"):`, error.message || error);
    throw error;
  }
  if (r.naoExiste) return null;
  try {
    return JSON.parse(r.buf.toString('utf-8'));
  } catch (e) {
    console.error(`[supabase] JSON invalido em ${filename}:`, e.message);
    return null;
  }
}

async function saveJson(filename, obj) {
  const sb = getClient();
  if (!sb) return;
  const buf = Buffer.from(JSON.stringify(obj), 'utf-8');
  const { error } = await sb.storage
    .from(BUCKET)
    .upload(filename, buf, { contentType: 'application/json', upsert: true, cacheControl: SEM_CACHE });
  if (error) console.warn('[supabase] saveJson error:', error.message);
}

async function getStoreMetas() {
  return (await loadJson('_store_metas.json')) || {};
}

async function saveStoreMetas(data) {
  await saveJson('_store_metas.json', data);
}

async function getSellerMetas() {
  return (await loadJson('_seller_metas.json')) || {};
}

async function saveSellerMetas(data) {
  await saveJson('_seller_metas.json', data);
}

// Historico por ciclo: { "<n>": { ciclo, periodo, lojas, consultoras, ... } }.
// Arquivo unico (nao um por ciclo) — sao ~17 ciclos/ano, cabe folgado num JSON so
// e a aba Historico le tudo de uma vez.
async function getHistorico() {
  return (await loadJson('_historico.json')) || {};
}

async function saveHistorico(data) {
  await saveJson('_historico.json', data);
}

// Serie diaria: { "<ciclo>": { "<YYYY-MM-DD>": { "<pdv>": {receita, skin, servicos, boletos} } } }.
// É o ACUMULADO do ciclo ate aquele dia (uma foto por dia), nao o movimento do dia.
// Serve pra responder "no dia 10 de 21 a loja costuma estar em quantos % da meta?".
// Arquivo separado do _historico.json de proposito: o historico e lido inteiro a cada
// abertura da aba e nao pode engordar com ~21 pontos/ciclo x 6 lojas.
async function getSerieDiaria() {
  return (await loadJson('_serie_diaria.json')) || {};
}

async function saveSerieDiaria(data) {
  await saveJson('_serie_diaria.json', data);
}

module.exports = {
  isConfigured, initBucket,
  uploadFile, downloadFile, getFilesMeta, deleteAllFiles,
  getMetas, saveMetas,
  getStoreMetas, saveStoreMetas,
  getSellerMetas, saveSellerMetas,
  getHistorico, saveHistorico,
  getSerieDiaria, saveSerieDiaria,
};
