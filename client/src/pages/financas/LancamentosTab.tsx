import { AnimatePresence, motion } from 'framer-motion';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { AccountKind } from '../../api/types';
import { BrandIcon } from '../../components/BrandIcon';
import { Dropdown } from '../../components/Dropdown';
import { FilterIcon, SearchIcon } from '../../components/icons';
import { RowMenu } from '../../components/RowMenu';
import { buildFaturaCsv, downloadCsv, isCardExpense } from '../../lib/faturaCsv';
import { springSheet } from '../../lib/motion';
import { formatCurrency, formatDayMonth, monthName, todayIso } from '../../utils/format';
import { useFinancas } from './context';
import type { FinancasCtx } from './context';

type SortMode = 'date-desc' | 'amount-desc' | 'amount-asc';
type TypeFilter = 'all' | AccountKind;

const TYPE_FILTER_LABEL: Record<AccountKind, string> = {
  FOOD_VOUCHER: 'VR',
  WALLET: 'Pix',
  CREDIT_CARD: 'Crédito',
};

type LedgerItem =
  | { kind: 'expense'; data: FinancasCtx['expenses'][number] }
  | { kind: 'income'; data: FinancasCtx['incomes'][number] };

/** Minúsculas e sem acento: "Farmácia" acha "farmacia". */
function fold(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const WEEKDAY = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];

/** ISO local (sem UTC) — "2026-08-14" não pode virar 13/08 por fuso. */
function parseIso(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/**
 * Cabeçalho do grupo: "Hoje" e "Ontem" ganham nome próprio; o resto vira
 * "Sexta, 14 de agosto". O ano fica de fora — o seletor de mês já diz qual é.
 */
function groupDate(iso: string): string {
  const date = parseIso(iso);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((date.getTime() - today.getTime()) / 86400000);
  if (diff === 0) return 'Hoje';
  if (diff === -1) return 'Ontem';
  const [, m, d] = iso.split('-');
  return `${WEEKDAY[date.getDay()]}, ${Number(d)} de ${monthName(Number(m)).toLowerCase()}`;
}

export function LancamentosTab() {
  const {
    expenses,
    incomes,
    categories,
    categoryById,
    accountById,
    openModal,
    year,
    month,
  } = useFinancas();

  const cardCount = expenses.filter((e) => isCardExpense(e, accountById)).length;

  const [filtersOpen, setFiltersOpen] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [recurringOnly, setRecurringOnly] = useState(false);
  const [sortMode, setSortMode] = useState<SortMode>('date-desc');
  const [query, setQuery] = useState('');
  const navigate = useNavigate();

  // Cada palavra da busca tem de aparecer em algum lugar da linha (nome,
  // categoria, conta ou valor) — "uber nov" acha "Uber *Trip" de novembro.
  const terms = fold(query).split(/\s+/).filter(Boolean);
  function matchesSearch(item: LedgerItem): boolean {
    if (terms.length === 0) return true;
    const d = item.data;
    const cat =
      item.kind === 'expense'
        ? item.data.categoryId
          ? categoryById.get(item.data.categoryId)?.name ?? ''
          : 'sem categoria'
        : 'receita';
    const acc = d.accountId ? accountById.get(d.accountId)?.name ?? '' : 'sem conta';
    const [, m, day] = d.date.split('-');
    const haystack = fold(
      [d.description, cat, acc, d.amount.toFixed(2).replace('.', ','), `${day}/${m}`].join(' '),
    );
    return terms.every((t) => haystack.includes(t.replace(/\./g, ',')));
  }

  const ledger: LedgerItem[] = [
    ...expenses.map((data): LedgerItem => ({ kind: 'expense', data })),
    ...incomes.map((data): LedgerItem => ({ kind: 'income', data })),
  ].sort((a, b) => (a.data.date < b.data.date ? 1 : a.data.date > b.data.date ? -1 : 0));

  const filtersActive =
    categoryFilter !== 'all' || typeFilter !== 'all' || recurringOnly || sortMode !== 'date-desc';

  function resetFilters() {
    setCategoryFilter('all');
    setTypeFilter('all');
    setRecurringOnly(false);
    setSortMode('date-desc');
  }

  let filtered = ledger.filter((item) => {
    if (!matchesSearch(item)) return false;
    if (
      categoryFilter !== 'all' &&
      (item.kind !== 'expense' || item.data.categoryId !== categoryFilter)
    ) {
      return false;
    }
    if (typeFilter !== 'all') {
      const acc = item.data.accountId ? accountById.get(item.data.accountId) : undefined;
      if (acc?.kind !== typeFilter) return false;
    }
    if (recurringOnly && (item.kind !== 'expense' || !item.data.recurring)) return false;
    return true;
  });

  if (sortMode === 'amount-desc') {
    filtered = [...filtered].sort((a, b) => b.data.amount - a.data.amount);
  } else if (sortMode === 'amount-asc') {
    filtered = [...filtered].sort((a, b) => a.data.amount - b.data.amount);
  }

  // Só agrupa por data quando a ordem é cronológica — ordenado por valor, um
  // cabeçalho de data por linha não diria nada.
  const grouped = sortMode === 'date-desc';
  const today = todayIso();
  const signedOf = (item: LedgerItem) => (item.kind === 'expense' ? -item.data.amount : item.data.amount);

  // O que já aconteceu fica agrupado por dia, do mais recente ao mais antigo.
  // Parcelas e fixas com data futura no mês vão para "Agendados", no fim e em
  // ordem de data — antes apareciam no topo por terem a data mais alta.
  const groups: { date: string; items: LedgerItem[]; total: number }[] = [];
  const scheduled = grouped
    ? filtered.filter((i) => i.data.date > today).sort((a, b) => a.data.date.localeCompare(b.data.date))
    : [];
  if (grouped) {
    for (const item of filtered) {
      if (item.data.date > today) continue;
      const last = groups[groups.length - 1];
      if (last && last.date === item.data.date) {
        last.items.push(item);
        last.total += signedOf(item);
      } else {
        groups.push({ date: item.data.date, items: [item], total: signedOf(item) });
      }
    }
  }
  const scheduledTotal = scheduled.reduce((acc, i) => acc + signedOf(i), 0);

  // Resumo do que está na tela (respeita busca e filtros).
  const outs = filtered.filter((i) => i.kind === 'expense');
  const ins = filtered.filter((i) => i.kind === 'income');
  const outTotal = outs.reduce((acc, i) => acc + i.data.amount, 0);
  const inTotal = ins.reduce((acc, i) => acc + i.data.amount, 0);

  /** "−R$ 1.525,02" / "+R$ 150,00" — o total do dia, em cor neutra. */
  function signedMoney(v: number): string {
    return `${v < 0 ? '−' : '+'}${formatCurrency(Math.abs(v))}`;
  }

  /**
   * Uma linha: nome em cima, contexto embaixo (categoria, tipo e conta, se não
   * for o cartão) e o valor sempre na mesma coluna, à direita. A linha inteira
   * abre a edição — o "Excluir" mora dentro dela.
   */
  function renderRow(item: LedgerItem, showDate = false) {
    const d = item.data;
    const isIncome = item.kind === 'income';
    const cat = item.kind === 'expense' && item.data.categoryId ? categoryById.get(item.data.categoryId) : undefined;
    const acc = d.accountId ? accountById.get(d.accountId) : undefined;

    let kindLabel: string | null = null;
    let name = d.description;
    if (item.kind === 'expense') {
      const e = item.data;
      if (e.recurringExpenseId) kindLabel = 'fixa';
      else if (e.installmentGroupId) {
        kindLabel = `parcela ${e.installmentNo}/${e.installmentTotal}`;
        // "Levi's (2/2)" mais "parcela 2/2" repetia a mesma informação.
        name = name.replace(/\s*\(\d+\/\d+\)\s*$/, '');
      } else if (e.recurring) kindLabel = 'recorrente';
    }

    const meta = [
      showDate ? formatDayMonth(d.date) : null,
      isIncome ? 'Receita' : (cat?.name ?? 'Sem categoria'),
      kindLabel,
      // O cartão é o caso comum; só vale dizer a conta quando é outra.
      acc && acc.kind !== 'CREDIT_CARD' ? acc.name : null,
    ].filter(Boolean);

    return (
      <button
        type="button"
        key={`${item.kind}-${d.id}`}
        className={`ms-tx-row${showDate && d.date > today ? ' ms-tx-later' : ''}`}
        onClick={() =>
          item.kind === 'expense'
            ? openModal({ kind: 'edit', expense: item.data })
            : openModal({ kind: 'edit-income', income: item.data })
        }
      >
        <BrandIcon description={d.description} fallbackColor={isIncome ? 'var(--ok)' : cat?.color} size={34} />
        <span className="ms-tx-main">
          <span className="ms-tx-name">{name}</span>
          <span className="ms-tx-meta">
            {!isIncome && (
              <span className="ms-tx-dot" style={{ background: cat?.color ?? 'var(--text-faint)' }} />
            )}
            {meta.join(' · ')}
          </span>
        </span>
        <span className={`ms-tx-amount${isIncome ? ' ms-pos' : ''}`}>
          {isIncome ? '+' : '−'}
          {formatCurrency(d.amount)}
        </span>
      </button>
    );
  }

  const moreItems = [
    { label: 'Despesas fixas', onSelect: () => navigate('/financas/recorrentes') },
    ...(cardCount > 0
      ? [
          {
            label: 'Baixar planilha da fatura',
            onSelect: () => downloadCsv(buildFaturaCsv(expenses, accountById, categoryById, year, month)),
          },
        ]
      : []),
    ...(ledger.length > 0
      ? [
          {
            label: `Limpar ${monthName(month).toLowerCase()}`,
            danger: true,
            onSelect: () => openModal({ kind: 'clear-month' }),
          },
        ]
      : []),
  ];

  const segment = <T extends string>(value: T, current: T, set: (v: T) => void, label: string) => (
    <button key={value} className={`ms-segment-item${current === value ? ' active' : ''}`} onClick={() => set(value)}>
      <span>{label}</span>
    </button>
  );

  return (
    <section className="ms-card ms-tx">
      {/* Busca, filtros e o resto num "⋯": antes eram seis botões em duas linhas. */}
      <div className="ms-tx-toolbar">
        <label className="ms-tx-search">
          <SearchIcon />
          <input
            type="search"
            placeholder="Buscar lançamento"
            aria-label="Buscar por nome, categoria, conta ou valor"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
            }}
          />
        </label>
        <button
          type="button"
          className={`ms-tx-tool${filtersActive || filtersOpen ? ' on' : ''}`}
          aria-label="Filtros"
          aria-expanded={filtersOpen}
          onClick={() => setFiltersOpen((o) => !o)}
        >
          <FilterIcon />
          {filtersActive && <span className="ms-tx-tool-dot" />}
        </button>
        <RowMenu ariaLabel="Mais opções" items={moreItems} />
      </div>

      <AnimatePresence initial={false}>
        {filtersOpen && (
          <motion.div
            className="ms-filters"
            style={{ overflow: 'hidden' }}
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={springSheet}
          >
            <div className="ms-filter-row">
              <span className="ms-label">Categoria</span>
              <Dropdown
                value={categoryFilter}
                onChange={setCategoryFilter}
                ariaLabel="Categoria"
                options={[
                  { value: 'all', label: 'Todas' },
                  ...categories.map((c) => ({ value: c.id, label: c.name })),
                ]}
              />
            </div>
            <div className="ms-filter-row">
              <span className="ms-label">Conta</span>
              <div className="ms-segment">
                {segment<TypeFilter>('all', typeFilter, setTypeFilter, 'Todas')}
                {(['CREDIT_CARD', 'FOOD_VOUCHER', 'WALLET'] as AccountKind[]).map((kind) =>
                  segment<TypeFilter>(kind, typeFilter, setTypeFilter, TYPE_FILTER_LABEL[kind]),
                )}
              </div>
            </div>
            <div className="ms-filter-row">
              <span className="ms-label">Ordenar por</span>
              <div className="ms-segment">
                {segment<SortMode>('date-desc', sortMode, setSortMode, 'Data')}
                {segment<SortMode>('amount-desc', sortMode, setSortMode, 'Maior valor')}
                {segment<SortMode>('amount-asc', sortMode, setSortMode, 'Menor valor')}
              </div>
            </div>
            <div className="ms-filter-row">
              <span className="ms-label">Somente recorrentes</span>
              <span className="switch">
                <input type="checkbox" checked={recurringOnly} onChange={(e) => setRecurringOnly(e.target.checked)} />
                <span className="switch-track">
                  <span className="switch-thumb" />
                </span>
              </span>
            </div>
            {filtersActive && (
              <button className="ms-btn ms-btn-ghost" onClick={resetFilters}>
                Limpar filtros
              </button>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <div className="ms-tx-summary">
        <div>
          <span>Saídas · {outs.length}</span>
          <b>{formatCurrency(outTotal)}</b>
        </div>
        <div>
          <span>Entradas · {ins.length}</span>
          <b className={inTotal > 0 ? 'ms-pos' : undefined}>{formatCurrency(inTotal)}</b>
        </div>
      </div>

      {filtered.length === 0 ? (
        <p className="empty">
          {ledger.length === 0
            ? 'Nenhum lançamento neste mês.'
            : query
              ? `Nada encontrado para "${query.trim()}" neste mês.`
              : 'Nenhum lançamento com esses filtros.'}
        </p>
      ) : grouped ? (
        <>
          {groups.map((g) => (
            <div key={g.date} className="ms-tx-group">
              <div className="ms-tx-group-head">
                <span>{groupDate(g.date)}</span>
                <span>{signedMoney(g.total)}</span>
              </div>
              {g.items.map((it) => renderRow(it))}
            </div>
          ))}
          {scheduled.length > 0 && (
            <div className="ms-tx-group">
              <div className="ms-tx-group-head">
                <span>Agendados neste mês</span>
                <span>{signedMoney(scheduledTotal)}</span>
              </div>
              {scheduled.map((it) => renderRow(it, true))}
            </div>
          )}
        </>
      ) : (
        <div className="ms-tx-group">{filtered.map((it) => renderRow(it, true))}</div>
      )}
    </section>
  );
}

