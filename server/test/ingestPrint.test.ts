import { describe, it, expect, beforeAll, vi } from 'vitest';
import request from 'supertest';

// A leitura do print chama a API da Anthropic; aqui ela é trocada por uma
// resposta fixa, e o teste cobre o resto: lote, confirmação e lançamento.
vi.mock('../src/services/claude', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/claude')>();
  return {
    ...real,
    parseExpensesFromScreenshot: vi.fn(async () => ({
      expenses: [
        { valor: 23.4, descricao: 'Padaria Pão Quente', categoria: 'Alimentação', data: '2026-11-28', aviso: null },
        { valor: 89.9, descricao: 'Amazon', categoria: null, data: '2026-11-29', aviso: null },
        { valor: null, descricao: 'Pagamento recebido', categoria: null, data: '2026-11-30', aviso: null },
      ],
      aviso: null,
    })),
  };
});

import { createApp } from '../src/app';
import { env } from '../src/env';
import { selectedIndexes } from '../src/lib/printBatches';

const app = createApp();
/** O formatador de moeda usa espaço não separável depois do "R$". */
const nbsp = (s: string) => s.replace(/ /g, ' ');
// Um JPEG de mentira: só o começo importa para reconhecer o formato.
const FAKE_JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD' + 'A'.repeat(64);

let sessionToken: string;
let ingestToken: string;

beforeAll(async () => {
  const reg = await request(app)
    .post('/api/auth/register')
    .send({ name: 'Teste Print', email: `print-${Date.now()}@example.com`, password: 'senha-forte-123' });
  sessionToken = reg.body.token;
  await request(app)
    .post('/api/categories')
    .set('Authorization', `Bearer ${sessionToken}`)
    .send({ name: 'Alimentação' });
  const tok = await request(app)
    .post('/api/ingest-tokens')
    .set('Authorization', `Bearer ${sessionToken}`)
    .send({ label: 'iPhone' });
  ingestToken = tok.body.token;
});

function readPrint(body: object) {
  return request(app)
    .post('/api/expenses/ingest/print')
    .set('Authorization', `Bearer ${ingestToken}`)
    .send(body);
}

describe('selectedIndexes', () => {
  it('aceita lista ou linhas juntas, e vale o número do começo', () => {
    expect(selectedIndexes(['2. R$ 89,90 · Amazon', '1. R$ 23,40 · Padaria'], 2)).toEqual([0, 1]);
    expect(selectedIndexes('1. R$ 23,40 · Padaria\n2. R$ 89,90', 2)).toEqual([0, 1]);
    expect(selectedIndexes('7. fora da lista\nsem número', 2)).toEqual([]);
  });
});

describe('POST /api/expenses/ingest/print', () => {
  it('sem a chave da Anthropic, avisa em vez de fingir que leu', async () => {
    const res = await readPrint({ image_base64: FAKE_JPEG });
    expect(res.status).toBe(503);
    expect(res.body.message).toMatch(/desligada/);
  });

  it('exige o token do atalho', async () => {
    const res = await request(app).post('/api/expenses/ingest/print').send({ image_base64: FAKE_JPEG });
    expect(res.status).toBe(401);
  });

  it('lê, você confirma, e só os itens marcados entram no mês', async () => {
    const spy = vi.spyOn(env, 'chatEnabled', 'get').mockReturnValue(true);
    try {
      // Com quebras de linha, como o "Codificar em Base64" do Atalhos manda.
      const lido = await readPrint({ image_base64: FAKE_JPEG.replace(/(.{20})/g, '$1\n') });
      expect(lido.status).toBe(200);
      // O "Pagamento recebido" sem valor fica de fora da lista.
      expect(lido.body.labels.map(nbsp)).toEqual([
        '1. R$ 23,40 · Padaria Pão Quente · 28/11 · Alimentação',
        '2. R$ 89,90 · Amazon · 29/11',
      ]);
      expect(lido.body.message).toMatch(/2 compras encontradas/);

      const nada = await request(app)
        .get('/api/expenses?year=2026&month=11')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(nada.body).toHaveLength(0); // ler não lança nada

      // Você desmarcou a Amazon no iPhone.
      const conf = await request(app)
        .post('/api/expenses/ingest/print/confirm')
        .set('Authorization', `Bearer ${ingestToken}`)
        .send({ batch_id: lido.body.batch_id, selected: lido.body.labels[0] });
      expect(conf.status).toBe(201);
      expect(conf.body.created).toBe(1);
      expect(nbsp(conf.body.message)).toBe('R$ 23,40 · Padaria Pão Quente lançado');

      const mes = await request(app)
        .get('/api/expenses?year=2026&month=11')
        .set('Authorization', `Bearer ${sessionToken}`);
      expect(mes.body).toHaveLength(1);
      expect(mes.body[0]).toMatchObject({ description: 'Padaria Pão Quente', amount: 23.4, date: '2026-11-28' });
      expect(mes.body[0].categoryId).toBeTruthy();
      expect(mes.body[0].accountId).toBeTruthy();

      // Confirmar o mesmo lote de novo não lança em dobro.
      const deNovo = await request(app)
        .post('/api/expenses/ingest/print/confirm')
        .set('Authorization', `Bearer ${ingestToken}`)
        .send({ batch_id: lido.body.batch_id, selected: lido.body.labels });
      expect(deNovo.status).toBe(410);
    } finally {
      spy.mockRestore();
    }
  });

  it('recusa imagem que não é JPEG nem PNG (HEIC, por exemplo)', async () => {
    const spy = vi.spyOn(env, 'chatEnabled', 'get').mockReturnValue(true);
    try {
      const res = await readPrint({ image_base64: 'AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWlj' });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/JPEG/);
    } finally {
      spy.mockRestore();
    }
  });
});
