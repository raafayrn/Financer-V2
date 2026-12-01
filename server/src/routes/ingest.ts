import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../prisma';
import { requireIngestToken } from '../auth/ingestToken';
import { asyncHandler, HttpError, parseBody } from '../lib/http';
import { centsToReais, reaisToCents } from '../lib/money';
import { ingestRecord } from '../lib/ingestRecord';
import { formatCurrencyBRL } from '../lib/format';
import { parseApiDate, todayIso } from '../lib/dates';
import { matchCategoryByName } from '../lib/categoryMatch';
import {
  printItemLabel,
  savePrintBatch,
  selectedIndexes,
  takePrintBatch,
  type PrintItem,
} from '../lib/printBatches';
import { env } from '../env';
import { parseExpensesFromScreenshot } from '../services/claude';
import { ingestSchema, printConfirmSchema, printIngestSchema } from '../validation/schemas';

export const ingestRouter = Router();

/**
 * Ingestão automática de lançamentos (POST /api/expenses/ingest).
 *
 * Os canais externos caem aqui. Gasto nunca vira Expense direto: entra como
 * pendente e espera confirmação na tela — é o que impede um aviso do banco
 * de mexer sozinho no "ainda posso gastar". A exceção são as transferências
 * (Pix recebido vira Income, enviado vira Expense na Carteira) — ver
 * lib/ingestRecord.ts § shouldAutoConfirm.
 *
 * A autenticação é por token de ingestão, não pelo JWT da sessão — ver
 * auth/ingestToken.ts.
 */

// Um humano paga com o cartão algumas vezes por hora, não centenas. O limite
// existe menos pela carga e mais para que um token vazado não vire uma
// enxurrada de pendentes (e de chamadas pagas ao parser).
const ingestLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas ingestões seguidas. Tente de novo em um minuto.' },
});

/**
 * Nomes das categorias, para o "Escolher da Lista" do Atalho. Vai como lista
 * JSON pura porque é o que o Atalhos transforma em lista sem passo extra.
 */
ingestRouter.get(
  '/ingest/categories',
  ingestLimiter,
  requireIngestToken,
  asyncHandler(async (req, res) => {
    const categories = await prisma.category.findMany({
      where: { userId: req.userId as string },
      select: { name: true },
      orderBy: { name: 'asc' },
    });
    res.json(categories.map((c) => c.name));
  }),
);

/** O Atalhos quebra o base64 em linhas; e às vezes vem como data URL. */
function cleanBase64(raw: string): string {
  return raw.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
}

/** O tipo de verdade, pelos primeiros bytes — o atalho não diz qual mandou. */
function imageMimeType(base64: string): 'image/jpeg' | 'image/png' | null {
  if (base64.startsWith('/9j/')) return 'image/jpeg';
  if (base64.startsWith('iVBORw0KGgo')) return 'image/png';
  return null;
}

/**
 * Atalho "Lançar print", passo 1: lê o print (notificação de compra ou tela
 * da fatura) e devolve a lista do que achou, para você conferir no iPhone.
 * Nada é gravado ainda — ver lib/printBatches.ts.
 */
ingestRouter.post(
  '/ingest/print',
  ingestLimiter,
  requireIngestToken,
  asyncHandler(async (req, res) => {
    const { image_base64 } = parseBody(printIngestSchema, req.body);
    const userId = req.userId as string;

    if (!env.chatEnabled) {
      res.status(503).json({
        error: 'A leitura de prints precisa da chave da Anthropic no servidor.',
        message: 'A leitura de prints está desligada no servidor.',
      });
      return;
    }

    const base64 = cleanBase64(image_base64);
    const mimeType = imageMimeType(base64);
    if (!mimeType) {
      throw new HttpError(
        400,
        'Formato de imagem não suportado. No atalho, converta o print para JPEG antes de enviar.',
      );
    }

    const categories = await prisma.category.findMany({
      where: { userId },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });

    let result: Awaited<ReturnType<typeof parseExpensesFromScreenshot>>;
    try {
      result = await parseExpensesFromScreenshot(
        base64,
        mimeType,
        categories.map((c) => c.name),
        todayIso(),
      );
    } catch (err) {
      console.error('Falha ao ler o print do atalho:', err);
      throw new HttpError(502, 'Não deu para ler o print agora. Tente de novo em instantes.');
    }

    const found = result.expenses.filter((e) => e.valor !== null && e.valor > 0);
    if (found.length === 0) {
      const motivo = result.aviso ?? 'Não encontrei nenhuma compra nesse print.';
      res.status(422).json({ error: motivo, message: motivo });
      return;
    }

    const items: PrintItem[] = found.map((e, i) => {
      const categoryId = matchCategoryByName(e.categoria, categories);
      const base = {
        amount: e.valor as number,
        description: e.descricao.trim() || 'Compra',
        date: e.data,
        categoryId,
        categoryName: categories.find((c) => c.id === categoryId)?.name ?? null,
      };
      return { ...base, label: printItemLabel(i, base) };
    });

    const total = items.reduce((s, it) => s + it.amount, 0);
    res.status(200).json({
      batch_id: savePrintBatch(userId, items),
      labels: items.map((it) => it.label),
      message:
        items.length === 1
          ? `1 compra encontrada: ${formatCurrencyBRL(total)}`
          : `${items.length} compras encontradas, ${formatCurrencyBRL(total)} no total`,
    });
  }),
);

/**
 * Passo 2: você confirmou no iPhone. Os itens marcados viram despesas no
 * cartão, direto no mês — sem passar por Pendentes, porque a conferência
 * acabou de acontecer na tela do celular.
 */
ingestRouter.post(
  '/ingest/print/confirm',
  ingestLimiter,
  requireIngestToken,
  asyncHandler(async (req, res) => {
    const { batch_id, selected } = parseBody(printConfirmSchema, req.body);
    const userId = req.userId as string;

    const items = takePrintBatch(userId, batch_id);
    if (!items) {
      throw new HttpError(
        410,
        'Essa leitura expirou ou já foi confirmada. Compartilhe o print de novo.',
      );
    }

    const chosen = selectedIndexes(selected, items.length).map((i) => items[i]);
    if (chosen.length === 0) {
      res.json({ created: 0, message: 'Nada lançado — nenhum item marcado.' });
      return;
    }

    const card = await prisma.account.findFirst({ where: { userId, kind: 'CREDIT_CARD' } });
    await prisma.$transaction(
      chosen.map((it) =>
        prisma.expense.create({
          data: {
            userId,
            description: it.description,
            amount: reaisToCents(it.amount),
            date: parseApiDate(it.date),
            categoryId: it.categoryId,
            accountId: card?.id ?? null,
          },
        }),
      ),
    );

    const total = chosen.reduce((s, it) => s + it.amount, 0);
    res.status(201).json({
      created: chosen.length,
      message:
        chosen.length === 1
          ? `${formatCurrencyBRL(total)} · ${chosen[0].description} lançado`
          : `${chosen.length} gastos lançados · ${formatCurrencyBRL(total)}`,
    });
  }),
);

ingestRouter.post(
  '/ingest',
  ingestLimiter,
  requireIngestToken,
  asyncHandler(async (req, res) => {
    const payload = parseBody(ingestSchema, req.body);
    const userId = req.userId as string;

    const { outcome, ingestion: saved, parsed } = await ingestRecord(prisma, userId, payload);
    const amountReais = saved.amount === null ? null : centsToReais(saved.amount);

    res.status(201).json({
      status: outcome,
      expense: {
        id: saved.id,
        amount: amountReais,
        merchant: saved.merchant,
        category: parsed.categoria,
        status: saved.status,
      },
      // O Atalho do iPhone mostra este texto numa notificação — é a única
      // confirmação visual que o usuário recebe depois de pagar.
      message:
        amountReais === null
          ? 'Registrado como pendente. Confirme no app.'
          : outcome === 'income'
            ? `${formatCurrencyBRL(amountReais)} registrado como receita`
            : outcome === 'expense'
              ? `${formatCurrencyBRL(amountReais)} registrado como despesa`
            : outcome === 'created'
              ? `${formatCurrencyBRL(amountReais)} registrado como pendente`
              : `${formatCurrencyBRL(amountReais)} já registrado — nada foi duplicado`,
    });
  }),
);
