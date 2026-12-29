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
const VALOR_COTA = 25.0;

const CABECALHO_PADRAO = `🛑🛑🛑🛑🛑
VALOR DA APOSTA 
1 COTA R$ 25,00
2 COTA R$ 50,00
3 COTA R$ 75,00
PIX 6799614-5924
MAURO NUNES MOTA`;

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

// Garante que o cabeçalho inicial exista no banco
db.prepare('INSERT OR IGNORE INTO config (chave, valor) VALUES (?, ?)').run(
  'cabecalho',
  CABECALHO_PADRAO
);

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

const DURACAO_MAX_AUDIO_S = 60; // áudios maiores são ignorados (economiza cota)
const INTERVALO_MIN_MS = 7000; // fica abaixo de 10 chamadas por minuto
const bloqueadoAte = new Map(); // modelo -> horário em que pode ser usado de novo
let ultimaChamada = 0;
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

// --- LIMPEZA DE ARQUIVOS DE CHAVES ANTIGAS DO BAILEYS (EVITA LOTAR OS 500 MB) ---
function limparChavesAntigasBaileys(pastaAuth) {
  try {
    if (!fs.existsSync(pastaAuth)) return;
    const todosArquivos = fs.readdirSync(pastaAuth);

    // Apaga pre-keys excedentes (mantém apenas as 80 mais recentes)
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

    // Apaga sender-keys de outros grupos que não são o grupo do bolão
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
              'alterar_cabecalho',
              'resetar_cabecalho',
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
          novo_cabecalho: {
            type: Type.STRING,
            description:
              'O texto completo e atualizado do cabeçalho da lista (usado em alterar_cabecalho), mantendo todas as linhas e emojis que não foram alterados.',
          },
        },
        required: ['acao'],
      },
    },
  },
  required: ['acoes'],
};

// --- FUNÇÕES DE BANCO ---
function obterCabecalhoAtual() {
  const row = db.prepare('SELECT valor FROM config WHERE chave = ?').get('cabecalho');
  return row ? row.valor : CABECALHO_PADRAO;
}

function salvarCabecalho(novoTexto) {
  db.prepare(
    'INSERT INTO config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor'
  ).run('cabecalho', novoTexto.trim());
}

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
  const cabecalho = obterCabecalhoAtual() + '\n\n';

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
  const prompt = `
Você é o assistente do bolão da Mega-Sena. Cada cota custa R$ ${VALOR_COTA.toFixed(2)}.
Analise este comprovante e a mensagem enviada junto com ele: "${textoLegenda || 'Sem mensagem adicional'}".

Regras:
1. Calcule quantas cotas foram pagas: Math.floor(valor_total / ${VALOR_COTA}).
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
  const cabecalhoAtual = obterCabecalhoAtual();
  const cotasAtuais = obterTodasCotas()
    .map((c, idx) => `${String(idx + 1).padStart(2, '0')} - ${c.nome}`)
    .join('\n');

  const prompt = `
Você interpreta solicitações no grupo de administração do bolão da Mega-Sena.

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

IMPORTANTE: Uma única mensagem pode conter MÚLTIPLAS ações (ex: "remova as cotas 03 e 05" = 2 ações "remover", uma para numero_cota=3 e outra para numero_cota=5; ou "remova a cota 03 e adicione uma cota para Mauro" = 1 "remover" + 1 "adicionar_dinheiro"). Retorne TODAS as ações identificadas no array "acoes", sempre usando os números da lista atual acima como referência.

Tipos de ação:
- "adicionar_dinheiro": colocar/adicionar alguém que pagou em dinheiro ou sem comprovante (ex: "coloca 2 cotas pro Seu Antônio no dinheiro", "adiciona uma cota para Mauro").
- "editar": trocar/alterar/corrigir o nome de uma cota (ex: "trocar cota 4 pelo nome Mauricio", "muda a última pra Carlos", "troca a cota da Maria para Ana"). Se citar posição relativa ("última", "penúltima") ou o nome antigo em vez do número, descubra o numero_cota exato olhando a lista atual acima.
- "remover": apagar/excluir/tirar uma cota (ex: "apaga a cota 3", "remove a última", "tira o número 5").
- "alterar_cabecalho": quando pedir para editar, mudar ou substituir qualquer parte do cabeçalho/texto padrão acima da lista (ex: mudar chave Pix, nome do titular, valor das cotas no texto, título ou enviar o novo texto completo do cabeçalho). Preencha "novo_cabecalho" com o texto COMPLETO resultante do cabeçalho (preservando linhas não mencionadas).
- "resetar_cabecalho": quando pedir para voltar o cabeçalho/texto padrão ao original.
- "mostrar_lista": quando pedir para ver/enviar/atualizar a lista.
- "limpar": apenas se pedir explicitamente para zerar/limpar/apagar toda a lista de participantes para um novo bolão/concurso.
- "ignorar": se for apenas conversa solta sem pedido para alterar ou consultar a lista/cabeçalho.

Formate nomes de participantes em Title Case.
`;

  return chamarGeminiComRetry(audio ? [prompt, { inlineData: audio }] : [prompt], schemaComandoNatural);
}

function pareceComandoDeBolao(texto) {
  const gatilhos =
    /\b(cota|cotas|lista|troca|trocar|muda|mudar|altera|alterar|edita|editar|corrige|corrigir|adiciona|adicionar|coloca|colocar|bota|botar|inclui|incluir|dinheiro|especie|espécie|apaga|apagar|remove|remover|tira|tirar|exclui|excluir|limpa|limpar|zera|zerar|ultima|última|cabecalho|cabeçalho|texto|pix|aposta|titular)\b/i;
  return gatilhos.test(texto);
}

// --- BOT WHATSAPP ---
async function iniciarBot() {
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

    // Ordena remoções do maior índice para o menor para não deslocar posições antes de apagar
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

      if (cmd.acao === 'alterar_cabecalho') {
        if (!cmd.novo_cabecalho || !cmd.novo_cabecalho.trim()) {
          logsFeedback.push('⚠️ Não entendi o novo texto do cabeçalho.');
          continue;
        }
        salvarCabecalho(cmd.novo_cabecalho);
        logsFeedback.push('📝 Cabeçalho da lista atualizado!');
        exibirListaAoFinal = true;
        console.log('📝 Cabeçalho atualizado.');
        continue;
      }

      if (cmd.acao === 'resetar_cabecalho') {
        salvarCabecalho(CABECALHO_PADRAO);
        logsFeedback.push('🔄 Cabeçalho restaurado para o texto padrão!');
        exibirListaAoFinal = true;
        console.log('🔄 Cabeçalho restaurado.');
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
        adicionarCotasNoBanco(nomes, qtd * VALOR_COTA, 'Dinheiro');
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

        console.log(
          `[MSG GRUPO] De: ${msg.key.participant || msg.key.remoteJid} | Chaves:`,
          Object.keys(conteudoReal)
        );

        // 1. INTERPRETAÇÃO DE CONVERSA NATURAL
        const textoMsg =
          conteudoReal.conversation ||
          conteudoReal.extendedTextMessage?.text ||
          '';

        // ATALHO INSTANTÂNEO PARA VER A LISTA (SEM CHAMAR A IA)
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
                mimeType: audioMsg.mimetype.split(';')[0], // "audio/ogg; codecs=opus" -> "audio/ogg"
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
              // O intervalo entre chamadas à IA é controlado em chamarGeminiComRetry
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