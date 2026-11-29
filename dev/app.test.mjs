import test from 'node:test';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import assert from 'node:assert/strict';
import { mockRedis } from './mock-redis.mjs';
import handler, { sortear, conferirSorteio } from '../api/app.js';

const PINS_DO_TESTE = new Set(['0000', '1111', '2222', '7777', '1357', '2468', '3579', '2580', '4826', '4827']);
function pinAleatorio(...evitar) {
  for (;;) {
    const pin = String(randomInt(10000)).padStart(4, '0');
    if (!/^(\d)\1{3}$/.test(pin) && !PINS_DO_TESTE.has(pin) && !evitar.includes(pin)) return pin;
  }
}
const segredoAleatorio = () => randomBytes(32).toString('base64url');
const FAMILY_PIN = pinAleatorio();
const ADMIN_PIN = pinAleatorio(FAMILY_PIN);

Object.assign(process.env, {
  FAMILY_PIN,
  ADMIN_PIN,
  SEGREDO: segredoAleatorio(),
  UPSTASH_REDIS_REST_URL: 'http://mock',
  UPSTASH_REDIS_REST_TOKEN: 'mock',
});
const db = mockRedis();

let token = '';
async function call(a, body = {}, ip = '1.1.1.1') {
  const out = { status: 200, headers: {} };
  const res = {
    setHeader: (k, v) => { out.headers[k] = v; },
    status(c) { out.status = c; return this; },
    json(o) { out.body = o; return this; },
  };
  await handler({ query: { a }, body, headers: { 'x-familia': token, 'x-forwarded-for': ip } }, res);
  if (out.body?.token) token = out.body.token;
  return out;
}

const nomes = (n) => Array.from({ length: n }, (_, i) => 'p' + i);
const PINS = { Ana: '1357', Bia: '2468', Caio: '3579', Zeca: '2580', Zuca: '2580' };
let ana;
let lista;

test('sorteio: ninguém tira a si mesmo e ninguém é tirado duas vezes (2 a 60 pessoas, 200x cada)', () => {
  for (let n = 2; n <= 60; n++) {
    for (let r = 0; r < 200; r++) {
      const ids = nomes(n);
      const m = sortear(ids);
      assert.equal(Object.keys(m).length, n);
      assert.equal(new Set(Object.values(m)).size, n, 'ninguém tirado por duas pessoas');
      for (const id of ids) assert.notEqual(m[id], id, 'ninguém tira a si mesmo');
    }
  }
});

test('sorteio: as 9 combinações válidas de 4 pessoas saem com a mesma chance (~2000 em 18000)', () => {
  const contagem = new Map();
  for (let r = 0; r < 18000; r++) {
    const m = sortear(nomes(4));
    const chave = nomes(4).map((id) => m[id]).join(',');
    contagem.set(chave, (contagem.get(chave) || 0) + 1);
  }
  assert.equal(contagem.size, 9, 'todas as 9 combinações aparecem');
  for (const [chave, vezes] of contagem) assert.ok(vezes > 1800 && vezes < 2200, `${chave} saiu ${vezes}x`);
});

test('sorteio: não segue a ordem da lista (com 6 pessoas, p0 tira cada uma das outras ~20%)', () => {
  const vezes = {};
  for (let r = 0; r < 10000; r++) {
    const tirou = sortear(nomes(6)).p0;
    vezes[tirou] = (vezes[tirou] || 0) + 1;
  }
  assert.deepEqual(Object.keys(vezes).sort(), ['p1', 'p2', 'p3', 'p4', 'p5']);
  for (const v of Object.values(vezes)) assert.ok(v > 1750 && v < 2250, `p0 tirou alguém ${v}x`);
});

test('conferência barra sorteio quebrado', () => {
  const ids = ['a', 'b', 'c'];
  assert.throws(() => conferirSorteio({ a: 'a', b: 'c', c: 'b' }, ids), /regra quebrada/, 'tirou a si mesmo');
  assert.throws(() => conferirSorteio({ a: 'b', b: 'a', c: 'a' }, ids), /regra quebrada/, 'tirado duas vezes');
  assert.throws(() => conferirSorteio({ a: 'b', b: 'c' }, ids), /regra quebrada/, 'faltou alguém');
  assert.throws(() => sortear(['a']), /2\+ pessoas/, 'uma pessoa só');
  assert.throws(() => sortear(['a', 'a', 'b']), /sem repetição/, 'id repetido');
});

test('senha da família', async () => {
  assert.equal((await call('lista')).status, 403);
  assert.equal((await call('login', { pin: '0000' })).status, 401);
  assert.equal((await call('login', { pin: FAMILY_PIN })).status, 200);
});

test('cadastro: regras de nome e PIN', async () => {
  ana = (await call('salvar', { nome: 'Ana', pin: PINS.Ana, camisa: 'M' })).body.pessoa;
  assert.equal(ana.pin, undefined);
  assert.equal((await call('salvar', { nome: 'ana', pin: '2222' })).status, 400, 'nome repetido');
  assert.equal((await call('salvar', { nome: 'Bia', pin: '12a4' })).status, 400, 'PIN inválido');
  assert.equal((await call('salvar', { nome: 'Bia', pin: FAMILY_PIN })).status, 400, 'igual à senha da família');
  assert.equal((await call('salvar', { nome: 'Bia', pin: '7777' })).status, 400, '4 números iguais');
  assert.equal((await call('salvar', { nome: '  ÁNA ', pin: '2580', sapato: '40' })).status, 400, 'mesmo nome com acento e espaço');
  assert.equal((await call('salvar', { nome: 'Zeca', pin: '1111', sapato: '40' })).status, 400, '4 números iguais com dica');
});

test('cadastro: pelo menos uma dica (tamanho ou "Quero ganhar" com 3+ letras)', async () => {
  const semDica = (extra) => call('salvar', { nome: 'Sem Dica', pin: '2580', ...extra });
  assert.equal((await semDica({})).status, 400);
  assert.equal((await semDica({ sugestoes: '  a ' })).status, 400);
  assert.equal((await semDica({ naoGosto: 'meia' })).status, 400, '"Não quero ganhar" sozinho não conta');
  assert.match((await semDica({})).body.erro, /pelo menos um tamanho/);
});

test('cadastro: PIN repetido é permitido', async () => {
  assert.equal((await call('salvar', { nome: 'Zeca', pin: PINS.Zeca, sugestoes: 'Livro' })).status, 200);
  assert.equal((await call('salvar', { nome: 'Zuca', pin: PINS.Zuca, calcaLetra: 'G' })).status, 200);
  assert.equal((await call('salvar', { nome: 'Bia', pin: PINS.Bia, sapato: '36' })).status, 200);
  assert.equal((await call('salvar', { nome: 'Caio', pin: PINS.Caio, calcaNum: '42' })).status, 200);
});

test('edição: exige o PIN e mantém a regra da dica', async () => {
  assert.equal((await call('salvar', { id: ana.id, pin: '0000', nome: 'Hacker' })).status, 401);
  assert.equal((await call('salvar', { id: ana.id, pin: PINS.Ana, nome: 'Ana', camisa: 'G' })).body.pessoa.camisa, 'G');
  assert.equal((await call('salvar', { id: ana.id, pin: PINS.Ana, nome: 'Ana' })).status, 400, 'não pode apagar todas as dicas');
});

test('lista não expõe PIN', async () => {
  lista = (await call('lista')).body;
  assert.equal(lista.pessoas.length, 5);
  assert.ok(lista.pessoas.every((p) => !('pin' in p)));
  assert.equal(lista.sorteioFeito, false);
});

test('entrar e sortear', async () => {
  assert.equal((await call('entrar', { id: ana.id, pin: '0000' })).status, 401);
  assert.equal((await call('entrar', { id: ana.id, pin: PINS.Ana })).body.amigo, null);
  assert.equal((await call('admin', { adminPin: '1111', op: 'sortear' })).status, 401);
  assert.equal((await call('admin', { adminPin: ADMIN_PIN, op: 'sortear' })).body.sorteados, 5);
  assert.ok(['Bia', 'Caio', 'Zeca', 'Zuca'].includes((await call('entrar', { id: ana.id, pin: PINS.Ana })).body.amigo));
  assert.equal((await call('lista')).body.sorteioFeito, true);
});

test('sorteio pelo servidor e banco: cada um vê alguém diferente e nunca a si mesmo (50x)', async () => {
  for (let r = 0; r < 50; r++) {
    await call('admin', { adminPin: ADMIN_PIN, op: 'sortear' });
    const tirados = [];
    for (const p of lista.pessoas) {
      const amigo = (await call('entrar', { id: p.id, pin: PINS[p.nome] })).body.amigo;
      assert.ok(amigo && amigo !== p.nome, `${p.nome} tirou ${amigo}`);
      tirados.push(amigo);
    }
    assert.equal(new Set(tirados).size, 5);
  }
});

test('quem vê o banco não descobre PIN nem quem tirou quem', async () => {
  const pessoas = [...db.get('pessoas').values()].map((j) => JSON.parse(j));
  const ids = pessoas.map((p) => p.id);
  const nomesDb = pessoas.map((p) => p.nome);
  for (const p of pessoas) {
    assert.equal(p.pin, undefined, 'sem PIN em texto');
    assert.ok(p.pinHash, 'só o HMAC');
  }
  const bancoPessoas = [...db.get('pessoas').values()].join('|');
  for (const pin of ['1357', '2468', '3579', '2580']) assert.ok(!bancoPessoas.includes(`"${pin}"`), `PIN ${pin} não aparece`);
  for (const [quem, valor] of db.get('sorteio')) {
    assert.ok(ids.includes(quem));
    for (const x of [...ids, ...nomesDb]) assert.ok(!valor.includes(x), 'resultado do sorteio não aparece em texto');
  }
  const certo = process.env.SEGREDO;
  const anaDb = pessoas.find((p) => p.nome === 'Ana');
  const tokenCerto = token;
  process.env.SEGREDO = segredoAleatorio();
  await call('login', { pin: FAMILY_PIN });
  const status = (await call('entrar', { id: anaDb.id, pin: PINS.Ana })).status;
  process.env.SEGREDO = certo;
  token = tokenCerto;
  assert.equal(status, 401, 'com outro SEGREDO nem o PIN confere');
  assert.ok((await call('entrar', { id: anaDb.id, pin: PINS.Ana })).body.amigo);
});

test('bloqueia depois de muitas tentativas erradas', async () => {
  for (let i = 0; i < 20; i++) await call('login', { pin: '0000' }, '6.6.6.6');
  assert.equal((await call('login', { pin: FAMILY_PIN }, '6.6.6.6')).status, 429);
  assert.equal((await call('entrar', { id: ana.id, pin: PINS.Ana }, '6.6.6.6')).status, 200, 'mesmo Wi-Fi: quem erra a senha não bloqueia os outros');
  for (let i = 0; i < 20; i++) await call('entrar', { id: ana.id, pin: '0000' }, '6.6.6.6');
  assert.equal((await call('entrar', { id: ana.id, pin: PINS.Ana }, '6.6.6.6')).status, 429, 'chute no PIN de uma pessoa continua limitado');
});

test('bloqueio vale para pedidos em paralelo', async () => {
  const r = await Promise.all(Array.from({ length: 50 }, (_, i) => call('admin', { adminPin: String(1000 + i), op: 'ver' }, '7.7.7.7')));
  assert.ok(r.filter((x) => x.status === 401).length <= 20);
});

test('token da família não sai só da senha', async () => {
  const salvo = token;
  token = createHash('sha256').update('amigo-secreto:' + FAMILY_PIN).digest('hex');
  assert.equal((await call('lista')).status, 403);
  token = salvo;
});

test('remover alguém desfaz o sorteio', async () => {
  const { id } = (await call('salvar', { nome: 'Sai Logo', pin: '4826', sapato: '40' })).body.pessoa;
  await call('admin', { adminPin: ADMIN_PIN, op: 'sortear' });
  const r = await call('admin', { adminPin: ADMIN_PIN, op: 'apagar', id });
  assert.equal(r.body.sorteados, 0);
  assert.ok(!(await call('lista')).body.pessoas.some((p) => p.id === id));
  assert.equal((await call('lista')).body.sorteioFeito, false);
});

test('sorteio teste: segue as regras e não grava nada', async () => {
  assert.equal((await call('admin', { adminPin: '1111', op: 'teste' })).status, 401);
  for (let r = 0; r < 30; r++) {
    const { teste, sorteados } = (await call('admin', { adminPin: ADMIN_PIN, op: 'teste' })).body;
    assert.equal(sorteados, 0);
    assert.equal(teste.length, 5);
    assert.ok(teste.every((t) => t.de !== t.para));
    assert.equal(new Set(teste.map((t) => t.para)).size, 5);
  }
  assert.equal(db.has('sorteio'), false);
  assert.equal((await call('lista')).body.sorteioFeito, false);
});

test('evento: dia, hora e valor só com números', async () => {
  await call('admin', { adminPin: ADMIN_PIN, op: 'evento', dia: '2026-12-24', hora: '20:00', local: 'Casa', valor: 'R$ 1.000' });
  assert.deepEqual((await call('lista')).body.evento, { dia: '2026-12-24', hora: '20:00', local: 'Casa', valor: '1000' });
  await call('admin', { adminPin: ADMIN_PIN, op: 'evento', dia: '24/12', hora: 'x' });
  const ev = (await call('lista')).body.evento;
  assert.equal(ev.dia, '');
  assert.equal(ev.hora, '');
});

test('sapato com dois números fica salvo por pessoa', async () => {
  const p = (await call('salvar', { id: ana.id, pin: PINS.Ana, nome: 'Ana', sapato: '40', sapatoDuplo: 'on' })).body.pessoa;
  assert.equal(p.sapatoDuplo, true);
  assert.equal((await call('salvar', { id: ana.id, pin: PINS.Ana, nome: 'Ana', sapato: '40' })).body.pessoa.sapatoDuplo, false);
});

test('resetar PIN: mantém dados e sorteio, só a pessoa cria um novo, uma única vez', async () => {
  const bia = (await call('lista')).body.pessoas.find((p) => p.nome === 'Bia');
  await call('admin', { adminPin: ADMIN_PIN, op: 'sortear' });
  const antes = new Map(db.get('sorteio'));
  const amigoAntes = (await call('entrar', { id: bia.id, pin: PINS.Bia })).body.amigo;
  const pessoasAntes = (await call('lista')).body.pessoas;

  assert.equal((await call('admin', { adminPin: '1111', op: 'resetar', id: bia.id })).status, 401);
  assert.equal((await call('novoPin', { id: bia.id, pin: '4827' })).status, 409, 'sem reset não cria PIN');
  assert.equal((await call('admin', { adminPin: ADMIN_PIN, op: 'resetar', id: 'nao-existe' })).status, 404);
  assert.equal((await call('admin', { adminPin: ADMIN_PIN, op: 'resetar', id: bia.id })).body.sorteados, 5);

  assert.deepEqual(new Map(db.get('sorteio')), antes, 'sorteio intacto');
  const depois = (await call('lista')).body.pessoas;
  assert.deepEqual(depois.filter((p) => p.resetado).map((p) => p.id), [bia.id], 'só a Bia aparece como resetada');
  assert.deepEqual(depois.map(({ resetado, sessao, ...p }) => p), pessoasAntes.map(({ sessao, ...p }) => p), 'dados intactos');
  assert.equal(depois.find((p) => p.id === bia.id).sessao, (bia.sessao || 0) + 1, 'sessão nova desconecta os aparelhos');
  assert.ok(depois.filter((p) => p.id !== bia.id).every((p) => !p.sessao), 'os outros continuam conectados');
  assert.ok(depois.every((p) => !('pinHash' in p)));
  assert.equal((await call('entrar', { id: bia.id, pin: PINS.Bia })).status, 409, 'PIN antigo para de valer');
  assert.equal((await call('salvar', { id: bia.id, pin: PINS.Bia, nome: 'Bia', sapato: '36' })).status, 401);
  assert.equal((await call('novoPin', { id: bia.id, pin: '7777' })).status, 400, 'regras do PIN valem');
  assert.equal((await call('novoPin', { id: bia.id, pin: FAMILY_PIN })).status, 400);

  const r = await call('novoPin', { id: bia.id, pin: '4827' });
  assert.equal(r.status, 200);
  assert.equal(r.body.amigo, amigoAntes, 'continua com o mesmo amigo');
  assert.equal(r.body.pessoa.sessao, (bia.sessao || 0) + 1, 'aparelho novo guarda a sessão nova');
  assert.equal((await call('novoPin', { id: bia.id, pin: '1357' })).status, 409, 'ninguém troca de novo');
  assert.ok(!(await call('lista')).body.pessoas.some((p) => p.resetado), 'depois de criar, some o aviso');
  assert.equal((await call('entrar', { id: bia.id, pin: '4827' })).body.amigo, amigoAntes);
  assert.equal((await call('entrar', { id: bia.id, pin: PINS.Bia })).status, 401);
  assert.deepEqual(new Map(db.get('sorteio')), antes);
  PINS.Bia = '4827';
});

test('resetar PIN: dois pedidos ao mesmo tempo, só um cria', async () => {
  const bia = (await call('lista')).body.pessoas.find((p) => p.nome === 'Bia');
  await call('admin', { adminPin: ADMIN_PIN, op: 'resetar', id: bia.id });
  const r = await Promise.all(['1357', '2468'].map((pin) => call('novoPin', { id: bia.id, pin })));
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 409]);
  const vencedor = ['1357', '2468'][r.findIndex((x) => x.status === 200)];
  assert.equal((await call('entrar', { id: bia.id, pin: vencedor })).status, 200);
});

test('quem já viu o amigo: só com o PIN, organizador vê quem falta, sorteio novo zera', async () => {
  const admin = async (op, extra) => (await call('admin', { adminPin: ADMIN_PIN, op, ...extra })).body;
  const todos = (await call('lista')).body.pessoas;
  const ana = todos.find((p) => p.nome === 'Ana');
  await admin('sortear');
  db.delete('vistosDesde');
  const antes = new Map(db.get('sorteio'));

  let r = await admin('ver');
  assert.equal(r.viram, 0);
  assert.equal(r.faltam.length, todos.length);
  assert.equal(r.vistosDesde, null);

  assert.equal((await call('vi', { id: ana.id, pin: '0000' })).status, 401, 'sem PIN não marca');
  assert.equal((await call('vi', { id: ana.id, pin: PINS.Ana })).status, 200);
  assert.equal((await call('vi', { id: ana.id, pin: PINS.Ana })).status, 200, 'ver de novo não conta duas vezes');
  r = await admin('ver');
  assert.equal(r.viram, 1);
  assert.ok(!r.faltam.includes('Ana'));
  assert.equal(r.faltam.length, todos.length - 1);
  assert.ok(r.vistosDesde > 0, 'sorteio antigo mostra desde quando conta');
  assert.deepEqual(new Map(db.get('sorteio')), antes, 'sorteio intacto');
  assert.ok(!JSON.stringify(r).includes(ana.id), 'não expõe ids nem pares');

  assert.equal((await admin('teste')).viram, 1, 'sorteio teste não zera');
  await admin('sortear');
  r = await admin('ver');
  assert.equal(r.viram, 0, 'sorteio novo zera');
  await call('vi', { id: ana.id, pin: PINS.Ana });
  assert.equal((await admin('ver')).vistosDesde, null, 'sorteio novo conta desde o início');
  await admin('desfazer');
  r = await admin('ver');
  assert.equal(r.sorteados, 0);
  assert.equal(db.has('vistos'), false);
  assert.equal((await call('vi', { id: ana.id, pin: PINS.Ana })).status, 200);
  assert.equal(db.has('vistos'), false, 'sem sorteio não marca');
});
