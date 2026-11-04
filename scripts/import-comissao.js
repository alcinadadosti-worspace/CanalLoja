// Importa a planilha de COMISSAO de um ciclo para o cadastro (Supabase), fazendo o
// mesmo que o botao "Confirmar import" do admin.html — mas com duas vantagens:
//
//  1. O carry-over do segmento IAF sai do SNAPSHOT FECHADO do ciclo anterior, que e
//     o resultado final. O admin usa o realizado das planilhas carregadas no
//     servidor, que podem estar defasadas (foi o caso: producao tinha o export de
//     07/08 de um ciclo que terminou em 09/08).
//  2. Nao existe o select de PDV que, em branco, cai no primeiro item da lista e
//     move a consultora de loja sem ninguem perceber. Aqui, sem PDV no cadastro, a
//     pessoa fica SEM pdv e e reportada.
//
// Uso (o xlsx nao esta no package.json — e dependencia so deste script, o servidor
// nao usa; instale sem sujar o manifesto se o require falhar):
//   npm install xlsx --no-save
//   node scripts/import-comissao.js "COMISSAO CICLO 12.xlsx"            -> simula
//   node scripts/import-comissao.js "COMISSAO CICLO 12.xlsx" --gravar   -> grava
//
// Opcoes (repetiveis, aceitam lista separada por virgula):
//   --pdv ANNY=24669   loja de quem ainda nao tem pdv no cadastro (ou mudou de loja)
//   --pausar DEISE     marca paused (ferias/licenca)
//   --reativar DEISE   tira o paused de quem voltou (a comissao traz o bloco dela)
// Os tres existem porque ajustar pelo admin DEPOIS do import e perigoso: ate o
// Render reiniciar, ele tem o cadastro velho em memoria e o POST /api/seller-metas
// grava esse cadastro velho por cima do que este script escreveu.
//
// ATENCAO: o .env local aponta pro Supabase de PRODUCAO. Depois de gravar, o
// servidor do Render so enxerga as metas novas apos reiniciar (ele cacheia em
// memoria no boot) — qualquer deploy serve.
require('dotenv').config({ override: true });
const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const supa = require(path.join(ROOT, 'lib/supabase.js'));

global.window = {};
eval(fs.readFileSync(path.join(ROOT, 'public/comissao-parser.js'), 'utf8'));
const P = global.window.ComissaoParser;

const arquivo = process.argv[2];
const GRAVAR = process.argv.includes('--gravar');
if (!arquivo) { console.error('uso: node scripts/import-comissao.js <planilha.xlsx> [--gravar]'); process.exit(1); }

const norm = (s) => String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

const valoresDe = (flag) => process.argv
  .flatMap((a, i) => (a === flag && process.argv[i + 1] ? process.argv[i + 1].split(',') : []))
  .map(s => s.trim()).filter(Boolean);
// Espelha STORE_OPTIONS do admin.html: pdv fora desta lista cai no primeiro item do
// select de la e muda a pessoa de loja no proximo import pelo admin.
const PDV_VALIDOS = [...P.PDVS, 'digital', 'gerente_norte', 'gerente_sul', 'gerente_digital', 'gerente_palmeira'];
const PDV_MANUAL = {};
for (const par of valoresDe('--pdv')) {
  const [n, pdv] = par.split('=').map(s => (s || '').trim());
  if (!n || !PDV_VALIDOS.includes(pdv)) {
    console.error(`--pdv "${par}" invalido: use NOME=PDV, com PDV em ${PDV_VALIDOS.join(', ')}`);
    process.exit(1);
  }
  PDV_MANUAL[norm(n)] = pdv;
}
const PAUSAR = valoresDe('--pausar').map(norm);
const REATIVAR = valoresDe('--reativar').map(norm);

// Metas que, se o bloco da pessoa NESTE ciclo nao trouxer, sao APAGADAS em vez de
// preservadas. O merge do cadastro guarda a chave ausente, entao a meta do ciclo
// anterior sobrevive e o painel compara a venda de hoje com um alvo velho, calado —
// foi o que aconteceu no ciclo 13: as consultoras de servico perderam a linha
// RECEITA (passaram a comissionar por servicos/conversao/P.M.C) e continuariam com a
// receita do 12, que ainda entraria na soma da meta da loja.
//
// `resgate` e `idCliente` entraram na lista no ciclo 14. No cadastro eles funcionam
// como CHAVE do IAF — iafCalcFor so pontua o indicador se a consultora tem o campo
// (o alvo em si e global) — entao um resgate esquecido do ciclo passado nao vira meta
// errada: vira IAF inventado. Foi o caso da ELIENE, que virou consultora de servico
// no 14 e ficou com os dois do 13; ela apareceria com segmento enquanto a JOANA, mesmo
// papel e mesmo bloco na planilha, aparecia "sem IAF neste ciclo". Note que a BRUNA
// SOARES e de servico e TEM os dois na comissao do 14 — isso e da planilha, nao
// residuo, e por isso a regra tem que ser "o que o bloco DELA trouxe", nunca por papel.
// `conversao` e `pmc` entraram pelo mesmo motivo, de cima para baixo: a SHAYANE voltou
// a ser de loja e carregava as duas do tempo de servico. Hoje nao pontuam
// (METAS_FUTURAS), mas viram meta fantasma no dia em que passarem a medir.
//
// A lista segue curta DE PROPOSITO. `boletoMedio` e `itensBoleto` ficam de fora porque a
// planilha some com essas linhas o tempo todo sem que a meta deixe de valer (o ciclo
// 12 tirou BOLETO MEDIO de quase todo bloco); apaga-las zerava a meta de 4 lojas.
// `nps` tambem fica de fora: no cadastro da consultora ele e o realizado que o admin
// digita a mao. `iafSegment`, `pdv`, `paused` e `slackId` sao cadastro, nao meta.
const CAMPOS_META = ['receita', 'skin', 'resgate', 'idCliente', 'conversao', 'pmc'];

// Casa o nome curto da comissao ("CECÍLIA") com o nome canonico do snapshot
// ("MARIA CICILIA BRITO VEIGA"): todos os tokens do curto tem que aparecer no
// completo. So aceita resposta unica — homonimo fica de fora e e reportado.
const ALIAS = { CECILIA: 'CICILIA', JOANA: 'JOANNA', CAROL: 'CAROLINE', TAINA: 'TAYNA', ALEXIA: 'ALEXIA', TACIANE: 'TACIANE' };
// pdvEsperado desempata homonimo: existem duas BRUNA (Palmeira e Coruripe) e o
// nome curto sozinho casa com as duas. O PDV vem do cadastro.
function casaCanonico(nomeCurto, canonicos, consultoras, pdvEsperado) {
  const base = norm(nomeCurto);
  const alvo = ALIAS[base] || base;
  const toks = alvo.split(/\s+/).filter(Boolean);
  const daLoja = (lista) => {
    if (lista.length <= 1 || !pdvEsperado) return lista;
    const f = lista.filter(c => consultoras[c]?.pdv === pdvEsperado);
    return f.length ? f : lista;
  };
  let hits = daLoja(canonicos.filter(c => {
    const ct = c.split(/\s+/).filter(Boolean);
    return toks.every((t, i) => ct[i] === t) || toks.every(t => ct.includes(t));
  }));
  if (hits.length === 1) return hits[0];
  hits = daLoja(canonicos.filter(c => c.split(/\s+/)[0] === toks[0]));
  return hits.length === 1 ? hits[0] : null;
}

(async () => {
  const cadastro = await supa.getSellerMetas();
  const storeMetas = await supa.getStoreMetas();
  const historico = await supa.getHistorico();

  const { metas, globais, leads, abasVazias, descartados } = P.parseComissaoWorkbook(XLSX, XLSX.readFile(arquivo));
  console.log(`comissao: ${arquivo}`);
  console.log(`  ${Object.keys(metas).length} pessoas · responsaveis: ${leads.length ? leads.join(', ') : 'nenhuma'}`);
  console.log(`  globais: ${JSON.stringify(globais)}\n`);
  // Bloco congelado de ciclo passado (ver BLOCOS CONGELADOS no parser). Listar sempre:
  // se um dia a planilha der meta de loja de verdade a uma consultora de servico, e
  // aqui que aparece.
  if (descartados.length) {
    console.log('BLOCOS DESCARTADOS (congelados de ciclo passado):');
    for (const d of descartados) {
      const campos = Object.entries(d.metas).slice(0, 5)
        .map(([k, v]) => `${k}=${Math.round(v * 100) / 100}`).join(' ');
      console.log(`  ${d.nome.padEnd(12)} ${d.aba.padEnd(24)} ${d.motivo.padEnd(42)} ${campos}`);
    }
    console.log('');
  }

  // Aba existe e nao devolveu ninguem = layout mudou nela. Gravar assim monta um
  // cadastro pela metade e derruba a meta das lojas de quem ficou de fora — para
  // aqui, porque a diferenca nao aparece em nenhum outro lugar.
  if (abasVazias && abasVazias.length) {
    console.error(`ABORTADO: nenhuma pessoa saiu da(s) aba(s) ${abasVazias.join(', ')} — o layout mudou.`);
    process.exit(1);
  }

  // --- carry-over do IAF: usa o ultimo ciclo FECHADO do historico ---
  // `fechado` no JSON e o valor congelado no dia em que o snapshot foi gravado —
  // quem grava o ciclo 13 nao volta para marcar o 12 como fechado. O painel
  // recalcula na leitura (loadHistorico, public/index.html) e aqui tem que ser a
  // mesma regra: sem isso o carry-over salta para um ciclo velho em silencio (o
  // ciclo 14 pegou o segmento do 11 porque o 12 ficou com fechado:false gravado).
  const hojeISO = (() => { const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
  const jaFechou = (s) => (s.fim ? hojeISO > s.fim : !!s.fechado);
  const fechados = Object.values(historico).filter(jaFechou).sort((a, b) => a.ciclo - b.ciclo);
  const ultimo = fechados[fechados.length - 1];
  const canonicos = ultimo ? Object.keys(ultimo.consultoras || {}) : [];
  console.log(`carry-over do segmento IAF: ciclo ${ultimo ? ultimo.ciclo : '?'} (fechado, ${canonicos.length} consultoras)`);

  const carry = {}, semCarry = [];
  for (const nome of Object.keys(metas)) {
    if (P.NAO_E_PESSOA.test(nome)) continue;
    const can = casaCanonico(nome, canonicos, ultimo ? ultimo.consultoras : {}, cadastro[nome]?.pdv);
    const pct = can ? ultimo.consultoras[can]?.iafPct : null;
    if (pct == null) { semCarry.push(nome); continue; }
    carry[nome] = pct;
  }
  console.log(`  casaram: ${Object.keys(carry).length} · sem segmento do ciclo anterior: ${semCarry.join(', ') || 'nenhuma'}\n`);

  // --- monta o cadastro novo ---
  const sellerMetas = {}, semPdv = [], pdvManual = [], pdvDigital = [];
  for (const [nome, m] of Object.entries(metas)) {
    if (P.NAO_E_PESSOA.test(nome)) continue;          // rotulo de papel, nao e pessoa
    // A aba digital nao diz loja porque o canal atende todas: pdv 'digital', como a
    // Juliene sempre teve. Sem isto as tres digitais do ciclo 15 entravam sem pdv.
    let pdv = (cadastro[nome] && cadastro[nome].pdv) || '';
    if (PDV_MANUAL[norm(nome)]) { pdv = PDV_MANUAL[norm(nome)]; pdvManual.push(`${nome}=${pdv}`); }
    else if (!pdv && m.papel === 'digital') { pdv = 'digital'; pdvDigital.push(nome); }
    if (!pdv) semPdv.push(nome);
    sellerMetas[nome] = { ...m, pdv };
    if (carry[nome] != null) sellerMetas[nome].iafSegment = carry[nome];
  }
  // Nome digitado errado na linha de comando nao pode passar calado: a pessoa
  // ficaria sem loja (ou ativa) e o dry-run pareceria certo.
  const todos = [...new Set([...Object.keys(cadastro), ...Object.keys(sellerMetas)])];
  const pausar = PAUSAR.map(n => [n, todos.find(k => norm(k) === n)]);
  const reativar = REATIVAR.map(n => [n, todos.find(k => norm(k) === n)]);
  const semDono = [
    ...Object.keys(PDV_MANUAL).filter(n => !Object.keys(sellerMetas).some(k => norm(k) === n)).map(n => `--pdv ${n}`),
    ...pausar.filter(([, k]) => !k).map(([n]) => `--pausar ${n}`),
    ...reativar.filter(([, k]) => !k).map(([n]) => `--reativar ${n}`),
  ];
  if (semDono.length) {
    console.error(`ABORTADO: ninguem com esse nome nesta comissao/cadastro: ${semDono.join(', ')}`);
    process.exit(1);
  }
  if (pdvManual.length) console.log(`PDV da linha de comando: ${pdvManual.join(', ')}`);
  if (pdvDigital.length) console.log(`PDV 'digital' (aba Consultor Loja digital): ${pdvDigital.join(', ')}`);
  if (pausar.length) console.log(`PAUSADAS (paused: true): ${pausar.map(([, k]) => k).join(', ')}`);
  if (reativar.length) console.log(`REATIVADAS (paused: false): ${reativar.map(([, k]) => `${k}${cadastro[k]?.paused ? '' : ' (ja estava ativa)'}`).join(', ')}`);
  // Pausada com bloco novo na comissao costuma ser quem voltou e ninguem reativou: a
  // meta dela entra na da loja, mas ela fica fora dos alertas.
  const aindaPausadas = Object.keys(sellerMetas).filter(n => cadastro[n]?.paused && !reativar.some(([, k]) => k === n));
  if (aindaPausadas.length) console.log(`seguem PAUSADAS no cadastro, com bloco nesta comissao: ${aindaPausadas.join(', ')}`);
  if (semPdv.length) console.log(`SEM PDV no cadastro (ficam sem loja ate voce ajustar): ${semPdv.join(', ')}`);
  console.log('');

  // Campo que a pessoa tinha no cadastro e que o bloco DELA neste ciclo nao traz:
  // some. Ver CAMPOS_META — so vale para quem esta nesta comissao; quem ficou de
  // fora dela nao e tocado.
  const limpar = {};
  for (const nome of Object.keys(sellerMetas)) {
    const fora = CAMPOS_META.filter(c => cadastro[nome]?.[c] != null && sellerMetas[nome][c] == null);
    if (fora.length) limpar[nome] = fora;
  }
  // Mudanca de MODELO atinge uma pessoa ou um punhado (a Eliene virou consultora de
  // servico). Campo que some da rede INTEIRA de uma vez e outra coisa: o layout da aba
  // mudou e o parser deixou de achar a linha — mesmo estrago silencioso de
  // `abasVazias`, so que por indicador. Para aqui em vez de apagar a meta de todo mundo.
  const pessoas = Object.keys(sellerMetas).length;
  const emMassa = CAMPOS_META
    .map(c => [c, Object.values(limpar).filter(cs => cs.includes(c)).length])
    .filter(([, n]) => n > pessoas / 2);
  if (emMassa.length && !process.argv.includes('--forcar-limpeza')) {
    console.error(`\nABORTADO: ${emMassa.map(([c, n]) => `"${c}" sumiu de ${n} das ${pessoas} pessoas`).join(', ')}.`);
    console.error('Isso e cara de layout mudado na aba, nao de modelo novo. Confira a planilha;');
    console.error('se a mudanca for real mesmo, repita com --forcar-limpeza.');
    process.exit(1);
  }

  if (Object.keys(limpar).length) {
    console.log('METAS APAGADAS (a comissao deste ciclo nao traz mais o indicador):');
    for (const [n, campos] of Object.entries(limpar)) {
      // Arredondar tudo para inteiro mentia justamente nos campos que entraram no
      // ciclo 14: resgate 0,52 e ID Cliente 1,15 saiam os dois como "1".
      const fmt = (v) => typeof v === 'number'
        ? v.toLocaleString('pt-BR', { maximumFractionDigits: Math.abs(v) < 100 ? 2 : 0 })
        : String(v);
      console.log(`  ${n.padEnd(16)}${campos.map(c => `${c}=${fmt(cadastro[n][c])}`).join(' · ')}`);
    }
    console.log('');
  }

  // Metas que a planilha ja traz e o app ainda nao mede (ver METAS_FUTURAS).
  const futuras = Object.entries(sellerMetas)
    .filter(([, m]) => P.METAS_FUTURAS.some(k => m[k] != null) && m.papel !== 'digital')
    .map(([n, m]) => `${n}: ${P.METAS_FUTURAS.filter(k => m[k] != null).map(k => `${k}=${m[k]}`).join(' ')}`);
  if (futuras.length) {
    console.log(`METAS FUTURAS gravadas, mas SEM realizado em nenhum relatorio (nao pontuam):\n  ${futuras.join('\n  ')}\n`);
  }

  // --- metas de loja derivadas, respeitando a trava ---
  const derivadas = P.derivarMetasDeLoja(sellerMetas);
  const NOMES = { '24303': 'Sao Sebastiao', '24617': 'Sustentavel', '24668': 'Palmeira',
                  '24669': 'Penedo', '24670': 'Coruripe', '24671': 'Teotonio' };
  const novasLojas = {}, travadas = [], zeradas = [];
  for (const [pdv, m] of Object.entries(derivadas)) {
    if (storeMetas[pdv]?.metaTravada === 'sim') { travadas.push(pdv); continue; }
    // Derivada ZERO nao e meta zero, e "ninguem daquela loja trouxe o indicador":
    // uma loja so com consultora de servico (que desde o ciclo 13 nao tem receita),
    // ou uma aba que mudou de layout e escondeu as consultoras. Gravar "0" apagaria a
    // meta da loja em silencio — preserva e reporta. Mesma regra do boleto medio.
    if (!m.receitaLoja || !m.skinLoja) zeradas.push(`${NOMES[pdv] || pdv} (${!m.receitaLoja ? 'receita' : 'skin'})`);
    novasLojas[pdv] = m;
  }
  if (zeradas.length) console.log(`\nDERIVADA ZERO — o valor anterior fica de pe: ${zeradas.join(', ')}`);

  console.log('META DE LOJA        atual      nova   variacao');
  for (const pdv of Object.keys(NOMES)) {
    const atual = Number(storeMetas[pdv]?.receitaLoja) || 0;
    if (travadas.includes(pdv)) { console.log(`  ${NOMES[pdv].padEnd(15)}${String(atual.toLocaleString('pt-BR')).padStart(9)}    TRAVADA (preservada)`); continue; }
    const nova = novasLojas[pdv] ? Math.round(novasLojas[pdv].receitaLoja) : 0;
    const v = atual ? Math.round((nova - atual) / atual * 100) : 0;
    console.log(`  ${NOMES[pdv].padEnd(15)}${String(atual.toLocaleString('pt-BR')).padStart(9)}${String(nova.toLocaleString('pt-BR')).padStart(10)}${String((v > 0 ? '+' : '') + v + '%').padStart(11)}`);
  }

  const preservados = Object.keys(cadastro).filter(n => !sellerMetas[n]);
  console.log(`\nno cadastro e fora desta comissao (mantidos como estao): ${preservados.join(', ') || 'ninguem'}`);
  const virouFalse = Object.entries(cadastro).filter(([n, d]) => d.storeLead && sellerMetas[n] && !sellerMetas[n].storeLead).map(([n]) => n);
  console.log(`deixam de ser responsaveis pela loja: ${virouFalse.join(', ') || 'ninguem'}`);

  // A meta do canal digital NAO sai do cadastro da consultora: o painel e a DM leem
  // as globais metaDigital* (ver index.html, montagem do bloco CANAL DIGITAL). Sem
  // atualizar aqui, elas ficavam congeladas no ciclo em que alguem digitou a mao —
  // o 14 chegou com receita 18.000 e BM 190 enquanto o app comparava com 17.000/200.
  // Escala: a global de conversao e em % inteiro e o parser devolve fracao.
  // Ate o ciclo 14 a aba digital tinha UMA pessoa. No 15 vieram tres blocos (LD,
  // JAYANE, RAYANE), cada um com a sua receita — e pegar o primeiro gravava 4.200 como
  // meta do canal inteiro. O painel compara a meta com o canal todo (linha TODOS do
  // relatorio), entao a receita e a SOMA. Conversao e BM sao taxa: so atualizam se
  // todas trouxerem o mesmo valor; se divergirem, a global fica como esta e avisa.
  // Le de `metas`, nao de `sellerMetas`: o LD (= Loja Digital) e vaga, nao pessoa —
  // fica fora do cadastro por NAO_E_PESSOA, mas a meta dele e parte da meta do canal.
  const gAtual = await supa.getMetas({});
  const digitais = Object.values(metas).filter(m => m.papel === 'digital');
  const gDigital = {}, digDivergente = [];
  const valorUnico = (campo, fmt) => {
    const vs = [...new Set(digitais.filter(m => m[campo] != null).map(m => fmt(m[campo])))];
    if (vs.length > 1) digDivergente.push(`${campo} (${vs.join(' / ')})`);
    return vs.length === 1 ? vs[0] : null;
  };
  if (digitais.some(m => m.receita != null)) {
    gDigital.metaDigitalReceita = String(Math.round(digitais.reduce((s, m) => s + (m.receita || 0), 0)));
  }
  const conv = valorUnico('conversao', v => String(Number((v * 100).toFixed(2))));
  if (conv != null) gDigital.metaDigitalConversao = conv;
  const bm = valorUnico('boletoMedio', v => String(Math.round(v)));
  if (bm != null) gDigital.metaDigitalBM = bm;
  const mudaram = Object.entries(gDigital).filter(([k, v]) => String(gAtual[k] ?? '') !== v);
  console.log(`\nMETA DO CANAL DIGITAL (${digitais.length} bloco(s), receita somada): ${!digitais.length ? 'nenhuma consultora digital nesta comissao' :
    (mudaram.length ? mudaram.map(([k, v]) => `${k} ${gAtual[k] ?? '-'} -> ${v}`).join(' · ') : 'sem mudanca')}`);
  if (digDivergente.length) console.log(`  divergem entre as digitais, global PRESERVADA: ${digDivergente.join(', ')}`);

  if (!GRAVAR) { console.log('\n[simulacao] nada foi gravado — rode com --gravar para aplicar'); return; }

  // --- grava ---
  // Merge como o servidor faz (chave ausente = chave preservada) e, DEPOIS, apaga os
  // campos de CAMPOS_META que a comissao deste ciclo nao trouxe. A gravacao e direta
  // no Supabase de proposito: o POST /api/seller-metas so faz merge e nao consegue
  // apagar campo.
  const cadNovo = { ...cadastro };
  for (const [n, m] of Object.entries(sellerMetas)) {
    cadNovo[n] = { ...(cadNovo[n] || {}), ...m };
    for (const c of (limpar[n] || [])) delete cadNovo[n][c];
  }
  for (const [, k] of pausar) cadNovo[k] = { ...(cadNovo[k] || {}), paused: true };
  for (const [, k] of reativar) cadNovo[k] = { ...(cadNovo[k] || {}), paused: false };
  await supa.saveSellerMetas(cadNovo);

  const stoNovo = { ...storeMetas };
  for (const [pdv, m] of Object.entries(novasLojas)) {
    // O spread preserva npsLoja/auditoriaLoja/metaTravada. Cada indicador so e
    // sobrescrito quando a comissao REALMENTE o trouxe (valor > 0) — ver "DERIVADA
    // ZERO" acima e o caso do boleto medio no ciclo 12, que removeu a linha BOLETO
    // MEDIO de quase todos os blocos e teria zerado a meta de 4 lojas.
    stoNovo[pdv] = { ...(stoNovo[pdv] || {}) };
    if (m.receitaLoja) stoNovo[pdv].receitaLoja = String(Math.round(m.receitaLoja));
    if (m.skinLoja) stoNovo[pdv].skinLoja = String(Math.round(m.skinLoja));
    if (m.boletoMedio) stoNovo[pdv].boletoMedio = String(m.boletoMedio);
  }
  await supa.saveStoreMetas(stoNovo);

  const MAP_GLOBAL = { prm: 'metaPRM', turbinado: 'metaTurbinado', idCliente: 'metaID',
                       resgate: 'metaResgate', nps: 'metaNPS', auditoria: 'metaAuditoria',
                       itensBoleto: 'metaItensBoleto' };
  const gNovo = { ...gAtual, ...gDigital };
  for (const [k, id] of Object.entries(MAP_GLOBAL)) if (globais[k] != null) gNovo[id] = String(globais[k]);
  await supa.saveMetas(gNovo);

  console.log(`\nGRAVADO: ${Object.keys(sellerMetas).length} consultoras · ${Object.keys(novasLojas).length} lojas · metas globais`);
  console.log('O servidor do Render so enxerga isto apos reiniciar (cacheia no boot).');
})().catch(e => { console.error('Falhou:', e.message); process.exit(1); });
