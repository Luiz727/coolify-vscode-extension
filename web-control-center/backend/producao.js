/**
 * Leitura do servidor para a aba Computador: a branch de entrega de cada sistema
 * no GitHub (token so-leitura opcional, CONTROL_GITHUB_TOKEN) e o ultimo deploy
 * concluido no Coolify. Junta com o que o agente do PC mandou (partes git e
 * planos) e devolve "aguardam deploy" e os planos publicados.
 *
 * A lista de sistemas, repositorios e aplicacoes vem da parte `mapa` enviada pelo
 * agente: nomes de repositorio privado e UUIDs nao ficam neste codigo, que e publico.
 */
import { limparValor } from './agente.js';

const API = 'https://api.github.com';
const CACHE_MS = 5 * 60 * 1000;
const BLOBS_MAX = 4000;
const CONCORRENCIA = 6;
const PRAZO_GITHUB_MS = 15000;

// O mapa vem do agente: so entra em URL o que tem forma de repositorio, branch e UUID.
const REPO_OK = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_OK = /^[A-Za-z0-9_.\/-]+$/;
const APP_OK = /^[A-Za-z0-9]+$/;
const semPontos = (v) => !String(v).split('/').some((s) => s === '' || s === '.' || s === '..');
export const repoValido = (v) => typeof v === 'string' && REPO_OK.test(v) && semPontos(v);
export const branchValida = (v) => typeof v === 'string' && BRANCH_OK.test(v) && semPontos(v);
export const appValido = (v) => typeof v === 'string' && APP_OK.test(v);

const TEXTO = (n) => ({ t: 'str', n });
const limpa = (t, n) => {
  const semMarkdown = String(t || '')
    .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/`/g, '');
  return limparValor(TEXTO(n), semMarkdown) || '';
};

// --- leitor de plano: porte de sincroniza_planos.py (le_plano/situacao/sistema_do_texto) ---

const CAIXA = /(?:^-\s+|·\s+)\[([ xX])\]\s*(.*?)(?=\s*·\s*\[[ xX]\]|$)/gm;
const BRANCH = /(?<![\w./-])(?:codex|claude)\/[A-Za-z0-9][A-Za-z0-9._-]*/;
const CHAVES = {
  Conect: /dominio-conect|\bconect\b/gi,
  Emissor: /emissor-londrina|\bemissor\b/gi,
  Chat: /nixconchat/gi,
  Site: /site nixcon/gi,
  'Extensão': /navegador-nix/gi,
  Newlux: /newlux/gi,
  SIC: /\bsic\b/gi,
  Raiz: /nixcon-workspace/gi,
};

function contar(re, t) {
  re.lastIndex = 0;
  return (t.match(re) || []).length;
}

export function sistemaDoTexto(t, titulo) {
  const noTitulo = Object.keys(CHAVES).filter((s) => contar(CHAVES[s], titulo) > 0);
  if (noTitulo.length === 1) return noTitulo[0];
  const dono = /\*\*Sistema dono:\*\*\s*([^\n]*)/.exec(t);
  if (dono) {
    const trecho = dono[1].split('·')[0];
    let melhor = null;
    for (const [s, re] of Object.entries(CHAVES)) {
      re.lastIndex = 0;
      const m = new RegExp(re.source, 'i').exec(trecho);
      if (m && (melhor === null || m.index < melhor[0])) melhor = [m.index, s];
    }
    if (melhor) return melhor[1];
  }
  const n = Object.entries(CHAVES).map(([s, re]) => [s, contar(re, t)]).sort((a, b) => b[1] - a[1]);
  return n[0][1] > 0 && n[0][1] > n[1][1] ? n[0][0] : null;
}

export function situacao(est, itens) {
  const e = est.toLowerCase().replace(/[*`]/g, '');
  const abertas = itens.some((i) => !i.f);
  if (e.startsWith('em execução')) return 'execucao';
  if (e.includes('concluíd') || (e.includes('entregue') && !abertas)) return 'concluido';
  if (['aguardando aprovação', 'rascunho', 'aprovado'].some((p) => e.startsWith(p))) return 'fila';
  if (!e) return abertas ? 'execucao' : itens.length ? 'concluido' : null;
  if (abertas || e.includes('aguarda autorização') || e.includes('aguardando commit')) return 'execucao';
  return 'concluido';
}

export function lerPlano(texto, { slug, sistemaRepo }) {
  const t = String(texto).replace(/\r\n/g, '\n');
  const i = /^## Execução\s*$/m.exec(t);
  let sec = '';
  if (i) {
    const resto = t.slice(i.index + i[0].length);
    const f = /^## /m.exec(resto);
    sec = f ? resto.slice(0, f.index) : resto;
  }
  const m = /\*\*Estado:\*\*\s*([^\n]*)/.exec(sec) || /\*\*Estado:\*\*\s*([^\n]*)/.exec(t);
  const est = m ? m[1].split(' · **')[0].trim().replace(/^[ .]+|[ .]+$/g, '') : '';
  const itens = [...sec.matchAll(CAIXA)].map((x) => ({ f: x[1].toLowerCase() === 'x', t: limpa(x[2], 240) }));
  const sit = situacao(est, itens);
  if (sit === null) return null;
  const tit = /^# (.+)$/m.exec(t);
  let titulo = limpa(tit ? tit[1].replace(/^Plano:\s*/, '') : slug, 160);
  titulo = titulo.slice(0, 1).toUpperCase() + titulo.slice(1);
  const cab = /\*\*Worktree \/ branch:\*\*\s*([^\n]*)/.exec(t);
  const br = cab ? BRANCH.exec(cab[1]) : null;
  return {
    slug,
    titulo,
    sistema: sistemaRepo && sistemaRepo !== 'Raiz' ? sistemaRepo : sistemaDoTexto(t, titulo),
    situacao: sit,
    estado: limpa(est, 220),
    feitas: itens.filter((x) => x.f).length,
    total: itens.length,
    itens,
    branch: br ? br[0] : null,
    origem: 'main',
  };
}

// --- junção das fontes ---

/** Planos do agente (principal local e worktree) com os da main no GitHub. */
export function juntarPlanos(doAgente = [], daMain = []) {
  const porId = new Map();
  for (const p of daMain) porId.set(p.id, p);
  for (const p of doAgente) {
    const atual = porId.get(p.id);
    if (!atual || p.origem === 'worktree' || (p.feitas ?? 0) > (atual.feitas ?? 0)) porId.set(p.id, p);
  }
  return [...porId.values()].sort((a, b) => String(b.atualizadoEm || '').localeCompare(String(a.atualizadoEm || '')));
}

/** Escolhe, por sistema, a leitura mais recente da branch de entrega (GitHub ou agente). */
export function escolherMain(doGithub, doAgente) {
  if (!doGithub) return doAgente ? { ...doAgente, fonte: 'agente' } : null;
  if (!doAgente || !doAgente.sha_remoto) return { ...doGithub, fonte: 'github' };
  return Date.parse(doAgente.buscado_em || 0) > Date.parse(doGithub.buscado_em || 0)
    ? { ...doAgente, fonte: 'agente' }
    : { ...doGithub, fonte: 'github' };
}

export function aguardando(commits = [], shaNoAr) {
  if (!shaNoAr) return { aguardam: null, mais_de: false };
  const i = commits.findIndex((c) => c?.sha && (c.sha === shaNoAr || (shaNoAr.length >= 7 && c.sha.startsWith(shaNoAr))));
  if (i === -1) return { aguardam: commits.slice(), mais_de: true };
  return { aguardam: commits.slice(0, i), mais_de: false };
}

// --- clientes ---

async function emParalelo(itens, n, f) {
  const saida = new Array(itens.length);
  let proximo = 0;
  await Promise.all(Array.from({ length: Math.min(n, itens.length) }, async () => {
    while (proximo < itens.length) {
      const i = proximo++;
      saida[i] = await f(itens[i]);
    }
  }));
  return saida;
}

export function criarLeituraProducao({ token, coolify, armazem, fetchImpl = (...a) => fetch(...a), agora = () => Date.now(), logger = console }) {
  const blobs = new Map();
  let cache = { em: 0, valor: null, pendente: null, chave: null };

  async function gh(caminho, accept = 'application/vnd.github+json') {
    const r = await fetchImpl(`${API}${caminho}`, {
      signal: AbortSignal.timeout(PRAZO_GITHUB_MS),
      headers: { Authorization: `Bearer ${token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'control-center' },
    });
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    return accept.includes('raw') ? r.text() : r.json();
  }

  async function lerSistemaGithub(s) {
    const repo = s.repo_github;
    const branch = s.branch_entrega;
    const lista = await gh(`/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=50`);
    const commits = (Array.isArray(lista) ? lista : []).map((c) => ({
      sha: c.sha,
      em: c.commit?.committer?.date || null,
      assunto: limpa(String(c.commit?.message || '').split('\n')[0], 160),
    }));
    let planos = [];
    try {
      const arquivos = await gh(`/repos/${repo}/contents/docs/planos?ref=${encodeURIComponent(branch)}`);
      const md = (Array.isArray(arquivos) ? arquivos : []).filter(
        (a) => a.type === 'file' && a.name.endsWith('.md') && !['README.md', '_modelo.md'].includes(a.name)
      );
      // Mesmo id do sincroniza_planos.py (<pasta do repositorio>-<slug>); sem pasta no mapa, id proprio.
      const base = s.pasta === '.' ? 'nixcon-workspace' : s.pasta || `gh-${s.sistema}`;
      planos = (await emParalelo(md, CONCORRENCIA, async (a) => {
        let texto = blobs.get(a.sha);
        if (texto === undefined) {
          texto = await gh(`/repos/${repo}/git/blobs/${a.sha}`, 'application/vnd.github.raw+json').catch(() => null);
          if (texto !== null) {
            if (blobs.size >= BLOBS_MAX) blobs.delete(blobs.keys().next().value);
            blobs.set(a.sha, texto);
          }
        }
        if (!texto) return null;
        const slug = a.name.slice(0, -3);
        const p = lerPlano(texto, { slug, sistemaRepo: s.sistema });
        return p ? { id: `${base}-${slug}`, ...p, atualizadoEm: null } : null;
      })).filter(Boolean);
    } catch {
      planos = [];
    }
    return { sistema: s.sistema, branch_entrega: branch, sha_remoto: commits[0]?.sha || null, buscado_em: new Date(agora()).toISOString(), commits, planos };
  }

  async function shaNoAr(apps = []) {
    for (const uuid of apps.filter(appValido)) {
      try {
        const lista = await coolify.call(`/deployments/applications/${encodeURIComponent(uuid)}?skip=0&take=10`);
        // A API devolve lista ou { deployments: [...] } conforme a versao; commit "HEAD" e redeploy sem SHA.
        const itens = Array.isArray(lista) ? lista : Array.isArray(lista?.deployments) ? lista.deployments : [];
        const ok = itens.find((d) => d.status === 'finished' && /^[0-9a-f]{7,40}$/i.test(String(d.commit || '')));
        if (ok) return { sha: ok.commit, em: ok.created_at || null };
      } catch (error) {
        logger.warn('[control-center] leitura de deploy falhou', uuid, error?.message || error);
      }
    }
    return null;
  }

  /** Parte remota (GitHub e Coolify), com cache: a do agente e lida fresca a cada chamada. */
  async function lerRemoto(mapa) {
    const github = { configurado: Boolean(token), erro: null };
    const porSistema = new Map();
    await emParalelo(mapa, 3, async (s) => {
      let doGithub = null;
      if (token && repoValido(s.repo_github) && branchValida(s.branch_entrega)) {
        try {
          doGithub = await lerSistemaGithub(s);
        } catch (error) {
          github.erro = String(error?.message || error).slice(0, 120);
        }
      }
      const noAr = s.apps_coolify?.length ? await shaNoAr(s.apps_coolify) : null;
      porSistema.set(s.sistema, { doGithub, noAr });
    });
    return { github, porSistema };
  }

  function juntar(remoto, partes, mapa) {
    const gitAgente = new Map((partes.git?.dados?.sistemas || []).map((s) => [s.sistema, s]));
    const daMain = [];
    const producao = mapa.map((s) => {
      const { doGithub = null, noAr = null } = remoto.porSistema.get(s.sistema) || {};
      if (doGithub) daMain.push(...doGithub.planos);
      const main = escolherMain(doGithub && { ...doGithub, planos: undefined }, gitAgente.get(s.sistema));
      const { aguardam, mais_de: maisDe } = aguardando(main?.commits || [], noAr?.sha);
      return {
        sistema: s.sistema,
        branch_entrega: s.branch_entrega,
        sha_main: main?.sha_remoto || null,
        fonte_main: main?.fonte || null,
        lido_em: main?.buscado_em || null,
        sha_no_ar: noAr?.sha || null,
        deploy_em: noAr?.em || null,
        tem_deploy: Boolean(s.apps_coolify?.length),
        aguardam,
        aguardam_mais_de: maisDe,
      };
    });
    return { github: remoto.github, producao, planos: juntarPlanos(partes.planos?.dados?.itens || [], daMain) };
  }

  return {
    async ler() {
      const partes = armazem.lerPartes();
      const mapa = (partes.mapa?.dados?.sistemas || []).filter((s) => s && s.sistema);
      const chave = JSON.stringify(mapa);
      const mesmoMapa = cache.valor && cache.chave === chave;
      if (mesmoMapa && agora() - cache.em < CACHE_MS) return juntar(cache.valor, partes, mapa);
      if (!cache.pendente) {
        cache.pendente = lerRemoto(mapa)
          .then((valor) => {
            cache = { em: agora(), valor, pendente: null, chave };
            return valor;
          })
          .catch((error) => {
            cache.pendente = null;
            throw error;
          });
      }
      // Cache vencido do mesmo mapa responde na hora; a leitura nova fica para a proxima chamada.
      if (mesmoMapa) {
        cache.pendente.catch(() => undefined);
        return juntar(cache.valor, partes, mapa);
      }
      return juntar(await cache.pendente, partes, mapa);
    },
    invalidar() {
      cache = { ...cache, em: 0 };
    },
  };
}
