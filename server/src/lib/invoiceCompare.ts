/**
 * Conferência da fatura: cruza o CSV que o Nubank exporta com os gastos de
 * cartão lançados no app e aponta o que falta, o que sobra e o que diverge.
 *
 * Tudo determinístico (sem IA): valores em centavos têm de bater exatamente,
 * e a data só desempata. Funções PURAS — quem busca no banco é a rota.
 *
 * Por que a data não pode ser exigida igual:
 *   - despesas fixas são lançadas no dia 1 do mês (ver postingDateIso), mas
 *     o banco cobra no dia da assinatura;
 *   - lançamentos vindos de e-mail podem cair um dia depois da compra;
 *   - parcelas no app ficam no mesmo dia da compra, mês a mês.
 */

export interface InvoiceLine {
  date: string; // AAAA-MM-DD
  title: string; // como veio do banco
  cents: number; // positivo = compra; negativo = crédito/estorno/pagamento
  installmentNo: number | null;
  installmentTotal: number | null;
}

export interface AppLine {
  id: string;
  date: string;
  description: string;
  cents: number;
  installmentNo: number | null;
  installmentTotal: number | null;
  fixed: boolean;
}

export class InvoiceCsvError extends Error {}

// ---------------------------------------------------------------------------
// Leitura do CSV
// ---------------------------------------------------------------------------

/** Quebra uma linha de CSV respeitando aspas ("a;b" fica num campo só). */
function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === sep) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

function normalizeHeader(h: string): string {
  return h
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .trim();
}

/** "2026-11-03", "03/11/2026" ou "03/11/26" → "2026-11-03". */
function parseDate(raw: string): string | null {
  const s = raw.trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (m) {
    const year = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${year}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }
  return null;
}

/**
 * "123.45" (Nubank), "-50.00", "1.234,56" ou "R$ 12,30" (re-salvo no Excel)
 * → centavos. Devolve null se não for número.
 */
function parseCents(raw: string): number | null {
  let s = raw.replace(/R\$|\s/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

/** "Loja - Parcela 2/3" → { 2, 3 }. */
function parseInstallment(title: string): { no: number; total: number } | null {
  const m = title.match(/parcela\s*(\d{1,2})\s*\/\s*(\d{1,2})/i) ?? title.match(/\((\d{1,2})\/(\d{1,2})\)\s*$/);
  if (!m) return null;
  const no = Number(m[1]);
  const total = Number(m[2]);
  if (no < 1 || total < 2 || no > total) return null;
  return { no, total };
}

/**
 * Lê o CSV da fatura do Nubank (cabeçalho `date,title,amount`, compras
 * positivas). Aceita também variações com cabeçalho em português, `;` como
 * separador e vírgula decimal — o que sobra depois de abrir e salvar no
 * Excel. O extrato da CONTA (com coluna "Identificador") usa sinal invertido:
 * saída é negativa; aqui ela vira compra positiva.
 */
export function parseInvoiceCsv(text: string): InvoiceLine[] {
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim() !== '');
  if (lines.length < 2) throw new InvoiceCsvError('O CSV está vazio.');

  const headerLine = lines[0];
  const sep = (headerLine.match(/;/g)?.length ?? 0) > (headerLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const header = splitCsvLine(headerLine, sep).map(normalizeHeader);

  const dateIdx = header.findIndex((h) => h === 'date' || h === 'data');
  const titleIdx = header.findIndex((h) =>
    ['title', 'descricao', 'description', 'estabelecimento', 'lancamento', 'historico'].includes(h),
  );
  const amountIdx = header.findIndex((h) => h === 'amount' || h.startsWith('valor'));
  if (dateIdx < 0 || titleIdx < 0 || amountIdx < 0) {
    throw new InvoiceCsvError(
      'Não reconheci as colunas desse CSV. Use o arquivo exportado pelo Nubank (colunas date, title e amount).',
    );
  }
  const accountStatement = header.includes('identificador');

  const out: InvoiceLine[] = [];
  for (const line of lines.slice(1)) {
    const cols = splitCsvLine(line, sep);
    const date = parseDate(cols[dateIdx] ?? '');
    const cents = parseCents(cols[amountIdx] ?? '');
    const title = (cols[titleIdx] ?? '').trim();
    // Linha de total/rodapé ou lixo: pula sem reclamar.
    if (!date || cents === null || cents === 0) continue;
    const inst = parseInstallment(title);
    out.push({
      date,
      title: title || 'Sem descrição',
      cents: accountStatement ? -cents : cents,
      installmentNo: inst?.no ?? null,
      installmentTotal: inst?.total ?? null,
    });
  }
  if (out.length === 0) throw new InvoiceCsvError('Não encontrei lançamentos nesse CSV.');
  return out;
}

// ---------------------------------------------------------------------------
// Comparação
// ---------------------------------------------------------------------------

const STOP = new Set(['parcela', 'pagamento', 'compra', 'com', 'para', 'www', 'com.br', 'ltda']);

function tokens(s: string): Set<string> {
  return new Set(
    s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/\(\d+\/\d+\)|\d+\/\d+/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4 && !STOP.has(t)),
  );
}

/** As descrições falam da mesma loja? Basta uma palavra relevante em comum. */
export function similarDescription(a: string, b: string): boolean {
  const ta = tokens(a);
  const tb = tokens(b);
  for (const t of ta) {
    for (const u of tb) {
      if (t === u || (t.length >= 5 && u.startsWith(t)) || (u.length >= 5 && t.startsWith(u))) {
        return true;
      }
    }
  }
  return false;
}

function dayNumber(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

export function shiftIso(iso: string, days: number): string {
  return new Date((dayNumber(iso) + days) * 86400000).toISOString().slice(0, 10);
}

export interface InvoicePeriod {
  start: string;
  end: string;
}

/**
 * Período que a fatura cobre: da compra mais antiga à mais nova. Parcelas a
 * partir da 2ª ficam de fora, porque o banco pode datá-las na compra
 * original, meses antes do ciclo.
 */
export function invoicePeriod(lines: InvoiceLine[]): InvoicePeriod {
  const purchases = lines.filter((l) => l.cents > 0);
  const base = purchases.filter((l) => !l.installmentNo || l.installmentNo === 1);
  const dates = (base.length > 0 ? base : purchases.length > 0 ? purchases : lines)
    .map((l) => l.date)
    .sort();
  return { start: dates[0], end: dates[dates.length - 1] };
}

export interface Match {
  invoice: InvoiceLine;
  app: AppLine;
}

export interface Comparison {
  period: InvoicePeriod;
  matched: Match[];
  /** Na fatura, mas não no app — candidatos a lançar. */
  missingInApp: InvoiceLine[];
  /** No app (dentro do período), mas não na fatura. */
  onlyInApp: AppLine[];
  /** Mesma compra (loja e data), valores diferentes. */
  amountMismatch: Match[];
  /** Estornos e créditos (valores negativos que não são pagamento). */
  credits: InvoiceLine[];
  /** Pagamentos da fatura, ignorados na conta. */
  payments: InvoiceLine[];
}

const PAYMENT_RE = /pagamento\s+(recebido|da fatura|efetuado)|^pagamento$/i;

/**
 * Pareia linhas da fatura com lançamentos do app em rodadas, da regra mais
 * exigente para a mais frouxa. Em cada rodada todos os pares possíveis são
 * ordenados pela distância de datas e atribuídos gulosamente, então um gasto
 * repetido (dois cafés de R$ 8) casa com o lançamento mais próximo de cada um.
 *
 * `appLines` deve trazer uma folga de dias em volta do período (para casar
 * fixos do dia 1); só as sobras DENTRO do período viram "só no app".
 */
export function compareInvoice(invoiceLines: InvoiceLine[], appLines: AppLine[]): Comparison {
  const period = invoicePeriod(invoiceLines);
  const payments = invoiceLines.filter((l) => l.cents < 0 && PAYMENT_RE.test(l.title));
  const credits = invoiceLines.filter((l) => l.cents < 0 && !PAYMENT_RE.test(l.title));
  const purchases = invoiceLines.filter((l) => l.cents > 0);

  const invUsed = new Set<number>();
  const appUsed = new Set<number>();
  const matched: Match[] = [];
  const amountMismatch: Match[] = [];

  type Rule = (inv: InvoiceLine, app: AppLine, dayDiff: number) => boolean;
  const sameParcel = (inv: InvoiceLine, app: AppLine) =>
    inv.installmentNo !== null &&
    inv.installmentNo === app.installmentNo &&
    inv.installmentTotal === app.installmentTotal;

  function round(rule: Rule, into: Match[]) {
    const pairs: { i: number; j: number; diff: number }[] = [];
    purchases.forEach((inv, i) => {
      if (invUsed.has(i)) return;
      appLines.forEach((app, j) => {
        if (appUsed.has(j)) return;
        const diff = Math.abs(dayNumber(inv.date) - dayNumber(app.date));
        if (rule(inv, app, diff)) pairs.push({ i, j, diff });
      });
    });
    pairs.sort((a, b) => a.diff - b.diff || a.i - b.i || a.j - b.j);
    for (const p of pairs) {
      if (invUsed.has(p.i) || appUsed.has(p.j)) continue;
      invUsed.add(p.i);
      appUsed.add(p.j);
      into.push({ invoice: purchases[p.i], app: appLines[p.j] });
    }
  }

  const same = (inv: InvoiceLine, app: AppLine) => inv.cents === app.cents;
  // 1. Mesma parcela (2/3 com 2/3) e mesmo valor, em qualquer data.
  round((inv, app) => same(inv, app) && sameParcel(inv, app), matched);
  // 2. Mesmo valor, até 3 dias de diferença.
  round((inv, app, d) => same(inv, app) && d <= 3, matched);
  // 3. Mesmo valor e mesma loja, até 45 dias (fixos lançados no dia 1).
  round((inv, app, d) => same(inv, app) && d <= 45 && similarDescription(inv.title, app.description), matched);
  // 4. Mesmo valor, lançamento fixo ou parcelado do app, até 45 dias.
  round((inv, app, d) => same(inv, app) && d <= 45 && (app.fixed || app.installmentNo !== null), matched);
  // 5. Mesmo valor, até 10 dias (nome diferente, ex.: "Pix" × nome da loja).
  round((inv, app, d) => same(inv, app) && d <= 10, matched);
  // 6. Mesma loja, até 3 dias, valor diferente → divergência de valor.
  round((inv, app, d) => d <= 3 && similarDescription(inv.title, app.description), amountMismatch);

  const byDate = <T extends { date: string }>(a: T, b: T) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  const missingInApp = purchases.filter((_, i) => !invUsed.has(i));
  const onlyInApp = appLines
    .filter((app, j) => !appUsed.has(j) && app.date >= period.start && app.date <= period.end)
    .sort(byDate);

  return {
    period,
    // Na ordem da própria fatura.
    matched: matched.sort((a, b) => purchases.indexOf(a.invoice) - purchases.indexOf(b.invoice)),
    missingInApp,
    onlyInApp,
    amountMismatch: amountMismatch.sort(
      (a, b) => purchases.indexOf(a.invoice) - purchases.indexOf(b.invoice),
    ),
    credits,
    payments,
  };
}
