import React from 'react';
import { motion } from 'motion/react';
import { ArrowRight, CheckCircle2, Info, ShieldCheck } from 'lucide-react';
import type { AppRoute } from '../hooks/useRouter';

interface FairplayPageProps {
  onNavigate: (route: AppRoute) => void;
}

const FAIRPLAY_RULES: Array<{ title: string; detail: string }> = [
  {
    title: 'Play solo',
    detail: 'Answer on your own — no teaming up or getting help during a quiz.',
  },
  {
    title: 'One account, one screen',
    detail: 'Use your own registered account on a single device and tab at a time.',
  },
  {
    title: 'Stay in the quiz tab',
    detail: 'Keep the quiz open and avoid switching tabs, minimizing, or leaving fullscreen.',
  },
  {
    title: 'No lookups or AI tools',
    detail: 'Keep notes, textbooks, search engines, and AI apps closed until the quiz ends.',
  },
  {
    title: 'Keep questions private',
    detail: 'Do not copy, screenshot, record, or share quiz questions with others.',
  },
  {
    title: 'Respect the timer',
    detail: 'Submit within the countdown and do not try to bypass quiz controls.',
  },
  {
    title: 'Glitch? Tell us',
    detail: 'If your internet drops or something looks wrong, let us know right away.',
  },
];

export function FairplayPage({ onNavigate }: FairplayPageProps) {
  return (
    <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-10 sm:px-6 lg:px-8 space-y-8">
      {/* Header */}
      <motion.section
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
        className="relative overflow-hidden rounded-sm border border-[#111B20]/15 bg-white p-6 sm:p-10 shadow-sm dark:border-[#75838A]/30 dark:bg-[#0C1317]"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-[#0F766E] via-[#66D6CB] to-[#B9D96B]"
        />
        <div className="max-w-3xl space-y-3">
          <p className="inline-flex items-center gap-1.5 type-eyebrow text-[#0F766E] dark:text-[#66D6CB]">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Quizzes Only</span>
          </p>
          <h1 className="type-page-title text-[#111B20] dark:text-[#E8E8DE]">
            FAIRPLAY POLICY
          </h1>
          <p className="type-body text-[#3E4D54] dark:text-[#A6B1B6]">
            Simple ground rules to keep every quiz fair for everyone. Short, clear, and strictly
            for <strong>quiz events only</strong> — not webinars or offline events.
          </p>
        </div>
      </motion.section>

      {/* Rules List */}
      <section
        aria-label="Quiz fairplay rules"
        className="mx-auto w-full max-w-4xl rounded-sm border border-[#111B20]/15 bg-white p-6 sm:p-8 shadow-sm dark:border-[#75838A]/30 dark:bg-[#172329]"
      >
        <ol className="divide-y divide-[#111B20]/10 dark:divide-[#75838A]/20">
          {FAIRPLAY_RULES.map((rule, index) => (
            <li key={rule.title} className="flex items-start gap-4 py-4 first:pt-0 last:pb-0">
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-[#0F766E]/10 font-mono text-xs font-bold text-[#0F766E] dark:bg-[#66D6CB]/15 dark:text-[#66D6CB]">
                {index + 1}
              </span>
              <div className="min-w-0 space-y-0.5">
                <h2 className="text-sm font-semibold text-[#111B20] dark:text-[#E8E8DE]">
                  {rule.title}
                </h2>
                <p className="text-sm leading-relaxed text-[#3E4D54] dark:text-[#A6B1B6]">
                  {rule.detail}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </section>

      {/* Quick Scope & Review Notes */}
      <section className="mx-auto grid w-full max-w-4xl grid-cols-1 gap-4 md:grid-cols-2">
        <div className="rounded-sm border border-[#0F766E]/25 bg-[#0F766E]/5 p-5 space-y-2 dark:border-[#66D6CB]/30 dark:bg-[#66D6CB]/10">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#0F766E] dark:text-[#66D6CB]">
            <Info className="h-4 w-4 shrink-0" aria-hidden="true" />
            <h2>Where this applies</h2>
          </div>
          <p className="text-sm leading-relaxed text-[#3E4D54] dark:text-[#A6B1B6]">
            These rules and quiz checks apply <strong>only to quizzes</strong>. Webinars and
            offline events do not use fairplay monitoring or quiz consent forms.
          </p>
        </div>

        <div className="rounded-sm border border-[#3F6212]/25 bg-[#B9D96B]/15 p-5 space-y-2 dark:border-[#B9D96B]/30 dark:bg-[#B9D96B]/10">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#3F6212] dark:text-[#B9D96B]">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <h2>How reviews work</h2>
          </div>
          <p className="text-sm leading-relaxed text-[#3E4D54] dark:text-[#A6B1B6]">
            Repeated flags are always looked at by a real person before any final action — an
            accidental drop will never automatically decide your result.
          </p>
        </div>
      </section>

      {/* Contact CTA */}
      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-4 rounded-sm border border-[#111B20]/15 bg-[#EAECE4] px-6 py-4 dark:border-[#75838A]/25 dark:bg-[#0C1317]">
        <p className="text-sm text-[#3E4D54] dark:text-[#A6B1B6]">
          Questions about a rule or a flagged quiz attempt?
        </p>
        <button
          type="button"
          onClick={() => onNavigate('/contact')}
          className="inline-flex min-h-[40px] items-center gap-1.5 rounded-sm bg-[#B9D96B] px-4 text-sm font-semibold text-[#111B20] hover:bg-[#66D6CB] transition-colors"
        >
          <span>Contact Us</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </main>
  );
}
