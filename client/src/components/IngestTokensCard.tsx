import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { IngestTokenCreated, IngestTokenRow } from '../api/types';

/**
 * Tokens dos canais automáticos (atalho do iPhone, webhook de e-mail).
 *
 * Um por canal: revogar o do celular perdido não pode derrubar o e-mail. O
 * valor em claro aparece uma única vez, logo depois de criar — o servidor
 * guarda só o hash e não sabe mais qual era.
 */

function formatMoment(iso: string | null): string {
  if (!iso) return 'nunca usado';
  const d = new Date(iso);
  const dia = String(d.getDate()).padStart(2, '0');
  const mes = String(d.getMonth() + 1).padStart(2, '0');
  const hora = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${dia}/${mes} às ${hora}:${min}`;
}

/**
 * Passo a passo da automação "Transação" do Atalhos. Fica no app, e não num
 * README, porque é montado no iPhone olhando para esta tela — e os endereços
 * já saem com o domínio por onde você está acessando.
 */
function ShortcutGuide({ token }: { token: string | null }) {
  const origin = window.location.origin;
  const auth = `Bearer ${token ?? '<seu token>'}`;
  const field = (nome: string, valor: string) => (
    <li>
      <code>{nome}</code> → {valor}
    </li>
  );

  return (
    <details
      className="ms-shortcut-guide"
      // Os endereços são uma "palavra" só; sem isto empurram o card para fora.
      style={{ margin: '12px 0', minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
        Como montar o atalho do iPhone (lançar na hora da compra)
      </summary>
      <div className="hint" style={{ marginTop: 8 }}>
        <p>
          O iPhone não deixa nenhum app ler a notificação do Nubank. O que funciona é a automação
          “Carteira” do Atalhos: ela roda quando você paga com o cartão da Carteira (Apple Pay),
          pergunta o que foi e lança aqui. Cartão físico e compra online não disparam.
        </p>
        <ol style={{ paddingLeft: 18, display: 'grid', gap: 6 }}>
          <li>Crie um token acima (ex.: “iPhone”) e copie.</li>
          <li>
            No app Atalhos: <b>Automação → Nova automação → Carteira</b> (em inglês,
            “Wallet”; em versões antigas do iOS, “Transação”). Em Cartões, marque o Nubank; deixe
            todas as categorias. Escolha <b>Executar Imediatamente</b> e{' '}
            <b>Nova Automação em Branco</b>. Se o Nubank não aparecer, o cartão ainda não está na
            Carteira.
          </li>
          <li>
            <b>Obter Conteúdo do URL</b>: <code>{origin}/api/expenses/ingest/categories</code>.
            Em Cabeçalhos, adicione <code>Authorization</code> = <code>{auth}</code>.
          </li>
          <li>
            <b>Escolher da Lista</b> com o resultado acima. Pergunta: “Categoria”.
          </li>
          <li>
            <b>Pedir Entrada</b> (Texto), pergunta “O que foi?”. Em Padrão, ponha a variável{' '}
            <i>Comerciante</i> da Entrada do Atalho — se só tocar OK, fica o nome da loja.
          </li>
          <li>
            <b>Data Atual</b> e depois <b>Formatar Data</b>: Formato <i>ISO 8601</i>, com hora.
          </li>
          <li>
            <b>Obter Conteúdo do URL</b>: <code>{origin}/api/expenses/ingest</code>, Método{' '}
            <b>POST</b>, o mesmo cabeçalho <code>Authorization</code>, Corpo da Solicitação{' '}
            <b>JSON</b> com:
            <ul style={{ paddingLeft: 18, marginTop: 4 }}>
              {field('source', 'texto “wallet_shortcut”')}
              {field('amount', 'variável Valor (da Entrada do Atalho)')}
              {field('merchant', 'variável Comerciante')}
              {field('card', 'variável Cartão ou Passe (Nome)')}
              {field('description', 'Entrada Fornecida')}
              {field('category', 'Item Escolhido')}
              {field('confirm', 'Booleano, ligado')}
              {field('occurred_at', 'Data Formatada')}
            </ul>
          </li>
          <li>
            <b>Obter Valor do Dicionário</b> “message” e <b>Mostrar Notificação</b> com ele — é a
            confirmação de que entrou.
          </li>
        </ol>
        <p>
          Com <code>confirm</code> ligado o gasto já entra no mês. Desligado, ele cai em
          Pendentes para você revisar. O iPhone precisa alcançar <code>{origin}</code> na hora
          (se o acesso é pelo Tailscale, ele tem que estar ligado).
        </p>
        <p>
          <b>Dois toques atrás:</b> duplique o atalho como um atalho comum, troque o Valor por um{' '}
          <b>Pedir Entrada</b> (Número) e apague <code>merchant</code> e <code>card</code>. Depois,
          em Ajustes → Acessibilidade → Toque → Tocar Atrás → Toque Duplo, escolha esse atalho.
        </p>
      </div>
    </details>
  );
}

/**
 * Passo a passo do atalho "Lançar print": compartilhar o print da notificação
 * de compra ou da fatura, conferir a lista no iPhone e lançar direto.
 */
function PrintShortcutGuide({ token }: { token: string | null }) {
  const origin = window.location.origin;
  const auth = `Bearer ${token ?? '<seu token>'}`;

  return (
    <details
      className="ms-shortcut-guide"
      style={{ margin: '12px 0', minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
        Como montar o atalho “Lançar print” (compras online e fatura)
      </summary>
      <div className="hint" style={{ marginTop: 8 }}>
        <p>
          Tire print da notificação de compra ou da tela da fatura, toque em Compartilhar e escolha
          “Lançar print”. O iPhone mostra o que foi lido, você desmarca o que não quiser, e o resto
          entra direto no mês, no cartão. Os nomes abaixo são do iPhone em inglês.
        </p>
        <ol style={{ paddingLeft: 18, display: 'grid', gap: 6 }}>
          <li>
            Atalhos → aba <b>Shortcuts</b> → <b>+</b>. Renomeie para <b>Lançar print</b>. Toque no{' '}
            <b>ⓘ</b> e ligue <b>Show in Share Sheet</b>; em “Receive”, deixe só <b>Images</b>. Em “If
            there’s no input”, escolha <b>Ask For → Photos</b>.
          </li>
          <li>
            <b>Resize Image</b>: Shortcut Input, largura <code>1200</code>.
          </li>
          <li>
            <b>Convert Image</b>: Resized Image para <b>JPEG</b>.
          </li>
          <li>
            <b>Base64 Encode</b>: Converted Image.
          </li>
          <li>
            <b>Get Contents of URL</b>: <code>{origin}/api/expenses/ingest/print</code>, Method{' '}
            <b>POST</b>, header <code>Authorization</code> = <code>{auth}</code>, Request Body{' '}
            <b>JSON</b> com o campo <code>image_base64</code> = Base64 Encoded.
          </li>
          <li>
            <b>Get Dictionary Value</b>: Key <code>labels</code> em Contents of URL.
          </li>
          <li>
            <b>Choose from List</b>: Dictionary Value, Prompt “Confirme os gastos”, ligue{' '}
            <b>Select Multiple</b> e <b>Select All Initially</b>.
          </li>
          <li>
            <b>Get Dictionary Value</b>: Key <code>batch_id</code> em Contents of URL (o do passo 5).
          </li>
          <li>
            <b>Get Contents of URL</b>: <code>{origin}/api/expenses/ingest/print/confirm</code>,
            POST, o mesmo header, JSON com <code>batch_id</code> = Dictionary Value (do passo 8) e{' '}
            <code>selected</code> = Chosen Items.
          </li>
          <li>
            <b>Get Dictionary Value</b> “message” e <b>Show Notification</b> com ele.
          </li>
        </ol>
        <p>
          Se o print não tiver compra nenhuma, o atalho para na lista vazia — nada é lançado. Ler o
          print usa a IA do servidor, então leva alguns segundos.
        </p>
      </div>
    </details>
  );
}

export function IngestTokensCard() {
  const [tokens, setTokens] = useState<IngestTokenRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // O token recém-criado, mostrado até você sair da tela. Não volta nunca.
  const [justCreated, setJustCreated] = useState<IngestTokenCreated | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      setTokens(await api.listIngestTokens());
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Erro ao carregar tokens.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function create() {
    if (!label.trim()) return;
    setCreating(true);
    try {
      const created = await api.createIngestToken(label.trim());
      setJustCreated(created);
      setCopied(false);
      setLabel('');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Erro ao criar token.');
    } finally {
      setCreating(false);
    }
  }

  async function revoke(row: IngestTokenRow) {
    setError(null);
    try {
      await api.revokeIngestToken(row.id);
      if (justCreated?.id === row.id) setJustCreated(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Erro ao revogar.');
    }
  }

  async function copy(token: string) {
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      // Sem permissão de área de transferência o valor continua na tela para
      // ser copiado à mão — não vale bloquear o fluxo por isso.
      setCopied(false);
    }
  }

  const ativos = tokens.filter((t) => !t.revokedAt);

  return (
    <section className="ms-card">
      <div className="ms-card-head">
        <div>
          <h3 className="ms-card-title">Canais automáticos</h3>
          <span className="ms-muted">
            {loading
              ? 'Carregando…'
              : ativos.length === 0
                ? 'Nenhum token ativo'
                : `${ativos.length} ${ativos.length === 1 ? 'token ativo' : 'tokens ativos'}`}
          </span>
        </div>
      </div>

      <div className="ms-card-body">
        <p className="hint" style={{ marginTop: 0 }}>
          Um token por canal — o atalho do iPhone, o encaminhamento de e-mail do banco. Eles só
          servem para registrar lançamentos pendentes; não dão acesso ao resto do app.
        </p>

        {error && <div className="alert alert-error">{error}</div>}

        {justCreated && (
          <div className="ms-token-reveal">
            <span className="ms-label">Token de “{justCreated.label}”</span>
            <code className="ms-token-value">{justCreated.token}</code>
            <div className="ms-token-reveal-actions">
              <button className="ms-btn" onClick={() => void copy(justCreated.token)}>
                {copied ? 'Copiado' : 'Copiar'}
              </button>
              <button className="ms-btn ms-btn-ghost" onClick={() => setJustCreated(null)}>
                Já guardei
              </button>
            </div>
            {/* Dito sem rodeio: quem fechar sem copiar precisa criar outro. */}
            <span className="ms-token-warn">
              Guarde agora. Este valor não aparece de novo — o app guarda só um hash dele.
            </span>
          </div>
        )}

        <div className="ms-token-new">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Nome do canal (ex.: iPhone, E-mail Nubank)"
            maxLength={60}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void create();
            }}
          />
          <button className="ms-btn" onClick={() => void create()} disabled={creating || !label.trim()}>
            {creating ? 'Criando…' : 'Criar token'}
          </button>
        </div>

        <ShortcutGuide token={justCreated?.token ?? null} />
        <PrintShortcutGuide token={justCreated?.token ?? null} />

        {tokens.length > 0 && (
          <div className="ms-token-list">
            {tokens.map((t) => (
              <div key={t.id} className={`ms-token-row${t.revokedAt ? ' ms-token-revoked' : ''}`}>
                <span className="ms-token-main">
                  <span className="ms-token-label">{t.label}</span>
                  <span className="ms-token-meta">
                    <code>{t.prefix}…</code>
                    {' · '}
                    {t.revokedAt
                      ? `revogado em ${formatMoment(t.revokedAt)}`
                      : `último uso: ${formatMoment(t.lastUsedAt)}`}
                  </span>
                </span>
                {!t.revokedAt && (
                  <button className="ms-btn ms-btn-ghost" onClick={() => void revoke(t)}>
                    Revogar
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
