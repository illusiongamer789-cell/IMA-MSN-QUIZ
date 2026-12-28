import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Ban, CheckCircle2, RotateCcw, X } from 'lucide-react';
import type { QuestionWithKey } from '../../../shared/types';
import {
  resolveQuestionDispute,
  type ResolveQuestionDisputeParams,
} from '../../services/liveQuizService';

export interface QuestionDisputeModalProps {
  quizId: string;
  question: QuestionWithKey;
  questionNumber: number;
  quizCompleted?: boolean;
  onClose: () => void;
  onResolved: (mode: 'DISREGARD' | 'RESTORE' | 'UPDATE_KEY', message: string) => void;
}

type DisputeTab = 'UPDATE_KEY' | 'DISREGARD' | 'RESTORE';

export function QuestionDisputeModal({
  quizId,
  question,
  questionNumber,
  quizCompleted = false,
  onClose,
  onResolved,
}: QuestionDisputeModalProps) {
  const isAlreadyDisregarded = Boolean(question.isDisregarded);
  const [activeTab, setActiveTab] = useState<DisputeTab>(
    isAlreadyDisregarded ? 'RESTORE' : 'UPDATE_KEY'
  );
  const [correctOptionIndex, setCorrectOptionIndex] = useState<number>(question.correctOptionIndex);
  const [stem, setStem] = useState<string>(question.stem);
  const [options, setOptions] = useState<string[]>([...question.options]);
  const [explanation, setExplanation] = useState<string>(question.explanation ?? '');
  const [disputeNote, setDisputeNote] = useState<string>(question.disputeNote ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (activeTab === 'UPDATE_KEY') {
      if (stem.trim().length < 3) {
        setError('Question text must be at least 3 characters.');
        return;
      }
      const cleanedOptions = options.map((o) => o.trim());
      if (cleanedOptions.some((o) => !o)) {
        setError('All answer options must be non-empty.');
        return;
      }
    }

    setSaving(true);
    try {
      const payload: ResolveQuestionDisputeParams = {
        quizId,
        questionId: question.id,
        mode: activeTab,
        disputeNote: disputeNote.trim(),
        ...(activeTab === 'UPDATE_KEY'
          ? {
              correctOptionIndex,
              stem: stem.trim(),
              options: options.map((o) => o.trim()),
              explanation: explanation.trim(),
            }
          : {}),
      };

      await resolveQuestionDispute(payload);

      const message =
        activeTab === 'DISREGARD'
          ? `Q${questionNumber} disregarded from scoring. Live scores and rankings have been recalculated.`
          : activeTab === 'RESTORE'
            ? `Q${questionNumber} restored into scoring. Live scores and rankings have been recalculated.`
            : `Q${questionNumber} updated (correct answer: Option ${String.fromCharCode(65 + correctOptionIndex)}). Existing responses were re-graded and rankings updated.`;

      onResolved(activeTab, message);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save dispute resolution.');
    } finally {
      setSaving(false);
    }
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-[70] flex items-end justify-center bg-[#111B20]/70 p-0 sm:items-center sm:p-4 backdrop-blur-sm dark:bg-[#0C1317]/80"
      role="dialog"
      aria-modal="true"
      aria-labelledby="question-dispute-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="flex max-h-[92vh] w-full max-w-xl flex-col overflow-hidden rounded-t-sm sm:rounded-sm border border-[#111B20]/20 bg-white shadow-2xl dark:border-[#75838A]/40 dark:bg-[#172329]">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#111B20]/15 bg-[#EAECE4] px-4 py-3.5 sm:px-5 dark:border-[#75838A]/30 dark:bg-[#0C1317]">
          <div className="min-w-0 space-y-0.5">
            <p className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Resolve Dispute · Q{questionNumber}
            </p>
            <h2
              id="question-dispute-modal-title"
              className="text-base font-bold text-[#111B20] sm:text-lg dark:text-[#E8E8DE]"
            >
              Change question or disregard from scoring
            </h2>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close dispute dialog"
            className="shrink-0 rounded-sm p-1.5 text-[#5A6870] hover:bg-white hover:text-[#111B20] dark:text-[#93A0A6] dark:hover:bg-[#172329] dark:hover:text-[#E8E8DE]"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="flex flex-1 flex-col overflow-hidden">
          <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
            {quizCompleted && (
              <div className="rounded-sm border border-amber-500/40 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-400/40 dark:bg-amber-950/30 dark:text-amber-200">
                After resolving this dispute, open <strong>Readiness &amp; final results</strong>{' '}
                and regenerate the final result sheet so exported rankings reflect the updated
                points.
              </div>
            )}

            {/* Mode selector */}
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setActiveTab('UPDATE_KEY')}
                className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-sm border px-3 text-xs font-semibold transition-colors ${
                  activeTab === 'UPDATE_KEY'
                    ? 'border-[#0F766E] bg-[#0F766E] text-white dark:border-[#66D6CB] dark:bg-[#66D6CB] dark:text-[#111B20]'
                    : 'border-[#111B20]/20 bg-[#F4F5EF] text-[#111B20] hover:border-[#0F766E] dark:border-[#75838A]/35 dark:bg-[#111B20] dark:text-[#E8E8DE]'
                }`}
              >
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Change answer / edit
              </button>

              {isAlreadyDisregarded ? (
                <button
                  type="button"
                  onClick={() => setActiveTab('RESTORE')}
                  className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-sm border px-3 text-xs font-semibold transition-colors ${
                    activeTab === 'RESTORE'
                      ? 'border-[#3F6212] bg-[#B9D96B] text-[#111B20]'
                      : 'border-[#111B20]/20 bg-[#F4F5EF] text-[#111B20] hover:border-[#3F6212] dark:border-[#75838A]/35 dark:bg-[#111B20] dark:text-[#E8E8DE]'
                  }`}
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Restore to scoring
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setActiveTab('DISREGARD')}
                  className={`flex min-h-[42px] items-center justify-center gap-1.5 rounded-sm border px-3 text-xs font-semibold transition-colors ${
                    activeTab === 'DISREGARD'
                      ? 'border-rose-600 bg-rose-600 text-white'
                      : 'border-rose-500/35 bg-rose-50/70 text-rose-800 hover:bg-rose-100 dark:border-rose-400/35 dark:bg-rose-950/25 dark:text-rose-200'
                  }`}
                >
                  <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Disregard question
                </button>
              )}
            </div>

            {activeTab === 'UPDATE_KEY' && (
              <div className="space-y-3.5">
                <p className="text-xs leading-relaxed text-[#3E4D54] dark:text-[#A6B1B6]">
                  All existing responses for this question will be re-graded automatically using the
                  updated answer key and rankings will adjust right away.
                </p>

                <div>
                  <label
                    htmlFor="dispute-stem"
                    className="block text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]"
                  >
                    Question text
                  </label>
                  <textarea
                    id="dispute-stem"
                    rows={3}
                    value={stem}
                    onChange={(e) => setStem(e.target.value)}
                    className="mt-1 w-full rounded-sm border border-[#111B20]/20 bg-[#F4F5EF] p-2.5 text-sm leading-relaxed text-[#111B20] focus:border-[#0F766E] focus:outline-none dark:border-[#75838A]/35 dark:bg-[#111B20] dark:text-[#E8E8DE] dark:focus:border-[#66D6CB]"
                  />
                </div>

                <div className="space-y-2">
                  <span className="block text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]">
                    Options (select the correct answer key)
                  </span>
                  {options.map((opt, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="disputeCorrectOption"
                        aria-label={`Mark Option ${String.fromCharCode(65 + idx)} as correct`}
                        checked={correctOptionIndex === idx}
                        onChange={() => setCorrectOptionIndex(idx)}
                        className="h-4 w-4 shrink-0 accent-[#0F766E] dark:accent-[#B9D96B]"
                      />
                      <span
                        className={`w-5 shrink-0 font-mono text-xs font-bold ${
                          correctOptionIndex === idx
                            ? 'text-[#3F6212] dark:text-[#B9D96B]'
                            : 'text-[#5A6870] dark:text-[#93A0A6]'
                        }`}
                      >
                        {String.fromCharCode(65 + idx)}.
                      </span>
                      <input
                        type="text"
                        value={opt}
                        onChange={(e) => {
                          const next = [...options];
                          next[idx] = e.target.value;
                          setOptions(next);
                        }}
                        className="min-h-[38px] flex-1 rounded-sm border border-[#111B20]/20 bg-[#F4F5EF] px-2.5 text-xs sm:text-sm text-[#111B20] focus:border-[#0F766E] focus:outline-none dark:border-[#75838A]/35 dark:bg-[#111B20] dark:text-[#E8E8DE] dark:focus:border-[#66D6CB]"
                      />
                    </div>
                  ))}
                </div>

                <div>
                  <label
                    htmlFor="dispute-explanation"
                    className="block text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]"
                  >
                    Explanation (optional)
                  </label>
                  <textarea
                    id="dispute-explanation"
                    rows={2}
                    value={explanation}
                    onChange={(e) => setExplanation(e.target.value)}
                    className="mt-1 w-full rounded-sm border border-[#111B20]/20 bg-[#F4F5EF] p-2.5 text-xs sm:text-sm text-[#111B20] focus:border-[#0F766E] focus:outline-none dark:border-[#75838A]/35 dark:bg-[#111B20] dark:text-[#E8E8DE] dark:focus:border-[#66D6CB]"
                  />
                </div>
              </div>
            )}

            {activeTab === 'DISREGARD' && (
              <div className="rounded-sm border border-rose-500/35 bg-rose-50/70 p-3.5 text-xs leading-relaxed text-rose-900 space-y-1.5 dark:border-rose-400/35 dark:bg-rose-950/25 dark:text-rose-100">
                <p className="font-semibold">This question will be excluded from all scores.</p>
                <p>
                  Points awarded or deducted for Q{questionNumber} will be removed, and the total
                  possible marks will decrease by {question.marks}. Participant responses are kept
                  so you can restore this question later if needed.
                </p>
              </div>
            )}

            {activeTab === 'RESTORE' && (
              <div className="rounded-sm border border-[#3F6212]/35 bg-[#B9D96B]/18 p-3.5 text-xs leading-relaxed text-[#111B20] space-y-1.5 dark:border-[#B9D96B]/35 dark:bg-[#B9D96B]/10 dark:text-[#E8E8DE]">
                <p className="font-semibold">Restore Q{questionNumber} back into scoring.</p>
                <p>
                  Saved participant responses for this question will count toward total scores and
                  rankings again (+{question.marks} marks).
                </p>
              </div>
            )}

            <div>
              <label
                htmlFor="dispute-note"
                className="block text-xs font-semibold text-[#3E4D54] dark:text-[#C5CFD4]"
              >
                Dispute reason / note (optional)
              </label>
              <input
                id="dispute-note"
                type="text"
                maxLength={500}
                value={disputeNote}
                onChange={(e) => setDisputeNote(e.target.value)}
                placeholder="e.g., Ambiguous wording, updated guideline, two valid options"
                className="mt-1 min-h-[40px] w-full rounded-sm border border-[#111B20]/20 bg-[#F4F5EF] px-3 text-xs sm:text-sm text-[#111B20] placeholder:text-[#5A6870] focus:border-[#0F766E] focus:outline-none dark:border-[#75838A]/35 dark:bg-[#111B20] dark:text-[#E8E8DE] dark:placeholder:text-[#75838A] dark:focus:border-[#66D6CB]"
              />
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-sm border border-rose-500/40 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-800 dark:bg-rose-950/35 dark:text-rose-200"
              >
                {error}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-2.5 border-t border-[#111B20]/15 bg-[#F4F5EF] px-4 py-3 sm:px-5 dark:border-[#75838A]/30 dark:bg-[#0C1317]">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="min-h-[40px] rounded-sm border border-[#111B20]/20 bg-white px-4 text-xs sm:text-sm font-semibold text-[#111B20] hover:border-[#0F766E] disabled:opacity-50 dark:border-[#75838A]/40 dark:bg-[#172329] dark:text-[#E8E8DE]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className={`min-h-[40px] rounded-sm px-4 text-xs sm:text-sm font-semibold transition-colors disabled:opacity-50 ${
                activeTab === 'DISREGARD'
                  ? 'bg-rose-600 text-white hover:bg-rose-500'
                  : 'bg-[#B9D96B] text-[#111B20] hover:bg-[#66D6CB]'
              }`}
            >
              {saving
                ? 'Updating scores...'
                : activeTab === 'DISREGARD'
                  ? 'Disregard & recalculate'
                  : activeTab === 'RESTORE'
                    ? 'Restore & recalculate'
                    : 'Save & re-grade'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
