import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  BookmarkPlus,
  Copy,
  Eye,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import type { QuestionWithKey, QuizEvent } from '../../../shared/types';
import { useAuth } from '../../context/AuthContext';
import {
  createQuestion,
  createQuestionBankItem,
  deleteQuestion,
  duplicateQuestion,
  reorderQuestions,
  updateQuestion,
} from '../../services/quizCatalogService';
import { QuestionDisputeModal } from './QuestionDisputeModal';

interface QuestionEditorSectionProps {
  quiz: QuizEvent;
  questions: QuestionWithKey[];
  onRefresh: () => Promise<void>;
  onFeedback: (type: 'success' | 'error', text: string) => void;
  onDisputeResolved?: () => void;
}

export function QuestionEditorSection({
  quiz,
  questions,
  onRefresh,
  onFeedback,
  onDisputeResolved,
}: QuestionEditorSectionProps) {
  const { user } = useAuth();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [stem, setStem] = useState('');
  const [options, setOptions] = useState<string[]>(['', '', '', '']);
  const [correctOptionIndex, setCorrectOptionIndex] = useState(0);
  const [explanation, setExplanation] = useState('');
  const [imageUrl, setImageUrl] = useState('');
  const [marks, setMarks] = useState(String(quiz.config.scoring.defaultCorrectMarks));
  const [timerSeconds, setTimerSeconds] = useState(
    String(quiz.config.defaultQuestionTimerSeconds)
  );
  const [category, setCategory] = useState(quiz.category);
  const [saving, setSaving] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIdx, setPreviewIdx] = useState(0);
  const [disputeTarget, setDisputeTarget] = useState<{
    question: QuestionWithKey;
    questionNumber: number;
  } | null>(null);

  const resetForm = () => {
    setEditingId(null);
    setStem('');
    setOptions(['', '', '', '']);
    setCorrectOptionIndex(0);
    setExplanation('');
    setImageUrl('');
    setMarks(String(quiz.config.scoring.defaultCorrectMarks));
    setTimerSeconds(String(quiz.config.defaultQuestionTimerSeconds));
    setCategory(quiz.category);
  };

  const loadForEdit = (q: QuestionWithKey) => {
    setEditingId(q.id);
    setStem(q.stem);
    setOptions([...q.options]);
    setCorrectOptionIndex(q.correctOptionIndex);
    setExplanation(q.explanation);
    setImageUrl(q.imageUrl ?? '');
    setMarks(String(q.marks));
    setTimerSeconds(String(q.timerSeconds));
    setCategory(q.category ?? quiz.category);
  };

  const handleSaveQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;
    setSaving(true);
    try {
      const payload = {
        stem,
        options,
        correctOptionIndex,
        explanation,
        imageUrl: imageUrl.trim(),
        marks: Number(marks) || quiz.config.scoring.defaultCorrectMarks,
        timerSeconds: Number(timerSeconds) || quiz.config.defaultQuestionTimerSeconds,
        category,
      };
      if (editingId) {
        await updateQuestion(quiz, editingId, payload, user);
        onFeedback('success', 'Question updated.');
      } else {
        await createQuestion(quiz, payload, user);
        onFeedback('success', 'Question added.');
      }
      resetForm();
      await onRefresh();
    } catch (err) {
      onFeedback('error', err instanceof Error ? err.message : 'Failed to save question.');
    } finally {
      setSaving(false);
    }
  };

  const handleDuplicate = async (qId: string) => {
    if (!user) return;
    try {
      await duplicateQuestion(quiz, qId, user);
      onFeedback('success', 'Question duplicated.');
      await onRefresh();
    } catch (err) {
      onFeedback('error', err instanceof Error ? err.message : 'Duplicate failed.');
    }
  };

  const handleDelete = async (qId: string) => {
    if (!user) return;
    try {
      await deleteQuestion(quiz, qId, user);
      if (editingId === qId) resetForm();
      onFeedback('success', 'Question deleted.');
      await onRefresh();
    } catch (err) {
      onFeedback('error', err instanceof Error ? err.message : 'Delete failed.');
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (!user) return;
    const target = index + delta;
    if (target < 0 || target >= questions.length) return;
    const ids = questions.map((q) => q.id);
    const tmp = ids[index];
    ids[index] = ids[target];
    ids[target] = tmp;
    try {
      await reorderQuestions(quiz, ids, user);
      await onRefresh();
    } catch (err) {
      onFeedback('error', err instanceof Error ? err.message : 'Reorder failed.');
    }
  };

  const handleSaveToBank = async (q: QuestionWithKey) => {
    if (!user) return;
    try {
      await createQuestionBankItem(
        {
          subject: quiz.category || 'Medical Sciences',
          category: q.category || 'General',
          stem: q.stem,
          options: q.options,
          correctOptionIndex: q.correctOptionIndex,
          explanation: q.explanation,
          imageUrl: q.imageUrl,
          defaultMarks: q.marks,
          defaultTimerSeconds: q.timerSeconds,
          isSharedWithCouncil: true,
        },
        user
      );
      onFeedback('success', 'Saved question to the reusable Question Bank.');
    } catch (err) {
      onFeedback('error', err instanceof Error ? err.message : 'Failed to save to Question Bank.');
    }
  };

  const inputClass =
    'mt-1 w-full rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-sm text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#75838A] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none';

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
      {/* Editor Form */}
      <form
        onSubmit={handleSaveQuestion}
        className="lg:col-span-2 rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329] p-5 space-y-4 self-start shadow-sm"
      >
        <div className="flex items-center justify-between border-b border-[#111B20]/12 dark:border-[#75838A]/25 pb-3">
          <h3 className="type-sub-title text-[#111B20] dark:text-[#E8E8DE]">
            {editingId ? 'Edit MCQ question' : 'Add new MCQ question'}
          </h3>
          {editingId && (
            <button
              type="button"
              onClick={resetForm}
              className="text-xs font-semibold text-[#0F766E] dark:text-[#66D6CB] hover:underline"
            >
              Cancel edit
            </button>
          )}
        </div>

        <div>
          <label htmlFor="q-stem" className="block font-sans text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]">
            Question stem *
          </label>
          <textarea
            id="q-stem"
            required
            rows={3}
            value={stem}
            onChange={(e) => setStem(e.target.value)}
            placeholder="Enter the clinical vignette or question stem..."
            className="mt-1.5 w-full rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] p-3 text-sm leading-relaxed text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#93A0A6] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none"
          />
        </div>

        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="font-sans text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]">
              Answer options (select correct key) *
            </span>
            {options.length < 6 && (
              <button
                type="button"
                onClick={() => setOptions((prev) => [...prev, ''])}
                className="text-xs font-semibold text-[#0F766E] dark:text-[#66D6CB] hover:underline"
              >
                + Add Option
              </button>
            )}
          </div>

          {options.map((opt, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <input
                type="radio"
                name="correctOption"
                aria-label={`Mark Option ${String.fromCharCode(65 + idx)} as correct`}
                checked={correctOptionIndex === idx}
                onChange={() => setCorrectOptionIndex(idx)}
                className="h-4 w-4 accent-[#B9D96B]"
              />
              <span
                className={`w-5 font-mono text-xs font-bold ${
                  correctOptionIndex === idx
                    ? 'text-[#3F6212] dark:text-[#B9D96B]'
                    : 'text-[#5A6870] dark:text-[#93A0A6]'
                }`}
              >
                {String.fromCharCode(65 + idx)}.
              </span>
              <input
                type="text"
                required
                aria-label={`Option ${String.fromCharCode(65 + idx)} text`}
                value={opt}
                onChange={(e) => {
                  const next = [...options];
                  next[idx] = e.target.value;
                  setOptions(next);
                }}
                placeholder={`Option ${String.fromCharCode(65 + idx)}`}
                className="flex-1 min-h-[40px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-sm text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#75838A] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none"
              />
              {options.length > 2 && (
                <button
                  type="button"
                  aria-label={`Remove option ${String.fromCharCode(65 + idx)}`}
                  onClick={() => {
                    const next = options.filter((_, i) => i !== idx);
                    setOptions(next);
                    if (correctOptionIndex >= next.length) {
                      setCorrectOptionIndex(0);
                    }
                  }}
                  className="p-2 text-[#5A6870] dark:text-[#93A0A6] hover:text-rose-600 dark:hover:text-rose-400 transition-colors"
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="q-marks" className="block font-sans text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]">
              Marks
            </label>
            <input
              id="q-marks"
              type="number"
              min={0.5}
              step={0.5}
              value={marks}
              onChange={(e) => setMarks(e.target.value)}
              className={`${inputClass} min-h-[40px] font-mono`}
            />
          </div>
          <div>
            <label htmlFor="q-timer" className="block font-sans text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]">
              Timer (seconds)
            </label>
            <input
              id="q-timer"
              type="number"
              min={10}
              max={600}
              value={timerSeconds}
              onChange={(e) => setTimerSeconds(e.target.value)}
              className={`${inputClass} min-h-[40px] font-mono`}
            />
          </div>
        </div>

        <div>
          <label htmlFor="q-image" className="block font-sans text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]">
            Optional clinical image URL (HTTPS or Google Drive)
          </label>
          <input
            id="q-image"
            type="url"
            value={imageUrl}
            onChange={(e) => setImageUrl(e.target.value)}
            placeholder="https://..."
            className={`${inputClass} min-h-[40px] font-mono text-xs`}
          />
        </div>

        <div>
          <label htmlFor="q-expl" className="block font-sans text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]">
            Answer explanation
          </label>
          <textarea
            id="q-expl"
            rows={2}
            value={explanation}
            onChange={(e) => setExplanation(e.target.value)}
            placeholder="Shown only when authorized by the answer disclosure policy."
            className="mt-1.5 w-full rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] p-3 text-sm leading-relaxed text-[#111B20] dark:text-[#E8E8DE] placeholder:text-[#5A6870] dark:placeholder:text-[#93A0A6] focus:border-[#0F766E] dark:focus:border-[#66D6CB] focus:outline-none"
          />
        </div>

        <button
          type="submit"
          disabled={saving}
          className="inline-flex w-full min-h-[44px] items-center justify-center gap-2 rounded-sm bg-[#B9D96B] px-4 text-sm font-bold text-[#111B20] hover:bg-[#66D6CB] disabled:opacity-60 transition-colors"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {saving ? 'Saving...' : editingId ? 'Update question' : 'Add question to exam'}
        </button>
      </form>

      {/* Authored Questions List */}
      <div className="lg:col-span-3 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="type-sub-title text-[#111B20] dark:text-[#E8E8DE]">
              Examination questions ({questions.length})
            </h3>
            <p className="type-secondary text-[#5A6870] dark:text-[#93A0A6]">
              Answer keys are strictly separated from participant question payloads.
            </p>
          </div>
          {questions.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setPreviewIdx(0);
                setPreviewOpen(true);
              }}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] px-3.5 text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] dark:hover:border-[#66D6CB] hover:text-[#0F766E] dark:hover:text-[#66D6CB] transition-colors shrink-0"
            >
              <Eye className="h-4 w-4" aria-hidden="true" />
              Preview exam
            </button>
          )}
        </div>

        {questions.length === 0 ? (
          <div className="rounded-sm border border-dashed border-[#111B20]/20 dark:border-[#75838A]/35 bg-white dark:bg-[#172329] p-10 text-center text-sm text-[#5A6870] dark:text-[#93A0A6]">
            No questions authored yet. Add your first MCQ using the editor or import from the
            Question Bank.
          </div>
        ) : (
          <div className="space-y-3">
            {questions.map((q, index) => (
              <article
                key={q.id}
                className={`rounded-sm border p-4 space-y-3 shadow-sm ${
                  q.isDisregarded
                    ? 'border-rose-500/40 bg-rose-50/40 dark:border-rose-400/35 dark:bg-rose-950/15'
                    : 'border-[#111B20]/15 dark:border-[#75838A]/30 bg-white dark:bg-[#172329]'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums font-semibold">
                      <span className="text-[#0F766E] dark:text-[#66D6CB]">
                        Q{index + 1} · {q.marks} marks · {q.timerSeconds}s
                      </span>
                      {q.isDisregarded && (
                        <span className="rounded-sm border border-rose-500/40 bg-rose-100 px-1.5 py-0.5 font-sans text-[11px] font-semibold text-rose-800 dark:border-rose-400/40 dark:bg-rose-950/50 dark:text-rose-200">
                          Disregarded from scoring
                        </span>
                      )}
                    </div>
                    <p
                      className={`type-quiz-question ${
                        q.isDisregarded
                          ? 'text-[#5A6870] line-through dark:text-[#93A0A6]'
                          : 'text-[#111B20] dark:text-[#E8E8DE]'
                      }`}
                    >
                      {q.stem}
                    </p>
                    {q.isDisregarded && q.disputeNote && (
                      <p className="text-xs text-rose-800 dark:text-rose-200">
                        Reason: {q.disputeNote}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => void handleMove(index, -1)}
                      aria-label={`Move question ${index + 1} up`}
                      className="p-2 rounded-sm text-[#5A6870] dark:text-[#A6B1B6] hover:bg-[#F4F5EF] dark:hover:bg-[#111B20] hover:text-[#0F766E] dark:hover:text-[#66D6CB] disabled:opacity-30"
                    >
                      <ArrowUp className="h-4 w-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={index === questions.length - 1}
                      onClick={() => void handleMove(index, 1)}
                      aria-label={`Move question ${index + 1} down`}
                      className="p-2 rounded-sm text-[#5A6870] dark:text-[#A6B1B6] hover:bg-[#F4F5EF] dark:hover:bg-[#111B20] hover:text-[#0F766E] dark:hover:text-[#66D6CB] disabled:opacity-30"
                    >
                      <ArrowDown className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 text-sm">
                  {q.options.map((opt, optIdx) => {
                    const isCorrect = optIdx === q.correctOptionIndex;
                    return (
                      <div
                        key={optIdx}
                        className={`rounded-sm border px-3 py-2 leading-snug ${
                          isCorrect
                            ? 'border-[#3F6212] dark:border-[#B9D96B] bg-[#B9D96B]/20 dark:bg-[#B9D96B]/12 text-[#3F6212] dark:text-[#B9D96B] font-semibold'
                            : 'border-[#111B20]/12 dark:border-[#75838A]/25 bg-[#F4F5EF] dark:bg-[#111B20] text-[#111B20] dark:text-[#E8E8DE]'
                        }`}
                      >
                        <span className="font-mono text-xs mr-1.5">
                          {String.fromCharCode(65 + optIdx)}.
                        </span>
                        {opt}
                        {isCorrect && <span className="ml-2 font-sans text-xs font-semibold">(Correct key)</span>}
                      </div>
                    );
                  })}
                </div>

                {q.explanation && (
                  <p className="text-xs text-[#3E4D54] dark:text-[#A6B1B6] bg-[#F4F5EF] dark:bg-[#111B20] border border-[#111B20]/10 dark:border-[#75838A]/20 rounded-sm px-3 py-2">
                    <span className="font-semibold text-[#0F766E] dark:text-[#66D6CB]">Explanation:</span>{' '}
                    {q.explanation}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[#111B20]/10 dark:border-[#75838A]/20">
                  <button
                    type="button"
                    onClick={() => loadForEdit(q)}
                    className="min-h-[36px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-xs font-semibold text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] dark:hover:border-[#66D6CB] transition-colors"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDuplicate(q.id)}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-xs font-medium text-[#111B20] dark:text-[#E8E8DE] hover:border-[#0F766E] dark:hover:border-[#66D6CB] transition-colors"
                  >
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    Duplicate
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveToBank(q)}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-sm border border-[#0F766E]/35 dark:border-[#66D6CB]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-xs font-medium text-[#0F766E] dark:text-[#66D6CB] hover:bg-[#0F766E]/10 dark:hover:bg-[#66D6CB]/10 transition-colors"
                  >
                    <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
                    Save to Bank
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setDisputeTarget({
                        question: q,
                        questionNumber: index + 1,
                      })
                    }
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-sm border border-amber-600/35 bg-amber-50/80 dark:border-amber-400/35 dark:bg-amber-950/30 px-3 text-xs font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-950/50 transition-colors"
                  >
                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                    {q.isDisregarded ? 'Restore / Dispute' : 'Dispute / Disregard'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(q.id)}
                    className="ml-auto inline-flex min-h-[36px] items-center gap-1 rounded-sm border border-rose-500/35 bg-[#F4F5EF] dark:bg-[#111B20] px-3 text-xs font-medium text-rose-700 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Delete
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      {/* Examination Preview Modal */}
      {previewOpen && questions[previewIdx] && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#111B20]/70 dark:bg-[#0C1317]/80 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Examination preview"
        >
          <div className="w-full max-w-2xl rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-white dark:bg-[#172329] p-6 space-y-5 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#111B20]/12 dark:border-[#75838A]/25 pb-3.5">
              <div>
                <p className="type-eyebrow text-[#0F766E] dark:text-[#66D6CB]">
                  Participant view preview
                </p>
                <h3 className="type-card-title text-[#111B20] dark:text-[#E8E8DE] mt-0.5">
                  {quiz.title}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPreviewOpen(false)}
                aria-label="Close examination preview"
                className="p-2 rounded-sm text-[#5A6870] dark:text-[#93A0A6] hover:bg-[#F4F5EF] dark:hover:bg-[#111B20] hover:text-[#111B20] dark:hover:text-[#E8E8DE]"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <div className="space-y-4">
              <div className="flex items-center justify-between text-xs font-mono text-[#5A6870] dark:text-[#93A0A6] tabular-nums">
                <span>
                  Question {previewIdx + 1} of {questions.length}
                </span>
                <span>
                  {questions[previewIdx].marks} marks · {questions[previewIdx].timerSeconds}s
                </span>
              </div>
              <p className="type-quiz-question text-[#111B20] dark:text-[#E8E8DE]">
                {questions[previewIdx].stem}
              </p>
              {questions[previewIdx].imageUrl && (
                <img
                  src={questions[previewIdx].imageUrl}
                  alt="Clinical reference"
                  referrerPolicy="no-referrer"
                  className="max-h-56 rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/30 object-contain"
                />
              )}
              <div className="space-y-2.5">
                {questions[previewIdx].options.map((opt, i) => (
                  <div
                    key={i}
                    className="type-quiz-option min-h-[50px] flex items-center rounded-sm border border-[#111B20]/15 dark:border-[#75838A]/35 bg-[#F4F5EF] dark:bg-[#111B20] px-4 py-3 text-[#111B20] dark:text-[#E8E8DE]"
                  >
                    <span className="mr-3 font-mono text-xs font-semibold text-[#0F766E] dark:text-[#66D6CB]">
                      {String.fromCharCode(65 + i)}.
                    </span>
                    {opt}
                  </div>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-[#111B20]/12 dark:border-[#75838A]/25 pt-4">
              <button
                type="button"
                disabled={previewIdx === 0}
                onClick={() => setPreviewIdx((i) => Math.max(0, i - 1))}
                className="min-h-[42px] rounded-sm border border-[#111B20]/20 dark:border-[#75838A]/40 bg-[#F4F5EF] dark:bg-[#111B20] px-4 text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE] disabled:opacity-40"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={previewIdx >= questions.length - 1}
                onClick={() => setPreviewIdx((i) => Math.min(questions.length - 1, i + 1))}
                className="min-h-[42px] rounded-sm bg-[#B9D96B] px-4 text-sm font-bold text-[#111B20] hover:bg-[#66D6CB] disabled:opacity-40"
              >
                Next question
              </button>
            </div>
          </div>
        </div>
      )}

      {disputeTarget && (
        <QuestionDisputeModal
          quizId={quiz.id}
          question={disputeTarget.question}
          questionNumber={disputeTarget.questionNumber}
          quizCompleted={quiz.status === 'COMPLETED' || quiz.status === 'ARCHIVED'}
          onClose={() => setDisputeTarget(null)}
          onResolved={(_mode, message) => {
            onFeedback('success', message);
            onDisputeResolved?.();
            void onRefresh();
          }}
        />
      )}
    </div>
  );
}
