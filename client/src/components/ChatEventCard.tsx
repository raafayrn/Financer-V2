import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AgendaEventCategory, ChatEventPreview, Subject } from '../api/types';
import { CATEGORY_COLORS, CATEGORY_LABELS, MONTHS_PT, WEEKDAYS_FULL } from '../lib/studies';

interface Props {
  preview: ChatEventPreview;
  saved?: boolean;
  /** Recebe o item já com as correções feitas no card. */
  onConfirm: (event: ChatEventPreview) => Promise<void>;
}

const CATEGORIES = Object.keys(CATEGORY_LABELS) as AgendaEventCategory[];
/** Valor do seletor "Tipo" que manda o item para Estudos em vez da agenda. */
const EXAM = 'EXAM';
const EXAM_COLOR = '#ff3b30';

// Um print pode render vários cards de prova: as matérias vêm uma vez só.
let subjectsPromise: Promise<Subject[]> | null = null;
function loadSubjects(): Promise<Subject[]> {
  subjectsPromise ??= api.listSubjects().catch(() => {
    subjectsPromise = null;
    return [];
  });
  return subjectsPromise;
}

/** "2026-11-30" -> "domingo, 30 de novembro de 2026" (o ano só aparece se não for o atual). */
function formatEventDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  const year = d.getFullYear() !== new Date().getFullYear() ? ` de ${d.getFullYear()}` : '';
  return `${WEEKDAYS_FULL[d.getDay()].toLowerCase()}, ${d.getDate()} de ${MONTHS_PT[d.getMonth()].toLowerCase()}${year}`;
}

/**
 * Compromisso ou prova lido de uma mensagem ou print. A IA pode errar o dia,
 * o título ou a matéria, então o card abre em leitura e deixa corrigir antes
 * de salvar — inclusive trocar entre prova (Estudos) e evento (agenda).
 */
export function ChatEventCard({ preview, saved, onConfirm }: Props) {
  const [draft, setDraft] = useState<ChatEventPreview>(preview);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [subjects, setSubjects] = useState<Subject[]>([]);

  const isExam = draft.kind === 'exam';

  useEffect(() => {
    if (!isExam) return;
    let alive = true;
    void loadSubjects().then((s) => {
      if (alive) setSubjects(s);
    });
    return () => {
      alive = false;
    };
  }, [isExam]);

  const subject = subjects.find((s) => s.id === draft.subjectId);
  const valid = draft.title.trim().length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(draft.date);

  async function confirm() {
    if (!valid || saving) return;
    setSaving(true);
    try {
      await onConfirm({ ...draft, title: draft.title.trim(), notes: draft.notes?.trim() || null });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  }

  function setType(value: string) {
    if (value === EXAM) setDraft({ ...draft, kind: 'exam', category: 'COMPROMISSO' });
    else setDraft({ ...draft, kind: 'event', category: value as AgendaEventCategory, subjectId: null });
  }

  const dotColor = isExam ? (subject?.color ?? EXAM_COLOR) : CATEGORY_COLORS[draft.category];
  const label = isExam ? 'Prova para Estudos' : `${CATEGORY_LABELS[draft.category]} para a agenda`;

  return (
    <div className="chat-card chat-card-event">
      <div className="chat-card-label">
        <i style={{ background: dotColor }} aria-hidden />
        {label}
      </div>

      {editing && !saved ? (
        <div className="chat-event-form">
          <label>
            <span>Título</span>
            <input
              type="text"
              value={draft.title}
              maxLength={isExam ? 120 : 160}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
          </label>
          <div className="chat-event-form-row">
            <label>
              <span>Dia</span>
              <input
                type="date"
                value={draft.date}
                required
                onChange={(e) => setDraft({ ...draft, date: e.target.value })}
              />
            </label>
            <label>
              <span>Hora</span>
              <input
                type="time"
                value={draft.time ?? ''}
                onChange={(e) => setDraft({ ...draft, time: e.target.value || null })}
              />
            </label>
          </div>
          <label>
            <span>Tipo</span>
            <select value={isExam ? EXAM : draft.category} onChange={(e) => setType(e.target.value)}>
              <option value={EXAM}>Prova (vai para Estudos)</option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
              ))}
            </select>
          </label>
          {isExam && (
            <label>
              <span>Matéria</span>
              <select
                value={draft.subjectId ?? ''}
                onChange={(e) => setDraft({ ...draft, subjectId: e.target.value || null })}
              >
                <option value="">Sem matéria</option>
                {subjects.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </label>
          )}
          <label>
            <span>Observações</span>
            <input
              type="text"
              value={draft.notes ?? ''}
              maxLength={500}
              placeholder={isExam ? 'Conteúdo, sala…' : 'Local, detalhes…'}
              onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
            />
          </label>
        </div>
      ) : (
        <>
          <div className="chat-card-desc">{draft.title}</div>
          <div className="chat-event-when">
            {formatEventDate(draft.date)}
            {draft.time ? ` · ${draft.time}` : isExam ? '' : ' · sem horário'}
          </div>
          {isExam && (
            <div className="chat-card-meta">
              {subject ? `Matéria: ${subject.name}` : 'Sem matéria — toque em Editar para escolher'}
            </div>
          )}
          {draft.notes && <div className="chat-card-meta">{draft.notes}</div>}
        </>
      )}

      {saved ? (
        <div className="chat-card-saved">{isExam ? 'Em Estudos ✓' : 'Na agenda ✓'}</div>
      ) : (
        <div className="chat-card-actions">
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={!valid || saving}
            onClick={() => void confirm()}
          >
            {saving ? 'Salvando…' : isExam ? 'Adicionar em Estudos' : 'Adicionar à agenda'}
          </button>
          <button type="button" className="ms-btn" onClick={() => setEditing((v) => !v)}>
            {editing ? 'Pronto' : 'Editar'}
          </button>
        </div>
      )}
    </div>
  );
}
