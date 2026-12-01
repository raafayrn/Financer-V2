import type { ExpenseIngestion, PrismaClient } from '@prisma/client';
import type { z } from 'zod';
import { env } from '../env';
import { HttpError } from './http';
import { reaisToCents } from './money';
import { parseApiDate, todayIso } from './dates';
import { matchCategoryByName } from './categoryMatch';
import { hasShortcutFields, parseIngestion, parseShortcutFields } from './ingestParse';
import { findDuplicate, mergeIntoExisting } from './ingestDedupe';
import type { ParsedIngestion } from '../services/claude';
import type { ingestSchema, ingestionConfirmSchema } from '../validation/schemas';

/**
 * Núcleo da ingestão automática, compartilhado pela rota /ingest (atalho e
 * webhook) e pelo leitor IMAP. Ficava dentro da rota; saiu daqui quando o
 * leitor de e-mail passou a precisar do mesmo caminho sem passar por HTTP.
 */

export type IngestPayload = z.infer<typeof ingestSchema>;
export type ConfirmOverrides = z.infer<typeof ingestionConfirmSchema>;

/** Em que conta o lançamento cai, pelo tipo que o parser identificou. */
export function accountKindForType(
  transactionType: string,
): 'CREDIT_CARD' | 'WALLET' | null {
  switch (transactionType) {
    case 'credit_purchase':
      return 'CREDIT_CARD';
    case 'pix_out':
    case 'pix_in':
      return 'WALLET';
    // transfer/payment/unknown não têm conta óbvia: a tela pergunta.
    default:
      return null;
  }
}

/**
 * Transforma um pendente em lançamento de verdade (Expense, ou Income se for
 * Pix recebido). Usado pelo botão "confirmar" da fila e pela confirmação
 * automática do Pix recebido.
 */
export async function confirmIngestion(
  db: PrismaClient,
  userId: string,
  row: ExpenseIngestion,
  overrides: ConfirmOverrides = {},
) {
  const amountCents =
    overrides.amount !== undefined ? reaisToCents(overrides.amount) : row.amount;
  if (amountCents === null) {
    throw new HttpError(400, 'Informe o valor antes de confirmar.');
  }

  const description = overrides.description?.trim() || row.merchant;
  if (!description) throw new HttpError(400, 'Informe a descrição antes de confirmar.');

  const categoryId =
    overrides.categoryId !== undefined ? overrides.categoryId : row.categoryId;
  if (categoryId) {
    const category = await db.category.findFirst({ where: { id: categoryId, userId } });
    if (!category) throw new HttpError(400, 'Categoria inválida.');
  }

  // A data do lançamento sai da hora da COMPRA, não da hora em que o aviso
  // chegou, e é tirada no fuso do app: em UTC, um Pix recebido às 22h de
  // Brasília virava o dia seguinte (e, no fim do mês, o mês seguinte).
  const date = overrides.date
    ? parseApiDate(overrides.date)
    : parseApiDate(todayIso(row.occurredAt ?? row.receivedAt));

  let accountId = overrides.accountId ?? null;
  if (accountId) {
    const account = await db.account.findFirst({ where: { id: accountId, userId } });
    if (!account) throw new HttpError(400, 'Conta inválida.');
  } else {
    const kind = accountKindForType(row.transactionType);
    if (kind) {
      const account = await db.account.findFirst({ where: { userId, kind } });
      accountId = account?.id ?? null;
    }
  }

  // Pix recebido é entrada, não despesa — vira Income.
  const isIncome = row.transactionType === 'pix_in';

  return db.$transaction(async (tx) => {
    if (isIncome) {
      const income = await tx.income.create({
        data: { userId, description, amount: amountCents, date, accountId },
      });
      const ingestion = await tx.expenseIngestion.update({
        where: { id: row.id },
        data: { status: 'confirmed', incomeId: income.id },
      });
      return { ingestion, expenseId: null as string | null, incomeId: income.id as string | null };
    }

    const expense = await tx.expense.create({
      data: { userId, description, amount: amountCents, date, categoryId, accountId },
    });
    const ingestion = await tx.expenseIngestion.update({
      where: { id: row.id },
      data: { status: 'confirmed', expenseId: expense.id },
    });
    return { ingestion, expenseId: expense.id as string | null, incomeId: null as string | null };
  });
}

/** Sem acento e em minúsculas, para comparar nomes vindos de e-mail. */
function normalizeName(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/**
 * O que entra e sai da conta por transferência é lançado sozinho:
 *  - Pix recebido vira receita na Carteira — exceto de quem está em
 *    PIX_IN_HOLD_SENDERS (transferência entre contas suas, ou o salário já
 *    lançado como salário fixo do mês), que espera na fila de Pendentes.
 *  - Transferência enviada vira despesa na Carteira, e o saldo dela desce.
 * Compra no cartão continua passando pela fila, como sempre.
 */
export function shouldAutoConfirm(parsed: ParsedIngestion, merchant: string): boolean {
  if (parsed.valor === null) return false;
  if (parsed.transactionType === 'pix_out') return true;
  if (parsed.transactionType !== 'pix_in') return false;
  const nome = normalizeName(merchant);
  return !env.pixInHoldSenders.some((s) => s && nome.includes(normalizeName(s)));
}

export type IngestOutcome = 'created' | 'merged' | 'ignored' | 'income' | 'expense' | 'duplicate';

export interface IngestResult {
  outcome: IngestOutcome;
  ingestion: ExpenseIngestion;
  parsed: ParsedIngestion;
  incomeId: string | null;
}

export interface IngestOptions {
  /** Message-ID do e-mail; o mesmo id nunca entra duas vezes. */
  externalId?: string;
}

export async function ingestRecord(
  db: PrismaClient,
  userId: string,
  payload: IngestPayload,
  options: IngestOptions = {},
): Promise<IngestResult> {
  if (options.externalId) {
    const existing = await db.expenseIngestion.findUnique({
      where: { userId_externalId: { userId, externalId: options.externalId } },
    });
    if (existing) {
      return {
        outcome: 'duplicate',
        ingestion: existing,
        parsed: {
          valor: null,
          estabelecimento: existing.merchant,
          categoria: existing.suggestedCategory,
          occurredAt: existing.occurredAt?.toISOString() ?? null,
          transactionType: existing.transactionType as ParsedIngestion['transactionType'],
          confianca: existing.parseConfidence as ParsedIngestion['confianca'],
        },
        incomeId: existing.incomeId,
      };
    }
  }

  const receivedAt =
    payload.source === 'email' && payload.received_at
      ? new Date(payload.received_at)
      : new Date();
  const categories = await db.category.findMany({
    where: { userId },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  });

  const categoryNames = categories.map((c) => c.name);
  const parsed =
    payload.source === 'wallet_shortcut' && hasShortcutFields(payload)
      ? await parseShortcutFields(payload, categoryNames)
      : await parseIngestion({
          source: payload.source,
          text: payload.source === 'wallet_shortcut' ? payload.text : undefined,
          subject: payload.source === 'email' ? payload.subject : undefined,
          bodyText: payload.source === 'email' ? payload.body_text : undefined,
          categories: categoryNames,
        });

  // A hora da compra: no atalho vem do payload do iPhone; no e-mail sai do
  // corpo lido pelo parser. É sobre ela que a deduplicação vai medir os 15
  // minutos, então uma hora errada aqui vira lançamento em dobro depois.
  const occurredAt =
    payload.source === 'wallet_shortcut'
      ? new Date(payload.occurred_at)
      : parsed.occurredAt
        ? new Date(parsed.occurredAt)
        : null;

  const merchant =
    parsed.estabelecimento ||
    (payload.source === 'wallet_shortcut' ? (payload.text ?? '') : (payload.subject ?? ''));

  // O payload original é guardado íntegro: se o parser errar, é daqui que
  // dá para reprocessar sem perda.
  const ingestion = await db.expenseIngestion.create({
    data: {
      userId,
      source: payload.source,
      status: 'pending',
      amount: parsed.valor === null ? null : reaisToCents(parsed.valor),
      merchant,
      categoryId: matchCategoryByName(parsed.categoria, categories),
      suggestedCategory: parsed.categoria,
      transactionType: parsed.transactionType,
      parseConfidence: parsed.confianca,
      occurredAt,
      receivedAt,
      rawPayload: JSON.stringify(payload),
      externalId: options.externalId ?? null,
    },
  });

  if (shouldAutoConfirm(parsed, merchant)) {
    const confirmed = await confirmIngestion(db, userId, ingestion);
    return {
      outcome: parsed.transactionType === 'pix_in' ? 'income' : 'expense',
      ingestion: confirmed.ingestion,
      parsed,
      incomeId: confirmed.incomeId,
    };
  }

  // Só depois de gravar procuramos a duplicata: o registro precisa existir
  // no banco para poder ser referenciado por `mergedFrom` — sem isso,
  // "desfazer fusão" não teria a que voltar.
  const duplicate = await findDuplicate(db, {
    userId,
    amount: ingestion.amount,
    occurredAt: ingestion.occurredAt,
    transactionType: ingestion.transactionType,
    source: ingestion.source,
    excludeId: ingestion.id,
  });

  // Você respondeu o atalho na hora da compra: isso já é a confirmação, e o
  // gasto entra no mês. Só não entra se a mesma compra já está na fila —
  // aí funde, como sempre, e você resolve lá (melhor que contar em dobro).
  const userConfirmed =
    payload.source === 'wallet_shortcut' && payload.confirm === true && ingestion.amount !== null;
  if (!duplicate && userConfirmed) {
    const confirmed = await confirmIngestion(db, userId, ingestion);
    return { outcome: 'expense', ingestion: confirmed.ingestion, parsed, incomeId: null };
  }

  if (!duplicate) return { outcome: 'created', ingestion, parsed, incomeId: null };

  const saved = await mergeIntoExisting(db, duplicate, ingestion);
  // "merged" quando o novo trouxe dados melhores (e-mail sobre atalho);
  // "ignored" quando era só a mesma coisa de novo.
  return {
    outcome: saved.source === 'email+shortcut' ? 'merged' : 'ignored',
    ingestion: saved,
    parsed,
    incomeId: null,
  };
}
