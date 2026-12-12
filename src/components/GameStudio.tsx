import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Blocks,
  Coins,
  FolderOpen,
  Gamepad2,
  Heart,
  Maximize2,
  Minimize2,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { GAME_TEMPLATES } from '../data/gameTemplates';
import {
  BACKDROP_META,
  cloneGameBlockTree,
  createGameBlockInstance,
  GAME_BLOCK_CATEGORIES,
  GAME_BLOCK_DEFINITIONS,
  getGameBlockDefinition,
  getGameCategoryMeta,
  SPRITE_CATALOG,
} from '../engine/gameBlockRegistry';
import { createInitialGameRuntimeState, GameEngineSession } from '../engine/gameRunner';
import { playBlockSound, unlockAudioContext } from '../engine/soundEffects';
import type {
  BackdropId,
  GameBlockCategory,
  GameBlockInstance,
  GameBlockType,
  GameKeyName,
  GameParamValue,
  GameProjectData,
  GameRuntimeState,
  GameSpriteConfig,
  GameTemplateDefinition,
  SavedGameSummary,
  SpriteCharacterKind,
} from '../types/gameStudio';
import { CreditConfirmModal } from './CreditConfirmModal';
import { GameSpriteIcon } from './GameSpriteIcon';
import { GameTemplateModal } from './GameTemplateModal';

interface GameStudioProps {
  studentCredits: number;
  portalUrl: string;
  muted: boolean;
  onToggleMute: () => void;
  sessionToken: string | null;
  onCreditsUpdated: (newCredits: number, nextSessionToken?: string) => void;
}

function insertBlockIntoTree(
  list: GameBlockInstance[],
  newBlk: GameBlockInstance,
  containerId: string | null
): GameBlockInstance[] {
  if (!containerId) {
    return [...list, newBlk];
  }
  return list.map((item) => {
    if (item.id === containerId) {
      return {
        ...item,
        children: [...(item.children ?? []), newBlk],
      };
    }
    if (item.children) {
      return {
        ...item,
        children: insertBlockIntoTree(item.children, newBlk, containerId),
      };
    }
    return item;
  });
}

function updateParamInTree(
  list: GameBlockInstance[],
  blockId: string,
  key: string,
  value: GameParamValue
): GameBlockInstance[] {
  return list.map((item) => {
    if (item.id === blockId) {
      return { ...item, params: { ...item.params, [key]: value } };
    }
    if (item.children) {
      return { ...item, children: updateParamInTree(item.children, blockId, key, value) };
    }
    return item;
  });
}

function deleteBlockInTree(list: GameBlockInstance[], blockId: string): GameBlockInstance[] {
  return list
    .filter((item) => item.id !== blockId)
    .map((item) =>
      item.children ? { ...item, children: deleteBlockInTree(item.children, blockId) } : item
    );
}

function moveBlockInTree(
  list: GameBlockInstance[],
  blockId: string,
  dir: 'up' | 'down'
): GameBlockInstance[] {
  const idx = list.findIndex((b) => b.id === blockId);
  if (idx !== -1) {
    const nextIdx = dir === 'up' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= list.length) return list;
    const copy = [...list];
    const [removed] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, removed);
    return copy;
  }
  return list.map((item) =>
    item.children ? { ...item, children: moveBlockInTree(item.children, blockId, dir) } : item
  );
}

function cloneProject(proj: GameProjectData): GameProjectData {
  return JSON.parse(JSON.stringify(proj)) as GameProjectData;
}

export function GameStudio({
  studentCredits,
  portalUrl,
  muted,
  onToggleMute,
  sessionToken,
  onCreditsUpdated,
}: GameStudioProps) {
  const [project, setProject] = useState<GameProjectData>(() =>
    cloneProject(GAME_TEMPLATES[0].project)
  );
  const [selectedSpriteId, setSelectedSpriteId] = useState<string>(
    () => GAME_TEMPLATES[0].project.sprites[0].id
  );
  const [selectedCategory, setSelectedCategory] = useState<GameBlockCategory>('kejadian');
  const [activeContainerId, setActiveContainerId] = useState<string | null>(
    () => GAME_TEMPLATES[0].project.sprites[0].scripts[0]?.id ?? null
  );
  const [runtimeState, setRuntimeState] = useState<GameRuntimeState>(() =>
    createInitialGameRuntimeState(GAME_TEMPLATES[0].project)
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);

  const [unlockedTemplates, setUnlockedTemplates] = useState<string[]>([]);
  const [savedGames, setSavedGames] = useState<SavedGameSummary[]>([]);
  const [showTemplateModal, setShowTemplateModal] = useState(false);
  const [showAddSpriteMenu, setShowAddSpriteMenu] = useState(false);
  const [saveSuccessToast, setSaveSuccessToast] = useState<string | null>(null);

  const [creditModal, setCreditModal] = useState<{
    open: boolean;
    actionType: 'save_game' | 'unlock_template';
    itemTitle: string;
    creditCost: number;
    pendingTemplate?: GameTemplateDefinition;
    isSubmitting: boolean;
    errorMessage?: string;
  }>({
    open: false,
    actionType: 'save_game',
    itemTitle: '',
    creditCost: 10,
    isSubmitting: false,
  });

  const engineRef = useRef<GameEngineSession | null>(null);

  const fetchStudioLibrary = useCallback(async () => {
    try {
      const headers: Record<string, string> = {};
      if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
      const res = await fetch('/api/studio/library', { headers });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        if (Array.isArray(data.unlockedTemplates)) {
          setUnlockedTemplates(data.unlockedTemplates);
        }
        if (Array.isArray(data.savedGames)) {
          setSavedGames(data.savedGames);
        }
      }
    } catch {
      // Non-blocking initial studio fetch
    }
  }, [sessionToken]);

  useEffect(() => {
    fetchStudioLibrary();
  }, [fetchStudioLibrary]);

  useEffect(() => {
    return () => {
      engineRef.current?.stop();
    };
  }, []);

  useEffect(() => {
    engineRef.current?.setMuted(muted);
  }, [muted]);

  // Reset stage preview when project changes while not playing
  useEffect(() => {
    if (!isPlaying) {
      setRuntimeState(createInitialGameRuntimeState(project));
    }
  }, [project, isPlaying]);

  useEffect(() => {
    if (!isMaximized) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMaximized(false);
      }
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [isMaximized]);

  // Global keyboard bindings while game is playing
  useEffect(() => {
    if (!isPlaying) return;

    const mapKey = (e: KeyboardEvent): GameKeyName | null => {
      switch (e.key) {
        case 'ArrowUp':
        case 'w':
        case 'W':
          return 'up';
        case 'ArrowDown':
        case 's':
        case 'S':
          return 'down';
        case 'ArrowLeft':
        case 'a':
        case 'A':
          return 'left';
        case 'ArrowRight':
        case 'd':
        case 'D':
          return 'right';
        case ' ':
          return 'space';
        default:
          return null;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const mapped = mapKey(e);
      if (!mapped) return;
      e.preventDefault();
      engineRef.current?.setKeyPressed(mapped, true);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const mapped = mapKey(e);
      if (!mapped) return;
      engineRef.current?.setKeyPressed(mapped, false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [isPlaying]);

  const activeSprite =
    project.sprites.find((sp) => sp.id === selectedSpriteId) ?? project.sprites[0];

  const handleStartGame = () => {
    unlockAudioContext();
    playBlockSound('klik', muted);
    engineRef.current?.stop();
    const engine = new GameEngineSession(project, muted, (nextState) => {
      setRuntimeState(nextState);
      if (nextState.status !== 'playing') {
        setIsPlaying(false);
      }
    });
    engineRef.current = engine;
    setIsPlaying(true);
    engine.start();
  };

  const handleStopGame = () => {
    engineRef.current?.stop();
    setIsPlaying(false);
  };

  const handleResetGame = () => {
    engineRef.current?.reset();
    setIsPlaying(false);
    setRuntimeState(createInitialGameRuntimeState(project));
  };

  const updateActiveSpriteScripts = (
    updater: (scripts: GameBlockInstance[]) => GameBlockInstance[]
  ) => {
    if (!activeSprite) return;
    setProject((prev) => ({
      ...prev,
      sprites: prev.sprites.map((sp) =>
        sp.id === activeSprite.id ? { ...sp, scripts: updater(sp.scripts) } : sp
      ),
    }));
  };

  const handleAddBlock = (type: GameBlockType) => {
    if (isPlaying) return;
    unlockAudioContext();
    playBlockSound('tambah_blok', muted);
    const def = getGameBlockDefinition(type);
    const newBlk = createGameBlockInstance(type);

    if (def?.isHatBlock) {
      updateActiveSpriteScripts((scripts) => [...scripts, newBlk]);
      setActiveContainerId(newBlk.id);
      return;
    }

    updateActiveSpriteScripts((scripts) => {
      if (activeContainerId) {
        return insertBlockIntoTree(scripts, newBlk, activeContainerId);
      }
      // If sprite has a hat block, insert into the first hat block automatically
      const firstHat = scripts.find((s) => s.type === 'on_start' || s.type === 'on_key');
      if (firstHat) {
        setActiveContainerId(firstHat.id);
        return insertBlockIntoTree(scripts, newBlk, firstHat.id);
      }
      return [...scripts, newBlk];
    });
    if (def?.isContainer) {
      setActiveContainerId(newBlk.id);
    }
  };

  const handleAddSprite = (kind: SpriteCharacterKind) => {
    if (isPlaying) return;
    const meta = SPRITE_CATALOG.find((c) => c.kind === kind) ?? SPRITE_CATALOG[0];
    const newSprite: GameSpriteConfig = {
      id: `sp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      name: meta.defaultName,
      kind: meta.kind,
      role: meta.defaultRole,
      x: 180,
      y: 130,
      dir: 0,
      visible: true,
      scripts: [
        createGameBlockInstance('on_start'),
      ],
    };
    setProject((prev) => ({
      ...prev,
      sprites: [...prev.sprites, newSprite],
    }));
    setSelectedSpriteId(newSprite.id);
    setActiveContainerId(newSprite.scripts[0]?.id ?? null);
    setShowAddSpriteMenu(false);
    playBlockSound('tambah_blok', muted);
  };

  const handleDeleteSprite = (spriteId: string) => {
    if (isPlaying || project.sprites.length <= 1) return;
    const remaining = project.sprites.filter((s) => s.id !== spriteId);
    setProject((prev) => ({ ...prev, sprites: remaining }));
    if (selectedSpriteId === spriteId && remaining[0]) {
      setSelectedSpriteId(remaining[0].id);
      setActiveContainerId(remaining[0].scripts[0]?.id ?? null);
    }
  };

  const handleSelectTemplate = (tpl: GameTemplateDefinition) => {
    const isPremiumLocked =
      tpl.tier === 'premium_credit' && !unlockedTemplates.includes(tpl.id);
    if (isPremiumLocked) {
      setCreditModal({
        open: true,
        actionType: 'unlock_template',
        itemTitle: tpl.title,
        creditCost: tpl.creditCost || 10,
        pendingTemplate: tpl,
        isSubmitting: false,
      });
      return;
    }

    handleStopGame();
    const cloned = cloneProject(tpl.project);
    setProject(cloned);
    setSelectedSpriteId(cloned.sprites[0]?.id ?? '');
    setActiveContainerId(cloned.sprites[0]?.scripts[0]?.id ?? null);
    setShowTemplateModal(false);
    playBlockSound('klik', muted);
  };

  const handleLoadSavedGame = (saved: SavedGameSummary) => {
    handleStopGame();
    const cloned = cloneProject(saved.project);
    cloned.id = saved.id;
    cloned.title = saved.title;
    setProject(cloned);
    setSelectedSpriteId(cloned.sprites[0]?.id ?? '');
    setActiveContainerId(cloned.sprites[0]?.scripts[0]?.id ?? null);
    setShowTemplateModal(false);
    playBlockSound('klik', muted);
  };

  const handleOpenSaveConfirm = () => {
    handleStopGame();
    setCreditModal({
      open: true,
      actionType: 'save_game',
      itemTitle: project.title || 'Game Kreasiku',
      creditCost: 10,
      isSubmitting: false,
    });
  };

  const handleConfirmCreditAction = async (finalTitle: string) => {
    setCreditModal((prev) => ({ ...prev, isSubmitting: true, errorMessage: undefined }));

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'QizaCodingClient',
    };
    if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;

    try {
      if (creditModal.actionType === 'unlock_template' && creditModal.pendingTemplate) {
        const tpl = creditModal.pendingTemplate;
        const res = await fetch('/api/studio/unlock-template', {
          method: 'POST',
          headers,
          body: JSON.stringify({ templateId: tpl.id }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          setCreditModal((prev) => ({
            ...prev,
            isSubmitting: false,
            errorMessage: data.message || 'Gagal membuka template game.',
          }));
          return;
        }
        if (typeof data.remainingCredits === 'number') {
          onCreditsUpdated(
            data.remainingCredits,
            typeof data.sessionToken === 'string' ? data.sessionToken : undefined
          );
        }
        if (Array.isArray(data.unlockedTemplates)) {
          setUnlockedTemplates(data.unlockedTemplates);
        } else {
          setUnlockedTemplates((prev) => Array.from(new Set([...prev, tpl.id])));
        }
        const cloned = cloneProject(tpl.project);
        setProject(cloned);
        setSelectedSpriteId(cloned.sprites[0]?.id ?? '');
        setActiveContainerId(cloned.sprites[0]?.scripts[0]?.id ?? null);
        setCreditModal((prev) => ({ ...prev, open: false, isSubmitting: false }));
        setShowTemplateModal(false);
        playBlockSound('menang', muted);
        setSaveSuccessToast(`Template "${tpl.title}" berhasil dibuka!`);
        window.setTimeout(() => setSaveSuccessToast(null), 3500);
        return;
      }

      // Save Game (10 credits per save)
      const payloadProject: GameProjectData = {
        ...project,
        title: finalTitle,
      };
      const res = await fetch('/api/studio/games/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ project: payloadProject }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setCreditModal((prev) => ({
          ...prev,
          isSubmitting: false,
          errorMessage: data.message || 'Gagal menyimpan game.',
        }));
        return;
      }
      if (typeof data.remainingCredits === 'number') {
        onCreditsUpdated(
          data.remainingCredits,
          typeof data.sessionToken === 'string' ? data.sessionToken : undefined
        );
      }
      if (data.savedGame) {
        const saved = data.savedGame as SavedGameSummary;
        setProject((prev) => ({ ...prev, id: saved.id, title: saved.title }));
        setSavedGames((prev) => [saved, ...prev.filter((g) => g.id !== saved.id)]);
      }
      setCreditModal((prev) => ({ ...prev, open: false, isSubmitting: false }));
      playBlockSound('menang', muted);
      setSaveSuccessToast(`Game "${finalTitle}" tersimpan (-10 Kredit)!`);
      window.setTimeout(() => setSaveSuccessToast(null), 3500);
    } catch {
      setCreditModal((prev) => ({
        ...prev,
        isSubmitting: false,
        errorMessage: 'Koneksi bermasalah saat menghubungi server.',
      }));
    }
  };

  const handleDPadPress = (key: GameKeyName, down: boolean) => {
    if (!isPlaying) return;
    engineRef.current?.setKeyPressed(key, down);
  };

  const renderBlockNode = (blk: GameBlockInstance, idx: number, listLen: number) => {
    const def = getGameBlockDefinition(blk.type);
    const catMeta = getGameCategoryMeta(def?.category ?? 'gerak');
    const isContainer = Boolean(def?.isContainer);
    const isActiveContainer = activeContainerId === blk.id;
    const parts = (def?.template ?? blk.type).split(/(\{[a-zA-Z0-9_]+\})/g);

    return (
      <div
        key={blk.id}
        className={`rounded-xl border shadow-xs transition-all ${
          isActiveContainer ? 'ring-2 ring-amber-300' : ''
        }`}
        style={{
          backgroundColor: catMeta.bgColor,
          borderColor: catMeta.borderColor,
        }}
      >
        <div
          onClick={() => isContainer && setActiveContainerId(blk.id)}
          className={`px-3 py-2 flex items-center justify-between gap-2 ${
            isContainer ? 'cursor-pointer' : ''
          }`}
        >
          <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-white min-w-0">
            {parts.map((part, pIdx) => {
              const match = part.match(/^\{([a-zA-Z0-9_]+)\}$/);
              if (!match) return <span key={pIdx}>{part}</span>;
              const paramKey = match[1];
              const paramDef = def?.params.find((p) => p.key === paramKey);
              const val = blk.params[paramKey] ?? paramDef?.defaultValue ?? '';
              if (!paramDef) return <span key={pIdx}>{String(val)}</span>;

              if (paramDef.type === 'select' && paramDef.options) {
                return (
                  <select
                    key={pIdx}
                    value={String(val)}
                    disabled={isPlaying}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) =>
                      updateActiveSpriteScripts((scripts) =>
                        updateParamInTree(scripts, blk.id, paramKey, e.target.value)
                      )
                    }
                    className="bg-white text-slate-900 rounded-md px-2 py-1 text-xs font-bold border border-black/15 cursor-pointer"
                  >
                    {paramDef.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                );
              }

              if (paramDef.type === 'number') {
                const numVal = Number(val);
                const step = paramDef.key === 'sec' ? 0.1 : paramDef.key === 'delta' ? 5 : 1;
                const minVal = paramDef.min ?? -100;
                const maxVal = paramDef.max ?? 500;
                return (
                  <span
                    key={pIdx}
                    onClick={(e) => e.stopPropagation()}
                    className="inline-flex items-center bg-white text-slate-900 rounded-md border border-black/15 overflow-hidden"
                  >
                    <button
                      type="button"
                      disabled={isPlaying || numVal <= minVal}
                      onClick={() =>
                        updateActiveSpriteScripts((scripts) =>
                          updateParamInTree(
                            scripts,
                            blk.id,
                            paramKey,
                            Math.max(minVal, Number((numVal - step).toFixed(2)))
                          )
                        )
                      }
                      className="px-1.5 py-1 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      aria-label={`Kurangi ${paramDef.label}`}
                    >
                      <Minus className="w-3 h-3" />
                    </button>
                    <span className="px-2 py-0.5 text-xs font-mono font-bold tabular-nums min-w-[26px] text-center">
                      {numVal}
                    </span>
                    <button
                      type="button"
                      disabled={isPlaying || numVal >= maxVal}
                      onClick={() =>
                        updateActiveSpriteScripts((scripts) =>
                          updateParamInTree(
                            scripts,
                            blk.id,
                            paramKey,
                            Math.min(maxVal, Number((numVal + step).toFixed(2)))
                          )
                        )
                      }
                      className="px-1.5 py-1 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                      aria-label={`Tambah ${paramDef.label}`}
                    >
                      <Plus className="w-3 h-3" />
                    </button>
                  </span>
                );
              }

              return (
                <input
                  key={pIdx}
                  type="text"
                  value={String(val)}
                  disabled={isPlaying}
                  maxLength={32}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) =>
                    updateActiveSpriteScripts((scripts) =>
                      updateParamInTree(scripts, blk.id, paramKey, e.target.value)
                    )
                  }
                  className="bg-white text-slate-900 rounded-md px-2 py-1 text-xs font-bold border border-black/15 w-28"
                />
              );
            })}
          </div>

          <div className="flex items-center gap-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              disabled={isPlaying || idx === 0}
              onClick={() =>
                updateActiveSpriteScripts((scripts) => moveBlockInTree(scripts, blk.id, 'up'))
              }
              className="p-1 rounded text-white/85 hover:text-white hover:bg-black/15 disabled:opacity-30 cursor-pointer"
              aria-label="Naikkan blok"
            >
              <ArrowUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={isPlaying || idx === listLen - 1}
              onClick={() =>
                updateActiveSpriteScripts((scripts) => moveBlockInTree(scripts, blk.id, 'down'))
              }
              className="p-1 rounded text-white/85 hover:text-white hover:bg-black/15 disabled:opacity-30 cursor-pointer"
              aria-label="Turunkan blok"
            >
              <ArrowDown className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={isPlaying}
              onClick={() => {
                if (activeContainerId === blk.id) setActiveContainerId(null);
                updateActiveSpriteScripts((scripts) => deleteBlockInTree(scripts, blk.id));
              }}
              className="p-1 rounded text-white/85 hover:text-white hover:bg-red-600/80 disabled:opacity-30 cursor-pointer"
              aria-label="Hapus blok"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {isContainer && (
          <div className="mx-2 mb-2 rounded-lg bg-black/15 p-2 space-y-1.5">
            {(blk.children ?? []).length === 0 ? (
              <button
                type="button"
                onClick={() => setActiveContainerId(blk.id)}
                className="w-full py-2 border border-dashed border-white/50 rounded-md text-[11px] font-semibold text-white/90 hover:bg-white/10 cursor-pointer"
              >
                + Klik di sini lalu pilih blok di kiri
              </button>
            ) : (
              (blk.children ?? []).map((child, cIdx) =>
                renderBlockNode(child, cIdx, (blk.children ?? []).length)
              )
            )}
          </div>
        )}
      </div>
    );
  };

  const blocksInCat = GAME_BLOCK_DEFINITIONS.filter((b) => b.category === selectedCategory);
  const currentCatMeta = getGameCategoryMeta(selectedCategory);
  const backdropStyle = BACKDROP_META[project.backdrop] ?? BACKDROP_META.meadow;

  return (
    <main className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[310px_minmax(0,1fr)_395px] xl:grid-cols-[330px_minmax(0,1fr)_430px] overflow-y-auto lg:overflow-hidden">
      {/* 1. LEFT: GAME BLOCK PALETTE */}
      <aside className="bg-white border-r border-slate-200 flex flex-col h-full min-h-[340px] lg:min-h-0 select-none">
        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Blocks className="w-4 h-4 text-blue-600 shrink-0" />
            <h2 className="font-display text-sm font-bold text-slate-900 truncate">
              Blok Game
            </h2>
          </div>
          <span className="text-[11px] font-bold text-slate-400">
            {activeSprite?.name}
          </span>
        </div>

        <div className="flex flex-1 min-h-0">
          <div className="w-[80px] bg-slate-50 border-r border-slate-200 p-2 flex flex-col gap-1.5 overflow-y-auto panel-scroll shrink-0">
            {GAME_BLOCK_CATEGORIES.map((cat) => {
              const isActive = selectedCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategory(cat.id)}
                  className={`flex flex-col items-center justify-center gap-1.5 px-1.5 py-2.5 rounded-xl text-[11px] font-bold transition-all cursor-pointer ${
                    isActive
                      ? 'bg-white text-slate-900 shadow-sm ring-2 ring-blue-500/30'
                      : 'text-slate-600 hover:bg-white/80'
                  }`}
                >
                  <span
                    className="w-7 h-7 rounded-full shadow-xs"
                    style={{ backgroundColor: cat.dotColor }}
                  />
                  <span className="leading-tight whitespace-nowrap">{cat.label}</span>
                </button>
              );
            })}
          </div>

          <div className="flex-1 p-3 overflow-y-auto panel-scroll space-y-2.5">
            <div className="text-xs font-bold text-slate-500">{currentCatMeta.label}</div>
            {blocksInCat.map((def) => (
              <button
                key={def.type}
                type="button"
                disabled={isPlaying}
                onClick={() => handleAddBlock(def.type)}
                style={{
                  backgroundColor: currentCatMeta.bgColor,
                  borderColor: currentCatMeta.borderColor,
                }}
                className="w-full text-left px-3 py-2.5 rounded-xl border text-xs font-bold text-white shadow-xs hover:brightness-105 active:scale-[0.99] transition-all flex items-center justify-between gap-2 disabled:opacity-50 cursor-pointer"
              >
                <span className="truncate">{def.label}</span>
                <Plus className="w-4 h-4 shrink-0" />
              </button>
            ))}
          </div>
        </div>
      </aside>

      {/* 2. CENTER: SPRITE SCRIPT WORKSPACE */}
      <section className="flex flex-col h-full min-h-[380px] lg:min-h-0 border-r border-slate-200 workspace-dots">
        <div className="bg-white px-4 py-2.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2">
            {isPlaying ? (
              <button
                type="button"
                onClick={handleStopGame}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold text-white bg-red-600 hover:bg-red-700 cursor-pointer"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleStartGame}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 shadow-xs cursor-pointer"
              >
                <Play className="w-3.5 h-3.5 fill-current" />
                <span>Mainkan</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleResetGame}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowTemplateModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5" />
              <span>Template / Game Saya</span>
            </button>

            <button
              type="button"
              onClick={handleOpenSaveConfirm}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold text-white bg-[#F28C38] hover:bg-orange-600 shadow-xs cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              <span>Simpan (10 Kredit)</span>
            </button>
          </div>
        </div>

        {saveSuccessToast && (
          <div className="mx-4 mt-3 px-3.5 py-2 rounded-xl bg-emerald-50 border border-emerald-200 text-xs font-bold text-emerald-800 flex items-center gap-2 shrink-0">
            <Sparkles className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{saveSuccessToast}</span>
          </div>
        )}

        <div className="flex-1 p-4 overflow-y-auto panel-scroll space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {activeSprite && <GameSpriteIcon kind={activeSprite.kind} className="w-6 h-6" />}
              <span className="font-display text-sm font-bold text-slate-900">
                Kode untuk: {activeSprite?.name}
              </span>
            </div>
            <span className="text-[11px] font-semibold text-slate-500">
              {project.title}
            </span>
          </div>

          {(activeSprite?.scripts ?? []).length === 0 ? (
            <div className="border-2 border-dashed border-slate-300 rounded-2xl p-8 text-center bg-white/70 space-y-2">
              <Gamepad2 className="w-8 h-8 text-slate-400 mx-auto" />
              <p className="text-xs font-bold text-slate-600">
                Belum ada blok untuk {activeSprite?.name}. Klik blok di sebelah kiri!
              </p>
            </div>
          ) : (
            <div className="space-y-2.5 max-w-xl">
              {(activeSprite?.scripts ?? []).map((blk, idx) =>
                renderBlockNode(blk, idx, activeSprite?.scripts.length ?? 0)
              )}
            </div>
          )}
        </div>
      </section>

      {/* 3. RIGHT: INTERACTIVE GAME STAGE + VIRTUAL D-PAD + SPRITE TRAY */}
      <aside className="bg-white flex flex-col h-full min-h-[440px] lg:min-h-0 overflow-y-auto panel-scroll">
        {/* Stage Header HUD */}
        <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1 text-xs font-mono font-bold text-slate-900 tabular-nums">
              <Coins className="w-3.5 h-3.5 text-amber-500" />
              Skor: {runtimeState.score}
            </span>
            <span className="inline-flex items-center gap-1 text-xs font-mono font-bold text-rose-600 tabular-nums">
              <Heart className="w-3.5 h-3.5 fill-rose-500 text-rose-500" />
              {runtimeState.lives}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <select
              aria-label="Latar Belakang Game"
              value={project.backdrop}
              disabled={isPlaying}
              onChange={(e) =>
                setProject((prev) => ({ ...prev, backdrop: e.target.value as BackdropId }))
              }
              className="text-xs font-bold text-slate-700 bg-slate-100 border border-slate-200 rounded-lg px-2 py-1 cursor-pointer"
            >
              {Object.entries(BACKDROP_META).map(([id, meta]) => (
                <option key={id} value={id}>
                  {meta.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={onToggleMute}
              className="p-1.5 rounded-lg bg-slate-100 text-slate-700 hover:bg-slate-200 cursor-pointer"
              aria-label={muted ? 'Nyalakan suara' : 'Bisukan suara'}
            >
              {muted ? <VolumeX className="w-4 h-4 text-slate-400" /> : <Volume2 className="w-4 h-4 text-blue-600" />}
            </button>

            <button
              type="button"
              onClick={() => setIsMaximized(true)}
              title="Perbesar Layar Game"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 text-xs font-bold cursor-pointer"
              aria-label="Perbesar Layar Game"
            >
              <Maximize2 className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Perbesar</span>
            </button>
          </div>
        </div>

        {/* Live 2D Stage Canvas */}
        <div className="p-3.5 space-y-3">
          <div
            className="relative w-full aspect-[360/260] rounded-2xl border border-slate-300 shadow-inner overflow-hidden select-none"
            style={{ background: backdropStyle.bgGradient }}
          >
            <div
              className="absolute inset-0 pointer-events-none"
              style={{
                backgroundImage: `linear-gradient(to right, ${backdropStyle.gridColor} 1px, transparent 1px), linear-gradient(to bottom, ${backdropStyle.gridColor} 1px, transparent 1px)`,
                backgroundSize: '36px 26px',
              }}
            />

            {runtimeState.sprites.map((sp) => {
              if (!sp.visible) return null;
              const isSelected = !isPlaying && sp.id === activeSprite?.id;
              return (
                <div
                  key={sp.id}
                  onClick={() => {
                    if (!isPlaying) {
                      setSelectedSpriteId(sp.id);
                      const matched = project.sprites.find((s) => s.id === sp.id);
                      setActiveContainerId(matched?.scripts[0]?.id ?? null);
                    }
                  }}
                  style={{
                    left: `${(sp.x / 360) * 100}%`,
                    top: `${(sp.y / 260) * 100}%`,
                  }}
                  className={`absolute -translate-x-1/2 -translate-y-1/2 ${
                    !isPlaying ? 'cursor-pointer' : ''
                  } ${isSelected ? 'ring-2 ring-amber-400 rounded-xl bg-white/25 p-0.5' : ''}`}
                >
                  {sp.speech && (
                    <div className="absolute -top-8 left-1/2 -translate-x-1/2 bg-white text-slate-900 border border-slate-300 shadow-md rounded-lg px-2 py-0.5 text-[11px] font-bold whitespace-nowrap z-20">
                      {sp.speech}
                    </div>
                  )}
                  <GameSpriteIcon kind={sp.kind} dir={sp.dir} className="w-9 h-9 sm:w-10 sm:h-10" />
                </div>
              );
            })}

            {(runtimeState.status === 'won' || runtimeState.status === 'gameover') && (
              <div className="absolute inset-0 bg-slate-900/65 backdrop-blur-[1px] flex flex-col items-center justify-center p-4 text-center z-30 space-y-2.5">
                <div className="font-display text-xl font-extrabold text-white">
                  {runtimeState.status === 'won' ? 'Kamu Menang!' : 'Game Over'}
                </div>
                <p className="text-xs font-semibold text-slate-200">
                  {runtimeState.statusMessage} · Skor: {runtimeState.score}
                </p>
                <button
                  type="button"
                  onClick={handleStartGame}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Main Lagi</span>
                </button>
              </div>
            )}
          </div>

          {/* Virtual D-Pad + Space Control (works for Keyboard & Touch!) */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex items-center justify-between gap-3">
            <div className="grid grid-cols-3 gap-1 w-[124px]">
              <div />
              <button
                type="button"
                onPointerDown={() => handleDPadPress('up', true)}
                onPointerUp={() => handleDPadPress('up', false)}
                onPointerLeave={() => handleDPadPress('up', false)}
                className="h-9 rounded-lg bg-white border border-slate-300 hover:bg-blue-50 active:bg-blue-600 active:text-white flex items-center justify-center cursor-pointer"
                aria-label="Panah Atas"
              >
                <ArrowUp className="w-4 h-4" />
              </button>
              <div />
              <button
                type="button"
                onPointerDown={() => handleDPadPress('left', true)}
                onPointerUp={() => handleDPadPress('left', false)}
                onPointerLeave={() => handleDPadPress('left', false)}
                className="h-9 rounded-lg bg-white border border-slate-300 hover:bg-blue-50 active:bg-blue-600 active:text-white flex items-center justify-center cursor-pointer"
                aria-label="Panah Kiri"
              >
                <ArrowLeft className="w-4 h-4" />
              </button>
              <button
                type="button"
                onPointerDown={() => handleDPadPress('down', true)}
                onPointerUp={() => handleDPadPress('down', false)}
                onPointerLeave={() => handleDPadPress('down', false)}
                className="h-9 rounded-lg bg-white border border-slate-300 hover:bg-blue-50 active:bg-blue-600 active:text-white flex items-center justify-center cursor-pointer"
                aria-label="Panah Bawah"
              >
                <ArrowDown className="w-4 h-4" />
              </button>
              <button
                type="button"
                onPointerDown={() => handleDPadPress('right', true)}
                onPointerUp={() => handleDPadPress('right', false)}
                onPointerLeave={() => handleDPadPress('right', false)}
                className="h-9 rounded-lg bg-white border border-slate-300 hover:bg-blue-50 active:bg-blue-600 active:text-white flex items-center justify-center cursor-pointer"
                aria-label="Panah Kanan"
              >
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 flex flex-col items-end gap-1.5">
              <button
                type="button"
                onPointerDown={() => handleDPadPress('space', true)}
                onPointerUp={() => handleDPadPress('space', false)}
                onPointerLeave={() => handleDPadPress('space', false)}
                className="w-full max-w-[140px] py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-600 active:scale-95 text-white font-display text-xs font-bold shadow-xs cursor-pointer"
              >
                SPASI / AKSI
              </button>
              <span className="text-[11px] text-slate-500">
                Pakai Keyboard (Panah/WASD/Spasi)
              </span>
            </div>
          </div>

          {/* Sprite List / Character Switcher */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-display text-xs font-bold text-slate-800">
                Karakter Game ({project.sprites.length})
              </span>
              <button
                type="button"
                disabled={isPlaying}
                onClick={() => setShowAddSpriteMenu((v) => !v)}
                className="inline-flex items-center gap-1 text-xs font-bold text-blue-600 hover:text-blue-700 disabled:opacity-40 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Tambah Karakter</span>
              </button>
            </div>

            {showAddSpriteMenu && (
              <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 grid grid-cols-3 gap-1.5">
                {SPRITE_CATALOG.map((item) => (
                  <button
                    key={item.kind}
                    type="button"
                    onClick={() => handleAddSprite(item.kind)}
                    className="p-2 rounded-lg bg-white border border-slate-200 hover:border-blue-400 flex flex-col items-center gap-1 text-[11px] font-bold text-slate-700 cursor-pointer"
                  >
                    <GameSpriteIcon kind={item.kind} className="w-7 h-7" />
                    <span className="truncate w-full text-center">{item.defaultName}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              {project.sprites.map((sp) => {
                const isSelected = sp.id === activeSprite?.id;
                return (
                  <div
                    key={sp.id}
                    onClick={() => {
                      if (!isPlaying) {
                        setSelectedSpriteId(sp.id);
                        setActiveContainerId(sp.scripts[0]?.id ?? null);
                      }
                    }}
                    className={`relative p-2.5 rounded-xl border flex flex-col items-center gap-1 transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-blue-50 border-blue-500 ring-2 ring-blue-500/20'
                        : 'bg-white border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    {project.sprites.length > 1 && !isPlaying && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDeleteSprite(sp.id);
                        }}
                        className="absolute top-1 right-1 p-1 text-slate-400 hover:text-red-600 rounded cursor-pointer"
                        aria-label={`Hapus ${sp.name}`}
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                    <GameSpriteIcon kind={sp.kind} className="w-8 h-8" />
                    <span className="text-[11px] font-bold text-slate-800 truncate w-full text-center">
                      {sp.name}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </aside>

      <GameTemplateModal
        open={showTemplateModal}
        unlockedTemplates={unlockedTemplates}
        savedGames={savedGames}
        onClose={() => setShowTemplateModal(false)}
        onSelectTemplate={handleSelectTemplate}
        onLoadSavedGame={handleLoadSavedGame}
      />

      <CreditConfirmModal
        open={creditModal.open}
        actionType={creditModal.actionType}
        itemTitle={creditModal.itemTitle}
        currentCredits={studentCredits}
        creditCost={creditModal.creditCost}
        portalUrl={portalUrl}
        isSubmitting={creditModal.isSubmitting}
        errorMessage={creditModal.errorMessage}
        allowTitleEdit={creditModal.actionType === 'save_game'}
        onClose={() => setCreditModal((prev) => ({ ...prev, open: false }))}
        onConfirm={handleConfirmCreditAction}
      />

      {isMaximized && (
        <div
          className="fixed inset-0 z-40 bg-slate-950 flex flex-col overflow-hidden select-none"
          role="dialog"
          aria-modal="true"
          aria-label="Mode Layar Penuh Studio Game"
        >
          {/* Fullscreen Top HUD */}
          <div className="bg-slate-900 border-b border-slate-800 px-4 sm:px-6 h-14 flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-3 min-w-0">
              <Gamepad2 className="w-5 h-5 text-orange-400 shrink-0" />
              <span className="font-display text-sm sm:text-base font-bold text-white truncate">
                {project.title}
              </span>
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 text-xs font-mono font-bold text-amber-300 tabular-nums shrink-0">
                <Coins className="w-3.5 h-3.5 text-amber-400" />
                {runtimeState.score}
              </span>
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 text-xs font-mono font-bold text-rose-400 tabular-nums shrink-0">
                <Heart className="w-3.5 h-3.5 fill-rose-500 text-rose-500" />
                {runtimeState.lives}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isPlaying ? (
                <button
                  type="button"
                  onClick={handleStopGame}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold text-white bg-red-600 hover:bg-red-700 cursor-pointer"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStartGame}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>Mainkan</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleResetGame}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold text-slate-200 bg-slate-800 hover:bg-slate-700 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Reset</span>
              </button>

              <button
                type="button"
                onClick={onToggleMute}
                className="p-2 rounded-lg bg-slate-800 text-slate-200 hover:bg-slate-700 cursor-pointer"
                aria-label={muted ? 'Nyalakan suara' : 'Bisukan suara'}
              >
                {muted ? <VolumeX className="w-4 h-4 text-slate-400" /> : <Volume2 className="w-4 h-4 text-sky-400" />}
              </button>

              <button
                type="button"
                onClick={() => setIsMaximized(false)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-bold text-slate-900 bg-white hover:bg-slate-100 cursor-pointer"
              >
                <Minimize2 className="w-3.5 h-3.5" />
                <span>Perkecil</span>
              </button>
            </div>
          </div>

          {/* Enlarged Stage Arena */}
          <div className="flex-1 min-h-0 flex items-center justify-center p-3 sm:p-5">
            <div
              className="relative w-full h-full max-w-[min(100%,calc((100vh-225px)*360/260))] max-h-full aspect-[360/260] rounded-2xl border-2 border-slate-700 shadow-2xl overflow-hidden"
              style={{ background: backdropStyle.bgGradient }}
            >
              <div
                className="absolute inset-0 pointer-events-none"
                style={{
                  backgroundImage: `linear-gradient(to right, ${backdropStyle.gridColor} 1px, transparent 1px), linear-gradient(to bottom, ${backdropStyle.gridColor} 1px, transparent 1px)`,
                  backgroundSize: '36px 26px',
                }}
              />

              {runtimeState.sprites.map((sp) => {
                if (!sp.visible) return null;
                return (
                  <div
                    key={sp.id}
                    style={{
                      left: `${(sp.x / 360) * 100}%`,
                      top: `${(sp.y / 260) * 100}%`,
                    }}
                    className="absolute -translate-x-1/2 -translate-y-1/2"
                  >
                    {sp.speech && (
                      <div className="absolute -top-10 left-1/2 -translate-x-1/2 bg-white text-slate-900 border border-slate-300 shadow-md rounded-lg px-2.5 py-1 text-xs font-bold whitespace-nowrap z-20">
                        {sp.speech}
                      </div>
                    )}
                    <GameSpriteIcon kind={sp.kind} dir={sp.dir} className="w-12 h-12 sm:w-14 sm:h-14" />
                  </div>
                );
              })}

              {(runtimeState.status === 'won' || runtimeState.status === 'gameover') && (
                <div className="absolute inset-0 bg-slate-950/70 backdrop-blur-[2px] flex flex-col items-center justify-center p-6 text-center z-30 space-y-3">
                  <div className="font-display text-2xl sm:text-3xl font-extrabold text-white">
                    {runtimeState.status === 'won' ? 'Kamu Menang!' : 'Game Over'}
                  </div>
                  <p className="text-sm font-semibold text-slate-200">
                    {runtimeState.statusMessage} · Skor: {runtimeState.score}
                  </p>
                  <div className="flex items-center gap-3 pt-1">
                    <button
                      type="button"
                      onClick={handleStartGame}
                      className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 cursor-pointer"
                    >
                      <Play className="w-4 h-4 fill-current" />
                      <span>Main Lagi</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsMaximized(false)}
                      className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl text-xs font-bold text-slate-900 bg-white hover:bg-slate-100 cursor-pointer"
                    >
                      <Minimize2 className="w-4 h-4" />
                      <span>Kembali Edit</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Ergonomic Bottom Control Deck */}
          <div className="bg-slate-900 border-t border-slate-800 px-4 sm:px-8 py-3 flex items-center justify-between gap-4 shrink-0">
            <div className="grid grid-cols-3 gap-1.5 w-[156px]">
              <div />
              <button
                type="button"
                onPointerDown={() => handleDPadPress('up', true)}
                onPointerUp={() => handleDPadPress('up', false)}
                onPointerLeave={() => handleDPadPress('up', false)}
                className="h-11 rounded-xl bg-slate-800 border border-slate-700 text-white hover:bg-slate-700 active:bg-blue-600 flex items-center justify-center cursor-pointer"
                aria-label="Panah Atas"
              >
                <ArrowUp className="w-5 h-5" />
              </button>
              <div />
              <button
                type="button"
                onPointerDown={() => handleDPadPress('left', true)}
                onPointerUp={() => handleDPadPress('left', false)}
                onPointerLeave={() => handleDPadPress('left', false)}
                className="h-11 rounded-xl bg-slate-800 border border-slate-700 text-white hover:bg-slate-700 active:bg-blue-600 flex items-center justify-center cursor-pointer"
                aria-label="Panah Kiri"
              >
                <ArrowLeft className="w-5 h-5" />
              </button>
              <button
                type="button"
                onPointerDown={() => handleDPadPress('down', true)}
                onPointerUp={() => handleDPadPress('down', false)}
                onPointerLeave={() => handleDPadPress('down', false)}
                className="h-11 rounded-xl bg-slate-800 border border-slate-700 text-white hover:bg-slate-700 active:bg-blue-600 flex items-center justify-center cursor-pointer"
                aria-label="Panah Bawah"
              >
                <ArrowDown className="w-5 h-5" />
              </button>
              <button
                type="button"
                onPointerDown={() => handleDPadPress('right', true)}
                onPointerUp={() => handleDPadPress('right', false)}
                onPointerLeave={() => handleDPadPress('right', false)}
                className="h-11 rounded-xl bg-slate-800 border border-slate-700 text-white hover:bg-slate-700 active:bg-blue-600 flex items-center justify-center cursor-pointer"
                aria-label="Panah Kanan"
              >
                <ArrowRight className="w-5 h-5" />
              </button>
            </div>

            <div className="hidden md:block text-center space-y-0.5">
              <div className="text-xs font-bold text-slate-200">
                Kontrol Keyboard: Tombol Panah / WASD & Spasi
              </div>
              <div className="text-[11px] text-slate-400">
                Tekan tombol <strong>Esc</strong> atau <strong>Perkecil</strong> untuk kembali menyusun blok
              </div>
            </div>

            <button
              type="button"
              onPointerDown={() => handleDPadPress('space', true)}
              onPointerUp={() => handleDPadPress('space', false)}
              onPointerLeave={() => handleDPadPress('space', false)}
              className="h-14 px-6 sm:px-8 rounded-2xl bg-amber-500 hover:bg-amber-600 active:scale-95 text-white font-display text-sm font-bold shadow-lg cursor-pointer"
            >
              SPASI / AKSI
            </button>
          </div>
        </div>
      )}
    </main>
  );
}
