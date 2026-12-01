import { randomUUID } from 'node:crypto';
import { formatCurrencyBRL } from './format';

/**
 * O que o atalho "Lançar print" leu, guardado entre as duas chamadas: a que
 * lê o print e mostra a lista no iPhone, e a que confirma os itens marcados.
 *
 * Fica em memória de propósito. É um intervalo de segundos com você olhando
 * para a tela; se o servidor reiniciar no meio, basta compartilhar o print de
 * novo. Persistir isso no banco criaria uma segunda fila de pendentes — que é
 * justamente o que este fluxo não quer.
 */

export interface PrintItem {
  amount: number; // reais
  description: string;
  date: string; // AAAA-MM-DD
  categoryId: string | null;
  categoryName: string | null;
  /** Linha mostrada no "Escolher da Lista" do iPhone. Começa com "N." */
  label: string;
}

interface Batch {
  userId: string;
  items: PrintItem[];
  expiresAt: number;
}

export const PRINT_BATCH_TTL_MS = 30 * 60 * 1000;
const batches = new Map<string, Batch>();

function sweep(now: number) {
  for (const [id, b] of batches) if (b.expiresAt <= now) batches.delete(id);
}

/** "1. R$ 23,40 · Padaria X · 01/12 · Alimentação" */
export function printItemLabel(
  index: number,
  item: Omit<PrintItem, 'label'>,
): string {
  const [, mes, dia] = item.date.split('-');
  const partes = [
    formatCurrencyBRL(item.amount),
    item.description,
    `${dia}/${mes}`,
    ...(item.categoryName ? [item.categoryName] : []),
  ];
  return `${index + 1}. ${partes.join(' · ')}`;
}

export function savePrintBatch(userId: string, items: PrintItem[], now = Date.now()): string {
  sweep(now);
  const id = randomUUID();
  batches.set(id, { userId, items, expiresAt: now + PRINT_BATCH_TTL_MS });
  return id;
}

/**
 * Devolve o lote (e o apaga): confirmar duas vezes o mesmo print não pode
 * lançar tudo em dobro. De outro usuário ou vencido, é como se não existisse.
 */
export function takePrintBatch(userId: string, id: string, now = Date.now()): PrintItem[] | null {
  sweep(now);
  const batch = batches.get(id);
  if (!batch || batch.userId !== userId) return null;
  batches.delete(id);
  return batch.items;
}

/**
 * Quais itens você deixou marcados. O Atalhos manda o "Itens Escolhidos" como
 * lista ou, se o campo do JSON for de texto, como as linhas juntas por quebra
 * de linha — os dois funcionam. Vale o número do começo de cada linha.
 */
export function selectedIndexes(selected: string | string[], total: number): number[] {
  const linhas = (Array.isArray(selected) ? selected : selected.split(/\r?\n/))
    .map((s) => s.trim())
    .filter(Boolean);
  const indices = new Set<number>();
  for (const linha of linhas) {
    const m = linha.match(/^(\d+)\./);
    if (!m) continue;
    const i = Number(m[1]) - 1;
    if (i >= 0 && i < total) indices.add(i);
  }
  return [...indices].sort((a, b) => a - b);
}
