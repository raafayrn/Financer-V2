/**
 * Planilha da fatura do cartão, para conferir com a fatura real do banco.
 *
 * O período é o MÊS do app (o mesmo do seletor de Finanças), então o total
 * bate com a "Fatura estimada" do Resumo: entram os gastos sem conta ou na
 * conta de cartão — a mesma regra de `computeAccountBreakdown` no servidor.
 *
 * CSV com ";" e vírgula decimal, precedido de BOM: o Excel em português e o
 * Numbers abrem com acentos e valores numéricos certos, sem importar nada.
 */

import type { Account, Category, Expense } from '../api/types';

const HEADER = ['Data', 'Descrição', 'Parcela', 'Valor (R$)', 'Categoria', 'Tipo', 'Conferido'];

/** É gasto da fatura? Sem conta conta como cartão, igual ao Resumo. */
export function isCardExpense(e: Expense, accountById: Map<string, Account>): boolean {
  const kind = e.accountId ? accountById.get(e.accountId)?.kind : undefined;
  return kind !== 'FOOD_VOUCHER' && kind !== 'WALLET';
}

/** "2026-11-03" → "03/11/2026". */
function brDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

/** Centavos → "1234,56" (sem milhar: o Excel lê como número). */
function brAmount(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')}`;
}

/**
 * Escapa um campo de CSV. Descrições vindas de e-mail são texto de fora:
 * começando com = + - @ o Excel as trataria como fórmula, então ganham um
 * apóstrofo na frente.
 */
function cell(value: string): string {
  let v = value;
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  if (/[;"\r\n]/.test(v)) v = `"${v.replace(/"/g, '""')}"`;
  return v;
}

/** Tira o "(3/6)" do fim — a parcela tem coluna própria. */
function baseDescription(e: Expense): string {
  if (!e.installmentNo) return e.description;
  return e.description.replace(/\s*\(\d+\/\d+\)\s*$/, '');
}

function kindLabel(e: Expense): string {
  if (e.recurringExpenseId || e.recurring) return 'Fixa';
  if (e.installmentGroupId) return 'Parcela';
  return 'Avulsa';
}

export interface FaturaCsv {
  content: string;
  filename: string;
  rows: number;
  totalCents: number;
}

export function buildFaturaCsv(
  expenses: Expense[],
  accountById: Map<string, Account>,
  categoryById: Map<string, Category>,
  year: number,
  month: number,
): FaturaCsv {
  // Da mais antiga para a mais nova, como a fatura do banco lista.
  const items = expenses
    .filter((e) => isCardExpense(e, accountById))
    .sort((a, b) =>
      a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1,
    );

  let totalCents = 0;
  const lines = [HEADER.map(cell).join(';')];
  for (const e of items) {
    // amount chega em reais; somar em centavos evita 0,1 + 0,2 de ponto flutuante.
    const cents = Math.round(e.amount * 100);
    totalCents += cents;
    const parcela =
      e.installmentNo && e.installmentTotal ? `${e.installmentNo}/${e.installmentTotal}` : '';
    const category = e.categoryId ? categoryById.get(e.categoryId)?.name ?? '' : '';
    lines.push(
      [brDate(e.date), baseDescription(e), parcela, brAmount(cents), category, kindLabel(e), '']
        .map(cell)
        .join(';'),
    );
  }
  lines.push(['', 'Total', '', brAmount(totalCents), '', '', ''].map(cell).join(';'));

  const mm = String(month).padStart(2, '0');
  return {
    content: `﻿${lines.join('\r\n')}\r\n`,
    filename: `fatura-cartao-${year}-${mm}.csv`,
    rows: items.length,
    totalCents,
  };
}

/** Baixa o arquivo pelo navegador (no iPhone abre a tela de compartilhar). */
export function downloadCsv({ content, filename }: FaturaCsv): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
