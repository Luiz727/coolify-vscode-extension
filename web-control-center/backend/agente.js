/**
 * Agente local do PC (contrato control.agente v1) e rotas da aba Computador.
 *
 * O agente roda no computador do operador, sem porta aberta: envia retratos
 * (planos, worktrees, sessoes, sugestoes, git, mapa) e busca pedidos de
 * atualizacao por consulta longa. Ele usa um token proprio, que so vale em
 * /api/agente/v1/*; a sessao web e o WEB_ACCESS_TOKEN nao valem ali, e o token
 * do agente nao vale no resto de /api. Nenhuma rota daqui fala com o Coolify.
 *
 * O esquema abaixo espelha o filtro do produtor (filtro.py no agente): mudou um
 * lado, mude o outro.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

export const VERSAO_CONTRATO = 1;
export const PARTES = Object.freeze(['planos', 'worktrees', 'sessoes', 'sugestoes', 'git', 'mapa']);
export const INTERVALOS = Object.freeze([0, 5, 15, 30, 60]);
export const MOTIVOS = Object.freeze(['script_falhou', 'tempo_esgotado', 'recusado_pelo_servidor', 'fora_do_esquema']);
export const ESPERA_MAX_S = 25;
export const PEDIDO_VALIDADE_MS = 10 * 60 * 1000;
export const ONLINE_MS = 90 * 1000;
const LIMITE_CORPO = '3mb';
const IDEMPOTENCIA_MAX = 500;
const PEDIDOS_MAX = 50;
const REQ_POR_MINUTO = 120;
const ID = /^[A-Za-z0-9_-]{6,80}$/;
const DIR_PADRAO = '/var/lib/control-center/agente';

// ---------------------------------------------------------------------------
// Esquema fechado por parte: campo fora da lista some; tipo errado vira null.

const str = (n) => ({ t: 'str', n });
const idt = (n) => ({ t: 'id', n });
const num = { t: 'num' };
const bool = { t: 'bool' };
const arr = (item, max) => ({ t: 'arr', item, max });
const obj = (campos) => ({ t: 'obj', campos });

const AHEAD = { a_frente: num, atras: num };
export const ESQUEMAS = {
  planos: obj({
    itens: arr(obj({
      id: idt(200), slug: idt(160), titulo: str(160), sistema: str(40), situacao: str(20), estado: str(220),
      feitas: num, total: num, itens: arr(obj({ f: bool, t: str(240) }), 80), branch: idt(120), origem: str(20),
      atualizadoEm: str(40),
    }), 800),
  }),
  sessoes: obj({
    itens: arr(obj({
      id: idt(80), title: str(160), status_bucket: str(20), needs_action: str(240), recent_action: str(240),
      updated_at: str(40), sistema: str(40),
    }), 800),
  }),
  sugestoes: obj({
    itens: arr(obj({
      id: idt(80), titulo: str(160), resumo: str(240), sistema: str(40), criadoEm: str(40), expiraEm: str(40),
      estadoApp: str(20),
    }), 400),
  }),
  worktrees: obj({
    repos: arr(obj({
      sistema: str(40),
      principal: obj({ branch: idt(120), sha: idt(40), sujos: num, ...AHEAD }),
      worktrees: arr(obj({
        caminho_relativo: idt(200), branch: idt(120), sha: idt(40), sujos: num, ultimo_commit_em: str(40),
        ultimo_assunto: str(160), trava: obj({ sessao: idt(80), agente: idt(40) }), ...AHEAD,
      }), 200),
      branches_sem_worktree: arr(obj({ nome: idt(120), ultimo_commit_em: str(40), ...AHEAD }), 300),
    }), 20),
  }),
  git: obj({
    sistemas: arr(obj({
      sistema: str(40), branch_entrega: str(40), sha_remoto: idt(40), buscado_em: str(40), fetch_ok: bool,
      commits: arr(obj({ sha: idt(40), em: str(40), assunto: str(160) }), 50),
    }), 20),
  }),
  mapa: obj({
    sistemas: arr(obj({
      sistema: str(40), pasta: idt(80), repo_github: idt(120), branch_entrega: idt(40), apps_coolify: arr(idt(40), 10),
    }), 20),
  }),
};

const CNPJ = /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g;
const CNPJ_ALFA = /\b[A-Z0-9]{2}\.?[A-Z0-9]{3}\.?[A-Z0-9]{3}\/[A-Z0-9]{4}-\d{2}\b/g;
const CPF = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SENSIVEIS = [CNPJ, CNPJ_ALFA, CPF, EMAIL];
const IDENT = /^[\p{L}\p{N}_.+ /-]+$/u;

/** Mascara o que nao deve ficar guardado, mesmo que o produtor ja tenha filtrado. */
export function mascarar(texto) {
  return String(texto)
    .replace(CNPJ, '[documento]')
    .replace(CNPJ_ALFA, '[documento]')
    .replace(CPF, '[documento]')
    .replace(EMAIL, '[e-mail]')
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, '$1')
    .replace(/\b(?![0-9a-f]{40}\b)[A-Za-z0-9_-]{40,}\b/g, '[valor oculto]');
}

function identificadorSeguro(valor, n) {
  if (typeof valor !== 'string' || valor.length > n || !IDENT.test(valor) || /^[/ ]/.test(valor)) return false;
  return !SENSIVEIS.some((r) => {
    r.lastIndex = 0;
    return r.test(valor);
  });
}

export function limparValor(esquema, valor) {
  if (valor === null || valor === undefined) return null;
  switch (esquema.t) {
    case 'str': {
      if (typeof valor !== 'string') return null;
      const t = mascarar(valor).replace(/\s+/g, ' ').trim();
      return t.length <= esquema.n ? t : `${t.slice(0, esquema.n - 1).trimEnd()}…`;
    }
    case 'id':
      return identificadorSeguro(valor, esquema.n) ? valor : null;
    case 'num':
      return typeof valor === 'number' && Number.isFinite(valor) ? valor : null;
    case 'bool':
      return typeof valor === 'boolean' ? valor : null;
    case 'arr':
      // Item fora do esquema sai da lista: a tela e a producao contam com objetos, nunca null.
      return Array.isArray(valor)
        ? valor.slice(0, esquema.max).map((v) => limparValor(esquema.item, v)).filter((v) => v !== null)
        : [];
    case 'obj': {
      if (typeof valor !== 'object' || Array.isArray(valor)) return null;
      const saida = {};
      for (const [campo, sub] of Object.entries(esquema.campos)) saida[campo] = limparValor(sub, valor[campo]);
      return saida;
    }
    default:
      return null;
  }
}

export function limparParte(parte, dados) {
  const esquema = ESQUEMAS[parte];
  if (!esquema || !dados || typeof dados !== 'object' || Array.isArray(dados)) return null;
  return limparValor(esquema, dados);
}

// ---------------------------------------------------------------------------
// Armazenamento no volume, com escrita atomica.

function gravarAtomico(arquivo, objeto) {
  const temp = `${arquivo}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(objeto));
  fs.renameSync(temp, arquivo);
}

function lerJson(arquivo, padrao) {
  try {
    return JSON.parse(fs.readFileSync(arquivo, 'utf8'));
  } catch {
    return padrao;
  }
}

export function criarArmazem({ dir = process.env.CONTROL_AGENTE_DIR || DIR_PADRAO, agora = () => Date.now() } = {}) {
  fs.mkdirSync(path.join(dir, 'partes'), { recursive: true });
  const arq = {
    pedidos: path.join(dir, 'pedidos.json'),
    config: path.join(dir, 'config.json'),
    idem: path.join(dir, 'idempotencia.json'),
    parte: (p) => path.join(dir, 'partes', `${p}.json`),
  };
  let pedidos = lerJson(arq.pedidos, []);
  let config = lerJson(arq.config, { intervalo_min: 15, alterado_em: null, alterado_por: null });
  const idem = lerJson(arq.idem, []);
  const idemSet = new Set(idem);
  const estado = { vistoEm: null };
  const esperando = new Set();

  const iso = (ms = agora()) => new Date(ms).toISOString();

  function salvarPedidos() {
    pedidos = pedidos.slice(-PEDIDOS_MAX);
    gravarAtomico(arq.pedidos, pedidos);
  }

  function vencer() {
    let mudou = false;
    for (const p of pedidos) {
      if ((p.estado === 'pendente' || p.estado === 'em_andamento') && agora() - Date.parse(p.criado_em) > PEDIDO_VALIDADE_MS) {
        p.estado = 'expirado';
        p.atendido_em = iso();
        mudou = true;
      }
    }
    if (mudou) salvarPedidos();
  }

  function lembrarEvento(id) {
    idemSet.add(id);
    idem.push(id);
    if (idem.length > IDEMPOTENCIA_MAX) {
      for (const fora of idem.splice(0, idem.length - IDEMPOTENCIA_MAX)) idemSet.delete(fora);
    }
    gravarAtomico(arq.idem, idem);
  }

  return {
    iso,
    gravarParte({ parte, eventId, geradoEm, pedidoId, dados }) {
      if (idemSet.has(eventId)) return { status: 'skipped', reason: 'duplicado' };
      const atual = lerJson(arq.parte(parte), null);
      if (atual && Date.parse(atual.gerado_em) >= Date.parse(geradoEm)) {
        lembrarEvento(eventId);
        return { status: 'skipped', reason: 'mais_antigo' };
      }
      const recebidoEm = iso();
      gravarAtomico(arq.parte(parte), { gerado_em: geradoEm, recebido_em: recebidoEm, event_id: eventId, pedido_id: pedidoId, dados });
      lembrarEvento(eventId);
      return { status: 'gravado', recebido_em: recebidoEm };
    },
    lerPartes() {
      const saida = {};
      for (const p of PARTES) saida[p] = lerJson(arq.parte(p), null);
      return saida;
    },
    batida() {
      estado.vistoEm = agora();
    },
    vistoEm: () => (estado.vistoEm ? iso(estado.vistoEm) : null),
    online: () => Boolean(estado.vistoEm && agora() - estado.vistoEm < ONLINE_MS),
    config: () => ({ intervalo_min: config.intervalo_min }),
    configCompleta: () => ({ ...config }),
    trocarIntervalo(minutos, por) {
      config = { intervalo_min: minutos, alterado_em: iso(), alterado_por: por };
      gravarAtomico(arq.config, config);
      return config;
    },
    criarPedido(por) {
      vencer();
      const aberto = pedidos.find((p) => p.estado === 'pendente' || p.estado === 'em_andamento');
      if (aberto) return { pedido: { ...aberto }, novo: false };
      const pedido = {
        id: crypto.randomUUID(), tipo: 'atualizar', partes: [...PARTES], criado_em: iso(), criado_por: por,
        estado: 'pendente', entregue_em: null, atendido_em: null, partes_ok: [], partes_falhas: [],
      };
      pedidos.push(pedido);
      salvarPedidos();
      for (const acordar of [...esperando]) acordar();
      return { pedido: { ...pedido }, novo: true };
    },
    /** Entrega ao agente os pedidos pendentes e os marca em andamento. */
    retirarPendentes() {
      vencer();
      const pendentes = pedidos.filter((p) => p.estado === 'pendente');
      if (!pendentes.length) return [];
      for (const p of pendentes) {
        p.estado = 'em_andamento';
        p.entregue_em = iso();
      }
      salvarPedidos();
      return pendentes.map(({ id, tipo, partes, criado_em: criadoEm }) => ({ id, tipo, partes, criado_em: criadoEm }));
    },
    concluirPedido(id, { estado: final, partesOk, partesFalhas }) {
      vencer();
      const pedido = pedidos.find((p) => p.id === id);
      if (!pedido) return { status: 'skipped', reason: 'desconhecido' };
      if (!['pendente', 'em_andamento'].includes(pedido.estado)) return { status: 'skipped', reason: 'ja_finalizado' };
      Object.assign(pedido, { estado: final, atendido_em: iso(), partes_ok: partesOk, partes_falhas: partesFalhas });
      salvarPedidos();
      return { status: 'gravado' };
    },
    ultimoPedido() {
      vencer();
      return pedidos.length ? { ...pedidos[pedidos.length - 1] } : null;
    },
    esperarPedido(ms) {
      return new Promise((resolve) => {
        let timer = null;
        const acordar = () => {
          clearTimeout(timer);
          esperando.delete(acordar);
          resolve();
        };
        timer = setTimeout(acordar, ms);
        timer.unref?.();
        esperando.add(acordar);
      });
    },
    esperandoAgora: () => esperando.size,
  };
}

// ---------------------------------------------------------------------------
// Autenticacao do agente.

function igualTempoConstante(a, b) {
  const da = crypto.createHash('sha256').update(String(a)).digest();
  const db = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(da, db);
}

/** Token com menos de 32 caracteres conta como ausente. */
export function carregarTokenAgente(env = process.env, logger = console) {
  const token = String(env.CONTROL_API_TOKEN_AGENTE || '').trim();
  if (token && token.length < 32) {
    logger.warn('[control-center] CONTROL_API_TOKEN_AGENTE com menos de 32 caracteres: rotas do agente desligadas.');
    return '';
  }
  if (token && token === String(env.WEB_ACCESS_TOKEN || '').trim()) {
    logger.warn('[control-center] CONTROL_API_TOKEN_AGENTE igual ao WEB_ACCESS_TOKEN: rotas do agente desligadas.');
    return '';
  }
  return token;
}

function exigirAgente(token) {
  return (req, res, next) => {
    if (!token) {
      res.status(503).json({ message: 'Agente nao configurado.' });
      return;
    }
    const auth = String(req.headers.authorization || '');
    const recebido = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    if (!recebido || !igualTempoConstante(recebido, token)) {
      res.status(403).json({ message: 'Token invalido.' });
      return;
    }
    next();
  };
}

function limitarTaxa(maximo = REQ_POR_MINUTO) {
  let janela = 0;
  let contagem = 0;
  return (_req, res, next) => {
    const minuto = Math.floor(Date.now() / 60000);
    if (minuto !== janela) {
      janela = minuto;
      contagem = 0;
    }
    contagem += 1;
    if (contagem > maximo) {
      res.status(429).json({ message: 'Muitas requisicoes.' });
      return;
    }
    next();
  };
}

const dataValida = (v) => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));

// ---------------------------------------------------------------------------
// Rotas do agente: montadas ANTES do express.json global e do requireWebAuth.

export function criarRotasAgente({ armazem, token, logger = console }) {
  const r = express.Router();
  // Autenticacao antes do limite: quem nao tem o token nao gasta a cota do agente.
  r.use(exigirAgente(token));
  r.use(limitarTaxa());
  r.use(express.json({ limit: LIMITE_CORPO, inflate: true }));

  r.put('/partes/:parte', (req, res) => {
    const { parte } = req.params;
    const corpo = req.body && typeof req.body === 'object' ? req.body : {};
    if (!PARTES.includes(parte)) {
      res.status(400).json({ message: 'Parte desconhecida.', reason: 'parte' });
      return;
    }
    const versao = corpo.versao === undefined ? VERSAO_CONTRATO : corpo.versao;
    if (versao !== VERSAO_CONTRATO) {
      res.status(400).json({ message: 'Versao nao suportada.', reason: 'versao' });
      return;
    }
    const eventId = String(req.headers['idempotency-key'] || corpo.event_id || '');
    if (!ID.test(eventId) || (corpo.event_id && corpo.event_id !== eventId)) {
      res.status(400).json({ message: 'event_id invalido.', reason: 'event_id' });
      return;
    }
    if (!dataValida(corpo.gerado_em)) {
      res.status(400).json({ message: 'gerado_em invalido.', reason: 'gerado_em' });
      return;
    }
    const pedidoId = corpo.pedido_id == null ? null : String(corpo.pedido_id);
    if (pedidoId !== null && !ID.test(pedidoId)) {
      res.status(400).json({ message: 'pedido_id invalido.', reason: 'pedido_id' });
      return;
    }
    const dados = limparParte(parte, corpo.dados);
    if (!dados) {
      res.status(400).json({ message: 'Dados fora do esquema.', reason: 'esquema' });
      return;
    }
    armazem.batida();
    // Relogio do PC adiantado nao congela a parte: data no futuro vale como agora.
    const geradoEm = armazem.iso(Math.min(Date.parse(corpo.gerado_em), Date.parse(armazem.iso())));
    res.json(armazem.gravarParte({ parte, eventId, geradoEm, pedidoId, dados }));
  });

  // Handler async no Express 4: erro sem catch derrubaria o processo (unhandled rejection).
  r.get('/pedidos', async (req, res, next) => {
    try {
      armazem.batida();
      const espera = Math.max(0, Math.min(ESPERA_MAX_S, Number(req.query.espera) || 0));
      let pedidos = armazem.retirarPendentes();
      if (!pedidos.length && espera > 0) {
        let fechado = false;
        res.on('close', () => {
          fechado = true;
        });
        await armazem.esperarPedido(espera * 1000);
        if (fechado) return;
        armazem.batida();
        pedidos = armazem.retirarPendentes();
      }
      res.json({ pedidos, config: armazem.config() });
    } catch (error) {
      next(error);
    }
  });

  r.post('/pedidos/:id/resultado', (req, res) => {
    const { id } = req.params;
    const corpo = req.body && typeof req.body === 'object' ? req.body : {};
    if (!ID.test(id) || !['concluido', 'falhou'].includes(corpo.estado)) {
      res.status(400).json({ message: 'Resultado invalido.', reason: 'esquema' });
      return;
    }
    armazem.batida();
    const partesOk = (Array.isArray(corpo.partes_ok) ? corpo.partes_ok : []).filter((p) => PARTES.includes(p));
    const partesFalhas = (Array.isArray(corpo.partes_falhas) ? corpo.partes_falhas : [])
      .filter((f) => f && PARTES.includes(f.parte))
      .map((f) => ({ parte: f.parte, motivo: MOTIVOS.includes(f.motivo) ? f.motivo : 'script_falhou' }));
    res.json(armazem.concluirPedido(id, { estado: corpo.estado, partesOk, partesFalhas }));
  });

  r.use((_req, res) => res.status(404).json({ message: 'Rota do agente desconhecida.' }));
  // eslint-disable-next-line no-unused-vars
  r.use((error, _req, res, _next) => {
    if (error?.type === 'entity.too.large') {
      res.status(413).json({ message: 'Corpo grande demais.', reason: 'tamanho' });
      return;
    }
    if (error?.type === 'entity.parse.failed' || error?.type === 'encoding.unsupported' || error?.status === 400) {
      res.status(400).json({ message: 'Corpo invalido.', reason: 'corpo' });
      return;
    }
    logger.error('[control-center] erro nas rotas do agente', error?.message || error);
    res.status(500).json({ message: 'Erro interno.' });
  });
  return r;
}

// ---------------------------------------------------------------------------
// Rotas da aba Computador: montadas DEPOIS do requireWebAuth (sessao web).

export function criarRotasTela({ armazem, token, auditar = () => {}, extras = async () => ({}) }) {
  const r = express.Router();

  r.get('/estado', async (_req, res, next) => {
    try {
      res.json(await montarEstado());
    } catch (error) {
      next(error);
    }
  });

  async function montarEstado() {
    const partes = armazem.lerPartes();
    const extra = await extras().catch(() => ({}));
    // O que a leitura de producao ja juntou nao vai duas vezes: planos e git ficam so com a hora.
    if (extra.planos && partes.planos) partes.planos = { ...partes.planos, dados: null };
    if (extra.producao && partes.git) partes.git = { ...partes.git, dados: null };
    return {
      configurado: Boolean(token),
      agente: { visto_em: armazem.vistoEm(), online: armazem.online() },
      config: armazem.configCompleta(),
      pedido: armazem.ultimoPedido(),
      partes,
      ...extra,
      agora: armazem.iso(),
    };
  }

  r.post('/atualizar', (req, res) => {
    if (!token) {
      res.status(503).json({ message: 'Agente nao configurado.' });
      return;
    }
    const { pedido, novo } = armazem.criarPedido(req.actor || 'desconhecido');
    if (novo) {
      auditar({ actor: req.actor, type: 'pc.atualizar', status: 'succeeded', details: `Pedido ${pedido.id}` });
    }
    res.json({ pedido, novo });
  });

  r.put('/config', (req, res) => {
    const minutos = req.body?.intervalo_min;
    if (!INTERVALOS.includes(minutos)) {
      res.status(400).json({ message: `Intervalo deve ser um de ${INTERVALOS.join(', ')}.` });
      return;
    }
    const config = armazem.trocarIntervalo(minutos, req.actor || 'desconhecido');
    auditar({ actor: req.actor, type: 'pc.config', status: 'succeeded', details: `Intervalo ${minutos} min` });
    res.json({ config });
  });

  // Erro nas rotas da tela vira 500 sem stack (NODE_ENV nao e definido no container).
  // eslint-disable-next-line no-unused-vars
  r.use((error, _req, res, _next) => {
    console.error('[control-center] erro na aba Computador', error?.message || error);
    res.status(500).json({ message: 'Erro interno.' });
  });

  return r;
}
