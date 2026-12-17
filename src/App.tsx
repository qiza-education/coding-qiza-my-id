import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, Gamepad2, Lock } from 'lucide-react';
import { BlockPalette } from './components/BlockPalette';
import { GameStudio } from './components/GameStudio';
import { HeaderBar } from './components/HeaderBar';
import { LevelCatalogModal } from './components/LevelCatalogModal';
import { PortalAuthModal } from './components/PortalAuthModal';
import { ScratchBridgeModal } from './components/ScratchBridgeModal';
import { StagePanel } from './components/StagePanel';
import { SpotlightTutorial } from './components/SpotlightTutorial';
import { WorkspaceArea } from './components/WorkspaceArea';
import { getMissionStorageKey, resolveLevelMission } from './data/levels';
import {
  countTotalBlocks,
  createBlockInstance,
  getBlockDefinition,
} from './engine/blockRegistry';
import {
  createInitialRuntimeState,
  evaluateLevelMission,
  runProgram,
} from './engine/blockRunner';
import { playBlockSound, unlockAudioContext } from './engine/soundEffects';
import type {
  BlockInstance,
  BlockParamValue,
  BlockType,
  MissionCheckResult,
  RuntimeSpriteState,
  StudentProfile,
  StudentProgress,
} from './types/blocks';

function cloneBlocks(blocks: BlockInstance[]): BlockInstance[] {
  return JSON.parse(JSON.stringify(blocks)) as BlockInstance[];
}

function getLocalCacheKey(userId: string): string {
  return `qiza_coding_progress_${userId}`;
}

function readLocalProgressCache(userId: string): Partial<StudentProgress> | null {
  try {
    const raw = window.localStorage.getItem(getLocalCacheKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StudentProgress>;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeLocalProgressCache(progress: StudentProgress): void {
  try {
    window.localStorage.setItem(getLocalCacheKey(progress.user_id), JSON.stringify(progress));
  } catch {
    // Ignore storage quota issues
  }
}

function mergeProgress(serverProg: StudentProgress, localProg: Partial<StudentProgress> | null): StudentProgress {
  if (!localProg) return serverProg;
  const serverTime = Date.parse(serverProg.updatedAt || '') || 0;
  const localTime = Date.parse(localProg.updatedAt || '') || 0;
  const preferLocal = localTime > serverTime;

  const completed = Array.from(
    new Set([...(serverProg.completedLevels ?? []), ...(localProg.completedLevels ?? [])])
  ).sort((a, b) => a - b);

  const missionsByLevel: Record<number, number[]> = {};
  const allMissionLevels = new Set([
    ...Object.keys(serverProg.completedMissionsByLevel ?? {}),
    ...Object.keys(localProg.completedMissionsByLevel ?? {}),
  ]);
  for (const rawKey of allMissionLevels) {
    const lvl = Number(rawKey);
    if (!Number.isInteger(lvl) || lvl < 1 || lvl > 20) continue;
    const mergedMissions = Array.from(
      new Set([
        ...(serverProg.completedMissionsByLevel?.[lvl] ?? []),
        ...(localProg.completedMissionsByLevel?.[lvl] ?? []),
      ])
    )
      .filter((m) => m === 1 || m === 2 || m === 3)
      .sort((a, b) => a - b);
    if (mergedMissions.length > 0) {
      missionsByLevel[lvl] = mergedMissions;
    }
  }
  for (const lvl of completed) {
    missionsByLevel[lvl] = [1, 2, 3];
  }

  const stars: Record<number, number> = { ...(serverProg.starsByLevel ?? {}) };
  for (const [k, v] of Object.entries(localProg.starsByLevel ?? {})) {
    const lvl = Number(k);
    if (Number.isInteger(lvl) && Number(v) > (stars[lvl] ?? 0)) {
      stars[lvl] = Number(v);
    }
  }

  const badgeEarned = Boolean(
    serverProg.fase1BadgeEarned || localProg.fase1BadgeEarned || completed.includes(10)
  );
  const badgeAt = badgeEarned
    ? serverProg.fase1BadgeEarnedAt || localProg.fase1BadgeEarnedAt || new Date().toISOString()
    : undefined;

  const rawLastMission =
    preferLocal && localProg.lastMission ? localProg.lastMission : (serverProg.lastMission ?? 1);
  const lastMission =
    rawLastMission === 1 || rawLastMission === 2 || rawLastMission === 3 ? rawLastMission : 1;

  return {
    user_id: serverProg.user_id,
    lastLevel: preferLocal && localProg.lastLevel ? localProg.lastLevel : serverProg.lastLevel,
    lastMission,
    completedLevels: completed,
    completedMissionsByLevel: missionsByLevel,
    starsByLevel: stars,
    blocksByLevel: preferLocal && localProg.blocksByLevel
      ? { ...(serverProg.blocksByLevel ?? {}), ...localProg.blocksByLevel }
      : { ...(localProg.blocksByLevel ?? {}), ...(serverProg.blocksByLevel ?? {}) },
    fase1BadgeEarned: badgeEarned,
    fase1BadgeEarnedAt: badgeAt,
    updatedAt: preferLocal && localProg.updatedAt ? localProg.updatedAt : serverProg.updatedAt,
  };
}

// Recursive block tree manipulation helpers (supports both children and elseChildren via ":else" suffix)
function insertBlockInTree(
  list: BlockInstance[],
  newBlock: BlockInstance,
  targetContainerKey: string | null,
  index?: number
): BlockInstance[] {
  if (targetContainerKey === null) {
    const next = [...list];
    if (index !== undefined && index >= 0 && index <= next.length) {
      next.splice(index, 0, newBlock);
    } else {
      next.push(newBlock);
    }
    return next;
  }

  const isElseTarget = targetContainerKey.endsWith(':else');
  const targetId = isElseTarget ? targetContainerKey.slice(0, -5) : targetContainerKey;

  return list.map((b) => {
    if (b.id === targetId) {
      if (isElseTarget) {
        const elseChildren = [...(b.elseChildren ?? [])];
        if (index !== undefined && index >= 0 && index <= elseChildren.length) {
          elseChildren.splice(index, 0, newBlock);
        } else {
          elseChildren.push(newBlock);
        }
        return { ...b, elseChildren };
      }
      const children = [...(b.children ?? [])];
      if (index !== undefined && index >= 0 && index <= children.length) {
        children.splice(index, 0, newBlock);
      } else {
        children.push(newBlock);
      }
      return { ...b, children };
    }

    let updated = b;
    if (b.children) {
      updated = {
        ...updated,
        children: insertBlockInTree(b.children, newBlock, targetContainerKey, index),
      };
    }
    if (b.elseChildren) {
      updated = {
        ...updated,
        elseChildren: insertBlockInTree(b.elseChildren, newBlock, targetContainerKey, index),
      };
    }
    return updated;
  });
}

function removeBlockFromTree(
  list: BlockInstance[],
  blockId: string
): { nextList: BlockInstance[]; removed: BlockInstance | null } {
  let removed: BlockInstance | null = null;
  const nextList: BlockInstance[] = [];

  for (const item of list) {
    if (item.id === blockId) {
      removed = item;
      continue;
    }
    let nextItem = item;
    if (item.children) {
      const res = removeBlockFromTree(item.children, blockId);
      if (res.removed) removed = res.removed;
      nextItem = { ...nextItem, children: res.nextList };
    }
    if (item.elseChildren) {
      const resElse = removeBlockFromTree(item.elseChildren, blockId);
      if (resElse.removed) removed = resElse.removed;
      nextItem = { ...nextItem, elseChildren: resElse.nextList };
    }
    nextList.push(nextItem);
  }
  return { nextList, removed };
}

function containsBlockId(node: BlockInstance, targetKey: string): boolean {
  const cleanId = targetKey.endsWith(':else') ? targetKey.slice(0, -5) : targetKey;
  if (node.id === cleanId) return true;
  if (node.children?.some((c) => containsBlockId(c, cleanId))) return true;
  if (node.elseChildren?.some((c) => containsBlockId(c, cleanId))) return true;
  return false;
}

function updateBlockParamInTree(
  list: BlockInstance[],
  blockId: string,
  key: string,
  value: BlockParamValue
): BlockInstance[] {
  return list.map((b) => {
    if (b.id === blockId) {
      return { ...b, params: { ...b.params, [key]: value } };
    }
    let nextB = b;
    if (b.children) {
      nextB = { ...nextB, children: updateBlockParamInTree(b.children, blockId, key, value) };
    }
    if (b.elseChildren) {
      nextB = {
        ...nextB,
        elseChildren: updateBlockParamInTree(b.elseChildren, blockId, key, value),
      };
    }
    return nextB;
  });
}

function moveBlockInTree(
  list: BlockInstance[],
  blockId: string,
  direction: 'up' | 'down'
): BlockInstance[] {
  const idx = list.findIndex((b) => b.id === blockId);
  if (idx !== -1) {
    const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (targetIdx < 0 || targetIdx >= list.length) return list;
    const copy = [...list];
    const [moved] = copy.splice(idx, 1);
    copy.splice(targetIdx, 0, moved);
    return copy;
  }
  return list.map((b) => {
    let nextB = b;
    if (b.children) {
      nextB = { ...nextB, children: moveBlockInTree(b.children, blockId, direction) };
    }
    if (b.elseChildren) {
      nextB = { ...nextB, elseChildren: moveBlockInTree(b.elseChildren, blockId, direction) };
    }
    return nextB;
  });
}

export default function App() {
  const [authLoading, setAuthLoading] = useState(true);
  const [student, setStudent] = useState<StudentProfile | null>(null);
  const [isDemo, setIsDemo] = useState(false);
  const [sessionToken, setSessionToken] = useState<string | null>(null);
  const [ssoError, setSsoError] = useState<string | undefined>(undefined);
  const [ssoErrorCode, setSsoErrorCode] = useState<string | undefined>(undefined);
  const [ssoExpired, setSsoExpired] = useState(false);
  const [portalUrl, setPortalUrl] = useState('https://qiza.my.id');

  const [progress, setProgress] = useState<StudentProgress | null>(null);
  const [currentLevelId, setCurrentLevelId] = useState<number>(1);
  const [currentMissionNumber, setCurrentMissionNumber] = useState<1 | 2 | 3>(1);
  const [blocks, setBlocks] = useState<BlockInstance[]>(() =>
    cloneBlocks(resolveLevelMission(1, 1).starterBlocks)
  );

  const [spriteState, setSpriteState] = useState<RuntimeSpriteState>(() =>
    createInitialRuntimeState(resolveLevelMission(1, 1))
  );
  const [isRunning, setIsRunning] = useState(false);
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null);
  const [activeContainerId, setActiveContainerId] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [missionEvaluated, setMissionEvaluated] = useState(false);
  const [earnedStars, setEarnedStars] = useState(0);

  const [activeMode, setActiveMode] = useState<'missions' | 'studio'>('missions');
  const [showCatalog, setShowCatalog] = useState(false);
  const [showScratchBridge, setShowScratchBridge] = useState(false);
  const [showTutorial, setShowTutorial] = useState(false);
  const [lockedModalState, setLockedModalState] = useState<{
    open: boolean;
    level?: number;
    code?: string;
    portalUrl?: string;
    message?: string;
  }>({ open: false });

  const runIdRef = useRef(0);
  const saveTimerRef = useRef<number | null>(null);

  const currentLevel = resolveLevelMission(currentLevelId, currentMissionNumber);

  const applyAuthenticatedState = useCallback(
    (
      nextStudent: StudentProfile,
      nextIsDemo: boolean,
      nextToken: string | undefined,
      serverProgress: StudentProgress,
      preferredLevel?: number
    ) => {
      const localCache = readLocalProgressCache(nextStudent.user_id);
      const merged = mergeProgress(serverProgress, localCache);
      writeLocalProgressCache(merged);

      // Re-sync local cache to server if local progress is newer
      const serverTime = Date.parse(serverProgress.updatedAt || '') || 0;
      const localTime = Date.parse(localCache?.updatedAt || '') || 0;
      if (localTime > serverTime) {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-Requested-With': 'QizaCodingClient',
        };
        if (nextToken) headers.Authorization = `Bearer ${nextToken}`;
        fetch('/api/progress', {
          method: 'POST',
          headers,
          body: JSON.stringify(merged),
        }).catch(() => {});
      }

      const startLvl =
        preferredLevel && preferredLevel >= 1 && preferredLevel <= 10
          ? preferredLevel
          : merged.lastLevel || 1;
      const doneForStartLvl = merged.completedMissionsByLevel?.[startLvl] ?? [];
      const fallbackMission =
        ([1, 2, 3] as const).find((m) => !doneForStartLvl.includes(m)) ?? 1;
      const startMission: 1 | 2 | 3 =
        startLvl === merged.lastLevel &&
        (merged.lastMission === 1 || merged.lastMission === 2 || merged.lastMission === 3)
          ? merged.lastMission
          : fallbackMission;

      const lvlDef = resolveLevelMission(startLvl, startMission);
      const missionKey = getMissionStorageKey(startLvl, startMission);
      const savedBlocks =
        merged.blocksByLevel[missionKey] ??
        (startMission === 3 ? merged.blocksByLevel[String(startLvl)] : undefined);

      setStudent(nextStudent);
      setIsDemo(nextIsDemo);
      if (nextToken) setSessionToken(nextToken);
      setProgress(merged);
      setCurrentLevelId(startLvl);
      setCurrentMissionNumber(startMission);
      setBlocks(
        Array.isArray(savedBlocks) && savedBlocks.length > 0
          ? cloneBlocks(savedBlocks)
          : cloneBlocks(lvlDef.starterBlocks)
      );
      setSpriteState(createInitialRuntimeState(lvlDef));
      setMissionEvaluated(false);
      setEarnedStars(0);
      setLogs([]);
      setSsoError(undefined);
      setSsoErrorCode(undefined);
      setSsoExpired(false);

      try {
        const tutorialSeen = window.localStorage.getItem(
          `qiza_coding_tutorial_seen_${nextStudent.user_id}`
        );
        const hasAnyMissionDone = Object.values(merged.completedMissionsByLevel ?? {}).some(
          (list) => list.length > 0
        );
        if (!tutorialSeen && startLvl === 1 && startMission === 1 && merged.completedLevels.length === 0 && !hasAnyMissionDone) {
          setShowTutorial(true);
        }
      } catch {
        // Ignore storage restrictions
      }
    },
    []
  );

  const persistProgress = useCallback(
    (nextProgress: StudentProgress, tokenOverride?: string | null) => {
      writeLocalProgressCache(nextProgress);
      const activeTok = tokenOverride ?? sessionToken;
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-Requested-With': 'QizaCodingClient',
        };
        if (activeTok) {
          headers.Authorization = `Bearer ${activeTok}`;
        }
        fetch('/api/progress', {
          method: 'POST',
          headers,
          body: JSON.stringify(nextProgress),
        })
          .then(async (res) => {
            if (res.status === 401) {
              const errData = await res.json().catch(() => ({}));
              setSsoExpired(true);
              setSsoErrorCode(errData.code || 'SESSION_EXPIRED');
              setSsoError(errData.message || 'Sesi Anda telah berakhir. Silakan kembali ke Portal QIZA.');
              setStudent(null);
              setSessionToken(null);
            }
          })
          .catch(() => {});
      }, 350);
    },
    [sessionToken]
  );

  const validateSsoToken = useCallback(
    async (token: string, levelNumber: number) => {
      const res = await fetch('/api/sso/validate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'QizaCodingClient',
        },
        body: JSON.stringify({ token, level: levelNumber }),
      });
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        setSsoExpired(false);
        setSsoErrorCode('BACKEND_UNREACHABLE');
        setSsoError('Endpoint backend /api/sso/validate tidak merespons JSON. Pastikan Cloudflare Pages Functions aktif.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (typeof data.portalUrl === 'string' && data.portalUrl) {
        setPortalUrl(data.portalUrl);
      }
      if (!res.ok || !data.ok) {
        const isExpired = res.status === 401 || data.code === 'SSO_TOKEN_EXPIRED';
        setSsoExpired(isExpired);
        setSsoErrorCode(data.code);
        setSsoError(data.message || 'Validasi token SSO Portal QIZA gagal.');
        return;
      }
      applyAuthenticatedState(data.student, false, data.sessionToken, data.progress, data.level);
      if (window.location.pathname === '/sso-callback') {
        window.history.replaceState({}, '', '/');
      }
    },
    [applyAuthenticatedState]
  );

  useEffect(() => {
    let active = true;
    async function boot() {
      try {
        const path = window.location.pathname;
        const params = new URLSearchParams(window.location.search);
        const ssoToken = params.get('token');
        const levelParam = Number(params.get('level') || 1);
        const targetLevel = Number.isInteger(levelParam) && levelParam >= 1 && levelParam <= 10 ? levelParam : 1;

        if ((path === '/sso-callback' || ssoToken) && ssoToken) {
          await validateSsoToken(ssoToken, targetLevel);
          if (active) setAuthLoading(false);
          return;
        }

        const res = await fetch('/api/session');
        const data = await res.json();
        if (active && typeof data.portalUrl === 'string' && data.portalUrl) {
          setPortalUrl(data.portalUrl);
        }
        if (active && res.ok && data.authenticated && data.student) {
          applyAuthenticatedState(
            data.student,
            Boolean(data.isDemo),
            data.sessionToken,
            data.progress,
            data.progress?.lastLevel || data.levelFromSso || 1
          );
        }
      } catch {
        // Stay on portal gate if session fetch fails
      } finally {
        if (active) setAuthLoading(false);
      }
    }
    boot();
    return () => {
      active = false;
    };
  }, [applyAuthenticatedState, validateSsoToken]);

  const handleSelectLevel = useCallback(
    async (targetLevelId: number) => {
      if (isRunning) {
        runIdRef.current += 1;
        setIsRunning(false);
        setActiveBlockId(null);
      }

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Requested-With': 'QizaCodingClient',
      };
      if (sessionToken) {
        headers.Authorization = `Bearer ${sessionToken}`;
      }

      try {
        const res = await fetch('/api/levels/validate', {
          method: 'POST',
          headers,
          body: JSON.stringify({ level: targetLevelId }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 401 || data.code === 'SSO_TOKEN_EXPIRED' || data.code === 'SESSION_EXPIRED') {
          setSsoExpired(true);
          setSsoErrorCode(data.code || 'SSO_TOKEN_EXPIRED');
          setSsoError(
            data.message ||
              'Tiket atau sesi SSO Anda telah kedaluwarsa. Silakan kembali ke Portal QIZA untuk masuk kembali.'
          );
          setStudent(null);
          setSessionToken(null);
          return;
        }
        if (!res.ok || !data.allowed) {
          setLockedModalState({
            open: true,
            level: targetLevelId,
            code: data.code || 'LOCKED_NEEDS_UPGRADE',
            portalUrl: data.portalUrl || 'https://qiza.my.id',
            message: data.message,
          });
          return;
        }

        if (data.student) {
          setStudent(data.student);
        }
        if (data.sessionToken) {
          setSessionToken(data.sessionToken);
        }

        const doneForTarget = progress?.completedMissionsByLevel?.[targetLevelId] ?? [];
        const targetMission: 1 | 2 | 3 =
          (([1, 2, 3] as const).find((m) => !doneForTarget.includes(m)) ?? 1) as 1 | 2 | 3;

        const nextDef = resolveLevelMission(targetLevelId, targetMission);
        const missionKey = getMissionStorageKey(targetLevelId, targetMission);
        const savedForLevel =
          progress?.blocksByLevel?.[missionKey] ??
          (targetMission === 3 ? progress?.blocksByLevel?.[String(targetLevelId)] : undefined);
        const nextBlocks =
          Array.isArray(savedForLevel) && savedForLevel.length > 0
            ? cloneBlocks(savedForLevel)
            : cloneBlocks(nextDef.starterBlocks);

        setCurrentLevelId(targetLevelId);
        setCurrentMissionNumber(targetMission);
        setBlocks(nextBlocks);
        setSpriteState(createInitialRuntimeState(nextDef));
        setActiveContainerId(null);
        setMissionEvaluated(false);
        setEarnedStars(0);
        setLogs([]);

        if (progress) {
          const nextProg: StudentProgress = {
            ...progress,
            lastLevel: targetLevelId,
            lastMission: targetMission,
            updatedAt: new Date().toISOString(),
          };
          setProgress(nextProg);
          persistProgress(nextProg, data.sessionToken ?? sessionToken);
        }
      } catch {
        setLockedModalState({
          open: true,
          level: targetLevelId,
          message: 'Gagal memeriksa izin akses level ke server. Coba lagi sebentar.',
        });
      }
    },
    [isRunning, persistProgress, progress, sessionToken]
  );

  const handleSelectMission = useCallback(
    (targetMission: 1 | 2 | 3) => {
      if (isRunning) {
        runIdRef.current += 1;
        setIsRunning(false);
        setActiveBlockId(null);
      }

      const nextDef = resolveLevelMission(currentLevelId, targetMission);
      const missionKey = getMissionStorageKey(currentLevelId, targetMission);
      const savedForMission =
        progress?.blocksByLevel?.[missionKey] ??
        (targetMission === 3 ? progress?.blocksByLevel?.[String(currentLevelId)] : undefined);
      const nextBlocks =
        Array.isArray(savedForMission) && savedForMission.length > 0
          ? cloneBlocks(savedForMission)
          : cloneBlocks(nextDef.starterBlocks);

      playBlockSound('klik', muted);
      setCurrentMissionNumber(targetMission);
      setBlocks(nextBlocks);
      setSpriteState(createInitialRuntimeState(nextDef));
      setActiveContainerId(null);
      setMissionEvaluated(false);
      setEarnedStars(0);
      setLogs([]);

      if (progress) {
        const nextProg: StudentProgress = {
          ...progress,
          lastLevel: currentLevelId,
          lastMission: targetMission,
          updatedAt: new Date().toISOString(),
        };
        setProgress(nextProg);
        persistProgress(nextProg);
      }
    },
    [currentLevelId, isRunning, muted, persistProgress, progress]
  );

  const updateBlocksAndSave = useCallback(
    (updater: (prev: BlockInstance[]) => BlockInstance[]) => {
      const missionKey = getMissionStorageKey(currentLevelId, currentMissionNumber);
      setBlocks((prev) => {
        const next = updater(prev);
        if (progress) {
          const nextProg: StudentProgress = {
            ...progress,
            lastLevel: currentLevelId,
            lastMission: currentMissionNumber,
            blocksByLevel: {
              ...progress.blocksByLevel,
              [missionKey]: next,
            },
            updatedAt: new Date().toISOString(),
          };
          setProgress(nextProg);
          persistProgress(nextProg);
        }
        return next;
      });
    },
    [currentLevelId, currentMissionNumber, persistProgress, progress]
  );

  const handleAddBlockFromPalette = (type: BlockType) => {
    if (isRunning) return;
    unlockAudioContext();
    playBlockSound('tambah_blok', muted);
    const newBlock = createBlockInstance(type);
    updateBlocksAndSave((prev) => insertBlockInTree(prev, newBlock, activeContainerId));
    const def = getBlockDefinition(type);
    if (def?.isContainer) {
      setActiveContainerId(newBlock.id);
    }
  };

  const handleDropNewBlock = (
    type: BlockType,
    targetContainerId: string | null,
    index?: number
  ) => {
    if (isRunning) return;
    unlockAudioContext();
    playBlockSound('tambah_blok', muted);
    const newBlock = createBlockInstance(type);
    updateBlocksAndSave((prev) => insertBlockInTree(prev, newBlock, targetContainerId, index));
  };

  const handleDropExistingBlock = (
    draggedId: string,
    targetContainerId: string | null,
    index?: number
  ) => {
    if (isRunning) return;
    playBlockSound('tambah_blok', muted);
    updateBlocksAndSave((prev) => {
      const { nextList, removed } = removeBlockFromTree(prev, draggedId);
      if (!removed) return prev;
      if (targetContainerId && containsBlockId(removed, targetContainerId)) {
        return prev;
      }
      return insertBlockInTree(nextList, removed, targetContainerId, index);
    });
  };

  const handleUpdateParam = (blockId: string, key: string, value: BlockParamValue) => {
    playBlockSound('ubah_angka', muted);
    updateBlocksAndSave((prev) => updateBlockParamInTree(prev, blockId, key, value));
  };

  const handleDeleteBlock = (blockId: string) => {
    playBlockSound('hapus', muted);
    if (activeContainerId === blockId || activeContainerId === `${blockId}:else`) {
      setActiveContainerId(null);
    }
    updateBlocksAndSave((prev) => removeBlockFromTree(prev, blockId).nextList);
  };

  const handleMoveBlock = (blockId: string, direction: 'up' | 'down') => {
    playBlockSound('klik', muted);
    updateBlocksAndSave((prev) => moveBlockInTree(prev, blockId, direction));
  };

  const handleResetStage = () => {
    playBlockSound('klik', muted);
    runIdRef.current += 1;
    setIsRunning(false);
    setActiveBlockId(null);
    setSpriteState(createInitialRuntimeState(currentLevel));
    setMissionEvaluated(false);
    setEarnedStars(0);
    setLogs([]);
  };

  const handleRestoreStarter = () => {
    if (isRunning) return;
    playBlockSound('klik', muted);
    const starter = cloneBlocks(currentLevel.starterBlocks);
    updateBlocksAndSave(() => starter);
    setSpriteState(createInitialRuntimeState(currentLevel));
    setMissionEvaluated(false);
  };

  const handleClearBlocks = () => {
    if (isRunning) return;
    playBlockSound('hapus', muted);
    setActiveContainerId(null);
    updateBlocksAndSave(() => []);
    setSpriteState(createInitialRuntimeState(currentLevel));
    setMissionEvaluated(false);
  };

  const handleRun = async () => {
    if (isRunning || blocks.length === 0) return;
    unlockAudioContext();
    playBlockSound('mulai', muted);
    const currentRunId = ++runIdRef.current;
    setIsRunning(true);
    setMissionEvaluated(false);
    setEarnedStars(0);
    setLogs(['Program dimulai...']);

    const finalState = await runProgram(
      blocks,
      currentLevel,
      muted,
      () => runIdRef.current !== currentRunId,
      {
        onStateChange: (nextState) => {
          if (runIdRef.current === currentRunId) {
            setSpriteState(nextState);
          }
        },
        onActiveBlock: (blkId) => {
          if (runIdRef.current === currentRunId) {
            setActiveBlockId(blkId);
          }
        },
        onLog: (msg) => {
          if (runIdRef.current === currentRunId) {
            setLogs((prev) => [...prev.slice(-10), msg]);
          }
        },
      }
    );

    if (runIdRef.current !== currentRunId) return;

    setIsRunning(false);
    setActiveBlockId(null);

    const evaluation = evaluateLevelMission(currentLevel, finalState, blocks);
    setMissionEvaluated(true);

    if (evaluation.passed) {
      const totalBlocks = countTotalBlocks(blocks);
      const stars =
        totalBlocks <= currentLevel.goals.maxBlocksForThreeStars
          ? 3
          : totalBlocks <= currentLevel.goals.maxBlocksForThreeStars + 3
            ? 2
            : 1;
      setEarnedStars(stars);
      playBlockSound('menang', muted);
      setLogs((prev) => [
        ...prev,
        `Misi ${currentMissionNumber} Level ${currentLevel.id} berhasil (${stars} bintang)!`,
      ]);

      if (progress) {
        const prevMissionsForLvl = progress.completedMissionsByLevel?.[currentLevel.id] ?? [];
        const nextMissionsForLvl = Array.from(
          new Set([...prevMissionsForLvl, currentMissionNumber])
        ).sort((a, b) => a - b);
        const allThreeMissionsDone = [1, 2, 3].every((m) => nextMissionsForLvl.includes(m));
        const nextCompleted = allThreeMissionsDone
          ? Array.from(new Set([...progress.completedLevels, currentLevel.id])).sort((a, b) => a - b)
          : progress.completedLevels;
        const prevStars = progress.starsByLevel[currentLevel.id] ?? 0;
        const badgeEarned = Boolean(
          progress.fase1BadgeEarned || nextCompleted.includes(10)
        );
        const missionKey = getMissionStorageKey(currentLevel.id, currentMissionNumber);
        const nextProg: StudentProgress = {
          ...progress,
          lastLevel: currentLevel.id,
          lastMission: currentMissionNumber,
          completedLevels: nextCompleted,
          completedMissionsByLevel: {
            ...(progress.completedMissionsByLevel ?? {}),
            [currentLevel.id]: nextMissionsForLvl,
          },
          starsByLevel: {
            ...progress.starsByLevel,
            [currentLevel.id]: Math.max(prevStars, stars),
          },
          blocksByLevel: {
            ...progress.blocksByLevel,
            [missionKey]: blocks,
          },
          fase1BadgeEarned: badgeEarned,
          fase1BadgeEarnedAt: badgeEarned
            ? progress.fase1BadgeEarnedAt || new Date().toISOString()
            : undefined,
          updatedAt: new Date().toISOString(),
        };
        setProgress(nextProg);
        persistProgress(nextProg);
      }
    } else if (!finalState.hitObstacle && !finalState.outOfBounds) {
      playBlockSound('gagal', muted);
    }
  };

  const handleStop = () => {
    runIdRef.current += 1;
    setIsRunning(false);
    setActiveBlockId(null);
    setLogs((prev) => [...prev, 'Eksekusi dihentikan.']);
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-[#F7F9FC] flex items-center justify-center p-6">
        <div className="text-center space-y-3">
          <img
            src="/assets/aistudio/Logo-QIZA_70dd00ab.png"
            alt="Logo QIZA"
            referrerPolicy="no-referrer"
            className="w-16 h-16 mx-auto object-contain"
          />
          <p className="font-display text-base font-bold text-slate-800">
            Menghubungkan dengan Portal QIZA...
          </p>
        </div>
      </div>
    );
  }

  if (!student) {
    return (
      <PortalAuthModal
        mode={ssoExpired ? 'sso_expired' : ssoError ? 'sso_error' : 'onboarding'}
        errorMessage={ssoError}
        errorCode={ssoErrorCode}
        portalUrl={portalUrl}
      />
    );
  }

  const liveEval = evaluateLevelMission(currentLevel, spriteState, blocks);
  const missionResult: {
    evaluated: boolean;
    passed: boolean;
    checks: MissionCheckResult[];
    failureReason?: string;
    earnedStars: number;
  } = {
    evaluated: missionEvaluated,
    passed: missionEvaluated && liveEval.passed,
    checks: liveEval.checks,
    failureReason: liveEval.failureReason,
    earnedStars,
  };

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-[#F7F9FC]">
      <HeaderBar
        student={student}
        isDemo={isDemo}
        activeMode={activeMode}
        currentLevelId={currentLevel.id}
        currentMissionNumber={currentMissionNumber}
        completedCount={progress?.completedLevels.length ?? 0}
        portalUrl={portalUrl}
        onChangeMode={(mode) => {
          if (isRunning) {
            handleStop();
          }
          setActiveMode(mode);
        }}
        onOpenCatalog={() => setShowCatalog(true)}
        onOpenScratchBridge={() => setShowScratchBridge(true)}
        onOpenTutorial={() => {
          unlockAudioContext();
          playBlockSound('tutorial', muted);
          setShowTutorial(true);
        }}
        onOpenAuthModal={() => setStudent(null)}
      />

      {activeMode === 'studio' ? (
        student.plan === 'PRO_AKTIF' ? (
          <GameStudio
            studentCredits={student.credits}
            portalUrl={portalUrl}
            muted={muted}
            onToggleMute={() => {
              const nextMuted = !muted;
              setMuted(nextMuted);
              if (!nextMuted) {
                unlockAudioContext();
                playBlockSound('klik', false);
              }
            }}
            sessionToken={sessionToken}
            onCreditsUpdated={(newCredits, nextToken) => {
              setStudent((prev) => (prev ? { ...prev, credits: newCredits } : prev));
              if (nextToken) {
                setSessionToken(nextToken);
              }
            }}
          />
        ) : (
          <div className="flex-1 flex items-center justify-center p-6">
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm w-full max-w-md p-6 text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl bg-amber-50 border border-amber-200 flex items-center justify-center mx-auto relative">
                <Gamepad2 className="w-7 h-7 text-amber-600" />
                <span className="absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full bg-amber-500 text-white flex items-center justify-center">
                  <Lock className="w-3.5 h-3.5" />
                </span>
              </div>
              <div className="space-y-1.5">
                <h2 className="font-display text-lg font-bold text-slate-900">
                  Studio Game Khusus QIZA PRO
                </h2>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Akun <strong>FREE_TRIAL</strong> dapat memainkan Misi Level 1–3 secara gratis. Upgrade sekali ke <strong>QIZA PRO</strong> di Portal QIZA untuk membuka Level 1–10 dan Studio Pembuat Game!
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setActiveMode('missions')}
                  className="px-4 py-2 rounded-lg text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 cursor-pointer"
                >
                  Kembali ke Misi Level 1–3
                </button>
                <a
                  href={portalUrl}
                  target={typeof window !== 'undefined' && window.self !== window.top ? '_blank' : undefined}
                  rel={typeof window !== 'undefined' && window.self !== window.top ? 'noopener noreferrer' : undefined}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-bold text-white bg-[#1E73BE] hover:bg-blue-700"
                >
                  <span>Upgrade ke QIZA PRO</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          </div>
        )
      ) : (
        /* 3-Panel Scratch Mission Workspace */
        <main className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[310px_minmax(0,1fr)_390px] xl:grid-cols-[340px_minmax(0,1fr)_430px] overflow-y-auto lg:overflow-hidden">
          <div className="min-h-[340px] lg:min-h-0 lg:h-full">
            <BlockPalette
              level={currentLevel}
              activeContainerId={activeContainerId}
              onAddBlock={handleAddBlockFromPalette}
            />
          </div>

          <div className="min-h-[400px] lg:min-h-0 lg:h-full">
            <WorkspaceArea
              level={currentLevel}
              blocks={blocks}
              isRunning={isRunning}
              activeBlockId={activeBlockId}
              activeContainerId={activeContainerId}
              onSetActiveContainerId={setActiveContainerId}
              onRun={handleRun}
              onStop={handleStop}
              onResetStage={handleResetStage}
              onRestoreStarter={handleRestoreStarter}
              onClearBlocks={handleClearBlocks}
              onUpdateParam={handleUpdateParam}
              onDeleteBlock={handleDeleteBlock}
              onMoveBlock={handleMoveBlock}
              onDropNewBlock={handleDropNewBlock}
              onDropExistingBlock={handleDropExistingBlock}
            />
          </div>

          <div className="min-h-[460px] lg:min-h-0 lg:h-full">
            <StagePanel
              key={`${currentLevel.id}-${currentMissionNumber}`}
              level={currentLevel}
              currentMissionNumber={currentMissionNumber}
              completedMissions={progress?.completedMissionsByLevel?.[currentLevel.id] ?? []}
              spriteState={spriteState}
              isRunning={isRunning}
              missionResult={missionResult}
              muted={muted}
              onToggleMute={() => {
                const nextMuted = !muted;
                setMuted(nextMuted);
                if (!nextMuted) {
                  unlockAudioContext();
                  playBlockSound('klik', false);
                }
              }}
              onSelectMission={handleSelectMission}
              onNextLevel={() => {
                if (currentLevel.id < 10) {
                  handleSelectLevel(currentLevel.id + 1);
                }
              }}
              onOpenScratchBridge={() => setShowScratchBridge(true)}
              onOpenTutorial={() => {
                unlockAudioContext();
                playBlockSound('tutorial', muted);
                setShowTutorial(true);
              }}
              logs={logs}
            />
          </div>
        </main>
      )}

      <LevelCatalogModal
        open={showCatalog}
        onClose={() => setShowCatalog(false)}
        currentLevelId={currentLevel.id}
        completedLevels={progress?.completedLevels ?? []}
        completedMissionsByLevel={progress?.completedMissionsByLevel ?? {}}
        starsByLevel={progress?.starsByLevel ?? {}}
        fase1BadgeEarned={progress?.fase1BadgeEarned}
        student={student}
        onSelectLevel={handleSelectLevel}
      />

      <ScratchBridgeModal
        open={showScratchBridge}
        onClose={() => setShowScratchBridge(false)}
        completedLevels={progress?.completedLevels ?? []}
        currentLevelId={currentLevel.id}
        currentBlocks={blocks}
        fase1BadgeEarned={progress?.fase1BadgeEarned}
      />

      <SpotlightTutorial
        open={showTutorial}
        muted={muted}
        onClose={(markSeen) => {
          setShowTutorial(false);
          if (markSeen && student) {
            try {
              window.localStorage.setItem(`qiza_coding_tutorial_seen_${student.user_id}`, '1');
            } catch {
              // Ignore storage restrictions
            }
          }
        }}
      />

      {lockedModalState.open && (
        <PortalAuthModal
          mode="level_locked"
          lockedLevel={lockedModalState.level}
          errorCode={lockedModalState.code}
          portalUrl={lockedModalState.portalUrl || portalUrl}
          errorMessage={lockedModalState.message}
          onCloseLockedModal={() => setLockedModalState({ open: false })}
        />
      )}
    </div>
  );
}
