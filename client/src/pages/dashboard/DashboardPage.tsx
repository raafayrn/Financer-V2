import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import { BrandIcon } from '../../components/BrandIcon';
import type {
  Account,
  AgendaEvent,
  Category,
  Expense,
  Income,
  StudiesOverview,
  Summary,
} from '../../api/types';
import { useMonth } from '../../context/MonthContext';
import { useDataChanged } from '../../lib/dataEvents';
import { useHideValues } from '../../lib/hideValues';
import { formatCurrency, formatDayMonth, lastMonths, monthShort } from '../../utils/format';
import { CATEGORY_LABELS, classesForIso, daysUntil, todayIsoStr } from '../../lib/studies';
import { useQuickActions } from '../../components/QuickActions';
import { EyeIcon, EyeOffIcon, MinusIcon } from '../../components/icons';

/** Quantos dias à frente o "Próximos dias" olha. */
const AHEAD_DAYS = 7;

interface MonthBar {
  year: number;
  month: number;
  spent: number;
  budget: number;
}

interface DashboardData {
  summary: Summary | null;
  expenses: Expense[];
  incomes: Income[];
  categories: Category[];
  accounts: Account[];
  studies: StudiesOverview | null;
  agendaEvents: AgendaEvent[];
  months: MonthBar[];
}

/** Um item da linha do tempo "Próximos dias": aula, prova, tarefa ou evento. */
interface DayItem {
  key: string;
  /** Dia do item (AAAA-MM-DD); tarefa atrasada vai para o grupo "Atrasadas". */
  date: string;
  time: string | null;
  title: string;
  sub: string | null;
  kind: 'aula' | 'prova' | 'tarefa' | 'evento';
  to: string;
  chip: string;
  tone: 'neutral' | 'ok' | 'warn' | 'danger';
  muted?: boolean;
}

const WEEKDAYS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

/** "Hoje · terça", "Amanhã · quarta", "Sexta · 05/12". */
function dayGroupLabel(iso: string, today: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const weekday = WEEKDAYS[new Date(y, m - 1, d).getDay()];
  if (iso === today) return `Hoje · ${weekday}`;
  if (iso === addDaysIso(today, 1)) return `Amanhã · ${weekday}`;
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} · ${formatDayMonth(iso)}`;
}

/** "hoje", "ontem" ou "29/11" — embaixo do nome do lançamento. */
function entryDayLabel(iso: string, today: string): string {
  if (iso === today) return 'hoje';
  if (iso === addDaysIso(today, -1)) return 'ontem';
  return formatDayMonth(iso);
}

/** "prova hoje", "prova amanhã", "prova em 4 dias". */
function countdown(prefix: string, days: number): string {
  if (days === 0) return `${prefix} hoje`;
  if (days === 1) return `${prefix} amanhã`;
  return `${prefix} em ${days} dias`;
}

/**
 * Gasto dos últimos 6 meses: barra escura é o gasto, a hachurada verde é o que
 * sobrou da meta (quando há meta em Ajustes). O mês aberto fica em laranja.
 * Só no computador — no celular a página inicial fica no que se olha todo dia.
 */
function MonthBars({ months, year, month, mask }: { months: MonthBar[]; year: number; month: number; mask: (v: string) => string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...months.map((m) => Math.max(m.spent, m.budget)));
  const anyBudget = months.some((m) => m.budget > 0);
  return (
    <section className="ms-card span-12 ms-only-desktop">
      <div className="ms-card-head ms-card-head-plain">
        <div>
          <h3 className="ms-card-title">Gastos por mês</h3>
          <span className="ms-muted">Os últimos seis meses.</span>
        </div>
        <div className="ms-card-actions ms-chart-legend">
          <span>
            <i style={{ background: 'var(--chart-2)' }} />
            Gasto
          </span>
          {anyBudget && (
            <span>
              <i style={{ background: 'var(--feature)' }} />
              Sobra da meta
            </span>
          )}
        </div>
      </div>
      <div className="ms-card-body">
        <div className="ms-mbars" onMouseLeave={() => setHover(null)}>
          {months.map((m, i) => {
            const current = m.year === year && m.month === month;
            const left = m.budget > m.spent ? m.budget - m.spent : 0;
            return (
              <button
                type="button"
                key={`${m.year}-${m.month}`}
                className="ms-mbars-col ms-bare-btn"
                aria-label={`${monthShort(m.month)}: ${mask(formatCurrency(m.spent))}`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => setHover(i)}
              >
                {hover === i && (
                  <span className="ms-mbars-tip" aria-hidden="true">
                    {mask(formatCurrency(m.spent))}
                  </span>
                )}
                <div className="ms-mbars-stack">
                  {left > 0 && <div className="ms-mbars-left" style={{ height: `${(left / max) * 100}%` }} />}
                  <div
                    className={`ms-mbars-spent${current ? ' current' : ''}`}
                    style={{ height: `${(m.spent / max) * 100}%` }}
                  />
                </div>
                <span className="ms-mbars-month" aria-hidden="true">{monthShort(m.month)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

export function DashboardPage() {
  const { year, month } = useMonth();
  const { newExpense } = useQuickActions();
  const [data, setData] = useState<DashboardData>({
    summary: null,
    expenses: [],
    incomes: [],
    categories: [],
    accounts: [],
    studies: null,
    agendaEvents: [],
    months: [],
  });
  const [loading, setLoading] = useState(true);
  const { hidden: hideValues, toggle: toggleHideValues, mask } = useHideValues();

  const load = useCallback(async () => {
    const wanted = lastMonths(year, month, 6);
    const years = Array.from(new Set(wanted.map((w) => w.year)));
    const [summary, expenses, incomes, categories, accounts, studies, agendaEvents, reports] =
      await Promise.all([
        api.getSummary(year, month).catch(() => null),
        api.listExpenses(year, month).catch((): Expense[] => []),
        api.listIncome(year, month).catch((): Income[] => []),
        api.listCategories().catch((): Category[] => []),
        api.listAccounts().catch((): Account[] => []),
        api.getStudiesOverview().catch(() => null),
        api.listAgendaEvents().catch((): AgendaEvent[] => []),
        Promise.all(years.map((y) => api.getMonthlyReport(y).catch(() => null))),
      ]);
    const byKey = new Map<string, { spent: number; budget: number }>();
    for (const r of reports) {
      if (!r) continue;
      for (const m of r.months) byKey.set(`${r.year}-${m.month}`, { spent: m.spent, budget: m.budget });
    }
    const months = wanted.map((w) => ({ ...w, ...(byKey.get(`${w.year}-${w.month}`) ?? { spent: 0, budget: 0 }) }));
    setData({ summary, expenses, incomes, categories, accounts, studies, agendaEvents, months });
    setLoading(false);
  }, [year, month]);

  useEffect(() => {
    void load();
  }, [load]);

  // Gasto lançado pelo "+" do dock, por um atalho ou pelo assistente.
  useDataChanged(() => void load());

  if (loading) {
    return (
      <div className="center-pad" role="status" aria-label="Carregando…">
        <div className="spinner" />
      </div>
    );
  }

  const { summary, expenses, incomes, categories, accounts, studies, agendaEvents, months } = data;
  const today = todayIsoStr();
  const categoryById = new Map(categories.map((c) => [c.id, c]));

  // ---------- Saldo ----------
  const fixed = summary?.accounts.fixed ?? 0;
  const variable = summary?.accounts.variable ?? 0;
  const invoice = fixed + variable;
  const remaining = summary?.remaining ?? 0;
  const salaryLeft = (summary?.income.salary ?? 0) - fixed - variable;
  const voucherLeft = (summary?.income.voucher ?? 0) - (summary?.accounts.foodVoucher ?? 0);
  const wallet = summary?.walletBalance ?? 0;
  // A barra tem duas partes: a fatura do cartão e o que ainda está livre.
  // Passou do limite, a fatura ocupa a barra toda e o "livre" vira "passou".
  const barTotal = invoice + Math.max(remaining, 0);
  const invoicePct = remaining < 0 ? 100 : barTotal > 0 ? (invoice / barTotal) * 100 : 0;

  // ---------- Últimos lançamentos ----------
  // Só o que já aconteceu: parcelas e fixas com data futura no mês não são
  // "últimos" — elas apareciam no topo por terem a data mais alta.
  const recentEntries = [
    ...expenses.map((e) => ({ ...e, kind: 'expense' as const, createdAt: e.createdAt })),
    ...incomes.map((i) => ({ ...i, kind: 'income' as const, categoryId: null as string | null, createdAt: '' })),
  ]
    .filter((e) => e.date <= today)
    // No mesmo dia, o lançado por último vem primeiro.
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, 5);

  // ---------- Próximos dias ----------
  const subjects = studies?.subjects ?? [];
  const subjectName = (id: string | null) => subjects.find((s) => s.id === id)?.name ?? null;
  const lastDay = addDaysIso(today, AHEAD_DAYS);
  const inWindow = (iso: string) => iso >= today && iso <= lastDay;
  const nowMinutes = new Date().getHours() * 60 + new Date().getMinutes();

  const dayItems: DayItem[] = [];
  // Aulas: só as de hoje — a semana inteira afogaria o resto da lista.
  for (const c of classesForIso(today)) {
    const [startStr, endStr] = c.time.split('–');
    const [sh, sm] = startStr.split(':').map(Number);
    const [eh, em] = endStr.split(':').map(Number);
    const ongoing = nowMinutes >= sh * 60 + sm && nowMinutes < eh * 60 + em;
    const done = nowMinutes >= eh * 60 + em;
    dayItems.push({
      key: `aula-${c.time}`,
      date: today,
      time: startStr,
      title: c.name,
      sub: null,
      kind: 'aula',
      to: '/agenda',
      chip: ongoing ? 'agora' : done ? 'concluída' : 'aula',
      tone: ongoing ? 'ok' : 'neutral',
      muted: done,
    });
  }
  for (const exam of studies?.upcomingExams ?? []) {
    if (!inWindow(exam.date)) continue;
    const days = daysUntil(exam.date);
    dayItems.push({
      key: `prova-${exam.id}`,
      date: exam.date,
      time: null,
      title: exam.title,
      sub: subjectName(exam.subjectId),
      kind: 'prova',
      to: '/estudos/provas',
      chip: countdown('prova', days),
      tone: days <= 3 ? 'danger' : 'warn',
    });
  }
  for (const task of studies?.pendingTasks ?? []) {
    if (task.done || !task.dueDate || task.dueDate > lastDay) continue;
    const late = task.dueDate < today;
    dayItems.push({
      key: `tarefa-${task.id}`,
      date: late ? 'atrasada' : task.dueDate,
      time: null,
      title: task.title,
      sub: subjectName(task.subjectId),
      kind: 'tarefa',
      to: '/estudos/tarefas',
      chip: late ? `atrasada ${formatDayMonth(task.dueDate)}` : 'tarefa',
      tone: late ? 'danger' : 'warn',
    });
  }
  for (const ev of agendaEvents) {
    if (!inWindow(ev.date)) continue;
    dayItems.push({
      key: `evento-${ev.id}`,
      date: ev.date,
      time: ev.time,
      title: ev.title,
      sub: null,
      kind: 'evento',
      to: '/agenda',
      chip: CATEGORY_LABELS[ev.category].toLowerCase(),
      tone: 'neutral',
    });
  }
  // Atrasadas primeiro; depois por dia e, no dia, por hora (sem hora no fim).
  dayItems.sort(
    (a, b) =>
      (a.date === 'atrasada' ? -1 : 0) - (b.date === 'atrasada' ? -1 : 0) ||
      a.date.localeCompare(b.date) ||
      (a.time ?? '99').localeCompare(b.time ?? '99'),
  );
  const dayGroups: { label: string; items: DayItem[] }[] = [];
  for (const item of dayItems) {
    const label = item.date === 'atrasada' ? 'Atrasadas' : dayGroupLabel(item.date, today);
    const last = dayGroups[dayGroups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else dayGroups.push({ label, items: [item] });
  }

  /*
   * Ordem do celular (dez/2026): o saldo com as contas, o que foi lançado por
   * último e o que vem pela frente na faculdade. No computador as três viram
   * colunas, e o gráfico dos meses fica embaixo.
   */
  return (
    <div className="ms-grid12 ms-home">
      {/* ================= Saldo e contas ================= */}
      <section className={`ms-card ms-balance span-4 status-${summary?.status ?? 'ok'}`}>
        <div className="ms-balance-top">
          <span className="ms-kpi-label">Ainda posso gastar</span>
          <button
            className="ms-icon-btn"
            type="button"
            title={hideValues ? 'Mostrar valores' : 'Ocultar valores'}
            aria-label="Ocultar valores"
            aria-pressed={hideValues}
            onClick={toggleHideValues}
          >
            {hideValues ? <EyeOffIcon /> : <EyeIcon />}
          </button>
        </div>
        <span className={`ms-balance-value${remaining < 0 ? ' neg' : ''}`}>{mask(formatCurrency(remaining))}</span>

        <div className="ms-invoice-split">
          <div
            className="ms-invoice-split-track"
            role="img"
            aria-label={`Fatura do cartão ${mask(formatCurrency(invoice))}, livre ${mask(formatCurrency(remaining))}`}
          >
            <span
              className={`ms-invoice-split-fill${remaining < 0 ? ' over' : ''}`}
              style={{ width: `${invoicePct}%` }}
            />
          </div>
          <div className="ms-invoice-split-legend">
            <span>
              <small>Fatura do cartão</small>
              <b>{mask(formatCurrency(invoice))}</b>
            </span>
            <span className="ms-right">
              <small>{remaining < 0 ? 'Passou do limite' : 'Livre'}</small>
              <b className={remaining < 0 ? 'ms-neg' : undefined}>{mask(formatCurrency(Math.abs(remaining)))}</b>
            </span>
          </div>
        </div>

        <div className="ms-accounts">
          {[
            { name: 'Salário', value: salaryLeft, hint: 'restante' },
            { name: 'VR', value: voucherLeft, hint: 'restante' },
            { name: 'Carteira', value: wallet, hint: 'saldo' },
          ].map((w) => (
            <div key={w.name} className="ms-account-row">
              <span className="ms-account-name">{w.name}</span>
              <span className={`ms-account-hint${w.value < 0 ? ' neg' : ''}`}>
                {w.value < 0 ? 'no vermelho' : w.hint}
              </span>
              <span className={`ms-account-value${w.value < 0 ? ' neg' : ''}`}>{mask(formatCurrency(w.value))}</span>
            </div>
          ))}
        </div>
      </section>

      {/* ================= Últimos lançamentos ================= */}
      <section className="ms-card span-4">
        <div className="ms-card-head">
          <h3 className="ms-card-title">Últimos lançamentos</h3>
          <div className="ms-card-actions">
            <Link className="ms-btn ms-btn-ghost" to="/financas/lancamentos">
              Ver todos
            </Link>
          </div>
        </div>
        {recentEntries.length === 0 ? (
          <div className="empty ms-empty-cta">
            <span>Nenhum lançamento este mês.</span>
            <button type="button" className="ms-btn" onClick={newExpense}>
              <MinusIcon />
              Lançar gasto
            </button>
          </div>
        ) : (
          <div className="ms-home-list">
            {recentEntries.map((entry) => {
              const isIncome = entry.kind === 'income';
              const cat = entry.categoryId ? categoryById.get(entry.categoryId) : undefined;
              const account = accounts.find((a) => a.id === entry.accountId);
              const group = isIncome ? (account?.name ?? 'Receita') : (cat?.name ?? 'Sem categoria');
              return (
                <Link key={`${entry.kind}-${entry.id}`} className="ms-row" to="/financas/lancamentos">
                  <BrandIcon
                    description={entry.description}
                    fallbackColor={isIncome ? 'var(--ok)' : cat?.color}
                    size={32}
                  />
                  <span className="ms-row-name">
                    {entry.description}
                    <span className="ms-row-sub">
                      {group} · {entryDayLabel(entry.date, today)}
                    </span>
                  </span>
                  <span className={`ms-row-amount${isIncome ? ' ms-pos' : ''}`}>
                    {hideValues ? '••••' : `${isIncome ? '+' : '−'}${formatCurrency(entry.amount)}`}
                  </span>
                </Link>
              );
            })}
          </div>
        )}
      </section>

      {/* ================= Próximos dias da faculdade ================= */}
      <section className="ms-card span-4">
        <div className="ms-card-head">
          <h3 className="ms-card-title">Próximos dias</h3>
          <div className="ms-card-actions">
            <Link className="ms-btn ms-btn-ghost" to="/agenda">
              Agenda
            </Link>
          </div>
        </div>
        {dayGroups.length === 0 ? (
          <p className="empty">Nada marcado para os próximos {AHEAD_DAYS} dias.</p>
        ) : (
          <div className="ms-home-list">
            {dayGroups.map((g) => (
              <div key={g.label}>
                <div className="ms-day-label">{g.label}</div>
                {g.items.map((it) => (
                  <Link key={it.key} className={`ms-row${it.muted ? ' ms-row-muted' : ''}`} to={it.to}>
                    <span className="ms-row-time">{it.time ?? '—'}</span>
                    <span className="ms-row-name">
                      {it.title}
                      {it.sub && <span className="ms-row-sub">{it.sub}</span>}
                    </span>
                    <span className={`ms-chip ms-chip-${it.tone}`}>{it.chip}</span>
                  </Link>
                ))}
              </div>
            ))}
          </div>
        )}
      </section>

      <MonthBars months={months} year={year} month={month} mask={mask} />
    </div>
  );
}
