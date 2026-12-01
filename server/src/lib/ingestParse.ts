import { env } from '../env';
import {
  parseIngestedEmail,
  parseIngestedShortcut,
  type ParsedIngestion,
} from '../services/claude';

/**
 * Interpretação do que chega pelos canais automáticos.
 *
 * Regra que atravessa o arquivo inteiro: NADA é descartado por não ter sido
 * entendido. Sem chave da Anthropic, com a API fora do ar ou com uma frase
 * que ninguém decifra, o registro entra assim mesmo — marcado com confiança
 * baixa, para a tela sinalizar. Um gasto que você vê e descarta custa um
 * clique; um gasto que sumiu em silêncio custa a confiança no app inteiro.
 */

/** Extrai o primeiro valor monetário de uma frase ("150 padaria" → 150). */
function extractAmount(text: string): number | null {
  // Aceita "R$ 150,90", "150.90", "150,9" e "150". A vírgula é decimal em
  // pt-BR; o ponto pode ser milhar ("1.500") ou decimal ("150.90"), então
  // desempata pela quantidade de casas depois dele.
  const match = text.match(/(?:r\$\s*)?(\d{1,3}(?:[.\s]\d{3})+|\d+)(?:[,.](\d{1,2}))?/i);
  if (!match) return null;

  const inteiro = match[1].replace(/[.\s]/g, '');
  const centavos = match[2] ?? '0';
  const valor = Number(`${inteiro}.${centavos.padEnd(2, '0')}`);
  return Number.isFinite(valor) && valor > 0 ? valor : null;
}

/** Sobra da frase depois de tirar o valor — vira o nome do estabelecimento. */
function extractMerchant(text: string): string {
  const semValor = text
    .replace(/(?:r\$\s*)?\d{1,3}(?:[.\s]\d{3})+(?:[,.]\d{1,2})?/i, ' ')
    .replace(/(?:r\$\s*)?\d+(?:[,.]\d{1,2})?/i, ' ')
    .replace(/\b(reais?|conto|pila)\b/gi, ' ')
    .replace(/^\s*(no|na|em|de|do|da|pra|para|com)\b/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return semValor;
}

/**
 * Leitura sem IA da frase do atalho. Serve de fallback, mas não só: o formato
 * "<valor> <onde>" cobre a maioria esmagadora dos casos reais e não custa uma
 * chamada paga nem depende da rede na hora do pagamento.
 */
export function parseShortcutLocally(text: string): ParsedIngestion {
  const valor = extractAmount(text);
  const estabelecimento = extractMerchant(text);
  return {
    valor,
    estabelecimento: estabelecimento || text.trim(),
    categoria: null,
    occurredAt: null,
    transactionType: 'credit_purchase',
    // Nunca "high": sem a IA não houve leitura de categoria, e o nome é só o
    // que sobrou da frase. A tela deve pedir uma olhada.
    confianca: valor === null ? 'low' : 'medium',
  };
}

/**
 * Valor do campo `amount` do atalho. A automação da Carteira entrega o valor
 * formatado no idioma do iPhone: "R$ 20,00" em pt-BR, mas "R$20.00" ou
 * "1,234.56" se o aparelho estiver em inglês.
 */
export function parseAmountField(amount: number | string | undefined): number | null {
  if (amount === undefined) return null;
  if (typeof amount === 'number') return Number.isFinite(amount) && amount > 0 ? amount : null;
  let s = amount.replace(/[^\d.,]/g, '');
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma !== -1 && lastDot !== -1) {
    // Os dois separadores: o que vem por último é o decimal.
    s = lastDot > lastComma ? s.replace(/,/g, '') : s.replace(/\./g, '').replace(',', '.');
  } else if (lastComma !== -1) {
    s = /,\d{1,2}$/.test(s) ? s.replace(/,(?=\d{3}(\D|$))/g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastDot !== -1 && !/\.\d{1,2}$/.test(s)) {
    s = s.replace(/\./g, ''); // "1.500" é milhar
  }
  const valor = Math.round(Number(s) * 100) / 100;
  return Number.isFinite(valor) && valor > 0 ? valor : null;
}

export interface ShortcutFields {
  text?: string;
  amount?: number | string;
  merchant?: string;
  description?: string;
  category?: string;
}

/** O atalho mandou os campos separados (automação "Transação"), não uma frase. */
export function hasShortcutFields(fields: ShortcutFields): boolean {
  return fields.amount !== undefined;
}

/**
 * Leitura dos campos separados. Não há o que adivinhar no valor nem no nome —
 * o iPhone e você já disseram. A IA só entra para sugerir a categoria quando
 * você pulou essa pergunta.
 */
export async function parseShortcutFields(
  fields: ShortcutFields,
  categories: string[],
): Promise<ParsedIngestion> {
  const valor = parseAmountField(fields.amount);
  const descricao = fields.description ?? fields.text;
  // "Café · Padaria Pão Quente": o que foi, e onde. Sem a sua resposta,
  // fica o nome que a Carteira deu.
  const estabelecimento =
    descricao && fields.merchant && descricao.toLowerCase() !== fields.merchant.toLowerCase()
      ? `${descricao} · ${fields.merchant}`
      : (descricao ?? fields.merchant ?? 'Compra no cartão');

  let categoria = fields.category ?? null;
  if (!categoria && env.chatEnabled) {
    try {
      categoria = (await parseIngestedShortcut(`${valor ?? ''} ${estabelecimento}`, categories)).categoria;
    } catch (err) {
      console.error('Sugestão de categoria (atalho) falhou:', err);
    }
  }

  return {
    valor,
    estabelecimento,
    categoria,
    occurredAt: null,
    transactionType: 'credit_purchase',
    confianca: valor === null ? 'low' : fields.category ? 'high' : 'medium',
  };
}

/**
 * O e-mail fala de um Pix (ou transferência) que VOCÊ recebeu? O leitor IMAP
 * usa isto para não mandar à fila cada fatura, compra e propaganda do banco.
 */
export function looksLikeIncomingPix(subject: string, body: string): boolean {
  const texto = `${subject}\n${body}`.toLowerCase();
  const recebeu =
    /(voc[eê] recebeu|recebeu um pix|pix recebido|transfer[eê]ncia recebida|recebimento de pix|recebemos sua transfer[eê]ncia)/.test(texto);
  const pix = /(pix|transfer[eê]ncia)/.test(texto);
  return recebeu && pix;
}

/** "FULANO DA SILVA" → "Fulano da Silva". */
function titleCase(nome: string): string {
  return nome
    .toLowerCase()
    .split(/\s+/)
    .map((p, i) =>
      i > 0 && /^(da|de|do|das|dos|e)$/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1),
    )
    .join(' ');
}

// Palavras que são rótulo, não nome ("Origem\nNome\nFULANO" não pode virar
// "Pix de Nome").
const ROTULOS = /^(nome|origem|remetente|destino|valor|data|hor[aá]rio|institui[cç][aã]o|banco|cpf|cnpj|tipo)$/i;

/** Quem mandou o Pix: por rótulo ("Nome: X", "Origem\nX") ou pela frase. */
function extractPixSender(body: string): string | null {
  const rotulado =
    /^[ \t]*(?:nome|origem|remetente|quem (?:te )?(?:enviou|pagou)|enviado por|de)[ \t]*(?::[ \t]*|\n[ \t]*)([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.' -]{1,80}?)[ \t]*$/gim;
  let m: RegExpExecArray | null;
  while ((m = rotulado.exec(body))) {
    const nome = m[1].trim();
    if (!ROTULOS.test(nome)) return nome;
    // O "nome" era outro rótulo ("Origem\nNome\nFULANO"): recomeça dele.
    rotulado.lastIndex = m.index + m[0].length - m[1].length;
  }

  // Nubank: "Você recebeu uma transferência de Fulano de Tal e o valor já tá
  // na sua conta". O texto vem quebrado em ~80 colunas, e o nome pode cair
  // bem na quebra — por isso a busca é sobre o texto com espaços colapsados.
  const corrido = body.replace(/\s+/g, ' ');
  const nubank = corrido.match(
    /recebeu (?:uma transfer[eê]ncia|um pix) de ([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.' -]{1,80}?)(?= e o valor| e já|[,.(]| via\b| no valor\b)/i,
  );
  if (nubank) return nubank[1].trim();

  const frase = body.match(
    /R\$\s*[\d.,]+\s+(?:de|por|enviad[oa] por)\s+([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.' -]{1,80}?)(?=\s*(?:[(,.\n]|$)|\s+(?:em|no dia|hoje|às|as|via|para|na conta|cpf|cnpj)\b)/i,
  );
  return frase ? frase[1].trim() : null;
}

const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

/**
 * "15 NOV às 21:02" (formato do Nubank), "14/11/2026 às 18:32",
 * "14/11 - 18h32" → ISO com -03:00.
 */
function extractPixDate(body: string, now: Date): string | null {
  let d: string, mo: string, y: string | undefined, h: string, mi: string;
  const porExtenso = body.match(
    /\b(\d{1,2})\s+(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)[a-zç]*\.?(?:\s+(?:de\s+)?(\d{4}))?[^\d\n]{0,8}(\d{1,2})[:h](\d{2})/i,
  );
  const numerica = body.match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?[^\d\n]{0,8}(\d{1,2})[:h](\d{2})/i);
  if (porExtenso) {
    [, d, , y, h, mi] = porExtenso;
    mo = String(MESES.indexOf(porExtenso[2].toLowerCase()) + 1);
  } else if (numerica) {
    [, d, mo, y, h, mi] = numerica;
  } else {
    return null;
  }
  const pad = (n: string | number) => String(n).padStart(2, '0');
  const montar = (ano: number) => `${ano}-${pad(mo)}-${pad(d)}T${pad(h)}:${mi}:00-03:00`;
  let iso = montar(y ? Number(y.length === 2 ? `20${y}` : y) : now.getFullYear());
  // Sem ano no corpo: um aviso de 31/12 lido em 01/01 é do ano anterior.
  if (!y && Date.parse(iso) > now.getTime() + 24 * 3600_000) {
    iso = montar(now.getFullYear() - 1);
  }
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/**
 * Leitura sem IA do aviso de Pix recebido. Como no atalho, o caso comum não
 * deveria depender de rede nem de chamada paga. Devolve null quando não acha
 * o valor — aí quem tenta é o Claude.
 */
export function parsePixInEmailLocally(
  subject: string,
  body: string,
  now: Date = new Date(),
): ParsedIngestion | null {
  if (!looksLikeIncomingPix(subject, body)) return null;
  const texto = `${subject}\n${body}`;
  const trecho = texto.slice(Math.max(0, texto.search(/recebe/i)));
  const valorMatch = trecho.match(/R\$\s*\d[\d.\s]*(?:,\d{1,2})?/i);
  const valor = valorMatch ? extractAmount(valorMatch[0]) : null;
  if (valor === null) return null;

  // "Recebemos sua transferência": dinheiro vindo de outra conta sua. Não
  // tem nome no corpo, e nem precisa — quem mandou foi você.
  const deVoceMesmo = /recebemos sua transfer[eê]ncia/i.test(texto);
  const remetente = deVoceMesmo ? null : extractPixSender(body);
  const tipo = /\bpix\b/i.test(semLinks(texto)) ? 'Pix' : 'Transferência';
  return {
    valor,
    estabelecimento: deVoceMesmo
      ? `${tipo} de outra conta sua`
      : remetente
        ? `${tipo} de ${titleCase(remetente)}`
        : `${tipo} recebido`,
    categoria: null,
    occurredAt: extractPixDate(body, now),
    transactionType: 'pix_in',
    confianca: deVoceMesmo || remetente ? 'high' : 'medium',
  };
}

/**
 * O texto que o mailparser tira do HTML traz as URLs das imagens entre
 * colchetes ("icone-pix-roxo.png"); sem isto, "pix" casaria com o nome do
 * ícone e não com o que o e-mail diz.
 */
function semLinks(texto: string): string {
  return texto.replace(/\[?https?:\/\/\S+\]?/g, ' ');
}

// Nubank, os três jeitos de dizer que o dinheiro saiu:
//   "Sua transferência para FULANO foi concluída com sucesso."
//   "A transferência para Fulano, também cliente do Nubank, foi realizada…"
//   "A transferência para sua conta no CAIXA ECONOMICA FEDERAL foi realizada…"
// O nome pode terminar em ponto ("LTDA."), então o corte é no "foi".
const ENVIO =
  /transfer[eê]ncia para (.+?)(?:, também cliente do Nubank)?,? foi (?:realizada|conclu[ií]da) com sucesso/i;

/**
 * O e-mail fala de uma transferência que VOCÊ fez? Pagamento de fatura fica
 * de fora de propósito: as compras do cartão já são despesas, e descontar o
 * pagamento da fatura contaria tudo duas vezes.
 */
export function looksLikeOutgoingTransfer(subject: string, body: string): boolean {
  if (/fatura/i.test(subject)) return false;
  return ENVIO.test(semLinks(body).replace(/\s+/g, ' '));
}

/** Aviso que o leitor IMAP deve processar: dinheiro que entrou ou saiu. */
export function looksLikeBankTransfer(subject: string, body: string): boolean {
  return looksLikeIncomingPix(subject, body) || looksLikeOutgoingTransfer(subject, body);
}

/** Leitura sem IA do aviso de transferência enviada (vira despesa na Carteira). */
export function parsePixOutEmailLocally(
  subject: string,
  body: string,
  now: Date = new Date(),
): ParsedIngestion | null {
  if (looksLikeIncomingPix(subject, body) || !looksLikeOutgoingTransfer(subject, body)) return null;
  const corrido = semLinks(body).replace(/\s+/g, ' ');

  const trecho = corrido.slice(Math.max(0, corrido.search(/valor enviado/i)));
  const valorMatch = trecho.match(/R\$\s*\d[\d.\s]*(?:,\d{1,2})?/i);
  const valor = valorMatch ? extractAmount(valorMatch[0]) : null;
  if (valor === null) return null;

  const destino = corrido.match(ENVIO)?.[1].trim() ?? '';
  const contaSua = destino.match(/^sua conta (?:no|na|em) (.+)$/i);
  const estabelecimento = contaSua
    ? `Transferência para sua conta no ${titleCase(contaSua[1])}`
    : destino
      ? `Pix para ${titleCase(destino)}`
      : 'Transferência enviada';

  return {
    valor,
    estabelecimento,
    categoria: null,
    occurredAt: extractPixDate(body, now),
    transactionType: 'pix_out',
    confianca: destino ? 'high' : 'medium',
  };
}

export interface IngestParseInput {
  source: 'wallet_shortcut' | 'email';
  text?: string;
  subject?: string;
  bodyText?: string;
  categories: string[];
}

export async function parseIngestion(input: IngestParseInput): Promise<ParsedIngestion> {
  if (input.source === 'wallet_shortcut') {
    const texto = input.text ?? '';
    if (!env.chatEnabled) return parseShortcutLocally(texto);
    try {
      const parsed = await parseIngestedShortcut(texto, input.categories);
      // A IA pode voltar sem valor mesmo com um número na frase; a leitura
      // local então assume, em vez de deixar o registro sem valor nenhum.
      if (parsed.valor === null) {
        const local = parseShortcutLocally(texto);
        if (local.valor !== null) return { ...parsed, ...local, categoria: parsed.categoria };
      }
      return parsed;
    } catch (err) {
      console.error('Parser de ingestão (atalho) falhou, usando leitura local:', err);
      return parseShortcutLocally(texto);
    }
  }

  // Canal e-mail: sem IA não há leitura possível (o corpo é HTML/texto longo
  // e variável). O registro entra cru, sinalizado, e você resolve na tela.
  const corpo = input.bodyText ?? '';
  const assunto = input.subject ?? '';

  // Pix recebido ou enviado: a leitura local resolve sozinha quando acha
  // valor e nome. Faltando o nome, o Claude tenta melhor; se ele não
  // estiver disponível, fica a leitura local mesmo.
  const pixLocal = parsePixInEmailLocally(assunto, corpo) ?? parsePixOutEmailLocally(assunto, corpo);
  if (pixLocal && (pixLocal.confianca === 'high' || !env.chatEnabled)) return pixLocal;

  if (!env.chatEnabled) {
    return {
      valor: null,
      estabelecimento: assunto || 'E-mail sem leitura automática',
      categoria: null,
      occurredAt: null,
      transactionType: 'unknown',
      confianca: 'low',
    };
  }
  try {
    return await parseIngestedEmail(corpo, assunto, input.categories);
  } catch (err) {
    console.error('Parser de ingestão (e-mail) falhou:', err);
    if (pixLocal) return pixLocal;
    return {
      valor: null,
      estabelecimento: assunto || 'E-mail não interpretado',
      categoria: null,
      occurredAt: null,
      transactionType: 'unknown',
      confianca: 'low',
    };
  }
}
