import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { env } from './env';
import { prisma } from './prisma';
import { looksLikeBankTransfer } from './lib/ingestParse';
import { ingestRecord } from './lib/ingestRecord';
import { centsToReais } from './lib/money';
import { formatCurrencyBRL } from './lib/format';

/**
 * Leitor IMAP dos avisos do banco.
 *
 * Por que IMAP e não webhook: o servidor só existe dentro da Tailscale, e um
 * webhook de e-mail exigiria abrir o /ingest para a internet. Aqui é o
 * servidor que vai até a caixa — nada novo fica exposto.
 *
 * A caixa é aberta SÓ PARA LEITURA: nenhum e-mail é marcado como lido,
 * movido ou apagado. A cada volta, relê os avisos do banco desde o último
 * Pix registrado; o Message-ID (ExpenseIngestion.externalId) é o que impede
 * o mesmo e-mail de entrar duas vezes.
 */

let timer: NodeJS.Timeout | null = null;
let running = false;
let startedAt = new Date();
// E-mails do banco que não são transferência (fatura, compra, propaganda).
// Lembrados só em memória para não baixar o corpo de novo a cada volta.
const skipped = new Set<string>();

/** O app tem um dono só: a conta criada no primeiro boot. */
async function resolveUserId(): Promise<string | null> {
  const owner =
    (await prisma.user.findUnique({ where: { email: env.defaultUserEmail }, select: { id: true } })) ??
    (await prisma.user.findFirst({ orderBy: { createdAt: 'asc' }, select: { id: true } }));
  return owner?.id ?? null;
}

/**
 * Daqui para trás nada é lido. Sem nenhum Pix registrado ainda, é a hora em
 * que o leitor ligou — ligar o recurso não importa o histórico da caixa
 * (que você talvez já tenha lançado à mão). Depois, é o último aviso lido,
 * o que recupera o que chegou com o servidor desligado.
 */
async function readCutoff(userId: string): Promise<Date> {
  const last = await prisma.expenseIngestion.findFirst({
    where: { userId, externalId: { not: null } },
    orderBy: { receivedAt: 'desc' },
    select: { receivedAt: true },
  });
  const base = last?.receivedAt ?? startedAt;
  return new Date(base.getTime() - 10 * 60_000);
}

/**
 * Uma volta do leitor. `since` força o ponto de partida — para reprocessar
 * à mão um aviso que ficou para trás (o Message-ID continua impedindo que o
 * que já entrou entre de novo).
 */
export async function pollMailboxOnce(options: { since?: Date } = {}): Promise<void> {
  if (running) return;
  running = true;
  const client = new ImapFlow({
    host: env.imapHost,
    port: env.imapPort,
    secure: true,
    auth: { user: env.imapUser, pass: env.imapPassword },
    logger: false,
  });

  try {
    const userId = await resolveUserId();
    if (!userId) return;
    const cutoff = options.since ?? (await readCutoff(userId));

    await client.connect();
    const lock = await client.getMailboxLock(env.imapMailbox, { readOnly: true });
    try {
      // SINCE do IMAP só olha o DIA, e o imapflow manda esse dia em UTC: a
      // partir das 21h de Brasília já é "amanhã", e a busca voltava vazia.
      // Busca desde a véspera; o corte por hora exata é feito logo abaixo.
      const sinceDay = new Date(cutoff.getTime() - 24 * 3600_000);
      const uids = await client.search({ from: env.imapFrom, since: sinceDay }, { uid: true });
      if (!uids || uids.length === 0) return;

      // 1ª passada, só cabeçalho: descarta o que é velho ou já conhecido sem
      // baixar corpo nenhum.
      const pending: { uid: number; messageId: string; date: Date }[] = [];
      for await (const msg of client.fetch(uids, { uid: true, envelope: true, internalDate: true }, { uid: true })) {
        const date = msg.internalDate ? new Date(msg.internalDate) : new Date();
        const messageId = msg.envelope?.messageId || `uid:${msg.uid}`;
        if (date < cutoff || skipped.has(messageId)) continue;
        pending.push({ uid: msg.uid, messageId, date });
      }
      if (pending.length === 0) return;

      const known = await prisma.expenseIngestion.findMany({
        where: { userId, externalId: { in: pending.map((p) => p.messageId) } },
        select: { externalId: true },
      });
      const knownIds = new Set(known.map((k) => k.externalId));
      const toRead = pending.filter((p) => !knownIds.has(p.messageId));
      if (toRead.length === 0) return;

      // 2ª passada: corpo. Junta tudo antes de gravar — o imapflow não
      // aceita outros comandos no meio de um fetch.
      const bodies = new Map<number, Buffer>();
      for await (const msg of client.fetch(
        toRead.map((p) => p.uid),
        { uid: true, source: true },
        { uid: true },
      )) {
        if (msg.source) bodies.set(msg.uid, msg.source);
      }

      for (const item of toRead) {
        const source = bodies.get(item.uid);
        if (!source) continue;
        const mail = await simpleParser(source);
        const subject = mail.subject ?? '';
        // Sem parte texto, o mailparser gera o texto a partir do HTML.
        const text = (mail.text || '').trim();
        if (!text || !looksLikeBankTransfer(subject, text)) {
          skipped.add(item.messageId);
          continue;
        }

        const result = await ingestRecord(
          prisma,
          userId,
          {
            source: 'email',
            subject: subject.slice(0, 500),
            from: mail.from?.text?.slice(0, 320),
            body_text: text.slice(0, 100_000),
            received_at: item.date.toISOString(),
          },
          { externalId: item.messageId },
        );

        const valor =
          result.ingestion.amount === null ? '?' : formatCurrencyBRL(centsToReais(result.ingestion.amount));
        if (result.outcome === 'income') {
          console.log(`Transferência recebida registrada como receita: ${valor} — ${result.ingestion.merchant}`);
        } else if (result.outcome === 'expense') {
          console.log(`Transferência enviada registrada como despesa: ${valor} — ${result.ingestion.merchant}`);
        } else if (result.outcome !== 'duplicate') {
          console.log(`Transferência foi para Pendentes (${result.outcome}): ${valor} — ${result.ingestion.merchant}`);
        }
      }
    } finally {
      lock.release();
    }
  } catch (err) {
    const e = err as { authenticationFailed?: boolean; message?: string };
    if (e.authenticationFailed) {
      console.error(
        'Leitor de e-mail: login IMAP recusado. Confira IMAP_USER e a senha de app (IMAP_PASSWORD).',
      );
    } else {
      console.error('Leitor de e-mail falhou nesta volta:', e.message ?? err);
    }
  } finally {
    running = false;
    await client.logout().catch(() => client.close());
  }
}

export function startEmailPoller(): void {
  if (timer) return;
  startedAt = new Date();
  console.log(
    `Leitor de e-mail: ${env.imapUser} (${env.imapMailbox}), remetente "${env.imapFrom}", a cada ${env.imapPollSeconds}s`,
  );
  void pollMailboxOnce();
  timer = setInterval(() => void pollMailboxOnce(), env.imapPollSeconds * 1000);
  timer.unref();
}

export function stopEmailPoller(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
