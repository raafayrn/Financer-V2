import { describe, it, expect } from 'vitest';
import {
  parseShortcutLocally,
  parsePixInEmailLocally,
  parsePixOutEmailLocally,
  looksLikeBankTransfer,
  parseAmountField,
} from '../src/lib/ingestParse';

describe('parseAmountField — valor que a Carteira entrega', () => {
  it.each([
    ['R$ 20,00', 20],
    ['R$ 1.234,56', 1234.56],
    ['R$20.00', 20],
    ['$1,234.56', 1234.56],
    ['1.500', 1500],
    ['7,5', 7.5],
    [42.9, 42.9],
  ])('%s → %s', (entrada, esperado) => {
    expect(parseAmountField(entrada)).toBe(esperado);
  });

  it('sem número não inventa valor', () => {
    expect(parseAmountField('R$')).toBeNull();
    expect(parseAmountField(undefined)).toBeNull();
    expect(parseAmountField(0)).toBeNull();
  });
});

/**
 * A leitura local é o que segura o canal do atalho quando não há chave da
 * Anthropic ou a API está fora — e é o caminho testável sem rede.
 */
describe('parseShortcutLocally', () => {
  it('separa valor e estabelecimento no formato mais comum', () => {
    const r = parseShortcutLocally('150 material de construção');
    expect(r.valor).toBe(150);
    expect(r.estabelecimento).toBe('material de construção');
    expect(r.transactionType).toBe('credit_purchase');
  });

  it('entende R$ e centavos com vírgula', () => {
    expect(parseShortcutLocally('R$ 32,90 farmácia').valor).toBe(32.9);
  });

  it('trata ponto como decimal quando há 2 casas', () => {
    expect(parseShortcutLocally('12.50 café').valor).toBe(12.5);
  });

  it('trata ponto como milhar quando há 3 casas', () => {
    expect(parseShortcutLocally('1.500 notebook').valor).toBe(1500);
  });

  it('remove a preposição que sobra na frente do estabelecimento', () => {
    expect(parseShortcutLocally('50 no mercado').estabelecimento).toBe('mercado');
    expect(parseShortcutLocally('20 reais na padaria').estabelecimento).toBe('padaria');
  });

  it('sem número, marca confiança baixa e não descarta o texto', () => {
    const r = parseShortcutLocally('almoço com o pessoal');
    expect(r.valor).toBeNull();
    expect(r.confianca).toBe('low');
    // O que o usuário digitou continua ali para ele resolver na tela.
    expect(r.estabelecimento).toBe('almoço com o pessoal');
  });

  it('nunca devolve confiança alta — sem IA não houve leitura de categoria', () => {
    expect(parseShortcutLocally('150 padaria').confianca).toBe('medium');
  });
});

/**
 * Aviso de Pix recebido. O formato exato do e-mail do banco muda sem aviso,
 * então os casos cobrem as variações plausíveis — frase corrida e blocos
 * rotulados — e o que NÃO pode virar receita (Pix enviado, fatura).
 */
describe('parsePixInEmailLocally', () => {
  const now = new Date('2026-11-15T12:00:00-03:00');

  it('lê valor, remetente e hora da frase corrida', () => {
    const r = parsePixInEmailLocally(
      'Você recebeu uma transferência pelo Pix',
      'Olá, Rafael.\nVocê recebeu uma transferência pelo Pix de R$ 1.250,50 de MARIA DA SILVA em 14/11 às 22:15.',
      now,
    );
    expect(r).not.toBeNull();
    expect(r!.valor).toBe(1250.5);
    expect(r!.estabelecimento).toBe('Pix de Maria da Silva');
    expect(r!.transactionType).toBe('pix_in');
    expect(r!.confianca).toBe('high');
    expect(r!.occurredAt).toBe('2026-11-14T22:15:00-03:00');
  });

  it('lê o remetente de bloco rotulado, pulando o rótulo vazio', () => {
    const r = parsePixInEmailLocally(
      'Pix recebido',
      'Você recebeu um Pix\nValor\nR$ 80,00\nOrigem\nNome\nJOAO PEREIRA\nCPF\n***.123.456-**\nData\n14/11/2026 - 09h05',
      now,
    );
    expect(r!.valor).toBe(80);
    expect(r!.estabelecimento).toBe('Pix de Joao Pereira');
    expect(r!.occurredAt).toBe('2026-11-14T09:05:00-03:00');
  });

  it('sem remetente identificável ainda registra, com confiança média', () => {
    const r = parsePixInEmailLocally('Pix recebido', 'Você recebeu R$ 35,00 via Pix.', now);
    expect(r!.valor).toBe(35);
    expect(r!.estabelecimento).toBe('Pix recebido');
    expect(r!.confianca).toBe('medium');
  });

  it('aviso de 31/12 lido em janeiro fica no ano anterior', () => {
    const r = parsePixInEmailLocally(
      'Pix recebido',
      'Você recebeu um Pix de R$ 10,00 de ANA em 31/12 às 23:50.',
      new Date('2027-01-01T08:00:00-03:00'),
    );
    expect(r!.occurredAt).toBe('2026-12-31T23:50:00-03:00');
  });

  it('não confunde Pix enviado, compra ou fatura com receita', () => {
    expect(parsePixInEmailLocally('Pix enviado', 'Você enviou um Pix de R$ 50,00 para ANA.', now)).toBeNull();
    expect(parsePixInEmailLocally('Compra aprovada', 'Compra de R$ 150,00 aprovada em PADARIA', now)).toBeNull();
    expect(parsePixInEmailLocally('Sua fatura fechou', 'Fatura de R$ 900,00 vence em 20/11', now)).toBeNull();
  });
});

/** Textos reais do Nubank (nov/2026), com os nomes trocados. */
describe('parsePixInEmailLocally — formato real do Nubank', () => {
  const now = new Date('2026-11-15T23:00:00-03:00');

  it('"Você recebeu uma transferência de X e o valor já tá…", com quebra de linha no meio', () => {
    const body = [
      'O valor recebido já está disponível na sua conta.',
      '',
      'Olá, Rafael.',
      '',
      'Você recebeu uma transferência de Fulano Beltrano do Canto e o valor já tá na',
      'sua conta do Nubank.',
      '',
      'Valor recebido:',
      'R$ 11,00',
      '15 NOV às 21:02',
    ].join('\n');
    const r = parsePixInEmailLocally('Você recebeu uma transferência', body, now);
    expect(r!.valor).toBe(11);
    expect(r!.estabelecimento).toBe('Transferência de Fulano Beltrano do Canto');
    expect(r!.occurredAt).toBe('2026-11-15T21:02:00-03:00');
    expect(r!.confianca).toBe('high');
  });

  it('nome que cai na quebra de linha', () => {
    const r = parsePixInEmailLocally(
      'Você recebeu uma transferência',
      'Você recebeu uma transferência de Maria Aparecida dos\nSantos e o valor já tá na sua conta.\nValor recebido:\nR$ 1.200,00\n3 NOV às 08:15',
      now,
    );
    expect(r!.estabelecimento).toBe('Transferência de Maria Aparecida dos Santos');
    expect(r!.valor).toBe(1200);
  });

  it('"Recebemos sua transferência via Pix" — de outra conta sua', () => {
    const body = [
      'Sua transferência via Pix já chegou.',
      '',
      'Olá, Rafael.',
      '',
      'Recebemos sua transferência via Pix e o valor já está disponível na sua conta do',
      'Nubank.',
      '',
      'Valor recebido:',
      'R$ 11,00',
      '15 NOV às 22:09',
    ].join('\n');
    const r = parsePixInEmailLocally('Recebemos sua transferência via Pix', body, now);
    expect(r!.valor).toBe(11);
    expect(r!.estabelecimento).toBe('Pix de outra conta sua');
    expect(r!.occurredAt).toBe('2026-11-15T22:09:00-03:00');
    expect(r!.transactionType).toBe('pix_in');
  });

  it('"Transferência realizada com sucesso" (você enviou) não é receita', () => {
    expect(
      parsePixInEmailLocally(
        'Transferência realizada com sucesso',
        'Você fez uma transferência de R$ 11,00 para Fulano.\n15 NOV às 22:08',
        now,
      ),
    ).toBeNull();
  });
});

/** Transferência enviada — textos reais do Nubank (nov/2026), nomes trocados. */
describe('parsePixOutEmailLocally — formato real do Nubank', () => {
  const now = new Date('2026-11-15T23:00:00-03:00');
  const aviso = (frase: string, valor = 'R$ 125,00', icone = 'icone-pix-roxo.png') =>
    [
      'Olá, Rafael.',
      '',
      frase,
      '',
      `[https://cdn.nubank.com.br/core-marketing/icones-masterbrand/${icone}]`,
      '',
      'Valor Enviado:',
      valor,
      '14 NOV às 19:40',
      '',
      'Costuma fazer sempre essa transferência?',
    ].join('\n');

  it('Pix comum: "Sua transferência para FULANO foi concluída"', () => {
    const r = parsePixOutEmailLocally(
      'Transferência realizada com sucesso',
      aviso('Sua transferência para CARLOS EDUARDO DO NASCIMENTO foi concluída com sucesso.'),
      now,
    );
    expect(r!.valor).toBe(125);
    expect(r!.estabelecimento).toBe('Pix para Carlos Eduardo do Nascimento');
    expect(r!.transactionType).toBe('pix_out');
    expect(r!.occurredAt).toBe('2026-11-14T19:40:00-03:00');
    expect(r!.confianca).toBe('high');
  });

  it('nome de empresa terminando em ponto ("LTDA.") e quebrado em duas linhas', () => {
    const r = parsePixOutEmailLocally(
      'Transferência realizada com sucesso',
      aviso('Sua transferência para AIBR INSTITUICAO DE\nPAGAMENTO LTDA. foi concluída com sucesso.', 'R$ 2.034,84'),
      now,
    );
    expect(r!.valor).toBe(2034.84);
    expect(r!.estabelecimento).toBe('Pix para Aibr Instituicao de Pagamento Ltda.');
  });

  it('"também cliente do Nubank" não entra no nome', () => {
    const r = parsePixOutEmailLocally(
      'Transferência realizada com sucesso',
      aviso('A transferência para Maria Clara dos Santos, também cliente do Nubank, foi realizada com sucesso.', 'R$ 14,25', 'money.png'),
      now,
    );
    expect(r!.estabelecimento).toBe('Pix para Maria Clara dos Santos');
    expect(r!.valor).toBe(14.25);
  });

  it('para outra conta sua', () => {
    const r = parsePixOutEmailLocally(
      'Transferência realizada com sucesso',
      aviso('A transferência para sua conta no CAIXA ECONOMICA FEDERAL foi realizada com\nsucesso.', 'R$ 11,00', 'money.png'),
      now,
    );
    expect(r!.estabelecimento).toBe('Transferência para sua conta no Caixa Economica Federal');
    expect(r!.valor).toBe(11);
  });

  it('pagamento de fatura NÃO vira despesa (as compras do cartão já contam)', () => {
    const body = 'Olá, Rafael.\n\nO pagamento de R$ 2.861,58 da sua fatura foi realizado com sucesso e o limite já\nestá disponível.';
    expect(looksLikeBankTransfer('Pagamento de fatura realizado com sucesso', body)).toBe(false);
    expect(parsePixOutEmailLocally('Pagamento de fatura realizado com sucesso', body, now)).toBeNull();
  });

  it('aviso de recebimento não é lido como envio', () => {
    const body = 'Você recebeu um Pix de HENRI MARK e o valor já está disponível na sua conta do Nubank.\nValor Recebido:\nR$ 21,90\n14 NOV às 10:00';
    expect(parsePixOutEmailLocally('Você recebeu uma transferência via Pix', body, now)).toBeNull();
    const r = parsePixInEmailLocally('Você recebeu uma transferência via Pix', body, now);
    expect(r!.estabelecimento).toBe('Pix de Henri Mark');
    expect(r!.valor).toBe(21.9);
  });
});
