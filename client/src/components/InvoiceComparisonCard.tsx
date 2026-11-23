import { useState } from 'react';
import type { InvoiceCompareLine, InvoiceComparison } from '../api/types';
import { formatCurrency } from '../utils/format';

interface Props {
  result: InvoiceComparison;
  /** Lança no app (como gasto de cartão) uma linha que só está na fatura. */
  onLaunch: (line: InvoiceCompareLine) => Promise<void>;
}

/** "2026-10-05" → "05/10". */
function dm(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${d}/${m}`;
}

function money(v: number): string {
  return formatCurrency(Math.abs(v));
}

/**
 * Resultado da conferência da fatura do banco com o app, dentro do chat.
 * Cada grupo só aparece se tiver algo; o que falta no app pode ser lançado
 * dali mesmo.
 */
export function InvoiceComparisonCard({ result, onLaunch }: Props) {
  const [launched, setLaunched] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState<number | null>(null);

  const missingTotal = result.missingInApp.reduce((acc, l) => acc + l.amount, 0);
  const onlyAppTotal = result.onlyInApp.reduce((acc, l) => acc + l.amount, 0);
  const allGood =
    result.missingInApp.length === 0 &&
    result.onlyInApp.length === 0 &&
    result.amountMismatch.length === 0;

  async function launch(line: InvoiceCompareLine, index: number) {
    setBusy(index);
    try {
      await onLaunch(line);
      setLaunched((prev) => new Set(prev).add(index));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="chat-card chat-compare">
      <div className="chat-card-label">Conferência da fatura</div>
      <div className="chat-card-meta">
        Compras de {dm(result.period.start)} a {dm(result.period.end)}
      </div>

      <dl className="chat-compare-summary">
        <div>
          <dt>Na fatura</dt>
          <dd>
            {result.invoice.count} · {money(result.invoice.total)}
          </dd>
        </div>
        <div>
          <dt>Batem com o app</dt>
          <dd className="ms-pos">
            {result.matchedCount} · {money(result.matchedTotal)}
          </dd>
        </div>
        {result.credits.length > 0 && (
          <div>
            <dt>Estornos e créditos</dt>
            <dd>
              {result.credits.length} · −{money(result.creditsTotal)}
            </dd>
          </div>
        )}
      </dl>

      {allGood && <div className="chat-card-saved">Tudo bate ✓</div>}

      {result.missingInApp.length > 0 && (
        <details className="chat-compare-group" open>
          <summary>
            <span>Falta no app</span>
            <span className="chat-compare-count ms-neg">
              {result.missingInApp.length} · {money(missingTotal)}
            </span>
          </summary>
          <ul>
            {result.missingInApp.map((l, i) => (
              <li key={i}>
                <span className="chat-compare-date">{dm(l.date)}</span>
                <span className="chat-compare-desc">
                  {l.description}
                  {l.installment && <em> · {l.installment}</em>}
                </span>
                <span className="chat-compare-amount">{money(l.amount)}</span>
                {launched.has(i) ? (
                  <span className="chat-compare-done">Lançado ✓</span>
                ) : (
                  <button
                    className="ms-btn chat-compare-btn"
                    disabled={busy !== null}
                    onClick={() => void launch(l, i)}
                  >
                    Lançar
                  </button>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      {result.amountMismatch.length > 0 && (
        <details className="chat-compare-group" open>
          <summary>
            <span>Valor diferente</span>
            <span className="chat-compare-count">{result.amountMismatch.length}</span>
          </summary>
          <ul>
            {result.amountMismatch.map((m, i) => (
              <li key={i}>
                <span className="chat-compare-date">{dm(m.invoice.date)}</span>
                <span className="chat-compare-desc">{m.invoice.description}</span>
                <span className="chat-compare-amount">
                  fatura {money(m.invoice.amount)}
                  <br />
                  app {money(m.app.amount)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {result.onlyInApp.length > 0 && (
        <details className="chat-compare-group">
          <summary>
            <span>Só no app</span>
            <span className="chat-compare-count">
              {result.onlyInApp.length} · {money(onlyAppTotal)}
            </span>
          </summary>
          <p className="chat-compare-hint">
            Lançados no período mas fora da fatura: pode ser duplicado, outra conta ou a próxima
            fatura.
          </p>
          <ul>
            {result.onlyInApp.map((l) => (
              <li key={l.id}>
                <span className="chat-compare-date">{dm(l.date)}</span>
                <span className="chat-compare-desc">{l.description}</span>
                <span className="chat-compare-amount">{money(l.amount)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
