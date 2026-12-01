import Anthropic from '@anthropic-ai/sdk';
import { env } from '../env';

export interface ParsedExpense {
  valor: number | null;
  descricao: string;
  categoria: string | null;
  data: string;
  aviso: string | null;
}

export type AgendaCategoria = 'CONSULTA' | 'EVENTO' | 'COMPROMISSO' | 'LEMBRETE' | 'OUTRO';

/** Evento de agenda lido de uma mensagem ou de um print. `data` null = sem data clara. */
export interface ParsedEvent {
  titulo: string;
  data: string | null;
  hora: string | null;
  categoria: AgendaCategoria;
  notas: string | null;
  /** Prova/avaliação: vai para Estudos em vez da agenda. */
  prova: boolean;
  /** Matéria cadastrada que a IA associou à prova (nome exato) ou null. */
  materia: string | null;
}

export interface ClassifiedMessage {
  intent: 'despesa' | 'receita' | 'evento' | 'pergunta' | 'desconhecido';
  valor: number | null;
  descricao: string;
  categoria: string | null;
  data: string;
  aviso: string | null;
  /** Só vem preenchido quando intent = 'evento'. */
  evento: ParsedEvent | null;
}

let client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!client) {
    client = new Anthropic({ apiKey: env.anthropicApiKey });
  }
  return client;
}

function categoryContext(categories: string[]): string {
  return categories.length > 0
    ? categories.map((c) => `- ${c}`).join('\n')
    : '(o usuário ainda não cadastrou categorias)';
}

async function ask(system: string, userPrompt: string): Promise<string> {
  const msg = await getClient().messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 1024,
    system,
    messages: [{ role: 'user', content: userPrompt }],
  });
  const block = msg.content[0];
  if (block.type !== 'text') throw new Error('Claude não retornou texto.');
  return block.text;
}

function parseJson(text: string): unknown {
  const clean = text.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/i, '').trim();
  try {
    return JSON.parse(clean);
  } catch (err) {
    // Às vezes o modelo escreve uma explicação antes ou depois do JSON:
    // pega só o primeiro objeto completo.
    const obj = firstJsonObject(clean);
    if (obj === null) throw err;
    return JSON.parse(obj);
  }
}

/** Primeiro `{...}` balanceado do texto, respeitando chaves dentro de strings. */
function firstJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

function toParsedExpense(raw: unknown, today: string): ParsedExpense {
  const p = (raw ?? {}) as Record<string, unknown>;
  return {
    valor: typeof p.valor === 'number' ? p.valor : null,
    descricao: typeof p.descricao === 'string' ? p.descricao : '',
    categoria: typeof p.categoria === 'string' ? p.categoria : null,
    data: typeof p.data === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.data) ? p.data : today,
    aviso: typeof p.aviso === 'string' ? p.aviso : null,
  };
}

const AGENDA_CATEGORIAS: AgendaCategoria[] = ['CONSULTA', 'EVENTO', 'COMPROMISSO', 'LEMBRETE', 'OUTRO'];
const WEEKDAYS_PT = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado'];

/** "2026-11-23" -> "2026-11-23 (segunda-feira)": o dia da semana ajuda a resolver "sexta que vem". */
function todayWithWeekday(today: string): string {
  const weekday = WEEKDAYS_PT[new Date(`${today}T12:00:00Z`).getUTCDay()];
  return `${today} (${weekday})`;
}

/**
 * Os próximos 14 dias com o dia da semana. Sem a tabela o modelo erra conta
 * de calendário ("sexta que vem" virava sábado).
 */
function upcomingDays(today: string, count = 14): string {
  const base = new Date(`${today}T12:00:00Z`);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(base.getTime() + i * 86_400_000);
    return `${d.toISOString().slice(0, 10)} ${WEEKDAYS_PT[d.getUTCDay()]}`;
  }).join('; ');
}

/** Regras de data e categoria comuns ao texto e à imagem. */
function eventRules(today: string, subjects: string[]): string[] {
  const subjectList = subjects.length > 0 ? subjects.map((s) => `"${s}"`).join(', ') : '(nenhuma cadastrada)';
  return [
    'prova: true quando for prova, avaliação, teste, simulado, P1/P2/AV1, exame final de uma disciplina; senão false. Prova usa categoria COMPROMISSO.',
    `materia: só quando prova = true. Escolha APENAS entre as matérias do usuário: ${subjectList}. Use o nome exatamente como listado, só se o texto citar a MESMA disciplina, pelo nome ou abreviação (ex.: "cálculo" ou "cálculo 2" -> "Cálculo Diferencial e Integral II"; "estática" -> "Estática em Engenharia"). Área genérica NÃO casa com disciplina específica: "matemática" não é "Cálculo", "física" não é "Estática". Na dúvida, null.`,
    `A data de hoje é ${todayWithWeekday(today)}.`,
    `Calendário dos próximos dias (use para dias da semana): ${upcomingDays(today)}.`,
    '"Sexta", "sexta que vem" ou "na sexta" = a próxima sexta-feira depois de hoje; "semana que vem na terça" = a terça da semana seguinte.',
    'Datas sem ano ("30 de novembro", "25/11") são a PRÓXIMA ocorrência a partir de hoje (hoje conta). "Dia 30" sem mês: este mês se ainda não passou, senão o próximo.',
    'Resolva também "amanhã", "depois de amanhã", "daqui a 10 dias".',
    'hora no formato HH:MM 24h ("14 horas", "2 da tarde", "14h" = "14:00"); null se não houver hora.',
    'categoria: CONSULTA (médico, dentista, exame, terapia), COMPROMISSO (reunião, entrevista, prova, aula extra, entrega de trabalho), EVENTO (festa, show, aniversário, viagem), LEMBRETE (pagar, renovar, ligar, vencimento), OUTRO.',
    'titulo: curto e útil na agenda, ex.: "Consulta com Dr. Fulano", "Prova de matemática". Não inclua data nem hora no título.',
    'notas: detalhes que ajudam no dia (local, endereço, o que levar, conteúdo da prova); null se não houver. Não repita data, hora nem o nome da pessoa a quem a mensagem é dirigida.',
  ];
}

function toParsedEvent(raw: unknown, subjects: string[]): ParsedEvent {
  const p = (raw ?? {}) as Record<string, unknown>;
  const hora = typeof p.hora === 'string' ? p.hora.trim() : '';
  const horaMatch = /^(\d{1,2}):(\d{2})$/.exec(hora);
  const validHora =
    horaMatch && Number(horaMatch[1]) < 24 && Number(horaMatch[2]) < 60
      ? `${horaMatch[1].padStart(2, '0')}:${horaMatch[2]}`
      : null;
  const data =
    typeof p.data === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.data) && !Number.isNaN(Date.parse(p.data))
      ? p.data
      : null;
  const notas = typeof p.notas === 'string' && p.notas.trim() ? p.notas.trim().slice(0, 500) : null;
  return {
    titulo: typeof p.titulo === 'string' ? p.titulo.trim().slice(0, 160) : '',
    data,
    hora: validHora,
    categoria: AGENDA_CATEGORIAS.includes(p.categoria as AgendaCategoria)
      ? (p.categoria as AgendaCategoria)
      : 'OUTRO',
    notas,
    prova: p.prova === true,
    // Só aceita nome que existe de fato; o modelo às vezes inventa ("Matemática").
    materia:
      p.prova === true && typeof p.materia === 'string' && subjects.includes(p.materia)
        ? p.materia
        : null,
  };
}

/**
 * Lê uma imagem anexada no chat. Pode ser um comprovante (vira despesas) ou
 * um print com data marcada — mensagem de consultório, cronograma de provas,
 * convite — que vira eventos de agenda. O modelo decide qual dos dois é.
 */
export async function parseImageForAssistant(
  imageBase64: string,
  mimeType: string,
  categories: string[],
  today: string,
  subjects: string[] = [],
): Promise<
  | { tipo: 'despesas'; expenses: ParsedExpense[]; aviso: string | null }
  | { tipo: 'eventos'; events: ParsedEvent[]; aviso: string | null }
> {
  const system = [
    'Você recebe uma imagem enviada ao assistente de um app pessoal de finanças e agenda, e decide o que ela é:',
    '- "despesas": nota fiscal, cupom, comprovante de pagamento/Pix, fatura — algo que registra dinheiro gasto.',
    '- "eventos": print de conversa, e-mail, cartaz, cronograma ou calendário que informa algo marcado para uma data (consulta, prova, reunião, festa, vencimento).',
    'Se for comprovante de pagamento de algo que tem data (ex.: ingresso pago), é "despesas".',
    '',
    'Para "despesas":',
    `- A data de hoje é ${today}. Se a imagem não tiver data legível, use hoje.`,
    '- Se houver várias compras distintas, retorne um lançamento para cada uma.',
    '- Escolha a categoria APENAS entre as listadas abaixo. Se nenhuma se encaixar, use null.',
    'Categorias:', categoryContext(categories),
    '',
    'Para "eventos":',
    '- Retorne um evento para cada compromisso distinto (um cronograma com 3 provas = 3 eventos).',
    ...eventRules(today, subjects).map((r) => `- ${r}`),
    '- data null se a imagem não deixar a data clara.',
    '',
    'Responda SOMENTE com JSON, num destes formatos:',
    '{"tipo": "despesas", "lancamentos": [{"valor": number, "descricao": string, "categoria": string|null, "data": "AAAA-MM-DD"}], "aviso": string|null}',
    '{"tipo": "eventos", "eventos": [{"titulo": string, "data": "AAAA-MM-DD"|null, "hora": "HH:MM"|null, "categoria": "CONSULTA"|"EVENTO"|"COMPROMISSO"|"LEMBRETE"|"OUTRO", "notas": string|null, "prova": boolean, "materia": string|null}], "aviso": string|null}',
    'Se não reconhecer nada útil, use "despesas" com lancamentos vazio e explique em aviso.',
  ].join('\n');

  const msg = await getClient().messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 2048,
    system,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mimeType as 'image/jpeg', data: imageBase64 } },
        { type: 'text', text: 'O que há nesta imagem para lançar no app?' },
      ],
    }],
  });

  const block = msg.content[0];
  if (block.type !== 'text') throw new Error('Claude não retornou texto.');
  const parsed = parseJson(block.text) as {
    tipo?: unknown;
    lancamentos?: unknown[];
    eventos?: unknown[];
    aviso?: unknown;
  };
  const aviso = typeof parsed.aviso === 'string' ? parsed.aviso : null;

  if (parsed.tipo === 'eventos') {
    return {
      tipo: 'eventos',
      events: Array.isArray(parsed.eventos) ? parsed.eventos.map((e) => toParsedEvent(e, subjects)) : [],
      aviso,
    };
  }
  return {
    tipo: 'despesas',
    expenses: Array.isArray(parsed.lancamentos)
      ? parsed.lancamentos.map((item) => toParsedExpense(item, today))
      : [],
    aviso,
  };
}

export async function parseExpenseFromText(
  text: string,
  categories: string[],
  today: string,
): Promise<ParsedExpense> {
  const system = [
    'Você extrai lançamentos de despesas a partir de frases em português brasileiro.',
    `A data de hoje é ${today}. Resolva termos relativos como "hoje", "ontem", "anteontem".`,
    'Interprete valores em reais: "150", "150 reais", "R$ 150,00", "cento e cinquenta" = 150.0.',
    'Escolha a categoria APENAS entre as listadas abaixo. Se nenhuma se encaixar, use null.',
    'Categorias:', categoryContext(categories),
    'Responda SOMENTE com JSON: {"valor": number|null, "descricao": string, "categoria": string|null, "data": "AAAA-MM-DD", "aviso": string|null}',
    'Se não houver valor claro, defina valor como null e preencha aviso.',
  ].join('\n');

  const raw = await ask(system, text);
  return toParsedExpense(parseJson(raw), today);
}

export async function parseExpensesFromImage(
  imageBase64: string,
  mimeType: string,
  categories: string[],
  today: string,
): Promise<{ expenses: ParsedExpense[]; aviso: string | null }> {
  const system = [
    'Você extrai lançamentos de despesas a partir de uma foto de nota fiscal ou comprovante.',
    `A data de hoje é ${today}. Se a imagem não tiver data legível, use hoje.`,
    'Se houver várias compras distintas, retorne um lançamento para cada uma.',
    'Escolha a categoria APENAS entre as listadas abaixo. Se nenhuma se encaixar, use null.',
    'Categorias:', categoryContext(categories),
    'Responda SOMENTE com JSON: {"lancamentos": [{"valor": number, "descricao": string, "categoria": string|null, "data": "AAAA-MM-DD"}], "aviso": string|null}',
  ].join('\n');

  const msg = await getClient().messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 2048,
    system,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mimeType as 'image/jpeg', data: imageBase64 } },
        { type: 'text', text: 'Extraia os lançamentos desta imagem.' },
      ],
    }],
  });

  const block = msg.content[0];
  if (block.type !== 'text') throw new Error('Claude não retornou texto.');
  const parsed = parseJson(block.text) as { lancamentos?: unknown[]; aviso?: unknown };

  return {
    expenses: Array.isArray(parsed.lancamentos)
      ? parsed.lancamentos.map((item) => toParsedExpense(item, today))
      : [],
    aviso: typeof parsed.aviso === 'string' ? parsed.aviso : null,
  };
}

/**
 * Print do celular mandado pelo atalho "Lançar print": a notificação de
 * compra do banco ou a tela da fatura com uma ou várias compras. Diferente
 * da foto de nota fiscal, aqui a tela mistura compras com coisas que NÃO são
 * gasto (pagamento da fatura, estorno, saldo, limite, total) — o prompt
 * existe para separar uma coisa da outra.
 */
export async function parseExpensesFromScreenshot(
  imageBase64: string,
  mimeType: 'image/jpeg' | 'image/png',
  categories: string[],
  today: string,
): Promise<{ expenses: ParsedExpense[]; aviso: string | null }> {
  const system = [
    'Você lê um print de tela de celular e extrai as COMPRAS que aparecem nele, para lançar como despesas.',
    'O print costuma ser: (a) uma notificação de compra do banco, ex.: "Compra aprovada no crédito: R$ 23,40 em PADARIA X";',
    '(b) a tela da fatura ou do extrato do cartão, com uma ou várias compras listadas; ou (c) a confirmação de um pedido online.',
    '',
    'Regras:',
    '- Um lançamento por compra visível. Não invente compras que estão cortadas ou ilegíveis.',
    '- IGNORE o que não é compra: pagamento de fatura, pagamento recebido, estorno, crédito, ajuste, saldo, limite disponível, total da fatura, juros e IOF listados à parte.',
    '- Valor: o valor cobrado da compra, em reais, como número (23.4). Em compra parcelada ("2/10", "Parcela 2 de 10"), use o valor DA PARCELA mostrado e acrescente "(2/10)" à descrição.',
    '- Descrição: o nome do estabelecimento legível, sem códigos de terminal nem "*" (ex.: "IFD*RESTAURANTE BOM" → "iFood - Restaurante Bom", "PAG*PADARIAX" → "Padaria X"). Use maiúsculas só no início das palavras.',
    `- Data: a data da compra no print. Hoje é ${today}. Se só houver dia e mês, use o ano mais recente que não seja futuro. Se não houver data (notificação recente), use hoje.`,
    '- Categoria: escolha APENAS entre as listadas abaixo; se nenhuma se encaixar, use null.',
    'Categorias:', categoryContext(categories),
    '',
    'Responda SOMENTE com JSON: {"lancamentos": [{"valor": number, "descricao": string, "categoria": string|null, "data": "AAAA-MM-DD"}], "aviso": string|null}',
    'Se não houver nenhuma compra no print, devolva "lancamentos": [] e explique em "aviso".',
  ].join('\n');

  const msg = await getClient().messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 4096,
    system,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: mimeType, data: imageBase64 } },
        { type: 'text', text: 'Extraia as compras deste print.' },
      ],
    }],
  });

  const block = msg.content[0];
  if (block.type !== 'text') throw new Error('Claude não retornou texto.');
  const parsed = parseJson(block.text) as { lancamentos?: unknown[]; aviso?: unknown };
  return {
    expenses: Array.isArray(parsed.lancamentos)
      ? parsed.lancamentos.map((item) => toParsedExpense(item, today))
      : [],
    aviso: typeof parsed.aviso === 'string' ? parsed.aviso : null,
  };
}

/**
 * Extrai lançamentos de despesa a partir do TEXTO de uma fatura de cartão em
 * PDF (já extraído pelo backend com pdf-parse). Cobre tanto compras quanto
 * financiamentos/parcelamentos que aparecem na fatura, e ignora pagamentos
 * recebidos (que reduzem o saldo devedor, não são despesas).
 */
export async function parseExpensesFromInvoiceText(
  invoiceText: string,
  categories: string[],
  today: string,
): Promise<{ expenses: ParsedExpense[]; aviso: string | null }> {
  const system = [
    'Você extrai lançamentos de despesa a partir do texto de uma fatura de cartão de crédito brasileira (ex.: Nubank, Itaú, etc.).',
    `A data de hoje é ${today}, usada apenas como fallback se não houver nenhuma data no texto.`,
    'As linhas de transação geralmente mostram só dia e mês abreviado (ex.: "03 ABR"), sem ano — procure o ano correto em outras partes do texto da fatura (ex.: "FATURA 08 MAI 2026", "Período vigente: 01 ABR a 01 MAI") e use-o para montar a data completa AAAA-MM-DD de cada transação.',
    'Inclua tanto as compras normais quanto lançamentos de parcelamento/financiamento/empréstimo (ex.: seções "Pagamentos e Financiamentos", "Pix parcelado") que representam dinheiro que SAIU — use o valor total cobrado nesta fatura para cada um (o valor ao lado do nome/data, não o "valor da transação" isolado do parênteses).',
    'NÃO inclua: pagamentos recebidos (valores negativos, ex.: "Pagamento em ... −R$ ..."), "saldo restante da fatura anterior" quando for R$ 0,00, nem totais/resumos gerais da fatura.',
    'Escolha a categoria APENAS entre as listadas abaixo, pelo nome do estabelecimento. Se nenhuma se encaixar, use null.',
    'Categorias:', categoryContext(categories),
    'Responda SOMENTE com JSON: {"lancamentos": [{"valor": number, "descricao": string, "categoria": string|null, "data": "AAAA-MM-DD"}], "aviso": string|null}',
    'Se o texto não tiver nenhuma transação reconhecível, retorne lancamentos como lista vazia e preencha aviso.',
  ].join('\n');

  const msg = await getClient().messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 8192,
    system,
    messages: [{ role: 'user', content: `Texto da fatura:\n\n${invoiceText}` }],
  });

  const block = msg.content[0];
  if (block.type !== 'text') throw new Error('Claude não retornou texto.');
  const parsed = parseJson(block.text) as { lancamentos?: unknown[]; aviso?: unknown };

  return {
    expenses: Array.isArray(parsed.lancamentos)
      ? parsed.lancamentos.map((item) => toParsedExpense(item, today))
      : [],
    aviso: typeof parsed.aviso === 'string' ? parsed.aviso : null,
  };
}

/**
 * Extrai lançamentos de despesa a partir do TEXTO de um extrato/fatura em
 * CSV exportado pelo banco. O formato de colunas varia muito entre bancos,
 * então deixamos o Claude detectar as colunas em vez de um parser rígido.
 */
export async function parseExpensesFromCsvText(
  csvText: string,
  categories: string[],
  today: string,
): Promise<{ expenses: ParsedExpense[]; aviso: string | null }> {
  const system = [
    'Você extrai lançamentos de despesa a partir de um CSV de extrato/fatura de banco brasileiro.',
    `A data de hoje é ${today}, usada apenas como fallback se não houver data em alguma linha.`,
    'A primeira linha costuma ser o cabeçalho — identifique sozinho quais colunas são data, descrição/estabelecimento e valor (os nomes variam por banco).',
    'Datas podem vir em formatos como DD/MM/AAAA ou AAAA-MM-DD — converta sempre para AAAA-MM-DD.',
    'Inclua apenas despesas (compras, saques, parcelamentos). NÃO inclua pagamentos recebidos, estornos ou créditos (geralmente valores negativos numa coluna de despesas, ou marcados como "pagamento"/"crédito"/"estorno").',
    'Escolha a categoria APENAS entre as listadas abaixo, pelo nome do estabelecimento/descrição. Se nenhuma se encaixar, use null.',
    'Categorias:', categoryContext(categories),
    'Responda SOMENTE com JSON: {"lancamentos": [{"valor": number, "descricao": string, "categoria": string|null, "data": "AAAA-MM-DD"}], "aviso": string|null}',
    'Se o CSV não tiver nenhuma transação reconhecível, retorne lancamentos como lista vazia e preencha aviso.',
  ].join('\n');

  const msg = await getClient().messages.create({
    model: 'claude-haiku-4-5-20251001',
    max_tokens: 8192,
    system,
    messages: [{ role: 'user', content: `CSV:\n\n${csvText}` }],
  });

  const block = msg.content[0];
  if (block.type !== 'text') throw new Error('Claude não retornou texto.');
  const parsed = parseJson(block.text) as { lancamentos?: unknown[]; aviso?: unknown };

  return {
    expenses: Array.isArray(parsed.lancamentos)
      ? parsed.lancamentos.map((item) => toParsedExpense(item, today))
      : [],
    aviso: typeof parsed.aviso === 'string' ? parsed.aviso : null,
  };
}

export async function classifyAndParseMessage(
  text: string,
  categories: string[],
  today: string,
  subjects: string[] = [],
): Promise<ClassifiedMessage> {
  const system = [
    'Você é um assistente pessoal de finanças e agenda. Analise a mensagem e classifique a intenção.',
    `A data de hoje é ${todayWithWeekday(today)}.`,
    'Interprete valores em reais: "150", "150 reais", "R$ 150,00", "cento e cinquenta" = 150.0.',
    'CALCULE multiplicações: "3 monsters a R$ 11" = 33.0, "2 cafés de 5 reais" = 10.0.',
    'Categorias disponíveis (use APENAS estas para despesas):',
    categoryContext(categories),
    'Responda SOMENTE com JSON:',
    '{"intent": "despesa"|"receita"|"evento"|"pergunta"|"desconhecido", "valor": number|null, "descricao": string, "categoria": string|null, "data": "AAAA-MM-DD", "aviso": string|null, "evento": {"titulo": string, "data": "AAAA-MM-DD"|null, "hora": "HH:MM"|null, "categoria": "CONSULTA"|"EVENTO"|"COMPROMISSO"|"LEMBRETE"|"OUTRO", "notas": string|null, "prova": boolean, "materia": string|null}|null}',
    'intent: despesa=gastou; receita=recebeu/ganhou; evento=quer marcar algo na agenda OU colou uma mensagem que avisa de algo marcado para uma data (consulta, prova, reunião, festa, vencimento); pergunta=quer saber algo sobre finanças; desconhecido=outro.',
    'Se a mensagem fala de dinheiro já gasto ("paguei 200 na consulta"), é despesa, não evento.',
    'valor: null para evento, perguntas e desconhecido. categoria: apenas para despesas.',
    'evento: preenchido só quando intent = "evento"; senão null. Regras do evento:',
    ...eventRules(today, subjects).map((r) => `- ${r}`),
    '- evento.data null se a mensagem não disser quando é.',
  ].join('\n');

  const raw = await ask(system, text);
  const p = parseJson(raw) as Record<string, unknown>;

  const intent = ['despesa', 'receita', 'evento', 'pergunta', 'desconhecido'].includes(p.intent as string)
    ? (p.intent as ClassifiedMessage['intent'])
    : 'desconhecido';

  return {
    intent,
    valor: typeof p.valor === 'number' ? p.valor : null,
    descricao: typeof p.descricao === 'string' ? p.descricao : '',
    categoria: typeof p.categoria === 'string' ? p.categoria : null,
    data: typeof p.data === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p.data) ? p.data : today,
    aviso: typeof p.aviso === 'string' ? p.aviso : null,
    evento: intent === 'evento' ? toParsedEvent(p.evento, subjects) : null,
  };
}

export async function answerFinancialQuestion(
  question: string,
  dataContext: string,
  today: string,
): Promise<string> {
  const system = [
    'Você é um assistente financeiro pessoal. Responda em português brasileiro, de forma direta e curta (2-4 frases).',
    `A data de hoje é ${today}.`,
    'Use APENAS os dados abaixo para responder — não invente valores. Se não puder responder, diga claramente.',
    'Formate valores em reais como R$ 1.234,56.',
    '--- DADOS DISPONÍVEIS ---',
    dataContext,
  ].join('\n');

  return ask(system, question);
}

/**
 * Ingestão automática — resultado comum aos dois canais.
 *
 * `occurredAt` só vem preenchido pelo canal e-mail (a hora está no corpo da
 * notificação). No atalho, quem manda a hora é o payload do iPhone.
 */
export interface ParsedIngestion {
  valor: number | null;
  estabelecimento: string;
  categoria: string | null;
  occurredAt: string | null;
  transactionType:
    | 'credit_purchase'
    | 'pix_out'
    | 'pix_in'
    | 'transfer'
    | 'payment'
    | 'unknown';
  confianca: 'high' | 'medium' | 'low';
}

const TRANSACTION_TYPES = [
  'credit_purchase',
  'pix_out',
  'pix_in',
  'transfer',
  'payment',
  'unknown',
] as const;

function toParsedIngestion(
  raw: unknown,
  fallbackType: ParsedIngestion['transactionType'],
): ParsedIngestion {
  const p = (raw ?? {}) as Record<string, unknown>;
  const tipo = TRANSACTION_TYPES.includes(p.transactionType as (typeof TRANSACTION_TYPES)[number])
    ? (p.transactionType as ParsedIngestion['transactionType'])
    : fallbackType;
  const confianca = ['high', 'medium', 'low'].includes(p.confianca as string)
    ? (p.confianca as ParsedIngestion['confianca'])
    : 'low';

  return {
    valor: typeof p.valor === 'number' && Number.isFinite(p.valor) ? p.valor : null,
    estabelecimento: typeof p.estabelecimento === 'string' ? p.estabelecimento.trim() : '',
    categoria: typeof p.categoria === 'string' && p.categoria.trim() ? p.categoria.trim() : null,
    occurredAt:
      typeof p.occurredAt === 'string' && !Number.isNaN(Date.parse(p.occurredAt))
        ? p.occurredAt
        : null,
    transactionType: tipo,
    confianca,
  };
}

/**
 * Canal e-mail: corpo de uma notificação do Nubank.
 *
 * A regra que mais importa é a da data — a hora tem que sair do CORPO do
 * e-mail. Se o parser devolvesse a hora atual, a notificação que chega horas
 * depois da compra nunca casaria com o registro do atalho na deduplicação, e
 * o gasto entraria duas vezes.
 */
export async function parseIngestedEmail(
  bodyText: string,
  subject: string,
  categories: string[],
): Promise<ParsedIngestion> {
  const system = [
    'Você recebe o corpo de um e-mail de notificação de banco (Nubank) e extrai os dados da transação.',
    'Responda SOMENTE com JSON, sem markdown e sem preâmbulo.',
    'Formato: {"valor": number|null, "estabelecimento": string, "occurredAt": string|null, "transactionType": "credit_purchase"|"pix_out"|"pix_in"|"transfer"|"payment"|"unknown", "categoria": string|null, "confianca": "high"|"medium"|"low"}',
    'Regras:',
    '- occurredAt é a data/hora informada NO CORPO do e-mail, em ISO 8601 com fuso -03:00. NUNCA use a hora atual. Se o corpo não informar, devolva null.',
    '- valor sempre positivo. O sinal é dado por transactionType.',
    '- Pix recebido é entrada, não despesa: transactionType = "pix_in".',
    '- Se o e-mail não descrever uma transação (marketing, aviso de segurança, fechamento de fatura), devolva transactionType "unknown" e confianca "low".',
    '- categoria deve ser uma das listadas abaixo; se nenhuma servir, use null.',
    'Categorias:',
    categoryContext(categories),
  ].join('\n');

  const raw = await ask(system, `Assunto: ${subject}\n\n${bodyText}`);
  return toParsedIngestion(parseJson(raw), 'unknown');
}

/**
 * Canal atalho: frase curta digitada logo depois de pagar por aproximação.
 * A hora não sai do texto — quem manda é o payload do iPhone.
 */
export async function parseIngestedShortcut(
  text: string,
  categories: string[],
): Promise<ParsedIngestion> {
  const system = [
    'Você recebe uma frase curta que o usuário digitou logo após pagar por aproximação com o cartão.',
    'Extraia o valor e o estabelecimento. Responda SOMENTE com JSON, sem markdown.',
    'Formato: {"valor": number|null, "estabelecimento": string, "categoria": string|null, "confianca": "high"|"medium"|"low"}',
    'Regras:',
    '- Interprete valores em reais: "150", "150 reais", "R$ 150,00", "cento e cinquenta" = 150.0.',
    '- CALCULE multiplicações: "2 cafés de 5 reais" = 10.0.',
    '- Se não houver número identificável, devolva valor null e confianca "low".',
    '- categoria deve ser uma das listadas abaixo; se nenhuma servir, use null.',
    'Categorias:',
    categoryContext(categories),
  ].join('\n');

  const raw = await ask(system, text);
  // Neste canal o tipo é sempre compra no crédito: o gatilho é a Apple Wallet.
  return { ...toParsedIngestion(parseJson(raw), 'credit_purchase'), transactionType: 'credit_purchase' };
}
