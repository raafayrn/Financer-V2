import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { prisma } from '../prisma';
import { requireIngestToken } from '../auth/ingestToken';
import { asyncHandler, parseBody } from '../lib/http';
import { centsToReais } from '../lib/money';
import { ingestRecord } from '../lib/ingestRecord';
import { formatCurrencyBRL } from '../lib/format';
import { ingestSchema } from '../validation/schemas';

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
