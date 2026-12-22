import { useCallback, useEffect, useMemo, useState } from 'react';

/**
 * Aba Computador: o que so o PC do operador enxerga (planos em worktree,
 * worktrees e branches locais, sessoes e sugestoes do app), mais a branch de
 * entrega de cada sistema contra o que esta no ar. Os dados chegam pelo agente
 * local (contrato control.agente v1) e pela leitura do GitHub e do Coolify.
 */

const INTERVALOS = [
  { valor: 0, rotulo: 'so pelo botao' },
  { valor: 5, rotulo: 'a cada 5 min' },
  { valor: 15, rotulo: 'a cada 15 min' },
  { valor: 30, rotulo: 'a cada 30 min' },
  { valor: 60, rotulo: 'a cada 1 h' },
];
const VISOES = [
  { id: 'planos', rotulo: 'Planos' },
  { id: 'worktrees', rotulo: 'Worktrees' },
  { id: 'deploy', rotulo: 'Aguardam deploy' },
  { id: 'sessoes', rotulo: 'Sessoes' },
  { id: 'sugestoes', rotulo: 'Sugestoes' },
];
const SITUACOES = { execucao: 'Em execucao', fila: 'Na fila', concluido: 'Concluido' };
const BALDES = [
  ['BLOCKED', 'Precisa de voce'],
  ['WORKING', 'Rodando'],
  ['REVIEW_READY', 'Pronta para revisar'],
  ['FAILED', 'Falhou'],
  ['COMPLETED', 'Concluida'],
  ['SEM_ESTADO', 'Sem estado'],
];
const PEDIDO_ABERTO = new Set(['pendente', 'em_andamento']);
const ROTULO_PEDIDO = {
  pendente: 'aguardando o PC',
  em_andamento: 'o PC esta lendo',
  concluido: 'concluido',
  falhou: 'falhou',
  expirado: 'expirou (PC sem contato)',
};

function hora(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const hoje = new Date().toDateString() === d.toDateString();
  return hoje
    ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

const curto = (sha) => (sha ? String(sha).slice(0, 8) : '—');

function AFrente({ a, b }) {
  if (a === null || a === undefined) return <span className="pc-muted">—</span>;
  return (
    <span title="commits a frente / atras da branch de entrega remota">
      <span className={a ? 'pc-pos' : 'pc-muted'}>+{a}</span> <span className={b ? 'pc-neg' : 'pc-muted'}>-{b}</span>
    </span>
  );
}

function Plano({ plano }) {
  const [aberto, setAberto] = useState(false);
  return (
    <div className="pc-card">
      <div className="pc-card-head" onClick={() => setAberto((v) => !v)} role="button" tabIndex={0}>
        <div>
          <div className="pc-titulo">{plano.titulo}</div>
          <div className="pc-meta">
            <span className="pc-tag">{plano.sistema || 'sem sistema'}</span>
            <span className={`pc-tag origem-${plano.origem}`}>{plano.origem}</span>
            {plano.branch && <span className="pc-mono">{plano.branch}</span>}
            <span>{plano.estado}</span>
          </div>
        </div>
        <div className="pc-progresso" title={`${plano.feitas} de ${plano.total} caixas`}>
          {plano.feitas}/{plano.total}
        </div>
      </div>
      {aberto && (
        <ul className="pc-caixas">
          {(plano.itens || []).map((item, i) => (
            <li key={i} className={item.f ? 'feita' : ''}>
              {item.f ? '☑' : '☐'} {item.t}
            </li>
          ))}
          {plano.atualizadoEm && <li className="pc-muted">arquivo alterado em {hora(plano.atualizadoEm)}</li>}
        </ul>
      )}
    </div>
  );
}

function VisaoPlanos({ planos: brutos }) {
  const planos = useMemo(() => (Array.isArray(brutos) ? brutos.filter(Boolean) : []), [brutos]);
  const [sistema, setSistema] = useState('todos');
  const [situacao, setSituacao] = useState('abertos');
  const [busca, setBusca] = useState('');
  const sistemas = useMemo(() => [...new Set(planos.map((p) => p.sistema || 'sem sistema'))].sort(), [planos]);
  const filtrados = planos.filter((p) => {
    if (sistema !== 'todos' && (p.sistema || 'sem sistema') !== sistema) return false;
    if (situacao === 'abertos' ? p.situacao === 'concluido' : situacao !== 'todas' && p.situacao !== situacao) return false;
    return !busca || `${p.titulo} ${p.branch || ''} ${p.slug || ''}`.toLowerCase().includes(busca.toLowerCase());
  });
  return (
    <div className="pc-visao">
      <div className="pc-filtros">
        <select value={sistema} onChange={(e) => setSistema(e.target.value)}>
          <option value="todos">Todos os sistemas</option>
          {sistemas.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <select value={situacao} onChange={(e) => setSituacao(e.target.value)}>
          <option value="abertos">Abertos (em execucao e na fila)</option>
          {Object.entries(SITUACOES).map(([v, r]) => <option key={v} value={v}>{r}</option>)}
          <option value="todas">Todas as situacoes</option>
        </select>
        <input className="search" value={busca} onChange={(e) => setBusca(e.target.value)} placeholder="Buscar plano ou branch" />
        <span className="pc-muted">{filtrados.length} de {planos.length}</span>
      </div>
      {filtrados.map((p) => <Plano key={p.id} plano={p} />)}
      {!filtrados.length && <div className="pc-vazio">Nenhum plano com esses filtros.</div>}
    </div>
  );
}

function VisaoWorktrees({ repos: brutos }) {
  const repos = (Array.isArray(brutos) ? brutos : []).filter(Boolean);
  if (!repos.length) return <div className="pc-vazio">O agente ainda nao enviou as worktrees.</div>;
  return (
    <div className="pc-visao">
      {repos.map((r) => (
        <div key={r.sistema} className="pc-card">
          <div className="pc-card-head">
            <div className="pc-titulo">{r.sistema}</div>
            <div className="pc-meta">
              principal <span className="pc-mono">{r.principal?.branch || '—'}</span>{' '}
              <AFrente a={r.principal?.a_frente} b={r.principal?.atras} />
              {r.principal?.sujos ? <span className="pc-aviso"> · {r.principal.sujos} alterado(s) sem commit</span> : null}
            </div>
          </div>
          {r.worktrees?.length ? (
            <table className="pc-tabela">
              <thead>
                <tr><th>Worktree</th><th>Branch</th><th>Main</th><th>Sem commit</th><th>Ultimo commit</th><th>Sessao</th></tr>
              </thead>
              <tbody>
                {r.worktrees.map((w) => (
                  <tr key={w.caminho_relativo || w.branch}>
                    <td className="pc-mono">{w.caminho_relativo}</td>
                    <td className="pc-mono">{w.branch || '(solta)'}</td>
                    <td><AFrente a={w.a_frente} b={w.atras} /></td>
                    <td className={w.sujos ? 'pc-aviso' : 'pc-muted'}>{w.sujos ?? '—'}</td>
                    <td title={w.ultimo_assunto || ''}>{hora(w.ultimo_commit_em)} {w.ultimo_assunto}</td>
                    <td>{w.trava ? `${w.trava.agente} ${String(w.trava.sessao || '').slice(0, 8)}` : <span className="pc-muted">livre</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <div className="pc-muted">Sem worktrees.</div>}
          {r.branches_sem_worktree?.length ? (
            <details className="pc-detalhes">
              <summary>{r.branches_sem_worktree.length} branch(es) local(is) sem worktree</summary>
              <ul>
                {r.branches_sem_worktree.map((b) => (
                  <li key={b.nome}><span className="pc-mono">{b.nome}</span> <AFrente a={b.a_frente} b={b.atras} /> · {hora(b.ultimo_commit_em)}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function VisaoDeploy({ producao: brutos, github }) {
  const producao = (Array.isArray(brutos) ? brutos : []).filter(Boolean);
  if (!producao.length) return <div className="pc-vazio">Sem mapa de sistemas: o agente envia o mapa na primeira leitura.</div>;
  return (
    <div className="pc-visao">
      {!github?.configurado && (
        <div className="pc-nota">Leitura do GitHub desligada (sem CONTROL_GITHUB_TOKEN): a main vem so do agente do PC.</div>
      )}
      {github?.erro && <div className="error-box">GitHub: {github.erro}</div>}
      {producao.map((s) => {
        const n = s.aguardam?.length ?? null;
        let resumo;
        if (!s.tem_deploy) resumo = 'sem deploy no Coolify';
        else if (!s.sha_no_ar) resumo = 'deploy no ar nao lido';
        else if (n === 0) resumo = 'em dia';
        else resumo = `${s.aguardam_mais_de ? 'mais de ' : ''}${n} commit(s) aguardam deploy`;
        return (
          <div key={s.sistema} className="pc-card">
            <div className="pc-card-head">
              <div>
                <div className="pc-titulo">{s.sistema}</div>
                <div className="pc-meta">
                  {s.branch_entrega} <span className="pc-mono">{curto(s.sha_main)}</span>
                  {s.fonte_main && <span className="pc-tag">via {s.fonte_main}</span>} lida {hora(s.lido_em)} · no ar{' '}
                  <span className="pc-mono">{curto(s.sha_no_ar)}</span> {s.deploy_em ? `(deploy ${hora(s.deploy_em)})` : ''}
                </div>
              </div>
              <div className={`pc-resumo ${n ? 'pc-aviso' : ''}`}>{resumo}</div>
            </div>
            {n ? (
              <ul className="pc-commits">
                {s.aguardam.map((c) => (
                  <li key={c.sha}><span className="pc-mono">{curto(c.sha)}</span> {hora(c.em)} {c.assunto}</li>
                ))}
              </ul>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function VisaoSessoes({ itens: brutos }) {
  const itens = (Array.isArray(brutos) ? brutos : []).filter(Boolean);
  if (!itens.length) return <div className="pc-vazio">O agente ainda nao enviou as sessoes.</div>;
  return (
    <div className="pc-visao">
      {BALDES.map(([balde, rotulo]) => {
        const doBalde = itens.filter((s) => (s.status_bucket || 'SEM_ESTADO') === balde);
        if (!doBalde.length) return null;
        return (
          <details key={balde} className="pc-detalhes" open={balde === 'BLOCKED' || balde === 'WORKING'}>
            <summary>{rotulo} ({doBalde.length})</summary>
            {doBalde.map((s) => (
              <div key={s.id} className="pc-linha">
                <div className="pc-titulo">{s.title || '(sem titulo)'}</div>
                <div className="pc-meta">
                  {s.sistema && <span className="pc-tag">{s.sistema}</span>} {hora(s.updated_at)}
                  {s.needs_action && <span className="pc-aviso"> · {s.needs_action}</span>}
                  {s.recent_action && <span> · {s.recent_action}</span>}
                </div>
              </div>
            ))}
          </details>
        );
      })}
    </div>
  );
}

function VisaoSugestoes({ itens: brutos }) {
  const itens = (Array.isArray(brutos) ? brutos : []).filter(Boolean);
  if (!itens.length) return <div className="pc-vazio">Nenhuma sugestao enviada.</div>;
  const ordem = [...itens].sort((a, b) => String(b.criadoEm || '').localeCompare(String(a.criadoEm || '')));
  return (
    <div className="pc-visao">
      {ordem.map((s) => (
        <div key={s.id} className="pc-linha">
          <div className="pc-titulo">{s.titulo}</div>
          <div className="pc-meta">
            <span className="pc-tag">{s.estadoApp || '—'}</span> {s.sistema && <span className="pc-tag">{s.sistema}</span>} criada {hora(s.criadoEm)}
            {s.resumo && <span> · {s.resumo}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function ComputadorPanel({ apiFetch, pushEvent }) {
  const [estado, setEstado] = useState(null);
  const [erro, setErro] = useState('');
  const [visao, setVisao] = useState('planos');
  const [enviando, setEnviando] = useState(false);

  const carregar = useCallback(async () => {
    try {
      setEstado(await apiFetch('/api/pc/estado'));
      setErro('');
    } catch (e) {
      setErro(e.message || 'Falha ao ler o estado do computador.');
    }
  }, [apiFetch]);

  const pedidoAberto = PEDIDO_ABERTO.has(estado?.pedido?.estado);

  useEffect(() => {
    carregar();
    const timer = setInterval(() => {
      if (!document.hidden) carregar();
    }, pedidoAberto ? 3000 : 60000);
    return () => clearInterval(timer);
  }, [carregar, pedidoAberto]);

  async function atualizar() {
    setEnviando(true);
    try {
      const r = await apiFetch('/api/pc/atualizar', { method: 'POST', body: '{}' });
      pushEvent?.('info', r.novo ? 'Pedido de atualizacao enviado ao PC.' : 'Ja havia um pedido em andamento.');
      await carregar();
    } catch (e) {
      pushEvent?.('error', `Falha ao pedir atualizacao: ${e.message}`);
    } finally {
      setEnviando(false);
    }
  }

  async function trocarIntervalo(valor) {
    try {
      await apiFetch('/api/pc/config', { method: 'PUT', body: JSON.stringify({ intervalo_min: Number(valor) }) });
      pushEvent?.('info', 'Intervalo da leitura automatica alterado.');
      await carregar();
    } catch (e) {
      pushEvent?.('error', `Falha ao trocar o intervalo: ${e.message}`);
    }
  }

  if (!estado) {
    return <div className="pc-vazio">{erro || 'Carregando...'}</div>;
  }

  const partes = estado.partes || {};
  const pedido = estado.pedido;
  const leitura = Object.values(partes).filter(Boolean).map((p) => p.recebido_em).sort().at(-1);
  let situacaoAgente;
  if (!estado.configurado) situacaoAgente = <span className="pc-tag pc-neg">agente nao configurado</span>;
  else if (estado.agente?.online) situacaoAgente = <span className="pc-tag pc-pos">PC conectado</span>;
  else situacaoAgente = <span className="pc-tag pc-aviso">PC sem contato desde {hora(estado.agente?.visto_em)}</span>;

  const planos = estado.planos || partes.planos?.dados?.itens || [];
  return (
    <div className="pc-panel">
      <div className="vps-toolbar">
        <div className="pc-meta">
          {situacaoAgente} · ultima leitura {hora(leitura)}
          {pedido && (
            <span> · pedido de {hora(pedido.criado_em)}: {ROTULO_PEDIDO[pedido.estado] || pedido.estado}
              {pedido.partes_falhas?.length ? ` (faltou ${pedido.partes_falhas.map((f) => f.parte).join(', ')})` : ''}
            </span>
          )}
        </div>
        <div className="vps-actions">
          <select
            value={estado.config?.intervalo_min ?? 15}
            onChange={(e) => trocarIntervalo(e.target.value)}
            title="Leitura automatica feita pelo PC"
          >
            {INTERVALOS.map((i) => <option key={i.valor} value={i.valor}>{i.rotulo}</option>)}
          </select>
          <button className="btn deploy" onClick={atualizar} disabled={!estado.configurado || enviando || pedidoAberto}>
            {pedidoAberto ? 'Atualizando...' : 'Atualizar agora'}
          </button>
        </div>
      </div>
      {erro && <div className="error-box">{erro}</div>}
      <div className="window-picker">
        {VISOES.map((v) => (
          <button key={v.id} className={`btn ${visao === v.id ? 'deploy' : 'secondary'}`} onClick={() => setVisao(v.id)}>
            {v.rotulo}
          </button>
        ))}
      </div>
      {visao === 'planos' && <VisaoPlanos planos={planos} />}
      {visao === 'worktrees' && <VisaoWorktrees repos={partes.worktrees?.dados?.repos} />}
      {visao === 'deploy' && <VisaoDeploy producao={estado.producao} github={estado.github} />}
      {visao === 'sessoes' && <VisaoSessoes itens={partes.sessoes?.dados?.itens} />}
      {visao === 'sugestoes' && <VisaoSugestoes itens={partes.sugestoes?.dados?.itens} />}
    </div>
  );
}
