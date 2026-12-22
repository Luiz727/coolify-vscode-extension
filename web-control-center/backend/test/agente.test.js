import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { createAuthMiddleware, createSession, loadAuthConfig } from '../auth.js';
import {
  PARTES,
  carregarTokenAgente,
  criarArmazem,
  criarRotasAgente,
  criarRotasTela,
  limparParte,
} from '../agente.js';
import { aguardando, criarLeituraProducao, escolherMain, juntarPlanos, lerPlano } from '../producao.js';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(AQUI, 'fixtures', 'agente');
const fixture = (nome) => JSON.parse(fs.readFileSync(path.join(FIX, nome), 'utf8'));
const TOKEN = 'a'.repeat(40);
const SERVICO = 's'.repeat(40);
const silencioso = { error() {}, warn() {}, log() {} };

async function subir({ token = TOKEN, agora } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agente-'));
  let relogio = Date.parse('2026-12-22T12:00:00Z');
  const armazem = criarArmazem({ dir, agora: agora || (() => relogio) });
  const auditoria = [];
  const app = express();
  // Mesma ordem do server.js: agente antes do json global e do requireWebAuth.
  app.use('/api/agente/v1', criarRotasAgente({ armazem, token, logger: silencioso }));
  app.use(express.json({ limit: '256kb' }));
  const authConfig = loadAuthConfig({ WEB_AUTH_USER: 'op', WEB_AUTH_PASSWORD: 'x', WEB_ACCESS_TOKEN: SERVICO });
  app.use('/api', createAuthMiddleware(authConfig));
  app.get('/api/resources', (_req, res) => res.json({ ok: true }));
  app.use('/api/pc', criarRotasTela({ armazem, token, auditar: (e) => auditoria.push(e) }));
  const servidor = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${servidor.address().port}`;
  const sessao = createSession('op');
  return {
    armazem, dir, auditoria, base, sessao,
    avancar: (ms) => { relogio += ms; },
    fechar: () => new Promise((r) => servidor.close(r)),
  };
}

const json = (corpo) => JSON.stringify(corpo);
const comToken = (t, extra = {}) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', ...extra });

function corpoParte(dados, extra = {}) {
  return { versao: 1, agente_id: 'pc', event_id: `ev-${Math.random().toString(36).slice(2, 12)}`, gerado_em: '2026-12-22T12:00:00Z', pedido_id: null, dados, ...extra };
}

async function put(ctx, parte, corpo, cab = {}) {
  const r = await fetch(`${ctx.base}/api/agente/v1/partes/${parte}`, {
    method: 'PUT', headers: comToken(TOKEN, { 'Idempotency-Key': corpo.event_id, ...cab }), body: json(corpo),
  });
  return { status: r.status, corpo: await r.json() };
}

test('sem token configurado as rotas do agente dao 503 e o atualizar tambem', async () => {
  const ctx = await subir({ token: '' });
  try {
    const r = await fetch(`${ctx.base}/api/agente/v1/pedidos`, { headers: comToken(TOKEN) });
    assert.equal(r.status, 503);
    const t = await fetch(`${ctx.base}/api/pc/atualizar`, { method: 'POST', headers: comToken(ctx.sessao) });
    assert.equal(t.status, 503);
  } finally {
    await ctx.fechar();
  }
});

test('token curto conta como ausente', () => {
  assert.equal(carregarTokenAgente({ CONTROL_API_TOKEN_AGENTE: 'curto' }, silencioso), '');
  assert.equal(carregarTokenAgente({ CONTROL_API_TOKEN_AGENTE: TOKEN }, silencioso), TOKEN);
});

test('tokens nao se cruzam: agente fora do /api, sessao e servico fora do agente', async () => {
  const ctx = await subir();
  try {
    assert.equal((await fetch(`${ctx.base}/api/resources`, { headers: comToken(TOKEN) })).status, 401);
    assert.equal((await fetch(`${ctx.base}/api/agente/v1/pedidos`, { headers: comToken(ctx.sessao) })).status, 403);
    assert.equal((await fetch(`${ctx.base}/api/agente/v1/pedidos`, { headers: comToken(SERVICO) })).status, 403);
    assert.equal((await fetch(`${ctx.base}/api/agente/v1/pedidos`)).status, 403);
    assert.equal((await fetch(`${ctx.base}/api/agente/v1/pedidos`, { headers: comToken(TOKEN) })).status, 200);
  } finally {
    await ctx.fechar();
  }
});

test('retrato: gravado, duplicado, mais antigo e fora do esquema', async () => {
  const ctx = await subir();
  try {
    const corpo = corpoParte(fixture('planos.json'));
    assert.deepEqual((await put(ctx, 'planos', corpo)).corpo.status, 'gravado');
    assert.deepEqual((await put(ctx, 'planos', corpo)).corpo, { status: 'skipped', reason: 'duplicado' });
    const velho = corpoParte(fixture('planos.json'), { gerado_em: '2026-12-22T11:00:00Z' });
    assert.deepEqual((await put(ctx, 'planos', velho)).corpo, { status: 'skipped', reason: 'mais_antigo' });
    assert.equal((await put(ctx, 'env', corpoParte({}))).status, 400);
    assert.equal((await put(ctx, 'planos', corpoParte(fixture('planos.json'), { versao: 2 }))).corpo.reason, 'versao');
    assert.equal((await put(ctx, 'planos', corpoParte(['x']))).corpo.reason, 'esquema');
    assert.equal((await put(ctx, 'planos', corpoParte({}, { gerado_em: 'ontem' }))).corpo.reason, 'gerado_em');
    const guardado = ctx.armazem.lerPartes().planos;
    assert.deepEqual(guardado.dados, fixture('planos.json'));
  } finally {
    await ctx.fechar();
  }
});

test('todas as fixtures passam iguais pelo esquema e a suja sai limpa (mesmo resultado do filtro.py)', () => {
  for (const parte of PARTES) assert.deepEqual(limparParte(parte, fixture(`${parte}.json`)), fixture(`${parte}.json`), parte);
  const suja = fixture('filtro-sessoes.json');
  assert.deepEqual(limparParte(suja.parte, suja.entrada), suja.esperado);
});

test('corpo gzip e aceito e acima de 3 MB da 413', async () => {
  const ctx = await subir();
  try {
    const corpo = corpoParte(fixture('sessoes.json'));
    const r = await fetch(`${ctx.base}/api/agente/v1/partes/sessoes`, {
      method: 'PUT', headers: comToken(TOKEN, { 'Content-Encoding': 'gzip', 'Idempotency-Key': corpo.event_id }), body: zlib.gzipSync(json(corpo)),
    });
    assert.equal((await r.json()).status, 'gravado');
    const grande = corpoParte({ itens: [{ title: 'x'.repeat(3.2 * 1024 * 1024) }] });
    const g = await fetch(`${ctx.base}/api/agente/v1/partes/sessoes`, {
      method: 'PUT', headers: comToken(TOKEN, { 'Content-Encoding': 'gzip', 'Idempotency-Key': grande.event_id }), body: zlib.gzipSync(json(grande)),
    });
    assert.equal(g.status, 413);
  } finally {
    await ctx.fechar();
  }
});

test('pedido: um aberto por vez, entrega ao agente, resultado e auditoria', async () => {
  const ctx = await subir();
  try {
    const a = await (await fetch(`${ctx.base}/api/pc/atualizar`, { method: 'POST', headers: comToken(ctx.sessao) })).json();
    assert.equal(a.novo, true);
    const b = await (await fetch(`${ctx.base}/api/pc/atualizar`, { method: 'POST', headers: comToken(ctx.sessao) })).json();
    assert.equal(b.novo, false);
    assert.equal(b.pedido.id, a.pedido.id);
    assert.equal(ctx.auditoria.length, 1);
    assert.equal(ctx.auditoria[0].type, 'pc.atualizar');
    const p = await (await fetch(`${ctx.base}/api/agente/v1/pedidos?espera=0`, { headers: comToken(TOKEN) })).json();
    assert.deepEqual(p.pedidos.map((x) => x.id), [a.pedido.id]);
    assert.deepEqual(p.config, { intervalo_min: 15 });
    const vazio = await (await fetch(`${ctx.base}/api/agente/v1/pedidos?espera=0`, { headers: comToken(TOKEN) })).json();
    assert.deepEqual(vazio.pedidos, []);
    const url = `${ctx.base}/api/agente/v1/pedidos/${a.pedido.id}/resultado`;
    const corpo = json({ event_id: 'ev-resultado-1', estado: 'concluido', partes_ok: ['planos', 'env'], partes_falhas: [{ parte: 'git', motivo: 'qualquer' }] });
    assert.deepEqual(await (await fetch(url, { method: 'POST', headers: comToken(TOKEN), body: corpo })).json(), { status: 'gravado' });
    assert.deepEqual(await (await fetch(url, { method: 'POST', headers: comToken(TOKEN), body: corpo })).json(), { status: 'skipped', reason: 'ja_finalizado' });
    const estado = await (await fetch(`${ctx.base}/api/pc/estado`, { headers: comToken(ctx.sessao) })).json();
    assert.equal(estado.pedido.estado, 'concluido');
    assert.deepEqual(estado.pedido.partes_ok, ['planos']);
    assert.deepEqual(estado.pedido.partes_falhas, [{ parte: 'git', motivo: 'script_falhou' }]);
    assert.equal(estado.agente.online, true);
    const outro = `${ctx.base}/api/agente/v1/pedidos/nao-existe-1/resultado`;
    assert.deepEqual(await (await fetch(outro, { method: 'POST', headers: comToken(TOKEN), body: corpo })).json(), { status: 'skipped', reason: 'desconhecido' });
  } finally {
    await ctx.fechar();
  }
});

test('consulta longa acorda quando o pedido chega', async () => {
  const ctx = await subir({ agora: () => Date.now() });
  try {
    const inicio = Date.now();
    const espera = fetch(`${ctx.base}/api/agente/v1/pedidos?espera=20`, { headers: comToken(TOKEN) }).then((r) => r.json());
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(ctx.armazem.esperandoAgora(), 1);
    await fetch(`${ctx.base}/api/pc/atualizar`, { method: 'POST', headers: comToken(ctx.sessao) });
    const resposta = await espera;
    assert.equal(resposta.pedidos.length, 1);
    assert.ok(Date.now() - inicio < 5000);
  } finally {
    await ctx.fechar();
  }
});

test('pedido sem resultado vence em 10 minutos', async () => {
  const ctx = await subir();
  try {
    await fetch(`${ctx.base}/api/pc/atualizar`, { method: 'POST', headers: comToken(ctx.sessao) });
    ctx.avancar(11 * 60 * 1000);
    const estado = await (await fetch(`${ctx.base}/api/pc/estado`, { headers: comToken(ctx.sessao) })).json();
    assert.equal(estado.pedido.estado, 'expirado');
    assert.equal(estado.agente.online, false);
  } finally {
    await ctx.fechar();
  }
});

test('intervalo so aceita a lista e vai ao agente', async () => {
  const ctx = await subir();
  try {
    const ruim = await fetch(`${ctx.base}/api/pc/config`, { method: 'PUT', headers: comToken(ctx.sessao), body: json({ intervalo_min: 1 }) });
    assert.equal(ruim.status, 400);
    const bom = await fetch(`${ctx.base}/api/pc/config`, { method: 'PUT', headers: comToken(ctx.sessao), body: json({ intervalo_min: 5 }) });
    assert.equal((await bom.json()).config.intervalo_min, 5);
    const p = await (await fetch(`${ctx.base}/api/agente/v1/pedidos`, { headers: comToken(TOKEN) })).json();
    assert.deepEqual(p.config, { intervalo_min: 5 });
    assert.equal(ctx.auditoria.at(-1).type, 'pc.config');
  } finally {
    await ctx.fechar();
  }
});

const PLANO = `# Plano: Exemplo do Conect

**Sistema dono:** dominio-conect · **Origem:** pedido
**Worktree / branch:** \`.worktrees/x/dominio-conect\`, \`codex/exemplo-x\` · **Base:** abc

## Execução

**Estado:** em execução · **Aprovado em:** 22/12
**Aguarda do usuário:** nada

- [x] P1 — primeira [link](http://a.b) com 123.456.789-09
- [ ] P2 — segunda

## Outra
- [ ] fora da execução
`;

test('leitor de plano segue o sincroniza_planos.py', () => {
  const p = lerPlano(PLANO, { slug: 'exemplo', sistemaRepo: 'Raiz' });
  assert.equal(p.titulo, 'Exemplo do Conect');
  assert.equal(p.sistema, 'Conect');
  assert.equal(p.situacao, 'execucao');
  assert.equal(p.estado, 'em execução');
  assert.deepEqual([p.feitas, p.total], [1, 2]);
  assert.equal(p.itens[0].t, 'P1 — primeira link com [documento]');
  assert.equal(p.branch, 'codex/exemplo-x');
  assert.equal(lerPlano('# Sem nada\n', { slug: 's', sistemaRepo: 'Chat' }), null);
  const concluido = lerPlano(PLANO.replace('em execução', 'concluído'), { slug: 'e', sistemaRepo: 'Chat' });
  assert.equal(concluido.situacao, 'concluido');
  assert.equal(concluido.sistema, 'Chat');
});

test('aguardam deploy, escolha da main e juncao de planos', () => {
  const commits = [{ sha: 'c3' }, { sha: 'c2' }, { sha: 'c1' }];
  assert.deepEqual(aguardando(commits, 'c2').aguardam, [{ sha: 'c3' }]);
  assert.deepEqual(aguardando(commits, 'zz'), { aguardam: commits, mais_de: true });
  assert.deepEqual(aguardando(commits, null), { aguardam: null, mais_de: false });
  const gh = { sha_remoto: 'g', buscado_em: '2026-12-22T10:00:00Z' };
  const ag = { sha_remoto: 'a', buscado_em: '2026-12-22T11:00:00Z' };
  assert.equal(escolherMain(gh, ag).fonte, 'agente');
  assert.equal(escolherMain({ ...gh, buscado_em: '2026-12-22T12:00:00Z' }, ag).fonte, 'github');
  assert.equal(escolherMain(null, ag).fonte, 'agente');
  const planos = juntarPlanos(
    [{ id: 'r-a', origem: 'principal', feitas: 1 }, { id: 'r-b', origem: 'worktree', feitas: 0 }],
    [{ id: 'r-a', origem: 'main', feitas: 2 }, { id: 'r-b', origem: 'main', feitas: 3 }, { id: 'r-c', origem: 'main', feitas: 0 }]
  );
  const porId = Object.fromEntries(planos.map((p) => [p.id, p.origem]));
  assert.deepEqual(porId, { 'r-a': 'main', 'r-b': 'worktree', 'r-c': 'main' });
});

test('leitura de producao junta GitHub, Coolify e agente, com cache da parte remota', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'producao-'));
  let agora = Date.parse('2026-12-22T12:00:00Z');
  const armazem = criarArmazem({ dir, agora: () => agora });
  armazem.gravarParte({
    parte: 'mapa', eventId: 'ev-mapa-1', geradoEm: '2026-12-22T11:00:00Z', pedidoId: null,
    dados: { sistemas: [{ sistema: 'Chat', pasta: 'nixconchat', repo_github: 'dono/chat', branch_entrega: 'main', apps_coolify: ['app12345'] }] },
  });
  const chamadas = [];
  const fetchImpl = async (url, init) => {
    chamadas.push(url);
    assert.equal(init.headers.Authorization, 'Bearer gh-token');
    const resp = (corpo, texto = false) => ({ ok: true, status: 200, json: async () => corpo, text: async () => (texto ? corpo : '') });
    if (url.includes('/commits?')) return resp([{ sha: 'c3abcdef0', commit: { message: 'feat: tres\ncorpo', committer: { date: '2026-12-22T11:30:00Z' } } }, { sha: 'c2abcdef0', commit: { message: 'fix: dois', committer: { date: '2026-12-22T10:00:00Z' } } }]);
    if (url.includes('/contents/docs/planos')) return resp([{ type: 'file', name: 'exemplo.md', sha: 'b1' }, { type: 'file', name: '_modelo.md', sha: 'b2' }]);
    if (url.includes('/git/blobs/b1')) return resp(PLANO, true);
    throw new Error(`url inesperada ${url}`);
  };
  const coolify = { call: async () => ({ deployments: [{ status: 'failed', commit: 'c3abcdef0' }, { status: 'finished', commit: 'HEAD' }, { status: 'finished', commit: 'c2abcdef0', created_at: '2026-12-22T10:05:00Z' }] }) };
  const leitura = criarLeituraProducao({ token: 'gh-token', coolify, armazem, fetchImpl, agora: () => agora, logger: silencioso });
  const r = await leitura.ler();
  assert.equal(r.github.configurado, true);
  assert.equal(r.producao[0].sha_main, 'c3abcdef0');
  assert.equal(r.producao[0].fonte_main, 'github');
  assert.equal(r.producao[0].sha_no_ar, 'c2abcdef0');
  assert.deepEqual(r.producao[0].aguardam.map((c) => [c.sha, c.assunto]), [['c3abcdef0', 'feat: tres']]);
  assert.deepEqual(r.planos.map((p) => [p.id, p.origem, p.sistema]), [['nixconchat-exemplo', 'main', 'Chat']]);
  const antes = chamadas.length;
  armazem.gravarParte({ parte: 'planos', eventId: 'ev-planos-1', geradoEm: '2026-12-22T12:00:00Z', pedidoId: null,
    dados: { itens: [{ id: 'nixconchat-exemplo', origem: 'worktree', feitas: 0, total: 2, atualizadoEm: '2026-12-22T12:00:00Z' }] } });
  const r2 = await leitura.ler();
  assert.equal(chamadas.length, antes, 'parte remota veio do cache');
  assert.equal(r2.planos[0].origem, 'worktree', 'dado do agente entra sem esperar o cache');
  agora += 6 * 60 * 1000;
  await leitura.ler();
  assert.ok(chamadas.length > antes, 'cache vencido le de novo');
});

test('sem token do GitHub a producao usa so o agente e o Coolify', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'producao-'));
  const armazem = criarArmazem({ dir });
  armazem.gravarParte({ parte: 'mapa', eventId: 'ev-mapa-2', geradoEm: '2026-12-22T11:00:00Z', pedidoId: null, dados: fixture('mapa.json') });
  armazem.gravarParte({ parte: 'git', eventId: 'ev-git-2', geradoEm: '2026-12-22T11:00:00Z', pedidoId: null,
    dados: { sistemas: [{ sistema: 'exemplo', branch_entrega: 'main', sha_remoto: 'c9abcdef0', buscado_em: '2026-12-22T11:00:00Z', fetch_ok: true, commits: [{ sha: 'c9abcdef0', em: null, assunto: 'x' }] }] } });
  const leitura = criarLeituraProducao({ token: '', coolify: { call: async () => [{ status: 'finished', commit: 'c9abcdef0' }] }, armazem, fetchImpl: () => { throw new Error('nao chama'); }, logger: silencioso });
  const r = await leitura.ler();
  assert.equal(r.github.configurado, false);
  assert.equal(r.producao[0].fonte_main, 'agente');
  assert.deepEqual(r.producao[0].aguardam, []);
});

test('revisao: item fora do esquema sai da lista e data no futuro vale como agora', async () => {
  assert.deepEqual(limparParte('planos', { itens: [1, null, 'x'] }), { itens: [] });
  const ctx = await subir();
  try {
    const futuro = corpoParte(fixture('planos.json'), { gerado_em: '2999-01-01T00:00:00Z' });
    assert.equal((await put(ctx, 'planos', futuro)).corpo.status, 'gravado');
    assert.equal(ctx.armazem.lerPartes().planos.gerado_em, '2026-12-22T12:00:00.000Z');
    ctx.avancar(60 * 1000);
    const seguinte = corpoParte(fixture('planos.json'), { gerado_em: '2026-12-22T12:00:30Z' });
    assert.equal((await put(ctx, 'planos', seguinte)).corpo.status, 'gravado', 'retrato seguinte nao fica congelado');
  } finally {
    await ctx.fechar();
  }
});

test('revisao: token do agente igual ao WEB_ACCESS_TOKEN desliga o agente', () => {
  assert.equal(carregarTokenAgente({ CONTROL_API_TOKEN_AGENTE: TOKEN, WEB_ACCESS_TOKEN: TOKEN }, silencioso), '');
});

test('revisao: quem nao tem o token nao gasta a cota do agente', async () => {
  const ctx = await subir();
  try {
    for (let i = 0; i < 130; i += 1) await fetch(`${ctx.base}/api/agente/v1/pedidos`, { headers: comToken('x'.repeat(40)) });
    assert.equal((await fetch(`${ctx.base}/api/agente/v1/pedidos`, { headers: comToken(TOKEN) })).status, 200);
  } finally {
    await ctx.fechar();
  }
});

test('revisao: repositorio, branch e app fora de forma nao entram em URL', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'producao-'));
  const armazem = criarArmazem({ dir });
  armazem.gravarParte({ parte: 'mapa', eventId: 'ev-mapa-3', geradoEm: '2026-12-22T11:00:00Z', pedidoId: null,
    dados: { sistemas: [
      { sistema: 'A', pasta: 'a', repo_github: 'dono/../../user', branch_entrega: 'main', apps_coolify: ['../servers'] },
      { sistema: 'B', pasta: 'b', repo_github: 'dono/b', branch_entrega: '../x', apps_coolify: [] },
    ] } });
  const urls = [];
  const leitura = criarLeituraProducao({
    token: 'gh', armazem, logger: silencioso,
    fetchImpl: async (u) => { urls.push(u); throw new Error('nao deveria chamar'); },
    coolify: { call: async (u) => { urls.push(u); return []; } },
  });
  const r = await leitura.ler();
  assert.deepEqual(urls, []);
  assert.equal(r.producao.length, 2);
});

test('revisao 2: commit sem sha nao quebra o calculo de aguardam deploy', () => {
  assert.deepEqual(aguardando([{ sha: null }, { sha: 'abc1234' }], 'abc1234').aguardam, [{ sha: null }]);
});
