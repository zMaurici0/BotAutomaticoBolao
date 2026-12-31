// Descobre qual cota a pessoa citou. A IA erra ao contar posições da lista, então o número
// só vale se foi dito na mensagem, e o nome é procurado na lista pelo código.

export const normalizar = (nome) =>
  nome.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().toLowerCase();

export const palavrasDoNome = (nome) =>
  normalizar(nome || '')
    .split(/[^a-z0-9]+/)
    .filter((p) => p && !['de', 'da', 'do', 'das', 'dos', 'e'].includes(p));

const VALORES = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9,
  dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16,
  dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50,
  sessenta: 60, setenta: 70, oitenta: 80, noventa: 90, cem: 100, cento: 100, duzentos: 200,
};
const ORDINAIS = ['primeir', 'segund', 'terceir', 'quart', 'quint', 'sext', 'setim', 'oitav', 'non', 'decim'];

// Posições da lista citadas na mensagem, em algarismos ou por extenso
export function posicoesDitas(texto, totalCotas) {
  const tokens = normalizar(texto || '')
    .replace(/(\d)\s*-\s*(?=\d)/g, '$1 a ')
    .replace(/(\d)[ªº°]/g, '$1')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const achados = [];

  for (let i = 0; i < tokens.length; i++) {
    const inicio = i;
    let valor = null;
    if (/^\d+$/.test(tokens[i])) {
      valor = Number(tokens[i]);
    } else if (Object.hasOwn(VALORES, tokens[i])) {
      valor = VALORES[tokens[i]];
      // "quarenta e dois", "cento e quarenta e dois"
      while (tokens[i + 1] === 'e' && Object.hasOwn(VALORES, tokens[i + 2] ?? '')) {
        const proximo = VALORES[tokens[i + 2]];
        const encaixa =
          (valor >= 20 && valor % 10 === 0 && proximo < 10) || (valor % 100 === 0 && proximo < 100);
        if (!encaixa) break;
        valor += proximo;
        i += 2;
      }
    } else if (/^ultim[ao]$/.test(tokens[i])) {
      valor = totalCotas;
    } else if (/^penultim[ao]$/.test(tokens[i])) {
      valor = totalCotas - 1;
    } else {
      const ordinal = ORDINAIS.findIndex((o) => tokens[i] === `${o}a` || tokens[i] === `${o}o`);
      if (ordinal >= 0) valor = ordinal + 1;
    }
    if (valor === null) continue;

    const anterior = tokens[inicio - 1];
    // "tira 2 cotas do João" é quantidade; "um/uma" solto é artigo
    if (/^cotas?$/.test(tokens[i + 1] ?? '') && !['a', 'da', 'na'].includes(anterior)) continue;
    if (/^uma?$/.test(tokens[inicio]) && !/^(cotas?|numero|posicao)$/.test(anterior ?? '')) continue;

    achados.push({ valor, inicio, fim: i });
  }

  const posicoes = new Set(achados.map((a) => a.valor));
  // intervalo: "da 3 até a 6"
  for (let k = 1; k < achados.length; k++) {
    const entre = tokens.slice(achados[k - 1].fim + 1, achados[k].inicio).join(' ');
    if (!/^(a|ao|ate|ate a|ate o)$/.test(entre)) continue;
    const ate = Math.min(achados[k].valor, totalCotas);
    for (let n = achados[k - 1].valor; n <= ate; n++) posicoes.add(n);
  }
  return posicoes;
}

function distancia(a, b) {
  let linha = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const nova = [i];
    for (let j = 1; j <= b.length; j++) {
      nova[j] = Math.min(linha[j] + 1, nova[j - 1] + 1, linha[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    linha = nova;
  }
  return linha[b.length];
}

// Grafias com o mesmo som: "Sidney" = "Sidnei", "Cleyton" = "Cleiton", "Souza" = "Sousa"
const som = (p) =>
  p
    .replace(/ph/g, 'f')
    .replace(/y/g, 'i')
    .replace(/w/g, 'v')
    .replace(/z/g, 's')
    .replace(/ck?|k/g, 'c')
    .replace(/(?<![cln])h/g, '')
    .replace(/(.)\1+/g, '$1');

const iguais = (a, b) => a === b;
const mesmoSom = (a, b) => som(a) === som(b);
// Tolera erro de transcrição: "Sidinei" x "Sidney", "Odvan" x "Odivan"
const parecidas = (a, b) => {
  const [x, y] = [som(a), som(b)];
  return x === y || 1 - distancia(x, y) / Math.max(x.length, y.length) >= 0.75;
};

const contidas = (menor, maior, cmp) => menor.every((p) => maior.some((q) => cmp(p, q)));

function mesmoNome(dito, daLista, cmp) {
  if (dito.length === 0 || daLista.length === 0 || !cmp(dito[0], daLista[0])) return false;
  return contidas(dito, daLista, cmp) || (daLista.length > 1 && contidas(daLista, dito, cmp));
}

const pessoas = (cotas) => new Set(cotas.map((c) => normalizar(c.nome))).size;

/**
 * cotas: lista atual; listaOriginal: lista antes da mensagem (referência dos números)
 * Retorna { cotas } (todas da mesma pessoa, ou a da posição dita) ou { erro }.
 */
export function localizarCotas({ cotas, listaOriginal, nome, numero, texto }) {
  const numeroNaLista = (c) => {
    const pos = listaOriginal.findIndex((o) => o.id === c.id);
    return pos >= 0 ? pos + 1 : cotas.indexOf(c) + 1;
  };
  const descrever = (lista) =>
    lista
      .slice(0, 8)
      .map((c) => `${String(numeroNaLista(c)).padStart(2, '0')} ${c.nome}`)
      .join(', ');

  // Só valem as palavras do nome que realmente aparecem na mensagem
  const palavrasTexto = palavrasDoNome(texto);
  const palavrasNome = palavrasDoNome(nome);
  const ditas = palavrasNome.filter((p) => palavrasTexto.some((t) => parecidas(p, t)));

  const total = Math.max(listaOriginal.length, cotas.length);
  let porNumero = null;
  if (numero && posicoesDitas(texto, total).has(numero)) {
    const original = listaOriginal[numero - 1];
    porNumero = original ? cotas.find((c) => c.id === original.id) : cotas[numero - 1];
    if (!porNumero) return { erro: `⚠️ Não encontrei a cota *${numero}*. Nada foi alterado.` };
  }

  if (ditas.length === 0) {
    return porNumero
      ? { cotas: [porNumero] }
      : { erro: '⚠️ Não identifiquei qual é a cota. Diga o nome completo ou o número. Nada foi alterado.' };
  }

  let achadas = [];
  if (ditas[0] === palavrasNome[0]) {
    const comNome = cotas.map((c) => ({ c, palavras: palavrasDoNome(c.nome) }));
    const criterios = [
      (p) => p.join(' ') === ditas.join(' '),
      (p) => mesmoNome(ditas, p, iguais),
      (p) => mesmoNome(ditas, p, mesmoSom),
      (p) => mesmoNome(ditas, p, parecidas),
    ];
    for (const criterio of criterios) {
      achadas = comNome.filter(({ palavras }) => criterio(palavras)).map(({ c }) => c);
      if (achadas.length > 0) break;
    }
  }

  if (porNumero) {
    if (achadas.includes(porNumero) || mesmoNome(ditas, palavrasDoNome(porNumero.nome), parecidas)) {
      return { cotas: [porNumero] };
    }
    return {
      erro: `⚠️ A cota *${numero}* é de *${porNumero.nome}*, não de *${nome}*. Nada foi alterado.`,
    };
  }

  if (achadas.length === 0) {
    const sugestoes = cotas.filter((c) => contidas(ditas, palavrasDoNome(c.nome), parecidas));
    const dica = sugestoes.length > 0 ? ` Parecidos: ${descrever(sugestoes)}.` : '';
    return { erro: `⚠️ Não encontrei *${nome}* na lista.${dica} Nada foi alterado.` };
  }
  if (pessoas(achadas) > 1) {
    return {
      erro: `⚠️ Há mais de uma pessoa parecida com *${nome}*: ${descrever(achadas)}. Diga o nome completo ou o número. Nada foi alterado.`,
    };
  }
  return { cotas: achadas };
}
