import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import makeWASocket, {
  useMultiFileAuthState,
  downloadMediaMessage,
  DisconnectReason,
  generateMessageIDV2,
} from '@whiskeysockets/baileys';
import { GoogleGenAI, Type } from '@google/genai';
import pino from 'pino';
import { AsyncLocalStorage } from 'node:async_hooks';
import { localizarCotas, normalizar, palavrasDoNome } from './alvos.js';

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// ID do grupo fechado entre você e seu pai
const ID_GRUPO_BOLAO = process.env.ID_GRUPO_BOLAO || '';

// Usa '/app/dados' no Volume do Railway ou a pasta local '.' no Windows
const PASTA_DADOS = process.env.PASTA_DADOS || '.';
if (!fs.existsSync(PASTA_DADOS)) {
  fs.mkdirSync(PASTA_DADOS, { recursive: true });
}

// --- BANCO DE DADOS SQLITE NATIVO ---
const db = new DatabaseSync(path.join(PASTA_DADOS, 'bolao.db'));
db.exec(`
  PRAGMA journal_mode = TRUNCATE;
  PRAGMA synchronous = NORMAL;
  PRAGMA temp_store = MEMORY;
  CREATE TABLE IF NOT EXISTS cotas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    valor_pago REAL NOT NULL,
    metodo TEXT NOT NULL,
    id_transacao TEXT,
    criado_em DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS config (
    chave TEXT PRIMARY KEY,
    valor TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS historico (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lista TEXT NOT NULL,
    estado TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mensagens_processadas (
    id TEXT PRIMARY KEY,
    criado_em INTEGER NOT NULL
  );
`);

// --- COTAS PENDENTES E LISTA DE TESTES ---
// Colunas novas, adicionadas sem apagar os dados atuais
for (const tabela of ['cotas', 'cotas_teste']) {
  const colunas = db.prepare(`PRAGMA table_info(${tabela})`).all().map((c) => c.name);
  if (colunas.length === 0) continue;
  if (!colunas.includes('pendente')) {
    db.exec(`ALTER TABLE ${tabela} ADD COLUMN pendente INTEGER NOT NULL DEFAULT 0`);
  }
  if (!colunas.includes('hash_arquivo')) {
    db.exec(`ALTER TABLE ${tabela} ADD COLUMN hash_arquivo TEXT`);
  }
}

const MARCA_PENDENTE = '🔴';
// Dentro de contextoTeste.run(true, ...) o bot lê e grava nas tabelas de teste
const contextoTeste = new AsyncLocalStorage();
const emTeste = () => contextoTeste.getStore() === true;
const tab = (nome) => (emTeste() ? `${nome}_teste` : nome);
// Quem decide a lista é o código, não a IA
const citaTeste = (texto) => /\btestes?\b/i.test(texto || '');
const testeAberto = () =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cotas_teste'").get());

function fecharTeste() {
  db.exec(`
    DROP TABLE IF EXISTS cotas_teste;
    DROP TABLE IF EXISTS config_teste;
    DELETE FROM historico WHERE lista = 'teste';
  `);
}

// A lista de testes começa como cópia da principal (cotas e cabeçalho)
function abrirTeste() {
  fecharTeste();
  db.exec(`
    CREATE TABLE cotas_teste (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nome TEXT NOT NULL,
      valor_pago REAL NOT NULL,
      metodo TEXT NOT NULL,
      id_transacao TEXT,
      criado_em DATETIME DEFAULT CURRENT_TIMESTAMP,
      pendente INTEGER NOT NULL DEFAULT 0,
      hash_arquivo TEXT
    );
    INSERT INTO cotas_teste (nome, valor_pago, metodo, id_transacao, criado_em, pendente, hash_arquivo)
      SELECT nome, valor_pago, metodo, id_transacao, criado_em, pendente, hash_arquivo FROM cotas ORDER BY id;
    CREATE TABLE config_teste (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
    INSERT INTO config_teste SELECT chave, valor FROM config;
  `);
}

// Configurações padrão persistidas no SQLite
const CONFIG_INICIAL = {
  modalidade: 'megasena',
  nome_exibicao: '',
  valor_cota: '25',
  pix: '6799614-5924',
  titular: 'MAURO NUNES MOTA',
  concurso_numero: '',
  concurso_data: '',
  concurso_premio: '',
  cabecalho_custom: '',
};

const stmtInitConfig = db.prepare('INSERT OR IGNORE INTO config (chave, valor) VALUES (?, ?)');
for (const [k, v] of Object.entries(CONFIG_INICIAL)) {
  stmtInitConfig.run(k, v);
}

function getConfig(chave) {
  const row = db.prepare(`SELECT valor FROM ${tab('config')} WHERE chave = ?`).get(chave);
  return row ? row.valor : CONFIG_INICIAL[chave] ?? '';
}

function setConfig(chave, valor) {
  db.prepare(
    `INSERT INTO ${tab('config')} (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor`
  ).run(chave, String(valor));
}

// --- BACKUP DO BANCO ---
const PASTA_BACKUP = path.join(PASTA_DADOS, 'backups');
const MAX_BACKUPS = 30;

function fazerBackup() {
  try {
    fs.mkdirSync(PASTA_BACKUP, { recursive: true });
    const carimbo = new Date().toISOString().replace(/[:.]/g, '-');
    const destino = path.join(PASTA_BACKUP, `bolao-${carimbo}.db`);
    if (!fs.existsSync(destino)) db.prepare('VACUUM INTO ?').run(destino);
    const antigos = fs.readdirSync(PASTA_BACKUP).filter((f) => f.endsWith('.db')).sort();
    for (const f of antigos.slice(0, -MAX_BACKUPS)) fs.unlinkSync(path.join(PASTA_BACKUP, f));
  } catch (err) {
    console.error('Erro ao fazer backup do banco:', err);
  }
}

// --- DESFAZER ---
const MAX_HISTORICO = 20;
const listaAtual = () => (emTeste() ? 'teste' : 'principal');

function capturarEstado() {
  return JSON.stringify({
    cotas: db.prepare(`SELECT * FROM ${tab('cotas')} ORDER BY id`).all(),
    config: db.prepare(`SELECT chave, valor FROM ${tab('config')} ORDER BY chave`).all(),
  });
}

function salvarHistorico(estado) {
  const lista = listaAtual();
  db.prepare('INSERT INTO historico (lista, estado) VALUES (?, ?)').run(lista, estado);
  db.prepare(
    `DELETE FROM historico WHERE lista = ? AND id NOT IN
       (SELECT id FROM historico WHERE lista = ? ORDER BY id DESC LIMIT ${MAX_HISTORICO})`
  ).run(lista, lista);
}

function desfazerUltimaAlteracao() {
  const item = db
    .prepare('SELECT id, estado FROM historico WHERE lista = ? ORDER BY id DESC LIMIT 1')
    .get(listaAtual());
  if (!item) return false;

  fazerBackup();
  const { cotas, config } = JSON.parse(item.estado);
  db.exec('BEGIN');
  try {
    db.exec(`DELETE FROM ${tab('cotas')}; DELETE FROM ${tab('config')};`);
    for (const cota of cotas) {
      const colunas = Object.keys(cota);
      db.prepare(
        `INSERT INTO ${tab('cotas')} (${colunas.join(', ')}) VALUES (${colunas.map(() => '?').join(', ')})`
      ).run(...Object.values(cota));
    }
    for (const { chave, valor } of config) setConfig(chave, valor);
    db.prepare('DELETE FROM historico WHERE id = ?').run(item.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return true;
}

// --- MENSAGENS JÁ TRATADAS (persistido para sobreviver a reinícios) ---
db.prepare('DELETE FROM mensagens_processadas WHERE criado_em < ?').run(Date.now() - 30 * 86_400_000);

// Retorna false se a mensagem já tinha sido registrada
function registrarMensagem(id) {
  return (
    db
      .prepare('INSERT OR IGNORE INTO mensagens_processadas (id, criado_em) VALUES (?, ?)')
      .run(id, Date.now()).changes > 0
  );
}

function getValorCotaAtual() {
  const val = parseFloat(getConfig('valor_cota'));
  return Number.isFinite(val) && val > 0 ? val : 25.0;
}

// --- INTEGRAÇÃO COM API OFICIAL DE LOTERIAS DA CAIXA ---
const MODALIDADES_CAIXA = {
  megasena: { slug: 'megasena', nome: 'MEGA SENA', especial: 'MEGA SENA DA VIRADA' },
  lotofacil: { slug: 'lotofacil', nome: 'LOTOFÁCIL', especial: 'LOTOFÁCIL DA INDEPENDÊNCIA' },
  quina: { slug: 'quina', nome: 'QUINA', especial: 'QUINA DE SÃO JOÃO' },
  diadesorte: { slug: 'diadesorte', nome: 'DIA DE SORTE', especial: 'DIA DE SORTE' },
  lotomania: { slug: 'lotomania', nome: 'LOTOMANIA', especial: 'LOTOMANIA' },
  duplasena: { slug: 'duplasena', nome: 'DUPLA SENA', especial: 'DUPLA DE PÁSCOA' },
  timemania: { slug: 'timemania', nome: 'TIMEMANIA', especial: 'TIMEMANIA' },
  maismilionaria: { slug: 'maismilionaria', nome: '+MILIONÁRIA', especial: '+MILIONÁRIA' },
};

const MESES_PT = ['JAN', 'FEV', 'MAR', 'ABR', 'MAI', 'JUN', 'JUL', 'AGO', 'SET', 'OUT', 'NOV', 'DEZ'];

function formatarDataCurtaCaixa(dataStr) {
  if (!dataStr) return '';
  const partes = dataStr.split('/');
  if (partes.length !== 3) return dataStr.toUpperCase();
  const dia = partes[0].padStart(2, '0');
  const mesIdx = parseInt(partes[1], 10) - 1;
  const ano = partes[2];
  return `${dia} ${MESES_PT[mesIdx] || partes[1]} ${ano}`;
}

function formatarPremioCaixa(valorNum) {
  const num = Number(valorNum);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000_000) {
    const bi = num / 1_000_000_000;
    return `${formatarReais(bi)} ${bi < 2 ? 'Bilhão' : 'Bilhões'}`;
  }
  if (num >= 1_000_000) {
    const mi = num / 1_000_000;
    return `${formatarReais(mi)} ${mi < 2 ? 'Milhão' : 'Milhões'}`;
  }
  return `R$ ${formatarReais(num)}`;
}

// Corrige prêmios gravados antes sem a divisão (ex: "130.000.000,00 Milhões")
function corrigirPremioSalvo() {
  const salvo = getConfig('concurso_premio');
  const achado = salvo.match(/^([\d.]+,\d{2}) (Milhões|Bilhões)$/);
  if (!achado) return;
  const numero = Number(achado[1].replace(/\./g, '').replace(',', '.'));
  if (numero >= 1_000_000) setConfig('concurso_premio', formatarPremioCaixa(numero));
}

// Ao mudar de loteria, os dados do concurso anterior não valem mais
function trocarModalidade(modKey) {
  if (getConfig('modalidade') !== modKey) {
    for (const chave of ['concurso_numero', 'concurso_data', 'concurso_premio']) setConfig(chave, '');
  }
  setConfig('modalidade', modKey);
}

async function sincronizarConcursoCaixa(modalidadeInput = null, forcarNomeEspecial = false) {
  const modKey =
    modalidadeInput && MODALIDADES_CAIXA[modalidadeInput]
      ? modalidadeInput
      : getConfig('modalidade') || 'megasena';

  const infoMod = MODALIDADES_CAIXA[modKey] || MODALIDADES_CAIXA.megasena;
  const urls = [
    `https://servicebus2.caixa.gov.br/portaldeloterias/api/${infoMod.slug}`,
    `https://api.guidi.dev.br/loteria/${infoMod.slug}/ultimo`,
    `https://loteriascaixa-api.herokuapp.com/api/${infoMod.slug}/latest`,
  ];

  let dados = null;
  for (const url of urls) {
    try {
      const resp = await fetch(url, {
        headers: {
          Accept: 'application/json, text/plain, */*',
          Origin: 'https://loterias.caixa.gov.br',
          Referer: 'https://loterias.caixa.gov.br/',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) continue;
      const json = await resp.json();
      const item = Array.isArray(json) ? json[0] : json;
      if (item && (item.numeroConcursoProximo || item.numero || item.concurso)) {
        dados = item;
        break;
      }
    } catch {
      // tenta o próximo endpoint
    }
  }

  if (!dados) {
    return { sucesso: false, modalidade: infoMod.nome };
  }

  const numProximo =
    dados.numeroConcursoProximo ||
    (dados.numero ? Number(dados.numero) + 1 : '') ||
    (dados.concurso ? Number(dados.concurso) + 1 : '');

  const dataProximo =
    dados.dataProximoConcurso || dados.proximoConcursoData || dados.data_proximo_concurso || '';

  const valorEstimado =
    dados.valorEstimadoProximoConcurso ??
    dados.valorEstimado ??
    dados.valor_estimado_proximo_concurso ??
    0;

  const ehEspecial =
    forcarNomeEspecial ||
    Boolean(dados.indicadorConcursoEspecial && Number(dados.indicadorConcursoEspecial) > 0);

  const nomeTitulo = ehEspecial ? infoMod.especial : infoMod.nome;
  const dataFormatada = formatarDataCurtaCaixa(dataProximo);
  const premioFormatado = formatarPremioCaixa(valorEstimado);

  trocarModalidade(modKey);
  setConfig('nome_exibicao', nomeTitulo);
  if (numProximo) setConfig('concurso_numero', String(numProximo));
  if (dataFormatada) setConfig('concurso_data', dataFormatada);
  if (premioFormatado) setConfig('concurso_premio', premioFormatado);
  setConfig('cabecalho_custom', '');

  return {
    sucesso: true,
    nomeTitulo,
    numero: numProximo,
    data: dataFormatada,
    premio: premioFormatado,
  };
}

function formatarReais(valor) {
  return Number(valor).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function construirCabecalhoDinamico() {
  const custom = getConfig('cabecalho_custom');
  if (custom && custom.trim()) return custom.trim();

  const valorCota = getValorCotaAtual();
  const pix = getConfig('pix');
  const titular = getConfig('titular');
  const nomeTitulo = getConfig('nome_exibicao') || 'MEGA SENA';
  const numConcurso = getConfig('concurso_numero');
  const dataConcurso = getConfig('concurso_data');
  const premioConcurso = getConfig('concurso_premio');

  const linhas = [
    '🛑🛑🛑🛑🛑',
    'VALOR DA APOSTA ',
    `1 COTA R$ ${formatarReais(valorCota)}`,
    `2 COTA R$ ${formatarReais(valorCota * 2)}`,
    `PIX ${pix}`,
    titular,
  ];

  if (numConcurso || nomeTitulo) {
    linhas.push('');
    linhas.push(`${nomeTitulo} ${numConcurso}`.trim());
  }

  if (premioConcurso || dataConcurso) {
    linhas.push('');
    const partesRodape = [];
    if (premioConcurso) partesRodape.push(premioConcurso);
    if (dataConcurso) partesRodape.push(`DATA ${dataConcurso}`);
    linhas.push(partesRodape.join('  '));
  }

  return linhas.join('\n');
}

let sockAtual = null;
let filaProcessamento = Promise.resolve();

// --- CONTROLE DE LOTE (EVITA SPAM QUANDO VÁRIOS COMPROVANTES CHEGAM JUNTOS) ---
let comprovantesPendentes = 0;
let timerEnvioLote = null;
const novoResumo = () => ({
  processados: 0,
  valorTotal: 0,
  duplicados: 0,
  ignorados: 0,
  erros: 0,
  avisos: [],
  temHistorico: false,
});
let resumoLoteAtual = novoResumo();
let resumoLoteTeste = novoResumo();
// Depois de um comando, o próximo comprovante abre um novo ponto para "desfazer"
const reiniciarPontoDoLote = () => {
  (emTeste() ? resumoLoteTeste : resumoLoteAtual).temHistorico = false;
};

// Flash-Lite primeiro (cota diária bem maior); Flash só como reserva
const MODELOS_ATIVOS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite', // será desligado em 07/05/2027
  'gemini-3.8-flash',
];

const DURACAO_MAX_AUDIO_S = 60;
const INTERVALO_MIN_MS = 7000;
const bloqueadoAte = new Map();
let ultimaChamada = 0;
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// --- LIMPEZA DE ARQUIVOS DE CHAVES ANTIGAS DO BAILEYS (EVITA LOTAR OS 500 MB) ---
function limparChavesAntigasBaileys(pastaAuth) {
  try {
    if (!fs.existsSync(pastaAuth)) return;
    const todosArquivos = fs.readdirSync(pastaAuth);

    const preKeys = todosArquivos
      .filter((f) => f.startsWith('pre-key-') && f.endsWith('.json'))
      .map((f) => ({
        nome: f,
        tempo: fs.statSync(path.join(pastaAuth, f)).mtimeMs,
      }))
      .sort((a, b) => b.tempo - a.tempo);

    for (const arq of preKeys.slice(80)) {
      fs.unlinkSync(path.join(pastaAuth, arq.nome));
    }

    const idGrupoLimpo = ID_GRUPO_BOLAO.replace('@g.us', '');
    for (const arq of todosArquivos) {
      if (arq.startsWith('sender-key-') && idGrupoLimpo && !arq.includes(idGrupoLimpo)) {
        fs.unlinkSync(path.join(pastaAuth, arq));
      }
    }
  } catch (err) {
    console.error('Erro na limpeza de arquivos do Baileys:', err);
  }
}

// --- SCHEMAS DA IA ---
const schemaComprovante = {
  type: Type.OBJECT,
  properties: {
    eh_comprovante_valido: {
      type: Type.BOOLEAN,
      description: 'True se for um comprovante de transferência/Pix/pagamento válido.',
    },
    pagador_comprovante: {
      type: Type.STRING,
      description: 'Nome completo de quem fez o pagamento (origem/pagador), sem números de CNPJ/MEI.',
    },
    valor_total: {
      type: Type.NUMBER,
      description: 'Valor total pago em reais (ex: 50.00).',
    },
    id_transacao: {
      type: Type.STRING,
      description: 'ID da transação / EndToEndId do Pix, se visível.',
    },
    nome_recebedor: {
      type: Type.STRING,
      description:
        'Nome de quem RECEBEU o pagamento (destino/favorecido), exatamente como está no comprovante. Vazio se não aparecer.',
    },
    chave_pix_recebedor: {
      type: Type.STRING,
      description: 'Chave Pix de destino, se visível no comprovante. Vazio se não aparecer.',
    },
    beneficiarios: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description:
        'Lista com um nome por cota comprada. Se a legenda indicar terceiros, use os nomes indicados. Se disser "pra mim e pro João" ou "1 pra ele e 1 pro João", use o pagador + João.',
    },
  },
  required: ['eh_comprovante_valido', 'pagador_comprovante', 'valor_total', 'beneficiarios'],
};

const schemaComandoNatural = {
  type: Type.OBJECT,
  // transcrever antes de decidir as ações
  propertyOrdering: ['transcricao', 'acoes'],
  properties: {
    transcricao: {
      type: Type.STRING,
      description: 'Transcrição do áudio, quando a mensagem for um áudio.',
    },
    acoes: {
      type: Type.ARRAY,
      description:
        'Lista ordenada de todas as ações solicitadas na mensagem. Se for conversa aleatória sem relação com o bolão, retorne apenas 1 item com acao="ignorar".',
      items: {
        type: Type.OBJECT,
        properties: {
          acao: {
            type: Type.STRING,
            enum: [
              'adicionar_dinheiro',
              'adicionar_pendente',
              'marcar_pago',
              'mostrar_pendentes',
              'remover_pendentes',
              'editar',
              'remover',
              'selecionar_loteria',
              'alterar_config_bolao',
              'alterar_cabecalho',
              'mostrar_lista',
              'limpar',
              'ignorar',
            ],
            description: 'A ação solicitada.',
          },
          quantidade: {
            type: Type.INTEGER,
            description: 'Quantidade de cotas, apenas se foi dita.',
          },
          numero_cota: {
            type: Type.INTEGER,
            description:
              'Número da cota, APENAS se o número foi dito na mensagem. NUNCA procure nem conte a posição na lista.',
          },
          nome_atual: {
            type: Type.STRING,
            description:
              'Nome, como foi dito, da pessoa que JÁ ESTÁ na lista (usado em remover, marcar_pago e editar). Vazio se só o número foi dito.',
          },
          nome: {
            type: Type.STRING,
            description: 'Nome da pessoa a adicionar, ou o NOVO nome em editar.',
          },
          modalidade: {
            type: Type.STRING,
            enum: [
              'megasena',
              'lotofacil',
              'quina',
              'diadesorte',
              'lotomania',
              'duplasena',
              'timemania',
              'maismilionaria',
            ],
            description: 'Modalidade da loteria (usado em selecionar_loteria).',
          },
          eh_especial: {
            type: Type.BOOLEAN,
            description:
              'True se o usuário pediu explicitamente um concurso especial (ex: Mega da Virada, Quina de São João, Lotofácil da Independência).',
          },
          novo_valor_cota: {
            type: Type.NUMBER,
            description: 'Novo valor unitário de cada cota em reais (usado em alterar_config_bolao).',
          },
          novo_pix: {
            type: Type.STRING,
            description: 'Nova chave Pix (usado em alterar_config_bolao).',
          },
          novo_titular: {
            type: Type.STRING,
            description: 'Novo nome do titular do Pix (usado em alterar_config_bolao).',
          },
          novo_concurso_numero: {
            type: Type.STRING,
            description:
              'Apenas se o usuário ditar explicitamente um número específico (ex: "coloca concurso 3000"). NUNCA invente ou estime.',
          },
          novo_concurso_data: {
            type: Type.STRING,
            description:
              'Apenas se o usuário ditar explicitamente uma data específica. NUNCA invente ou estime.',
          },
          novo_concurso_premio: {
            type: Type.STRING,
            description:
              'Apenas se o usuário ditar explicitamente um valor de prêmio. NUNCA invente ou estime.',
          },
          novo_cabecalho: {
            type: Type.STRING,
            description:
              'Texto completo personalizado do cabeçalho, apenas quando o usuário enviar um texto livre fora dos campos estruturados.',
          },
        },
        required: ['acao'],
      },
    },
  },
  required: ['acoes'],
};

// --- FUNÇÕES DE BANCO ---
function transacaoJaExiste(idTransacao) {
  if (!idTransacao || idTransacao.trim() === '') return false;
  const row = db
    .prepare(`SELECT id FROM ${tab('cotas')} WHERE id_transacao = ? LIMIT 1`)
    .get(idTransacao.trim());
  return Boolean(row);
}

function arquivoJaRegistrado(hash) {
  return Boolean(db.prepare(`SELECT id FROM ${tab('cotas')} WHERE hash_arquivo = ? LIMIT 1`).get(hash));
}

// "João" e "João da Silva": mesmo primeiro nome e o nome curto está contido no longo
function nomesCompativeis(a, b) {
  const [curto, longo] = [palavrasDoNome(a), palavrasDoNome(b)].sort((x, y) => x.length - y.length);
  return curto.length > 0 && curto[0] === longo[0] && curto.every((p) => longo.includes(p));
}

// Nome igual tem prioridade; nome parcial só vale se apontar para uma única pessoa
function pendentesDoNome(cotas, nome) {
  const pendentes = cotas.filter((c) => c.pendente);
  const exatas = pendentes.filter((c) => normalizar(c.nome) === normalizar(nome));
  if (exatas.length > 0) return exatas;
  const parciais = pendentes.filter((c) => nomesCompativeis(c.nome, nome));
  return new Set(parciais.map((c) => normalizar(c.nome))).size === 1 ? parciais : [];
}

// O comprovante precisa ter como destino o titular ou a chave Pix do bolão
function destinatarioConfere(nomeRecebedor, chaveRecebedor) {
  const titular = palavrasDoNome(getConfig('titular'));
  const recebedor = palavrasDoNome(nomeRecebedor);
  if (
    titular.length > 1 &&
    recebedor.length > 1 &&
    recebedor[0] === titular[0] &&
    recebedor.at(-1) === titular.at(-1)
  ) {
    return true;
  }

  const pix = normalizar(getConfig('pix'));
  const chave = normalizar(chaveRecebedor || '');
  if (!pix || !chave) return false;
  if (/[a-z@]/.test(pix)) return chave === pix;
  // telefone/CPF: compara só os dígitos (o comprovante pode trazer +55 na frente)
  const digitos = (s) => s.replace(/\D/g, '');
  return digitos(pix).length >= 10 && digitos(chave).endsWith(digitos(pix));
}

// A quantidade de cotas vem do valor pago, não da IA
function ajustarBeneficiarios(resultado) {
  const valorCota = getValorCotaAtual();
  const qtd = Math.floor((Number(resultado.valor_total) + 0.001) / valorCota) || 0;
  const citados = (resultado.beneficiarios || []).map((n) => n.trim()).filter(Boolean);
  const padrao = (resultado.pagador_comprovante || '').trim() || citados[0];
  const nomes = Array.from({ length: qtd }, (_, i) => citados[i] || padrao).filter(Boolean);
  const sobra = Number(resultado.valor_total) - qtd * valorCota;
  return { nomes, citados, sobra };
}

// Retorna os nomes das pendências quitadas
function adicionarCotasNoBanco(nomes, valorTotal, metodo, idTransacao = null, hashArquivo = null) {
  const insert = db.prepare(
    `INSERT INTO ${tab('cotas')} (nome, valor_pago, metodo, id_transacao, hash_arquivo) VALUES (?, ?, ?, ?, ?)`
  );
  const quitar = db.prepare(
    `UPDATE ${tab('cotas')} SET pendente = 0, valor_pago = ?, metodo = ?, id_transacao = ?, hash_arquivo = ? WHERE id = ?`
  );
  const valorPorCota = valorTotal / nomes.length;
  const transacao = idTransacao?.trim() || null;
  const quitadas = [];

  for (const nome of nomes) {
    // quem paga e já está pendente quita a pendência em vez de duplicar
    const [pendente] = pendentesDoNome(obterTodasCotas(), nome);
    if (pendente) {
      quitar.run(valorPorCota, metodo, transacao, hashArquivo, pendente.id);
      quitadas.push(pendente.nome);
    } else {
      insert.run(nome.trim(), valorPorCota, metodo, transacao, hashArquivo);
    }
  }
  return quitadas;
}

function obterTodasCotas() {
  return db.prepare(`SELECT id, nome, metodo, pendente FROM ${tab('cotas')} ORDER BY id ASC`).all();
}

function gerarTextoListaOficial() {
  const cotas = obterTodasCotas();
  const aviso = emTeste() ? '🧪 *LISTA DE TESTES* (não vale)\n\n' : '';
  const cabecalho = aviso + construirCabecalhoDinamico() + '\n\n';

  if (cotas.length === 0) {
    return cabecalho + '_Nenhuma cota registrada ainda._';
  }

  const linhas = cotas.map((cota, index) => {
    const numFormatado = String(index + 1).padStart(2, '0');
    return `${numFormatado}  ${cota.nome}${cota.pendente ? ` ${MARCA_PENDENTE}` : ''}`;
  });

  const legenda = cotas.some((c) => c.pendente) ? `\n\n${MARCA_PENDENTE} = ainda não pagou` : '';
  return cabecalho + linhas.join('\n') + legenda;
}

function gerarTextoPendentes() {
  const linhas = obterTodasCotas()
    .map((c, i) => (c.pendente ? `${String(i + 1).padStart(2, '0')}  ${c.nome} ${MARCA_PENDENTE}` : null))
    .filter(Boolean);
  const titulo = emTeste() ? '🧪 *TESTE* - ' : '';
  if (linhas.length === 0) return `${titulo}✅ Nenhuma cota pendente.`;
  const total = formatarReais(linhas.length * getValorCotaAtual());
  return `${titulo}*COTAS PENDENTES* (${linhas.length} - R$ ${total})\n\n${linhas.join('\n')}`;
}

// --- CHAMADAS GEMINI COM FALLBACK E CONTROLE DE COTA (429) ---
async function chamarGeminiComRetry(contents, schema) {
  let ultimoErro = new Error('Todos os modelos do Gemini estão sem cota no momento.');

  for (let tentativa = 0; tentativa < 3; tentativa++) {
    for (const modelo of MODELOS_ATIVOS) {
      if ((bloqueadoAte.get(modelo) || 0) > Date.now()) continue;

      await dormir(Math.max(0, ultimaChamada + INTERVALO_MIN_MS - Date.now()));
      ultimaChamada = Date.now();

      try {
        console.log(`Tentando modelo: ${modelo}...`);
        const response = await ai.models.generateContent({
          model: modelo,
          contents,
          config: {
            responseMimeType: 'application/json',
            responseSchema: schema,
            httpOptions: { timeout: 20000 },
          },
        });
        return JSON.parse(response.text);
      } catch (erro) {
        ultimoErro = erro;
        console.log(`⚠️ ${modelo} (${erro.status || erro.name}): ${erro.message}`);

        if (erro.status === 429) {
          const diaria = /PerDay/i.test(erro.message);
          const segundos = Number(erro.message.match(/retryDelay\D+(\d+)/)?.[1] ?? 30);
          bloqueadoAte.set(modelo, Date.now() + (diaria ? 3600_000 : (segundos + 1) * 1000));
        } else if (erro.status === 404) {
          bloqueadoAte.set(modelo, Infinity);
        }
      }
    }

    const proximo = Math.min(...MODELOS_ATIVOS.map((m) => bloqueadoAte.get(m) || 0));
    const espera = proximo - Date.now();
    if (espera > 90_000) break;
    if (tentativa < 2) await dormir(Math.max(2000, espera));
  }

  throw ultimoErro;
}

async function analisarComprovanteComIA(bufferArquivo, mimeType, textoLegenda) {
  const valorCota = getValorCotaAtual();
  const prompt = `
Você é o assistente do bolão de loterias. Cada cota custa R$ ${valorCota.toFixed(2)}.
Analise este comprovante e a mensagem enviada junto com ele: "${textoLegenda || 'Sem mensagem adicional'}".

Regras:
1. Calcule quantas cotas foram pagas: Math.floor(valor_total / ${valorCota}).
2. Distribua os nomes na lista 'beneficiarios' repetindo o nome conforme a quantidade de cotas de cada pessoa.
3. Se a mensagem citar outras pessoas (ex: "1 pra mim e 2 pro Carlos" ou "1 pra ele e 1 pro Carlos"), atribua "mim"/"ele" ao pagador do comprovante e as demais ao "Carlos".
4. Se não houver nomes na mensagem nem na descrição do Pix, coloque o nome do pagador do comprovante para todas as cotas.
5. Remova números de CNPJ/MEI caso apareçam antes do nome do pagador (ex: "68.340.720 JOAO SILVA" -> "Joao Silva").
6. Formate os nomes com iniciais maiúsculas (Title Case).
`;

  return chamarGeminiComRetry(
    [
      prompt,
      {
        inlineData: {
          data: bufferArquivo.toString('base64'),
          mimeType,
        },
      },
    ],
    schemaComprovante
  );
}

async function interpretarComandoNatural(textoMensagem, audio = null) {
  const cabecalhoAtual = construirCabecalhoDinamico();
  const cotasAtuais = obterTodasCotas()
    .map((c, idx) => `${String(idx + 1).padStart(2, '0')} - ${c.nome}${c.pendente ? ' (pendente)' : ''}`)
    .join('\n');

  const prompt = `
Você interpreta solicitações no grupo de administração do bolão de loterias.

Cabeçalho atual da lista:
"""
${cabecalhoAtual}
"""

Lista atual de cotas:
${cotasAtuais || '(Lista vazia)'}

${
  audio
    ? 'A mensagem recebida é o ÁUDIO anexado, em português do Brasil. Transcreva em "transcricao" e interprete todas as ações pedidas. Se não entender com clareza o nome ou o número, retorne apenas acao="ignorar".'
    : `Mensagem recebida: "${textoMensagem}"`
}

IMPORTANTE: Uma única mensagem pode conter MÚLTIPLAS ações (ex: "remova as cotas 03 e 05" = 2 ações "remover", uma para numero_cota=3 e outra para numero_cota=5; ou "muda pra Lotofácil e coloca a cota a 50 reais" = 1 "selecionar_loteria" + 1 "alterar_config_bolao"). Retorne TODAS as ações identificadas no array "acoes".

Tipos de ação:
- "selecionar_loteria": SEMPRE que pedir o concurso atual, prêmio acumulado, data do próximo sorteio, consultar a API ou mudar a modalidade (ex: "adicione o concurso atual da mega", "veja na api", "muda pra Lotofácil", "agora é Mega da Virada"). NUNCA invente número, data ou prêmio — use selecionar_loteria para buscar os dados reais. Defina "modalidade" e "eh_especial"=true se for concurso especial.
- "alterar_config_bolao": quando pedir para mudar o valor da cota (ex: "cota agora é 68 reais", "muda o valor da aposta para 68"), mudar o Pix, o nome do titular, ou definir manualmente número/data/prêmio SOMENTE quando o usuário fornecer explicitamente os valores.
- "alterar_cabecalho": apenas se o usuário enviar um texto livre/personalizado completo para substituir todo o cabeçalho.
- "adicionar_dinheiro": colocar/adicionar/acrescentar alguém. É o PADRÃO para qualquer inclusão, mesmo sem falar em pagamento (ex: "acrescentar João Silva").
- "adicionar_pendente": SOMENTE se a mensagem disser que a pessoa ainda não pagou, paga depois ou está pendente (ex: "adicionar cota pendente para o João", "coloca a Ana, ela paga depois"). Informe nome e quantidade.
- "marcar_pago": avisar que uma cota pendente foi paga (ex: "o João pagou", "a cota 5 tá paga"). Informe nome_atual ou, se o número foi dito, numero_cota.
- "mostrar_pendentes": pedir quem ainda não pagou (ex: "lista de pendentes", "quem falta pagar?").
- "remover_pendentes": retirar TODAS as cotas pendentes (ex: "retirar cotas pendentes da lista").
- "editar": trocar/alterar/corrigir o nome de uma cota existente. "nome" é o novo nome; "nome_atual" é quem sai (ex: "troca o João pela Ana" = nome_atual "João", nome "Ana").
- "remover": apagar/excluir/tirar uma cota existente (ex: "retira o João Silva da lista" = nome_atual "João Silva", sem numero_cota; "tira a cota 5" = numero_cota 5, sem nome_atual).
- "mostrar_lista": quando pedir para ver/enviar/atualizar a lista.
- "limpar": apenas se pedir explicitamente para zerar/limpar/apagar toda a lista de participantes para um novo bolão/concurso.
- "ignorar": se for apenas conversa solta sem pedido para alterar ou consultar o bolão.

Se a pessoa foi citada pelo nome, informe "nome_atual" e deixe "numero_cota" vazio: o sistema acha a posição sozinho.
As palavras "na lista de testes" só indicam qual lista usar; não fazem parte do nome.
Formate nomes de participantes em Title Case.
`;

  return chamarGeminiComRetry(audio ? [prompt, { inlineData: audio }] : [prompt], schemaComandoNatural);
}

function pareceComandoDeBolao(texto) {
  const gatilhos =
    /\b(cota|cotas|lista|troca|trocar|muda|mudar|altera|alterar|edita|editar|corrige|corrigir|adiciona|adicionar|acrescenta|acrescentar|acrescente|coloca|colocar|bota|botar|inclui|incluir|dinheiro|especie|espécie|apaga|apagar|remove|remover|tira|tirar|retira|retirar|retire|exclui|excluir|limpa|limpar|zera|zerar|ultima|última|cabecalho|cabeçalho|texto|pix|aposta|titular|mega|virada|loto|lotofacil|lotofácil|quina|sorte|lotomania|dupla|timemania|milionaria|milionária|concurso|premio|prêmio|atualiza|atualizar|api|acumulado|pendente|pendentes|pago|paga|pagou|teste|testes)\b/i;
  return gatilhos.test(texto);
}

// --- BOT WHATSAPP ---
// --- RECONEXÃO COM O WHATSAPP ---
let tentativasReconexao = 0;

function agendarReconexao(ms) {
  setTimeout(() => {
    iniciarBot().catch((err) => {
      console.error('Erro ao reiniciar a conexão:', err);
      agendarReconexao(30_000);
    });
  }, ms);
}

// Sessão desvinculada não volta: guarda a primeira e libera a pasta para um novo pareamento
function arquivarSessao(pastaAuth) {
  const antiga = `${pastaAuth}_antiga`;
  if (!fs.existsSync(pastaAuth)) return;
  if (fs.existsSync(antiga)) fs.rmSync(pastaAuth, { recursive: true, force: true });
  else fs.renameSync(pastaAuth, antiga);
}

// Usa sempre a conexão mais recente; o ID é registrado antes para o bot não ler a própria resposta
async function enviarResposta(chatId, texto, msgOriginal = null) {
  const messageId = generateMessageIDV2(sockAtual.user?.id);
  registrarMensagem(messageId);
  await sockAtual.sendMessage(
    chatId,
    { text: texto },
    { messageId, ...(msgOriginal ? { quoted: msgOriginal } : {}) }
  );
}

// ---------- 9. envio do resumo não derruba o bot ----------
async function enviarComTentativas(chatId, texto, msgOriginal = null) {
  for (let tentativa = 1; tentativa <= 5; tentativa++) {
    try {
      await enviarResposta(chatId, texto, msgOriginal);
      return;
    } catch (err) {
      console.error(`Erro ao enviar resposta (tentativa ${tentativa}):`, err.message);
      await dormir(tentativa * 3000);
    }
  }
}

async function iniciarBot() {
  corrigirPremioSalvo();
  if (!getConfig('concurso_numero')) {
    await sincronizarConcursoCaixa();
  }

  const pastaAuth = path.join(PASTA_DADOS, 'auth_info_baileys');
  limparChavesAntigasBaileys(pastaAuth);

  const { state, saveCreds } = await useMultiFileAuthState(pastaAuth);

  const sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'silent' }),
    syncFullHistory: false,
    markOnlineOnConnect: false,
    shouldSyncHistoryMessage: () => false,
  });

  sockAtual = sock;
  sock.ev.on('creds.update', saveCreds);

  let codigoGerado = false;

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && !codigoGerado && !sock.authState.creds.registered) {
      codigoGerado = true;
      setTimeout(async () => {
        try {
          const numero = '5567991905224';
          const codigo = await sock.requestPairingCode(numero);
          console.log(`\n========================================`);
          console.log(`🔑 CÓDIGO DE PAREAMENTO: ${codigo}`);
          console.log(`========================================\n`);
        } catch (err) {
          console.error('Erro ao gerar código de pareamento:', err);
          codigoGerado = false;
        }
      }, 3000);
    }

    if (connection === 'close') {
      const erro = lastDisconnect?.error;
      const codigo = erro?.output?.statusCode;
      console.log(`🔌 Conexão com o WhatsApp fechada (código ${codigo ?? '?'}): ${erro?.message ?? 'sem detalhe'}`);

      if (codigo === DisconnectReason.loggedOut) {
        console.log('⚠️ Aparelho desvinculado. Gerando um novo código de pareamento...');
        try {
          arquivarSessao(pastaAuth);
        } catch (err) {
          console.error('Erro ao arquivar a sessão antiga:', err);
        }
      }

      // 515 é o reinício normal logo após o pareamento
      const espera =
        codigo === DisconnectReason.restartRequired
          ? 0
          : Math.min(60_000, 3000 * 2 ** Math.min(tentativasReconexao++, 5));
      agendarReconexao(espera);
    } else if (connection === 'open') {
      tentativasReconexao = 0;
      console.log(`Bot do Bolão conectado e pronto! (Dados em: ${PASTA_DADOS})`);
      limparChavesAntigasBaileys(pastaAuth);
    }
  });

  function agendarRespostaConsolidada(chatId, msgReferencia) {
    if (timerEnvioLote) {
      clearTimeout(timerEnvioLote);
    }

    timerEnvioLote = setTimeout(() => enviarResumos().catch(console.error), 800);

    async function enviarResumos() {
      if (comprovantesPendentes > 0) return;

      for (const teste of [false, true]) {
        const { processados, valorTotal, duplicados, ignorados, erros, avisos } = teste
          ? resumoLoteTeste
          : resumoLoteAtual;
        if (teste) resumoLoteTeste = novoResumo();
        else resumoLoteAtual = novoResumo();

        if (processados + duplicados + ignorados + erros + avisos.length === 0) continue;
        if (teste && !testeAberto()) continue;

        let cabecalhoResumo = '';
        if (processados === 1 && duplicados + ignorados + erros + avisos.length === 0) {
          cabecalhoResumo = `✅ Comprovante de *R$ ${valorTotal.toFixed(2)}* registrado!`;
        } else {
          const linhasStatus = [];
          if (processados > 0) {
            linhasStatus.push(
              `✅ *${processados} comprovante(s)* registrado(s) (Total: *R$ ${valorTotal.toFixed(2)}*)`
            );
          }
          if (duplicados > 0) {
            linhasStatus.push(`⚠️ *${duplicados}* duplicado(s) ignorado(s)`);
          }
          if (ignorados > 0) {
            linhasStatus.push(`ℹ️ *${ignorados}* arquivo(s) não reconhecido(s) como comprovante`);
          }
          if (erros > 0) {
            linhasStatus.push(`❌ *${erros}* erro(s) de leitura`);
          }
          cabecalhoResumo = [...linhasStatus, ...avisos].join('\n');
        }

        const lista = contextoTeste.run(teste, gerarTextoListaOficial);
        // sem cota nova não há por que reenviar a lista
        await enviarComTentativas(
          chatId,
          processados > 0 ? `${cabecalhoResumo}\n\n${lista}` : cabecalhoResumo,
          processados === 1 ? msgReferencia : null
        );
      }
    }
  }

  async function executarAcoes(acoes, chatId, msg, texto, veioDeAudio = false) {
    if (!Array.isArray(acoes) || acoes.length === 0) return;

    const validas = acoes.filter((a) => a && a.acao && a.acao !== 'ignorar');
    if (validas.length === 0) return;

    if (veioDeAudio && validas.some((a) => a.acao === 'limpar')) {
      await enviarResposta(chatId, '⚠️ Para zerar a lista, peça por texto.', msg);
      return;
    }

    // Os números pedidos se referem à lista como estava ANTES desta mensagem
    let listaOriginal = obterTodasCotas();
    const localizar = (cmd, nome, cotas = obterTodasCotas()) =>
      localizarCotas({ cotas, listaOriginal, nome, numero: cmd.numero_cota, texto });
    const posicaoDe = (cota) => {
      const original = listaOriginal.findIndex((c) => c.id === cota.id);
      const pos = original >= 0 ? original : obterTodasCotas().findIndex((c) => c.id === cota.id);
      return String(pos + 1).padStart(2, '0');
    };

    const somenteLeitura = ['mostrar_lista', 'mostrar_pendentes'];
    const vaiAlterar = validas.some((a) => !somenteLeitura.includes(a.acao));
    const estadoAntes = vaiAlterar ? capturarEstado() : null;
    if (vaiAlterar) fazerBackup();

    const logsFeedback = [];
    let exibirListaAoFinal = false;

    try {
    for (const cmd of validas) {
      if (cmd.acao === 'mostrar_lista') {
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'mostrar_pendentes') {
        logsFeedback.push(gerarTextoPendentes());
        continue;
      }

      // só é pendente se a mensagem falar disso; inclusão simples é cota paga
      if (
        cmd.acao === 'adicionar_pendente' &&
        !/pend|pag|dev|fiad|depois|falta|acert|amanha/.test(normalizar(texto))
      ) {
        cmd.acao = 'adicionar_dinheiro';
      }

      if (cmd.acao === 'adicionar_pendente') {
        const qtd = Math.max(1, cmd.quantidade || 1);
        if (!cmd.nome) {
          logsFeedback.push('⚠️ Não identifiquei o nome da pessoa para adicionar.');
          continue;
        }
        const insert = db.prepare(
          `INSERT INTO ${tab('cotas')} (nome, valor_pago, metodo, pendente) VALUES (?, 0, 'Pendente', 1)`
        );
        for (let i = 0; i < qtd; i++) insert.run(cmd.nome.trim());
        logsFeedback.push(`${MARCA_PENDENTE} *${qtd} cota(s)* pendente(s) para *${cmd.nome}*.`);
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'marcar_pago') {
        const pendentes = obterTodasCotas().filter((c) => c.pendente);
        const achado = localizar(cmd, cmd.nome_atual || cmd.nome, pendentes);
        if (achado.erro) {
          logsFeedback.push(`${achado.erro} (busquei só nas pendentes)`);
          continue;
        }
        // sem quantidade informada, quita todas as pendentes daquele nome
        const alvos = cmd.quantidade > 0 ? achado.cotas.slice(0, cmd.quantidade) : achado.cotas;
        const quitar = db.prepare(
          `UPDATE ${tab('cotas')} SET pendente = 0, valor_pago = ?, metodo = 'Confirmado' WHERE id = ?`
        );
        for (const c of alvos) quitar.run(getValorCotaAtual(), c.id);
        logsFeedback.push(`✅ *${alvos.length} cota(s)* de *${alvos[0].nome}* marcada(s) como paga(s).`);
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'remover_pendentes') {
        const nomes = obterTodasCotas().filter((c) => c.pendente).map((c) => c.nome);
        if (nomes.length === 0) {
          logsFeedback.push('✅ Nenhuma cota pendente.');
          continue;
        }
        db.exec(`DELETE FROM ${tab('cotas')} WHERE pendente = 1`);
        logsFeedback.push(`🗑️ Pendentes removidas: ${nomes.join(', ')}.`);
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'limpar') {
        db.exec(`DELETE FROM ${tab('cotas')}; DELETE FROM sqlite_sequence WHERE name='${tab('cotas')}';`);
        logsFeedback.push('🧹 Lista zerada para um novo concurso!');
        console.log('🧹 Lista zerada.');
        listaOriginal = [];
        continue;
      }

      if (cmd.acao === 'selecionar_loteria') {
        const res = await sincronizarConcursoCaixa(cmd.modalidade, Boolean(cmd.eh_especial));
        if (res.sucesso) {
          logsFeedback.push(
            `🍀 Concurso atualizado: *${res.nomeTitulo} ${res.numero}* (${res.premio} | ${res.data})`
          );
        } else {
          const modInfo = MODALIDADES_CAIXA[cmd.modalidade] || MODALIDADES_CAIXA.megasena;
          const tituloFallback = cmd.eh_especial ? modInfo.especial : modInfo.nome;
          trocarModalidade(cmd.modalidade || 'megasena');
          setConfig('nome_exibicao', tituloFallback);
          setConfig('cabecalho_custom', '');
          logsFeedback.push(
            `⚠️ Modalidade alterada para *${tituloFallback}*, mas a Caixa não respondeu agora (use valores manuais se precisar).`
          );
        }
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'alterar_config_bolao') {
        setConfig('cabecalho_custom', '');
        if (cmd.novo_valor_cota && cmd.novo_valor_cota > 0) {
          setConfig('valor_cota', cmd.novo_valor_cota);
          logsFeedback.push(`💰 Valor da cota atualizado para *R$ ${formatarReais(cmd.novo_valor_cota)}*.`);
        }
        if (cmd.novo_pix) {
          setConfig('pix', cmd.novo_pix.trim());
          logsFeedback.push(`🔑 Pix atualizado para *${cmd.novo_pix.trim()}*.`);
        }
        if (cmd.novo_titular) {
          setConfig('titular', cmd.novo_titular.trim().toUpperCase());
          logsFeedback.push(`👤 Titular atualizado para *${cmd.novo_titular.trim().toUpperCase()}*.`);
        }
        if (cmd.novo_concurso_numero) {
          setConfig('concurso_numero', String(cmd.novo_concurso_numero).trim());
          logsFeedback.push(`🔢 Concurso atualizado para *${cmd.novo_concurso_numero}*.`);
        }
        if (cmd.novo_concurso_data) {
          setConfig('concurso_data', cmd.novo_concurso_data.trim().toUpperCase());
          logsFeedback.push(`📅 Data atualizada para *${cmd.novo_concurso_data.trim().toUpperCase()}*.`);
        }
        if (cmd.novo_concurso_premio) {
          setConfig('concurso_premio', cmd.novo_concurso_premio.trim());
          logsFeedback.push(`🏆 Prêmio atualizado para *${cmd.novo_concurso_premio.trim()}*.`);
        }
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'alterar_cabecalho') {
        if (!cmd.novo_cabecalho || !cmd.novo_cabecalho.trim()) {
          logsFeedback.push('⚠️ Não entendi o novo texto do cabeçalho.');
          continue;
        }
        setConfig('cabecalho_custom', cmd.novo_cabecalho);
        logsFeedback.push('📝 Cabeçalho personalizado aplicado!');
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'remover') {
        const achado = localizar(cmd, cmd.nome_atual || cmd.nome);
        if (achado.erro) {
          logsFeedback.push(achado.erro);
          continue;
        }
        // quem tem várias cotas perde só a quantidade pedida (padrão 1), da última para a primeira
        const alvos = achado.cotas.slice(-Math.max(1, cmd.quantidade || 1));
        for (const alvo of alvos) {
          const pos = posicaoDe(alvo);
          db.prepare(`DELETE FROM ${tab('cotas')} WHERE id = ?`).run(alvo.id);
          logsFeedback.push(`🗑️ Cota *${pos}* (${alvo.nome}) removida.`);
          console.log(`🗑️ Cota ${pos} (${alvo.nome}) removida`);
        }
        const restantes = achado.cotas.length - alvos.length;
        if (restantes > 0) {
          logsFeedback.push(`ℹ️ *${alvos[0].nome}* ainda tem ${restantes} cota(s) na lista.`);
        }
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'editar') {
        if (!cmd.nome) {
          logsFeedback.push('⚠️ Não identifiquei o novo nome. Nada foi alterado.');
          continue;
        }
        const achado = localizar(cmd, cmd.nome_atual);
        if (achado.erro) {
          logsFeedback.push(achado.erro);
          continue;
        }
        if (achado.cotas.length > 1) {
          const numeros = achado.cotas.map(posicaoDe).join(', ');
          logsFeedback.push(
            `⚠️ *${achado.cotas[0].nome}* tem mais de uma cota (${numeros}). Diga o número. Nada foi alterado.`
          );
          continue;
        }
        const [alvo] = achado.cotas;
        const pos = posicaoDe(alvo);
        db.prepare(`UPDATE ${tab('cotas')} SET nome = ? WHERE id = ?`).run(cmd.nome, alvo.id);
        logsFeedback.push(`✏️ Cota *${pos}*: *${alvo.nome}* trocado por *${cmd.nome}*.`);
        exibirListaAoFinal = true;
        console.log(`✏️ Cota ${pos}: ${alvo.nome} -> ${cmd.nome}`);
        continue;
      }

      if (cmd.acao === 'adicionar_dinheiro') {
        const qtd = Math.max(1, cmd.quantidade || 1);
        if (!cmd.nome) {
          logsFeedback.push('⚠️ Não identifiquei o nome da pessoa para adicionar.');
          continue;
        }
        const nomes = Array(qtd).fill(cmd.nome);
        adicionarCotasNoBanco(nomes, qtd * getValorCotaAtual(), 'Dinheiro');
        logsFeedback.push(`💵 Adicionada(s) *${qtd} cota(s)* em dinheiro para *${cmd.nome}*.`);
        const total = obterTodasCotas().filter((c) => normalizar(c.nome) === normalizar(cmd.nome)).length;
        if (total > qtd) {
          logsFeedback.push(`ℹ️ *${cmd.nome}* já estava na lista e agora tem ${total} cotas.`);
        }
        exibirListaAoFinal = true;
        console.log(`💵 Adicionado em dinheiro: ${qtd}x ${cmd.nome}`);
        continue;
      }
    }

    } finally {
      // registra mesmo se uma ação falhar no meio, para poder desfazer
      if (vaiAlterar && capturarEstado() !== estadoAntes) {
        salvarHistorico(estadoAntes);
        reiniciarPontoDoLote();
      }
    }

    if (logsFeedback.length === 0 && !exibirListaAoFinal) return;

    const cabecalhoMsg = logsFeedback.join('\n');
    const corpoMsg = exibirListaAoFinal
      ? cabecalhoMsg
        ? `${cabecalhoMsg}\n\n${gerarTextoListaOficial()}`
        : gerarTextoListaOficial()
      : cabecalhoMsg;

    const marcaTeste = emTeste() && !exibirListaAoFinal ? '🧪 ' : '';
    await enviarResposta(chatId, marcaTeste + corpoMsg, logsFeedback.length > 0 ? msg : null);
  }

  // Abrir e fechar a lista de testes não gasta chamada de IA
  async function tratarControleTeste(texto, chatId) {
    const t = (texto || '').trim().toLowerCase().replace(/[.!,]+$/, '');
    const alvo = '\\s+(a\\s+|uma\\s+)?lista\\s+(de\\s+)?testes?$';
    if (new RegExp('^(gerar|gera|criar|cria|abrir|abre)' + alvo).test(t)) {
      abrirTeste();
      await contextoTeste.run(true, () => enviarResposta(chatId, gerarTextoListaOficial()));
      return true;
    }
    if (new RegExp('^(fechar|fecha|encerrar|encerra|apagar|apaga|excluir|exclui)' + alvo).test(t)) {
      fecharTeste();
      await enviarResposta(chatId, '🧪 Lista de testes fechada. A lista principal não mudou.');
      return true;
    }
    return false;
  }

  async function tratarDesfazer(texto, chatId, msg) {
    const t = (texto || '').trim().toLowerCase().replace(/[.!,]+$/, '');
    const pedido =
      /^(desfazer|desfaz|desfaça)(\s+isso)?(\s+(a\s+)?(última|ultima)(\s+(ação|acao|alteração|alteracao))?)?(\s+(na|da)\s+lista\s+de\s+testes?)?$/;
    if (!pedido.test(t)) return false;

    await naLista(t, chatId, msg, async () => {
      if (!desfazerUltimaAlteracao()) {
        await enviarResposta(chatId, '⚠️ Não há nada para desfazer.', msg);
        return;
      }
      reiniciarPontoDoLote();
      await enviarResposta(chatId, `↩️ Última alteração desfeita.\n\n${gerarTextoListaOficial()}`, msg);
    });
    return true;
  }

  // Executa a tarefa na lista principal ou na de testes, conforme o texto
  async function naLista(texto, chatId, msg, tarefa) {
    const teste = citaTeste(texto);
    if (teste && !testeAberto()) {
      await enviarResposta(chatId, '⚠️ A lista de testes não está aberta. Peça "gerar lista de testes".', msg);
      return;
    }
    await contextoTeste.run(teste, tarefa);
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // 'append' traz o que chegou com o bot desconectado
    if (type !== 'notify' && type !== 'append') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;

        const chatId = msg.key.remoteJid;

        if (chatId.endsWith('@g.us') && !ID_GRUPO_BOLAO) {
          console.log(`[NOVO GRUPO DETECTADO] ID: ${chatId}`);
        }

        if (!ID_GRUPO_BOLAO || chatId !== ID_GRUPO_BOLAO) continue;

        // ignora mensagens muito antigas e as já tratadas (inclusive as do próprio bot)
        const enviadaEm = Number(msg.messageTimestamp) * 1000;
        if (type === 'append' && !(Date.now() - enviadaEm < 48 * 3600_000)) continue;
        if (!registrarMensagem(msg.key.id)) continue;

        const conteudoReal =
          msg.message.ephemeralMessage?.message ||
          msg.message.viewOnceMessage?.message ||
          msg.message.viewOnceMessageV2?.message ||
          msg.message.documentWithCaptionMessage?.message ||
          msg.message;

        // 1. INTERPRETAÇÃO DE CONVERSA NATURAL
        const textoMsg =
          conteudoReal.conversation ||
          conteudoReal.extendedTextMessage?.text ||
          '';

        const textoLimpo = textoMsg.trim().toLowerCase();
        if (
          /^(manda\s+a\s+|envia\s+a\s+|mostra\s+a\s+|mostre\s+a\s+|ver\s+a\s+|atualiza\s+a\s+)?lista[\s?!.]*$/.test(
            textoLimpo
          )
        ) {
          await enviarResposta(chatId, gerarTextoListaOficial());
          continue;
        }

        if (textoMsg.trim() && (pareceComandoDeBolao(textoMsg) || /^\s*desfa/i.test(textoMsg))) {
          filaProcessamento = filaProcessamento.then(async () => {
            try {
              console.log(`Interpretando solicitação: "${textoMsg}"`);
              if (await tratarDesfazer(textoMsg, chatId, msg)) return;
              if (await tratarControleTeste(textoMsg, chatId)) return;
              await naLista(textoMsg, chatId, msg, async () => {
                const respostaIA = await interpretarComandoNatural(textoMsg);
                await executarAcoes(respostaIA.acoes, chatId, msg, textoMsg, false);
              });
            } catch (erroCmd) {
              console.error('Erro ao interpretar comando natural:', erroCmd);
              await enviarComTentativas(
                chatId,
                '⚠️ Não consegui processar seu pedido. Confira a lista e tente de novo.',
                msg
              );
            }
          });
        }

        // COMANDOS POR ÁUDIO (Qualquer participante do grupo)
        const audioMsg = conteudoReal.audioMessage;
        if (audioMsg) {
          if (audioMsg.seconds > DURACAO_MAX_AUDIO_S) continue;

          filaProcessamento = filaProcessamento.then(async () => {
            try {
              const msgParaDownload = { ...msg, message: conteudoReal };
              const buffer = await downloadMediaMessage(msgParaDownload, 'buffer', {});
              const respostaIA = await interpretarComandoNatural('', {
                data: buffer.toString('base64'),
                mimeType: audioMsg.mimetype.split(';')[0],
              });
              const listaAcoes = (respostaIA.acoes || []).map((a) => a.acao).join(', ');
              console.log(`🎤 Áudio: "${respostaIA.transcricao}" -> [${listaAcoes}]`);

              const transcricao = respostaIA.transcricao || '';
              if (await tratarDesfazer(transcricao, chatId, msg)) return;
              if (await tratarControleTeste(transcricao, chatId)) return;
              await naLista(transcricao, chatId, msg, async () => {
                // se for teste, interpreta de novo olhando os números da lista de testes
                const final = emTeste() ? await interpretarComandoNatural(transcricao) : respostaIA;
                await executarAcoes(final.acoes, chatId, msg, transcricao, true);
              });
            } catch (erroAudio) {
              console.error('Erro ao processar áudio:', erroAudio);
              await enviarResposta(
                chatId,
                '⚠️ Não consegui processar o áudio. Tente de novo ou escreva.',
                msg
              ).catch(console.error);
            }
          });
          continue;
        }

        // 2. COMPROVANTES EM LOTE OU INDIVIDUAL (IMAGEM OU PDF DE QUALQUER MEMBRO)
        const ehImagem = Boolean(conteudoReal.imageMessage);
        const ehPdf =
          Boolean(conteudoReal.documentMessage) &&
          conteudoReal.documentMessage?.mimetype === 'application/pdf';

        if (ehImagem || ehPdf) {
          comprovantesPendentes++;
          if (timerEnvioLote) clearTimeout(timerEnvioLote);

          filaProcessamento = filaProcessamento.then(async () => {
            const legenda =
              conteudoReal.imageMessage?.caption ||
              conteudoReal.documentMessage?.caption ||
              '';

            const mimeType = ehImagem
              ? conteudoReal.imageMessage.mimetype
              : 'application/pdf';

            const teste = citaTeste(legenda) && testeAberto();
            const resumo = teste ? resumoLoteTeste : resumoLoteAtual;

            await contextoTeste.run(teste, async () => {
            try {
              if (citaTeste(legenda) && !teste) {
                resumo.avisos.push('⚠️ A lista de testes não está aberta.');
                return;
              }
              console.log(
                `Lendo comprovante com Gemini... (Restantes na fila: ${comprovantesPendentes})`
              );
              const msgParaDownload = { ...msg, message: conteudoReal };
              const buffer = await downloadMediaMessage(msgParaDownload, 'buffer', {});
              const hash = createHash('sha256').update(buffer).digest('hex');
              if (arquivoJaRegistrado(hash)) {
                console.log('⚠️ Arquivo já registrado, ignorado.');
                resumo.duplicados++;
                return;
              }
              const resultado = await analisarComprovanteComIA(buffer, mimeType, legenda);

              if (!resultado.eh_comprovante_valido) {
                console.log('Arquivo ignorado (não é comprovante válido).');
                resumo.ignorados++;
                return;
              }

              if (transacaoJaExiste(resultado.id_transacao)) {
                console.log(`⚠️ Comprovante duplicado bloqueado (${resultado.id_transacao}).`);
                resumo.duplicados++;
                return;
              }

              const valor = formatarReais(resultado.valor_total || 0);
              if (!destinatarioConfere(resultado.nome_recebedor, resultado.chave_pix_recebedor)) {
                const destino = resultado.nome_recebedor || 'não identificado';
                console.log(`⚠️ Destinatário não confere: ${destino}`);
                resumo.avisos.push(
                  `⚠️ Comprovante de R$ ${valor} *não registrado*: destinatário (${destino}) não confere com o titular.`
                );
                return;
              }

              const { nomes, citados, sobra } = ajustarBeneficiarios(resultado);
              if (nomes.length === 0) {
                resumo.avisos.push(
                  `⚠️ Comprovante de R$ ${valor} *não registrado*: não cobre uma cota de R$ ${formatarReais(getValorCotaAtual())}.`
                );
                return;
              }

              if (!resumo.temHistorico) {
                fazerBackup();
                salvarHistorico(capturarEstado());
                resumo.temHistorico = true;
              }
              const quitadas = adicionarCotasNoBanco(
                nomes,
                resultado.valor_total,
                'Pix',
                resultado.id_transacao,
                hash
              );

              resumo.processados++;
              resumo.valorTotal += resultado.valor_total;
              if (quitadas.length > 0) {
                resumo.avisos.push(`✅ Pendência quitada: ${quitadas.join(', ')}.`);
              }
              if (citados.length > nomes.length) {
                resumo.avisos.push(
                  `⚠️ R$ ${valor} paga *${nomes.length} cota(s)*; ficaram de fora: ${citados.slice(nomes.length).join(', ')}.`
                );
              }
              if (sobra > 0.009) {
                resumo.avisos.push(`ℹ️ Sobraram R$ ${formatarReais(sobra)} no comprovante de R$ ${valor}.`);
              }

              console.log(`✅ Lido: R$ ${valor} -> ${nomes.join(', ')}`);
            } catch (erro) {
              console.error('Erro ao processar comprovante:', erro);
              resumo.erros++;
            } finally {
              comprovantesPendentes--;
              if (comprovantesPendentes === 0) {
                agendarRespostaConsolidada(chatId, msg);
              }
            }
            });
          });
        }
      } catch (erroGeral) {
        console.error('Erro ao processar evento de mensagem:', erroGeral);
      }
    }
  });
}

setInterval(() => {
  limparChavesAntigasBaileys(path.join(PASTA_DADOS, 'auth_info_baileys'));
}, 6 * 60 * 60 * 1000);

fazerBackup();
iniciarBot().catch((err) => {
  console.error('Erro ao iniciar o bot:', err);
  agendarReconexao(30_000);
});