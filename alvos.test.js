import test from 'node:test';
import assert from 'node:assert/strict';
import { localizarCotas, posicoesDitas } from './alvos.js';

const lista = [
  'Paulo Almeida', 'Pedro Inácio', 'Pedro Inácio', 'Cleison Martins Teixeira', 'Cleyton Martins Teixeira',
  'Juscelino Ferreira Da Silva', 'Odivan Garcia', 'Silvana G Carneiro', 'João Adilson Monteiro',
  'João Candido Queiroz', 'Sidney Ferreira Lima',
].map((nome, i) => ({ id: i + 100, nome }));
const achar = (texto, nome, numero, cotas = lista) =>
  localizarCotas({ cotas, listaOriginal: lista, nome, numero, texto });
const nomes = (r) => r.cotas?.map((c) => c.nome);

test('caso real: número inventado pela IA é ignorado', () => {
  const t = 'Retira Sidney Ferreira Lima da lista';
  assert.deepEqual(nomes(achar(t, 'Sidney Ferreira Lima', 7)), ['Sidney Ferreira Lima']);
  assert.ok(achar(t, undefined, 7).erro);
});

test('tolera erro de transcrição e nome incompleto', () => {
  assert.deepEqual(nomes(achar('Retira Seidiney Ferreira Lima', 'Seidiney Ferreira Lima')), ['Sidney Ferreira Lima']);
  // a IA copia a grafia da lista, mas transcreve de outro jeito
  assert.deepEqual(nomes(achar('Retire o Sidinei Ferreira Lima da lista', 'Sidney Ferreira Lima')), ['Sidney Ferreira Lima']);
  assert.deepEqual(nomes(achar('tira Cleiton Martins Teixeira', 'Cleiton Martins Teixeira')), ['Cleyton Martins Teixeira']);
  assert.deepEqual(nomes(achar('tira o sidney', 'Sidney Ferreira Lima')), ['Sidney Ferreira Lima']);
  assert.deepEqual(nomes(achar('tira o Odvan Garcia', 'Odvan Garcia')), ['Odivan Garcia']);
});

test('na dúvida não altera', () => {
  assert.match(achar('tira o João', 'João Adilson Monteiro').erro, /mais de uma/);
  assert.match(achar('tira Cleinton Martins Teixeira', 'Cleinton Martins Teixeira').erro, /mais de uma/);
  assert.match(achar('tira a Paula Ferreira Lima', 'Paula Ferreira Lima').erro, /Não encontrei/);
  assert.ok(achar('tira o Ferreira', 'Sidney Ferreira Lima').erro);
  assert.match(achar('tira a cota 7 do Sidney', 'Sidney', 7).erro, /é de \*Odivan/);
});

test('número dito continua valendo, na posição de antes da mensagem', () => {
  assert.deepEqual(nomes(achar('remove as cotas 03 e 07', undefined, 7, lista.filter((c) => c.id !== 102))), ['Odivan Garcia']);
  assert.deepEqual(nomes(achar('tira a cota sete', 'Silvana G Carneiro', 7)), ['Odivan Garcia']);
  assert.deepEqual(nomes(achar('tira a última', undefined, 11)), ['Sidney Ferreira Lima']);
  assert.ok(achar('tira a cota 7', undefined, 8).erro);
});

test('duas cotas da mesma pessoa', () => {
  assert.equal(achar('tira uma cota do Pedro Inácio', 'Pedro Inácio', 1).cotas.length, 2);
  assert.equal(achar('tira o Pedro Inácio', 'Pedro Inácio').cotas.length, 2);
});

test('posicoesDitas', () => {
  const p = (t) => [...posicoesDitas(t, 87)].sort((a, b) => a - b);
  assert.deepEqual(p('cota quarenta e dois'), [42]);
  assert.deepEqual(p('cotas três e cinco'), [3, 5]);
  assert.deepEqual(p('da 3 até a 6'), [3, 4, 5, 6]);
  assert.deepEqual(p('tira 2 cotas do João'), []);
  assert.deepEqual(p('tira a 46ª'), [46]);
  assert.deepEqual(p('cota um'), [1]);
});
