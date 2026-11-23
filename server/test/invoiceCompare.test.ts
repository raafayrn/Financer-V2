import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import {
  compareInvoice,
  InvoiceCsvError,
  parseInvoiceCsv,
  similarDescription,
  type AppLine,
} from '../src/lib/invoiceCompare';

const NUBANK_CSV = [
  'date,title,amount',
  '2026-10-05,Netflix.Com,55.90',
  '2026-10-07,Ifood *Restaurante,42.30',
  '2026-10-07,Padaria Pao Quente,8.00',
  '2026-10-09,Padaria Pao Quente,8.00',
  '2026-10-12,Mercado Livre - Parcela 2/3,204.50',
  '2026-10-15,Uber *Trip,23.45',
  '2026-10-20,Pagamento recebido,-1500.00',
  '2026-10-21,Estorno Uber,-23.45',
  '2026-10-28,Posto Shell,150.00',
].join('\n');

function app(partial: Partial<AppLine> & Pick<AppLine, 'date' | 'description' | 'cents'>): AppLine {
  return { id: partial.description, installmentNo: null, installmentTotal: null, fixed: false, ...partial };
}

describe('parseInvoiceCsv', () => {
  it('lê o formato do Nubank (date,title,amount)', () => {
    const lines = parseInvoiceCsv(NUBANK_CSV);
    expect(lines).toHaveLength(9);
    expect(lines[0]).toEqual({
      date: '2026-10-05',
      title: 'Netflix.Com',
      cents: 5590,
      installmentNo: null,
      installmentTotal: null,
    });
    expect(lines[4].installmentNo).toBe(2);
    expect(lines[4].installmentTotal).toBe(3);
    expect(lines[6].cents).toBe(-150000);
  });

  it('aceita o CSV re-salvo no Excel (; e vírgula decimal, datas BR, BOM)', () => {
    const lines = parseInvoiceCsv('﻿Data;Descrição;Valor\r\n03/11/2026;"Loja; Centro";1.234,56\r\n');
    expect(lines).toEqual([
      { date: '2026-11-03', title: 'Loja; Centro', cents: 123456, installmentNo: null, installmentTotal: null },
    ]);
  });

  it('extrato da conta: saída negativa vira compra positiva', () => {
    const lines = parseInvoiceCsv('Data,Valor,Identificador,Descrição\n03/11/2026,-25.00,abc,Compra no débito');
    expect(lines[0].cents).toBe(2500);
  });

  it('recusa um CSV sem as colunas esperadas', () => {
    expect(() => parseInvoiceCsv('foo,bar\n1,2')).toThrow(InvoiceCsvError);
  });
});

describe('similarDescription', () => {
  it('reconhece a mesma loja escrita de jeitos diferentes', () => {
    expect(similarDescription('Netflix.Com', 'Netflix')).toBe(true);
    expect(similarDescription('Mercado Livre - Parcela 2/3', 'Mercado Livre (2/3)')).toBe(true);
    expect(similarDescription('Uber *Trip', 'Posto Shell')).toBe(false);
  });
});

describe('compareInvoice', () => {
  const invoice = parseInvoiceCsv(NUBANK_CSV);
  const appLines: AppLine[] = [
    // Fixo lançado no dia 1, cobrado dia 5.
    app({ date: '2026-10-01', description: 'Netflix', cents: 5590, fixed: true }),
    // Lançado por e-mail um dia depois.
    app({ date: '2026-10-08', description: 'iFood', cents: 4230 }),
    // Dois cafés iguais: cada um casa com o mais próximo.
    app({ id: 'cafe1', date: '2026-10-07', description: 'Padaria', cents: 800 }),
    app({ id: 'cafe2', date: '2026-10-09', description: 'Padaria', cents: 800 }),
    // Parcela datada no dia da compra original.
    app({ date: '2026-09-02', description: 'Mercado Livre (2/3)', cents: 20450, installmentNo: 2, installmentTotal: 3 }),
    // Valor digitado errado.
    app({ date: '2026-10-28', description: 'Shell', cents: 15500 }),
    // Só no app, dentro do período.
    app({ date: '2026-10-18', description: 'Farmácia', cents: 3200 }),
    // Fora do período e sem par: não aparece como "só no app".
    app({ date: '2026-11-15', description: 'Cinema', cents: 6000 }),
  ];

  const result = compareInvoice(invoice, appLines);

  it('usa o período das compras (sem parcelas antigas)', () => {
    expect(result.period).toEqual({ start: '2026-10-05', end: '2026-10-28' });
  });

  it('casa fixos, atrasos de e-mail, repetidos e parcelas', () => {
    const pairs = result.matched.map((m) => [m.invoice.title, m.invoice.date, m.app.id]);
    expect(pairs).toEqual([
      ['Netflix.Com', '2026-10-05', 'Netflix'],
      ['Ifood *Restaurante', '2026-10-07', 'iFood'],
      ['Padaria Pao Quente', '2026-10-07', 'cafe1'],
      ['Padaria Pao Quente', '2026-10-09', 'cafe2'],
      ['Mercado Livre - Parcela 2/3', '2026-10-12', 'Mercado Livre (2/3)'],
    ]);
  });

  it('aponta o que falta, o que sobra e o valor diferente', () => {
    expect(result.missingInApp.map((l) => l.title)).toEqual(['Uber *Trip']);
    expect(result.onlyInApp.map((l) => l.description)).toEqual(['Farmácia']);
    expect(result.amountMismatch).toHaveLength(1);
    expect(result.amountMismatch[0].invoice.cents).toBe(15000);
    expect(result.amountMismatch[0].app.cents).toBe(15500);
  });

  it('separa pagamento da fatura de estorno', () => {
    expect(result.payments.map((l) => l.title)).toEqual(['Pagamento recebido']);
    expect(result.credits.map((l) => l.title)).toEqual(['Estorno Uber']);
  });
});

describe('POST /api/chat/compare-invoice', () => {
  const server = createApp();
  let auth: { Authorization: string };

  beforeAll(async () => {
    const res = await request(server).post('/api/auth/register').send({
      name: 'Teste Fatura',
      email: `fatura-${Date.now()}@example.com`,
      password: 'senha-forte-123',
    });
    auth = { Authorization: `Bearer ${res.body.token}` };
    const accounts = await request(server).get('/api/accounts').set(auth);
    const wallet = accounts.body.find((a: { kind: string }) => a.kind === 'WALLET');
    await request(server)
      .post('/api/expenses')
      .set(auth)
      .send({ description: 'Posto Shell', amount: 150, date: '2026-10-28' });
    // Pix não é cartão: não pode casar nem aparecer.
    await request(server)
      .post('/api/expenses')
      .set(auth)
      .send({ description: 'Uber', amount: 23.45, date: '2026-10-15', accountId: wallet.id });
  });

  it('funciona sem a chave da Anthropic e só olha o cartão', async () => {
    const res = await request(server)
      .post('/api/chat/compare-invoice')
      .set(auth)
      .send({ fileBase64: Buffer.from(NUBANK_CSV).toString('base64') });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.invoice).toEqual({ count: 7, total: 492.15 });
    expect(res.body.matchedCount).toBe(1);
    expect(res.body.missingInApp.map((l: { description: string }) => l.description)).toContain('Uber *Trip');
    expect(res.body.missingInApp).toHaveLength(6);
    expect(res.body.onlyInApp).toEqual([]);
    expect(res.body.creditsTotal).toBe(-23.45);
    expect(res.body.paymentsCount).toBe(1);
  });

  it('avisa quando o CSV não é reconhecido', async () => {
    const res = await request(server)
      .post('/api/chat/compare-invoice')
      .set(auth)
      .send({ fileBase64: Buffer.from('foo,bar\n1,2').toString('base64') });
    expect(res.body.ok).toBe(false);
    expect(res.body.message).toMatch(/colunas/);
  });
});
