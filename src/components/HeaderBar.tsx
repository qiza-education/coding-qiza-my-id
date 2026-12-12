import { BookOpen, Coins, Compass, Gamepad2, HelpCircle, Layers, Lock, School } from 'lucide-react';
import type { StudentProfile } from '../types/blocks';

interface HeaderBarProps {
  student: StudentProfile | null;
  isDemo: boolean;
  activeMode: 'missions' | 'studio';
  currentLevelId: number;
  currentMissionNumber: number;
  completedCount: number;
  portalUrl?: string;
  onChangeMode: (mode: 'missions' | 'studio') => void;
  onOpenCatalog: () => void;
  onOpenScratchBridge: () => void;
  onOpenTutorial: () => void;
  onOpenAuthModal: () => void;
}

export function HeaderBar({
  student,
  isDemo,
  activeMode,
  currentLevelId,
  currentMissionNumber,
  completedCount,
  portalUrl = 'https://qiza.my.id',
  onChangeMode,
  onOpenCatalog,
  onOpenScratchBridge,
  onOpenTutorial,
  onOpenAuthModal,
}: HeaderBarProps) {
  const isFramed = typeof window !== 'undefined' && window.self !== window.top;
  const isPro = student?.plan === 'PRO_AKTIF';

  return (
    <header className="bg-white border-b border-slate-200 px-4 lg:px-6 h-14 flex items-center justify-between gap-4 shrink-0">
      {/* Zone 1: Brand + Mode Tabs */}
      <div className="flex items-center gap-4 shrink-0">
        <div className="flex items-center gap-2.5 shrink-0">
          <div className="w-9 h-9 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-center overflow-hidden shrink-0">
            <img
              src="/assets/aistudio/Logo-QIZA_70dd00ab.png"
              alt="Logo QIZA Education"
              referrerPolicy="no-referrer"
              className="w-7 h-7 object-contain"
            />
          </div>
          <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
            QIZA Coding
          </span>
        </div>

        {/* Mode Switcher: Misi Belajar vs Studio Game */}
        <div className="flex items-center gap-1.5 bg-slate-100 p-1 rounded-xl border border-slate-200">
          <button
            type="button"
            onClick={() => onChangeMode('missions')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer whitespace-nowrap ${
              activeMode === 'missions'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Misi Belajar
          </button>
          <button
            type="button"
            onClick={() => onChangeMode('studio')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap text-white ${
              activeMode === 'studio'
                ? 'bg-blue-700 ring-2 ring-blue-300 shadow-sm'
                : 'bg-[#1E73BE] hover:bg-blue-700 shadow-xs'
            }`}
          >
            <Gamepad2 className="w-3.5 h-3.5" />
            <span>Studio Game</span>
            {!isPro && <Lock className="w-3 h-3 text-amber-300" />}
          </button>
        </div>
      </div>

      {/* Zone 2: Concise Visual Navigation */}
      <nav className="hidden md:flex items-center gap-5 min-w-0">
        {activeMode === 'missions' && (
          <>
            <button
              type="button"
              data-tour="btn-catalog"
              onClick={onOpenCatalog}
              className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-700 hover:text-blue-600 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Layers className="w-4 h-4 text-blue-600" />
              <span>
                Level {currentLevelId}/10 · Misi {currentMissionNumber}/3
              </span>
              <span className="text-xs font-medium text-slate-400">({completedCount} selesai)</span>
            </button>

            <button
              type="button"
              onClick={onOpenTutorial}
              className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-700 hover:text-blue-600 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <HelpCircle className="w-4 h-4 text-emerald-600" />
              <span>Panduan</span>
            </button>

            <button
              type="button"
              onClick={onOpenScratchBridge}
              className="inline-flex items-center gap-1.5 text-sm font-bold text-slate-700 hover:text-orange-600 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Compass className="w-4 h-4 text-orange-500" />
              <span>Scratch</span>
            </button>
          </>
        )}

        {student && (
          <div className="hidden xl:flex items-center gap-2 text-xs text-slate-500 border-l border-slate-200 pl-5 truncate">
            <span className="font-semibold text-slate-800 truncate max-w-[130px]">{student.name}</span>
            <span aria-hidden="true">·</span>
            <span className={isPro ? 'text-blue-700 font-semibold' : 'text-amber-700 font-semibold'}>
              {isPro ? 'QIZA PRO' : 'FREE_TRIAL'}
            </span>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1 font-mono font-bold text-amber-700 tabular-nums">
              <Coins className="w-3.5 h-3.5 text-amber-500" />
              {student.credits} Kredit
            </span>
            {isDemo && (
              <>
                <span aria-hidden="true">·</span>
                <span>Latihan</span>
              </>
            )}
          </div>
        )}
      </nav>

      {/* Zone 3: Primary Action */}
      <div className="flex items-center gap-2 shrink-0">
        {activeMode === 'missions' && (
          <button
            type="button"
            onClick={onOpenCatalog}
            className="md:hidden inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Lvl {currentLevelId}</span>
          </button>
        )}

        {student ? (
          <a
            href={portalUrl}
            target={isFramed ? '_blank' : undefined}
            rel={isFramed ? 'noopener noreferrer' : undefined}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-[#1E73BE] rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap shrink-0"
          >
            <School className="w-3.5 h-3.5" />
            <span>Ke Ruang Kelas</span>
          </a>
        ) : (
          <button
            type="button"
            onClick={onOpenAuthModal}
            className="px-4 py-2 text-xs font-bold text-white bg-[#F28C38] rounded-lg hover:bg-orange-600 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Masuk
          </button>
        )}
      </div>
    </header>
  );
}
