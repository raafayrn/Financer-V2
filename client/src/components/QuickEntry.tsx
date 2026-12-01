import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { Account, Category } from '../api/types';
import { formatCurrency, todayIso } from '../utils/format';

/**
 * Lançamento rápido: valor grande, teclado numérico próprio, "o que foi" e a
 * categoria num toque. Feito para ser usado de pé no caixa — o formulário
 * completo continua a um toque, em "Mais detalhes".
 *
 * O valor é digitado em centavos, da direita para a esquerda (2 → 0,02 →
 * 0,20 → 20,00), como em maquininha: nunca é preciso achar a vírgula.
 */

type Kind = 'out' | 'in';
type Phase = 'editing' | 'saving' | 'done';

export interface QuickEntryDraft {
  description: string;
  amount: number;
  categoryId: string | null;
}

interface Props {
  categories: Category[];
  accounts: Account[];
  onClose: () => void;
  /** Depois de lançar: quem abriu avisa o resto do app. */
  onSaved: () => void;
  /** Abre o formulário completo com o que já foi digitado aqui. */
  onMoreDetails: (draft: QuickEntryDraft) => void;
}

const MAX_CENTS = 99_999_999_99; // R$ 99.999.999,99

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', 'back'] as const;

function BackspaceIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6-7 6-7Z" />
      <path d="m12.5 9.5 5 5m0-5-5 5" />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg className="qe-chevron" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function SmallCheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </svg>
  );
}

export function QuickEntry({ categories, accounts, onClose, onSaved, onMoreDetails }: Props) {
  const [kind, setKind] = useState<Kind>('out');
  const [cents, setCents] = useState(0);
  const [description, setDescription] = useState('');
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('editing');
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bump, setBump] = useState(0);
  const [pickerOpen, setPickerOpen] = useState(false);
  const descRef = useRef<HTMLInputElement>(null);

  const amount = cents / 100;
  const category = categories.find((c) => c.id === categoryId) ?? null;

  // Fecha com uma saída curta em CSS. Sem AnimatePresence de propósito: aqui
  // o `exit` deixava o elemento no DOM capturando cliques.
  const close = useCallback(() => {
    setClosing(true);
    window.setTimeout(onClose, 180);
  }, [onClose]);

  const press = useCallback((key: (typeof KEYS)[number]) => {
    setError(null);
    setCents((c) => {
      if (key === 'back') return Math.floor(c / 10);
      const next = key === '00' ? c * 100 : c * 10 + Number(key);
      return next > MAX_CENTS ? c : next;
    });
    setBump((b) => b + 1);
  }, []);

  const missing =
    cents === 0 ? 'Digite o valor' : kind === 'out' && !categoryId ? 'Escolha a categoria' : null;
  const needsCategory = missing === 'Escolha a categoria';

  const submit = useCallback(async () => {
    if (missing || phase !== 'editing') return;
    setPhase('saving');
    setError(null);
    const date = todayIso();
    const desc = description.trim();
    try {
      if (kind === 'out') {
        await api.createExpense({
          description: desc || category?.name || 'Gasto',
          amount,
          date,
          categoryId,
          accountId: accounts.find((a) => a.kind === 'CREDIT_CARD')?.id ?? null,
          recurring: false,
        });
      } else {
        await api.createIncome({
          description: desc || 'Entrada',
          amount,
          date,
          accountId: accounts.find((a) => a.kind === 'WALLET')?.id ?? null,
        });
      }
      setPhase('done');
      onSaved();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não deu para lançar. Tente de novo.');
      setPhase('editing');
    }
  }, [missing, phase, description, kind, category, amount, categoryId, accounts, onSaved]);

  // Depois do "Registrado", some sozinho — o caso comum é lançar e guardar o celular.
  useEffect(() => {
    if (phase !== 'done') return;
    const t = window.setTimeout(close, 1500);
    return () => window.clearTimeout(t);
  }, [phase, close]);

  // Teclado físico (computador): números, apagar, Enter e Esc. Enquanto o
  // campo "O que foi?" tem foco, as teclas são dele.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (pickerOpen) setPickerOpen(false);
        else close();
        return;
      }
      if (pickerOpen) return;
      if (document.activeElement === descRef.current) {
        if (e.key === 'Enter') {
          e.preventDefault();
          descRef.current?.blur();
        }
        return;
      }
      if (phase !== 'editing') return;
      if (/^\d$/.test(e.key)) press(e.key as (typeof KEYS)[number]);
      else if (e.key === 'Backspace') press('back');
      else if (e.key === 'Enter') void submit();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [close, press, submit, phase, pickerOpen]);

  // Sem rolar a página por trás enquanto a folha está aberta.
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, []);

  const resumo = `${kind === 'out' ? '−' : '+'} ${formatCurrency(amount)}${
    description.trim() || category ? ` · ${description.trim() || category?.name}` : ''
  }`;

  return (
    <div
      className={`qe-backdrop${closing ? ' qe-closing' : ''}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className={`qe-sheet qe-${kind}${phase === 'done' ? ' qe-done' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={kind === 'out' ? 'Lançar gasto' : 'Lançar entrada'}
      >
        <div className="qe-top">
          {kind === 'out' && phase !== 'done' ? (
            <button
              type="button"
              className="qe-chip-btn"
              onClick={() => onMoreDetails({ description: description.trim(), amount, categoryId })}
            >
              Mais detalhes
            </button>
          ) : (
            <span />
          )}
          <button type="button" className="qe-close" aria-label="Fechar" onClick={close}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>

        <div className="qe-hero" aria-hidden="true">
          <span className="qe-orb" />
          <span className="qe-orb-glow" />
          {phase === 'done' && (
            <span className="qe-check">
              <CheckIcon />
            </span>
          )}
        </div>

        {phase === 'done' ? (
          <div className="qe-success" aria-live="polite">
            <strong>Registrado</strong>
            <span>{resumo}</span>
          </div>
        ) : (
          <>
            <div className="qe-kind" role="radiogroup" aria-label="Tipo">
              {(['out', 'in'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={kind === k}
                  className={`qe-kind-item${kind === k ? ' active' : ''}`}
                  onClick={() => setKind(k)}
                >
                  {k === 'out' ? 'Saída' : 'Entrada'}
                </button>
              ))}
            </div>

            <div className="qe-amount-wrap">
              <span className="qe-amount-label">Quanto foi?</span>
              <output key={bump} className={`qe-amount${cents === 0 ? ' qe-empty' : ''}`} aria-live="polite">
                {formatCurrency(amount)}
              </output>
            </div>

            <input
              ref={descRef}
              className="qe-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={kind === 'out' ? 'O que foi? Ex.: almoço' : 'De onde veio? Ex.: freela'}
              maxLength={200}
              enterKeyHint="done"
              aria-label="Descrição"
            />

            {kind === 'out' && (
              <button
                type="button"
                className={`qe-cat-field${category ? ' qe-filled' : ''}`}
                aria-haspopup="listbox"
                aria-expanded={pickerOpen}
                onClick={() => setPickerOpen(true)}
              >
                {category ? (
                  <>
                    <span className="qe-cat-dot" style={{ background: category.color }} />
                    <span className="qe-cat-name">{category.name}</span>
                  </>
                ) : (
                  <span className="qe-cat-name">Categoria</span>
                )}
                <ChevronIcon />
              </button>
            )}

            {error && <div className="qe-error" role="alert">{error}</div>}

            <div className="qe-keypad">
              {KEYS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className="qe-key"
                  aria-label={k === 'back' ? 'Apagar' : k}
                  onClick={() => press(k)}
                  onContextMenu={(e) => {
                    // Segurar o apagar zera, como nas calculadoras.
                    if (k === 'back') {
                      e.preventDefault();
                      setCents(0);
                    }
                  }}
                >
                  {k === 'back' ? <BackspaceIcon /> : k}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="qe-submit"
              // "Escolha a categoria" não é um beco: o toque abre a lista.
              disabled={(!!missing && !needsCategory) || phase === 'saving'}
              onClick={() => (needsCategory ? setPickerOpen(true) : void submit())}
            >
              {phase === 'saving'
                ? 'Lançando…'
                : (missing ?? (kind === 'out' ? 'Lançar gasto' : 'Lançar entrada'))}
            </button>
          </>
        )}

        {/* Lista de categorias: cobre a folha inteira, uma por linha. Tocar
            escolhe e volta — o próximo passo natural é "Lançar gasto". */}
        {pickerOpen && (
          <div className="qe-picker" role="dialog" aria-label="Escolher categoria">
            <div className="qe-picker-head">
              <button type="button" className="qe-close" aria-label="Voltar" onClick={() => setPickerOpen(false)}>
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m15 6-6 6 6 6" />
                </svg>
              </button>
              <strong>Categoria</strong>
              <span className="qe-picker-amount">{formatCurrency(amount)}</span>
            </div>
            <ul className="qe-picker-list" role="listbox" aria-label="Categorias">
              {categories.map((c) => {
                const selected = c.id === categoryId;
                return (
                  <li key={c.id} role="option" aria-selected={selected}>
                    <button
                      type="button"
                      className={`qe-picker-item${selected ? ' active' : ''}`}
                      onClick={() => {
                        setCategoryId(c.id);
                        setPickerOpen(false);
                      }}
                    >
                      <span className="qe-cat-dot qe-cat-dot-lg" style={{ background: c.color }} />
                      <span className="qe-cat-name">{c.name}</span>
                      {selected && <SmallCheckIcon />}
                    </button>
                  </li>
                );
              })}
              {categories.length === 0 && (
                <li className="qe-cats-empty">Crie categorias em Ajustes para escolher aqui.</li>
              )}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
