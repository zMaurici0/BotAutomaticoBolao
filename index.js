import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import makeWASocket, {
  useMultiFileAuthState,
  downloadMediaMessage,
  DisconnectReason,
} from '@whiskeysockets/baileys';
import { GoogleGenAI, Type } from '@google/genai';
import pino from 'pino';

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
`);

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
  const row = db.prepare('SELECT valor FROM config WHERE chave = ?').get(chave);
  return row ? row.valor : CONFIG_INICIAL[chave] ?? '';
}

function setConfig(chave, valor) {
  db.prepare(
    'INSERT INTO config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor'
  ).run(chave, String(valor));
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
  const formatado = num.toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (num >= 1_000_000_000) return `${formatado} Bilhões`;
  if (num >= 1_000_000) return `${formatado} Milhões`;
  return `R$ ${formatado}`;
}

async function sincronizarConcursoCaixa(modalidadeInput = null, forcarNomeEspecial = false) {
  const modKey =
    modalidadeInput && MODALIDADES_CAIXA[modalidadeInput]
      ? modalidadeInput
      : getConfig('modalidade') || 'megasena';

  const infoMod = MODALIDADES_CAIXA[modKey] || MODALIDADES_CAIXA.megasena;
  setConfig('modalidade', modKey);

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

const mensagensBot = new Set();
let filaProcessamento = Promise.resolve();

// --- CONTROLE DE LOTE (EVITA SPAM QUANDO VÁRIOS COMPROVANTES CHEGAM JUNTOS) ---
let comprovantesPendentes = 0;
let timerEnvioLote = null;
let resumoLoteAtual = {
  processados: 0,
  valorTotal: 0,
  duplicados: 0,
  ignorados: 0,
  erros: 0,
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
            description: 'Quantidade de cotas (usado em adicionar_dinheiro). Padrão 1.',
          },
          numero_cota: {
            type: Type.INTEGER,
            description: 'Número da posição da cota na lista (usado em editar ou remover).',
          },
          nome: {
            type: Type.STRING,
            description: 'Nome da pessoa (usado em adicionar_dinheiro ou o novo nome em editar).',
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
    .prepare('SELECT id FROM cotas WHERE id_transacao = ? LIMIT 1')
    .get(idTransacao.trim());
  return Boolean(row);
}

function adicionarCotasNoBanco(nomes, valorTotal, metodo, idTransacao = null) {
  const insert = db.prepare(
    'INSERT INTO cotas (nome, valor_pago, metodo, id_transacao) VALUES (?, ?, ?, ?)'
  );
  const valorPorCota = valorTotal / nomes.length;

  for (const nome of nomes) {
    insert.run(nome.trim(), valorPorCota, metodo, idTransacao ? idTransacao.trim() : null);
  }
}

function obterTodasCotas() {
  return db.prepare('SELECT id, nome, metodo FROM cotas ORDER BY id ASC').all();
}

function gerarTextoListaOficial() {
  const cotas = obterTodasCotas();
  const cabecalho = construirCabecalhoDinamico() + '\n\n';

  if (cotas.length === 0) {
    return cabecalho + '_Nenhuma cota registrada ainda._';
  }

  const linhas = cotas.map((cota, index) => {
    const numFormatado = String(index + 1).padStart(2, '0');
    return `${numFormatado}  ${cota.nome}`;
  });

  return cabecalho + linhas.join('\n');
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
    .map((c, idx) => `${String(idx + 1).padStart(2, '0')} - ${c.nome}`)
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
- "adicionar_dinheiro": colocar/adicionar alguém que pagou em dinheiro ou sem comprovante.
- "editar": trocar/alterar/corrigir o nome de uma cota existente.
- "remover": apagar/excluir/tirar uma cota existente.
- "mostrar_lista": quando pedir para ver/enviar/atualizar a lista.
- "limpar": apenas se pedir explicitamente para zerar/limpar/apagar toda a lista de participantes para um novo bolão/concurso.
- "ignorar": se for apenas conversa solta sem pedido para alterar ou consultar o bolão.

Formate nomes de participantes em Title Case.
`;

  return chamarGeminiComRetry(audio ? [prompt, { inlineData: audio }] : [prompt], schemaComandoNatural);
}

function pareceComandoDeBolao(texto) {
  const gatilhos =
    /\b(cota|cotas|lista|troca|trocar|muda|mudar|altera|alterar|edita|editar|corrige|corrigir|adiciona|adicionar|coloca|colocar|bota|botar|inclui|incluir|dinheiro|especie|espécie|apaga|apagar|remove|remover|tira|tirar|exclui|excluir|limpa|limpar|zera|zerar|ultima|última|cabecalho|cabeçalho|texto|pix|aposta|titular|mega|virada|loto|lotofacil|lotofácil|quina|sorte|lotomania|dupla|timemania|milionaria|milionária|concurso|premio|prêmio|atualiza|atualizar|api|acumulado)\b/i;
  return gatilhos.test(texto);
}

// --- BOT WHATSAPP ---
async function iniciarBot() {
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
      codigoGerado = false;
      const reconectar = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      if (reconectar) iniciarBot();
    } else if (connection === 'open') {
      console.log(`Bot do Bolão conectado e pronto! (Dados em: ${PASTA_DADOS})`);
      limparChavesAntigasBaileys(pastaAuth);
    }
  });

  async function enviarResposta(chatId, texto, msgOriginal = null) {
    const sentMsg = await sock.sendMessage(
      chatId,
      { text: texto },
      msgOriginal ? { quoted: msgOriginal } : {}
    );
    if (sentMsg?.key?.id) {
      mensagensBot.add(sentMsg.key.id);
    }
  }

  function agendarRespostaConsolidada(chatId, msgReferencia) {
    if (timerEnvioLote) {
      clearTimeout(timerEnvioLote);
    }

    timerEnvioLote = setTimeout(async () => {
      if (comprovantesPendentes > 0) return;

      const { processados, valorTotal, duplicados, ignorados, erros } = resumoLoteAtual;
      resumoLoteAtual = { processados: 0, valorTotal: 0, duplicados: 0, ignorados: 0, erros: 0 };

      if (processados === 0 && duplicados === 0 && erros === 0) return;

      let cabecalhoResumo = '';
      if (processados === 1 && duplicados === 0 && erros === 0) {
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
        cabecalhoResumo = linhasStatus.join('\n');
      }

      await enviarResposta(
        chatId,
        `${cabecalhoResumo}\n\n${gerarTextoListaOficial()}`,
        processados === 1 ? msgReferencia : null
      );
    }, 800);
  }

  async function executarAcoes(acoes, chatId, msg, veioDeAudio = false) {
    if (!Array.isArray(acoes) || acoes.length === 0) return;

    const validas = acoes.filter((a) => a && a.acao && a.acao !== 'ignorar');
    if (validas.length === 0) return;

    if (veioDeAudio && validas.some((a) => a.acao === 'limpar')) {
      await enviarResposta(chatId, '⚠️ Para zerar a lista, peça por texto.', msg);
      return;
    }

    const remocoes = validas
      .filter((a) => a.acao === 'remover')
      .sort((a, b) => (b.numero_cota || 0) - (a.numero_cota || 0));
    const outras = validas.filter((a) => a.acao !== 'remover');
    const filaOrdenada = [...remocoes, ...outras];

    const logsFeedback = [];
    let exibirListaAoFinal = false;

    for (const cmd of filaOrdenada) {
      if (cmd.acao === 'mostrar_lista') {
        exibirListaAoFinal = true;
        continue;
      }

      if (cmd.acao === 'limpar') {
        db.exec("DELETE FROM cotas; DELETE FROM sqlite_sequence WHERE name='cotas';");
        logsFeedback.push('🧹 Lista zerada para um novo concurso!');
        console.log('🧹 Lista zerada.');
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
          setConfig('modalidade', cmd.modalidade || 'megasena');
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
        const cotas = obterTodasCotas();
        const pos = cmd.numero_cota;
        if (!pos || pos < 1 || pos > cotas.length) {
          logsFeedback.push(`⚠️ Não encontrei a cota *${pos ?? '?'}* para remover.`);
          continue;
        }
        const cotaAlvo = cotas[pos - 1];
        db.prepare('DELETE FROM cotas WHERE id = ?').run(cotaAlvo.id);
        logsFeedback.push(`🗑️ Cota *${String(pos).padStart(2, '0')}* (${cotaAlvo.nome}) removida.`);
        exibirListaAoFinal = true;
        console.log(`🗑️ Cota ${pos} (${cotaAlvo.nome}) removida`);
        continue;
      }

      if (cmd.acao === 'editar') {
        const cotas = obterTodasCotas();
        const pos = cmd.numero_cota;
        if (!pos || pos < 1 || pos > cotas.length || !cmd.nome) {
          logsFeedback.push(`⚠️ Não encontrei a cota *${pos ?? '?'}* para alterar.`);
          continue;
        }
        const cotaAlvo = cotas[pos - 1];
        db.prepare('UPDATE cotas SET nome = ? WHERE id = ?').run(cmd.nome, cotaAlvo.id);
        logsFeedback.push(`✏️ Cota *${String(pos).padStart(2, '0')}* atualizada para *${cmd.nome}*.`);
        exibirListaAoFinal = true;
        console.log(`✏️ Cota ${pos} alterada para ${cmd.nome}`);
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
        exibirListaAoFinal = true;
        console.log(`💵 Adicionado em dinheiro: ${qtd}x ${cmd.nome}`);
        continue;
      }
    }

    if (logsFeedback.length === 0 && !exibirListaAoFinal) return;

    const cabecalhoMsg = logsFeedback.join('\n');
    const corpoMsg = exibirListaAoFinal
      ? cabecalhoMsg
        ? `${cabecalhoMsg}\n\n${gerarTextoListaOficial()}`
        : gerarTextoListaOficial()
      : cabecalhoMsg;

    await enviarResposta(chatId, corpoMsg, logsFeedback.length > 0 ? msg : null);
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;

        if (mensagensBot.has(msg.key.id)) {
          mensagensBot.delete(msg.key.id);
          continue;
        }

        const chatId = msg.key.remoteJid;

        if (chatId.endsWith('@g.us') && !ID_GRUPO_BOLAO) {
          console.log(`[NOVO GRUPO DETECTADO] ID: ${chatId}`);
        }

        if (!ID_GRUPO_BOLAO || chatId !== ID_GRUPO_BOLAO) continue;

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

        if (textoMsg.trim() && pareceComandoDeBolao(textoMsg)) {
          filaProcessamento = filaProcessamento.then(async () => {
            try {
              console.log(`Interpretando solicitação: "${textoMsg}"`);
              const respostaIA = await interpretarComandoNatural(textoMsg);
              await executarAcoes(respostaIA.acoes, chatId, msg, false);
            } catch (erroCmd) {
              console.error('Erro ao interpretar comando natural:', erroCmd);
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

              await executarAcoes(respostaIA.acoes, chatId, msg, true);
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

            try {
              console.log(
                `Lendo comprovante com Gemini... (Restantes na fila: ${comprovantesPendentes})`
              );
              const msgParaDownload = { ...msg, message: conteudoReal };
              const buffer = await downloadMediaMessage(msgParaDownload, 'buffer', {});
              const resultado = await analisarComprovanteComIA(buffer, mimeType, legenda);

              if (!resultado.eh_comprovante_valido || resultado.beneficiarios.length === 0) {
                console.log('Arquivo ignorado (não é comprovante válido).');
                resumoLoteAtual.ignorados++;
                return;
              }

              if (transacaoJaExiste(resultado.id_transacao)) {
                console.log(`⚠️ Comprovante duplicado bloqueado (${resultado.id_transacao}).`);
                resumoLoteAtual.duplicados++;
                return;
              }

              adicionarCotasNoBanco(
                resultado.beneficiarios,
                resultado.valor_total,
                'Pix',
                resultado.id_transacao
              );

              resumoLoteAtual.processados++;
              resumoLoteAtual.valorTotal += resultado.valor_total;

              console.log(
                `✅ Lido: R$ ${resultado.valor_total.toFixed(2)} -> ${resultado.beneficiarios.join(', ')}`
              );
            } catch (erro) {
              console.error('Erro ao processar comprovante:', erro);
              resumoLoteAtual.erros++;
            } finally {
              comprovantesPendentes--;
              if (comprovantesPendentes === 0) {
                agendarRespostaConsolidada(chatId, msg);
              }
            }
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

iniciarBot();