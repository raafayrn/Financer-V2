import { useOutletContext } from 'react-router-dom';
import type { Account, Category, Expense, Income, Summary } from '../../api/types';

export interface TrendPoint {
  year: number;
  month: number;
  spent: number;
}

/** O que as abas de Finanças podem abrir. O container é quem renderiza. */
export type ModalState =
  | { kind: 'closed' }
  | { kind: 'create' }
  | { kind: 'edit'; expense: Expense }
  | { kind: 'income'; defaultAccountId?: string }
  | { kind: 'edit-income'; income: Income }
  | { kind: 'income-sources' }
  | { kind: 'manage' }
  | { kind: 'clear-month' };

/**
 * Estado compartilhado pelas abas (Resumo / Lançamentos / Categorias). Fica no
 * container para que trocar de aba não refaça as requisições nem perca modal.
 */
export interface FinancasCtx {
  summary: Summary;
  expenses: Expense[];
  incomes: Income[];
  categories: Category[];
  accounts: Account[];
  trend: TrendPoint[];
  year: number;
  month: number;
  categoryById: Map<string, Category>;
  accountById: Map<string, Account>;
  walletAccountId?: string;
  openModal: (modal: ModalState) => void;
  reload: () => void;
  /** true se apagou; false se você cancelou na confirmação. */
  deleteExpense: (id: string) => Promise<boolean>;
  deleteIncome: (id: string) => Promise<boolean>;
}

export function useFinancas(): FinancasCtx {
  return useOutletContext<FinancasCtx>();
}
