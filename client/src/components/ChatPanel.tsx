import { AnimatePresence, motion } from 'framer-motion';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError } from '../api/client';
import type {
  ChatEventPreview,
  ChatIncomePreview,
  ChatPreview,
  InvoiceCompareLine,
  InvoiceComparison,
} from '../api/types';
import { formatCurrency } from '../utils/format';
import { springBouncy, springSheet, springTap } from '../lib/motion';
import { InvoiceComparisonCard } from './InvoiceComparisonCard';
import { ChatEventCard } from './ChatEventCard';

interface Props {
  /** Fechar o painel (botão ×, Esc). */
  onClose: () => void;
  onSaved: () => void;
  onPreviews: (previews: ChatPreview[]) => void;
  /**
   * Mensagem digitada no campo da barra do topo: o painel abre e já a envia.
   * O `id` muda a cada envio, para a mesma frase poder ser mandada de novo.
   */
  pending?: { id: number; text: string } | null;
}

type MessageRole = 'user' | 'assistant';

interface TextMessage {
  kind: 'text';
  role: MessageRole;
  text: string;
}

interface ExpenseCard {
  kind: 'expense-card';
  role: 'assistant';
  preview: ChatPreview;
  saved?: boolean;
}

interface IncomeCard {
  kind: 'income-card';
  role: 'assistant';
  preview: ChatIncomePreview;
  saved?: boolean;
}

/** CSV anexado: conferir com o app ou importar os lançamentos? */
interface CsvChoice {
  kind: 'csv-choice';
  role: 'assistant';
  file: { base64: string; mimeType: string; name: string };
  chosen?: 'compare' | 'import';
}

interface ComparisonCard {
  kind: 'comparison';
  role: 'assistant';
  result: InvoiceComparison;
}

interface EventCard {
  kind: 'event-card';
  role: 'assistant';
  preview: ChatEventPreview;
  saved?: boolean;
}

type ChatMessage = TextMessage | ExpenseCard | IncomeCard | EventCard | CsvChoice | ComparisonCard;

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 6l12 12M18 6 6 18" />
    </svg>
  );
}

function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M8 12.5V7a4 4 0 1 1 8 0v9a2.5 2.5 0 0 1-5 0V8.5" />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 12 20 4l-6.5 16-2.5-7L4 12Z" />
    </svg>
  );
}

/**
 * Painel do assistente. Mora na casca (ver QuickActions): abre pelo campo de
 * comando da barra do topo e fica montado só enquanto aberto — sem
 * AnimatePresence, cujo `exit` não desmonta de forma confiável nesta base.
 * Fechar e reabrir começa uma conversa nova, como antes.
 */
export function ChatPanel({ onClose, onSaved, onPreviews, pending }: Props) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.chatStatus()
      .then((s) => setEnabled(s.enabled))
      .catch(() => setEnabled(false));
  }, []);

  useEffect(() => {
    setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
    inputRef.current?.focus();
  }, [messages]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // A frase que veio do campo do topo é enviada uma vez por id.
  const sentPendingRef = useRef<number | null>(null);
  useEffect(() => {
    if (!pending || sentPendingRef.current === pending.id) return;
    sentPendingRef.current = pending.id;
    void send(pending.text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  function addMessage(msg: ChatMessage) {
    setMessages((prev) => [...prev, msg]);
  }

  function markSaved(index: number) {
    setMessages((prev) =>
      prev.map((m, i) =>
        i === index && (m.kind === 'expense-card' || m.kind === 'income-card' || m.kind === 'event-card')
          ? { ...m, saved: true }
          : m,
      ),
    );
  }

  async function handleConfirmEvent(event: ChatEventPreview, index: number) {
    try {
      if (event.kind === 'exam') {
        // Prova não tem campo de hora: o horário, se houver, vai nas observações.
        const notes = [event.time ? `Horário: ${event.time}` : null, event.notes]
          .filter(Boolean)
          .join(' · ');
        await api.createExam({
          title: event.title.slice(0, 120),
          date: event.date,
          subjectId: event.subjectId,
          term: null,
          notes: notes ? notes.slice(0, 500) : null,
        });
      } else {
        await api.createAgendaEvent({
          title: event.title,
          date: event.date,
          time: event.time,
          notes: event.notes,
          category: event.category,
        });
      }
      markSaved(index);
      onSaved();
    } catch (err) {
      addMessage({
        kind: 'text',
        role: 'assistant',
        text: err instanceof ApiError ? err.message : 'Erro ao salvar na agenda.',
      });
    }
  }

  async function handleConfirmExpense(preview: ChatPreview, index: number) {
    try {
      await api.createExpense({
        description: preview.description,
        amount: preview.amount,
        date: preview.date,
        categoryId: preview.categoryId ?? null,
        accountId: null,
        recurring: preview.recurring,
      });
      markSaved(index);
      addMessage({ kind: 'text', role: 'assistant', text: '✅ Despesa lançada com sucesso!' });
      onSaved();
    } catch (err) {
      addMessage({
        kind: 'text',
        role: 'assistant',
        text: err instanceof ApiError ? err.message : 'Erro ao salvar a despesa.',
      });
    }
  }

  async function handleConfirmIncome(preview: ChatIncomePreview, index: number) {
    try {
      await api.createIncome({
        description: preview.description,
        amount: preview.amount,
        date: preview.date,
        accountId: null,
      });
      markSaved(index);
      addMessage({ kind: 'text', role: 'assistant', text: '✅ Receita lançada com sucesso!' });
      onSaved();
    } catch (err) {
      addMessage({
        kind: 'text',
        role: 'assistant',
        text: err instanceof ApiError ? err.message : 'Erro ao salvar a receita.',
      });
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || loading) return;
    setText('');
    await send(trimmed);
  }

  async function send(trimmed: string) {
    addMessage({ kind: 'text', role: 'user', text: trimmed });
    setLoading(true);

    try {
      const result = await api.chatMessage(trimmed);

      if (!result.ok) {
        addMessage({ kind: 'text', role: 'assistant', text: result.message });
        return;
      }

      if (result.intent === 'pergunta') {
        addMessage({ kind: 'text', role: 'assistant', text: result.answer });
        return;
      }

      if (result.intent === 'despesa') {
        addMessage({ kind: 'expense-card', role: 'assistant', preview: result.preview });
        return;
      }

      if (result.intent === 'receita') {
        addMessage({ kind: 'income-card', role: 'assistant', preview: result.incomePreview });
        return;
      }

      if (result.intent === 'evento') {
        addMessage({ kind: 'event-card', role: 'assistant', preview: result.eventPreview });
        return;
      }
    } catch (err) {
      addMessage({
        kind: 'text',
        role: 'assistant',
        text: err instanceof ApiError ? err.message : 'Erro ao processar.',
      });
    } finally {
      setLoading(false);
    }
  }

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) await handleFile(file);
  }

  /** Print colado com Ctrl+V no campo: vai pelo mesmo caminho do anexo. */
  function handlePaste(e: React.ClipboardEvent<HTMLInputElement>) {
    if (loading || enabled !== true) return;
    const image = Array.from(e.clipboardData.files).find((f) => f.type.startsWith('image/'));
    if (!image) return;
    e.preventDefault();
    const ext = image.type.split('/')[1] || 'png';
    const named = image.name && image.name !== 'image.png' ? image : new File([image], `print.${ext}`, { type: image.type });
    void handleFile(named);
  }

  async function handleFile(file: File) {
    const icon = file.type.startsWith('image/') ? '📷' : '📎';
    addMessage({ kind: 'text', role: 'user', text: `${icon} ${file.name}` });

    // CSV pode ser a fatura do banco para conferir — pergunta antes de importar.
    const isCsv = file.name.toLowerCase().endsWith('.csv') || file.type.includes('csv');
    if (isCsv) {
      try {
        const base64 = await fileToBase64(file);
        addMessage({
          kind: 'csv-choice',
          role: 'assistant',
          file: { base64, mimeType: file.type || 'text/csv', name: file.name },
        });
      } catch {
        addMessage({ kind: 'text', role: 'assistant', text: 'Não foi possível ler o arquivo.' });
      }
      return;
    }

    setLoading(true);
    try {
      await importFile(await fileToBase64(file), file.type, file.name);
    } finally {
      setLoading(false);
    }
  }

  /** Extrai lançamentos do arquivo e abre a tela de confirmação. */
  async function importFile(base64: string, mimeType: string, name: string) {
    try {
      const result = await api.chatParseFile(base64, mimeType, name);
      if (result.ok && 'eventPreviews' in result) {
        const n = result.eventPreviews.length;
        addMessage({
          kind: 'text',
          role: 'assistant',
          text: n === 1 ? 'Achei um compromisso nesse print:' : `Achei ${n} compromissos nesse print:`,
        });
        for (const preview of result.eventPreviews) {
          addMessage({ kind: 'event-card', role: 'assistant', preview });
        }
      } else if (result.ok) {
        addMessage({
          kind: 'text',
          role: 'assistant',
          text: `Encontrei ${result.previews.length} lançamento(s) no arquivo. Abrindo para confirmação...`,
        });
        onPreviews(result.previews);
        onClose();
      } else {
        addMessage({ kind: 'text', role: 'assistant', text: result.message });
      }
    } catch (err) {
      addMessage({
        kind: 'text',
        role: 'assistant',
        text: err instanceof ApiError ? err.message : 'Erro ao processar o arquivo.',
      });
    }
  }

  async function handleCsvChoice(msg: CsvChoice, index: number, choice: 'compare' | 'import') {
    setMessages((prev) =>
      prev.map((m, i) => (i === index && m.kind === 'csv-choice' ? { ...m, chosen: choice } : m)),
    );
    setLoading(true);
    try {
      if (choice === 'import') {
        await importFile(msg.file.base64, msg.file.mimeType, msg.file.name);
        return;
      }
      const result = await api.chatCompareInvoice(msg.file.base64);
      if (result.ok) {
        addMessage({ kind: 'comparison', role: 'assistant', result });
      } else {
        addMessage({ kind: 'text', role: 'assistant', text: result.message });
      }
    } catch (err) {
      addMessage({
        kind: 'text',
        role: 'assistant',
        text: err instanceof ApiError ? err.message : 'Erro ao conferir a fatura.',
      });
    } finally {
      setLoading(false);
    }
  }

  /** "Lançar" na conferência: vira gasto de cartão (sem conta = cartão). */
  async function launchFromInvoice(line: InvoiceCompareLine) {
    try {
      await api.createExpense({
        description: line.description,
        amount: line.amount,
        date: line.date,
        categoryId: null,
        accountId: null,
        recurring: false,
      });
      onSaved();
    } catch (err) {
      addMessage({
        kind: 'text',
        role: 'assistant',
        text: err instanceof ApiError ? err.message : 'Erro ao lançar.',
      });
      throw err;
    }
  }

  return (
    <motion.div
      className="chat-panel"
      role="dialog"
      aria-label="Assistente"
      initial={{ opacity: 0, y: -10, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={springSheet}
    >
          <div className="chat-panel-header">
            <span className="chat-panel-title">Assistente</span>
            <span className="chat-panel-hint">Gasto, receita, agenda ou pergunta</span>
            <button
              type="button"
              className="ms-icon-btn chat-panel-close"
              aria-label="Fechar assistente"
              onClick={onClose}
            >
              <CloseIcon />
            </button>
          </div>

          <div className="chat-messages">
            {enabled === false && (
              <div className="chat-empty">
                O assistente está desligado: falta a chave da API da Anthropic no servidor.
              </div>
            )}
            {enabled !== false && messages.length === 0 && (
              <div className="chat-empty">
                Exemplos:<br />
                <em>"gastei 50 no mercado"</em><br />
                <em>"vendi 3 monsters a 11 reais"</em><br />
                <em>"quanto gastei esse mês?"</em><br />
                <em>"prova de matemática dia 25/11"</em><br />
                Cole (Ctrl+V) ou anexe o print de uma mensagem com data para pôr na agenda,
                ou o CSV da fatura do Nubank para conferir com o app.
              </div>
            )}
            <AnimatePresence initial={false}>
            {messages.map((msg, i) => (
              <motion.div
                key={i}
                className={`chat-bubble-wrap ${msg.role}`}
                layout
                initial={{ opacity: 0, y: 14, scale: 0.9 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, scale: 0.9 }}
                transition={springBouncy}
              >
                {msg.kind === 'text' && (
                  <div className={`chat-bubble ${msg.role}`}>{msg.text}</div>
                )}
                {msg.kind === 'expense-card' && (
                  <div className="chat-card">
                    <div className="chat-card-label">Despesa detectada</div>
                    <div className="chat-card-desc">{msg.preview.description}</div>
                    <div className="chat-card-amount">{formatCurrency(msg.preview.amount)}</div>
                    <div className="chat-card-meta">{msg.preview.date}</div>
                    {msg.preview.suggestedCategoryName && (
                      <div className="chat-card-cat">Categoria: {msg.preview.suggestedCategoryName}</div>
                    )}
                    {msg.saved ? (
                      <div className="chat-card-saved">Lançado ✓</div>
                    ) : (
                      <button
                        className="btn-primary btn-sm chat-card-btn"
                        onClick={() => handleConfirmExpense(msg.preview, i)}
                      >
                        Confirmar e lançar
                      </button>
                    )}
                  </div>
                )}
                {msg.kind === 'csv-choice' && (
                  <div className="chat-card">
                    <div className="chat-card-label">{msg.file.name}</div>
                    <div className="chat-card-desc">O que faço com esse CSV?</div>
                    {msg.chosen ? (
                      <div className="chat-card-meta">
                        {msg.chosen === 'compare' ? 'Conferir com o app' : 'Importar lançamentos'}
                      </div>
                    ) : (
                      <div className="chat-card-actions">
                        <button
                          className="btn-primary btn-sm"
                          disabled={loading}
                          onClick={() => void handleCsvChoice(msg, i, 'compare')}
                        >
                          Conferir com o app
                        </button>
                        <button
                          className="ms-btn"
                          disabled={loading}
                          onClick={() => void handleCsvChoice(msg, i, 'import')}
                        >
                          Importar lançamentos
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {msg.kind === 'event-card' && (
                  <ChatEventCard
                    preview={msg.preview}
                    saved={msg.saved}
                    onConfirm={(event) => handleConfirmEvent(event, i)}
                  />
                )}
                {msg.kind === 'comparison' && (
                  <InvoiceComparisonCard result={msg.result} onLaunch={launchFromInvoice} />
                )}
                {msg.kind === 'income-card' && (
                  <div className="chat-card chat-card-income">
                    <div className="chat-card-label">Receita detectada</div>
                    <div className="chat-card-desc">{msg.preview.description}</div>
                    <div className="chat-card-amount">{formatCurrency(msg.preview.amount)}</div>
                    <div className="chat-card-meta">{msg.preview.date}</div>
                    {msg.saved ? (
                      <div className="chat-card-saved">Lançado ✓</div>
                    ) : (
                      <button
                        className="btn-primary btn-sm chat-card-btn"
                        onClick={() => handleConfirmIncome(msg.preview, i)}
                      >
                        Confirmar e lançar
                      </button>
                    )}
                  </div>
                )}
              </motion.div>
            ))}
            </AnimatePresence>
            {/* Fora do AnimatePresence: o `exit` dele não desmonta aqui, e os
                três pontinhos ficariam presos depois da resposta. */}
            {loading && (
              <motion.div
                className="chat-bubble-wrap assistant"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={springTap}
              >
                <div className="chat-bubble assistant chat-typing">
                  <span /><span /><span />
                </div>
              </motion.div>
            )}
            <div ref={messagesEndRef} />
          </div>

          <form onSubmit={handleSubmit} className="chat-input-row">
            <input
              ref={inputRef}
              type="text"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onPaste={handlePaste}
              placeholder="Digite ou cole um print..."
              disabled={loading || enabled !== true}
              maxLength={1000}
              className="chat-input"
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,application/pdf,.pdf,.csv,text/csv,.ofx,application/x-ofx"
              onChange={handleFileSelected}
              hidden
            />
            <button
              type="button"
              className="icon-btn-outline"
              title="Anexar foto, print, PDF, CSV ou OFX"
              onClick={() => fileInputRef.current?.click()}
              disabled={loading || enabled !== true}
            >
              <PaperclipIcon />
            </button>
            <button type="submit" className="btn-primary btn-sm" disabled={loading || !text.trim()}>
              <SendIcon />
            </button>
          </form>
    </motion.div>
  );
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error('Não foi possível ler a imagem.'));
    reader.readAsDataURL(file);
  });
}
