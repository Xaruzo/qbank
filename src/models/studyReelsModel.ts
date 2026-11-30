import { supabase, isNetworkOrFetchError } from "../utils/supabaseClient";
import { deleteStoredReelMedia, isIndexedDbReelUrl } from "../utils/reelStorage";
import type { TopicId } from "../types";

export type ReelKind = "short" | "live";
export type ReelSourceType = "lesson" | "youtube" | "video";
export type LiveStatus = "live" | "upcoming" | "replay";

export interface ReelLessonStep {
  heading: string;
  board: string;
  highlight?: string;
  durationSec: number;
}

export interface ReelQuizCheck {
  prompt: string;
  choices: string[];
  correct: number;
  explanation: string;
  linkedQuestionId?: string;
}

export interface StudyReel {
  id: string;
  kind: ReelKind;
  sourceType: ReelSourceType;
  title: string;
  description: string;
  topic: TopicId;
  label: string;
  creatorName: string;
  creatorRole: string;
  userId: string;
  userEmail?: string;
  mediaUrl?: string;
  durationSec: number;
  liveStatus?: LiveStatus;
  scheduledAt?: string | null;
  lessonSteps: ReelLessonStep[];
  quizCheck?: ReelQuizCheck | null;
  likesCount: number;
  bookmarksCount: number;
  commentsCount: number;
  createdAt: string;
  isStarter?: boolean;
}

export interface ReelComment {
  id: string;
  reelId: string;
  userId: string;
  authorName: string;
  authorRole: string;
  text: string;
  isQuestion?: boolean;
  createdAt: string;
}

const CUSTOM_REELS_KEY = "cse-study-reels-custom-v1";
const REEL_LIKES_KEY = "cse-study-reels-likes-v1";
const REEL_BOOKMARKS_KEY = "cse-study-reels-bookmarks-v1";
const REEL_REMINDERS_KEY = "cse-study-reels-reminders-v1";
const REEL_COMMENTS_KEY = "cse-study-reels-comments-v1";

function readJsonArray<T>(key: string): T[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJsonArray<T>(key: string, items: T[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // Ignore storage quota issues
  }
}

function normalizeReel(raw: Partial<StudyReel>): StudyReel {
  const now = new Date().toISOString();
  const steps = Array.isArray(raw.lessonSteps) ? raw.lessonSteps : [];
  const totalStepSec = steps.reduce((sum, s) => sum + (Number(s.durationSec) || 6), 0);
  return {
    id: raw.id || `reel_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    kind: raw.kind === "live" ? "live" : "short",
    sourceType:
      raw.sourceType === "youtube" || raw.sourceType === "video" ? raw.sourceType : "lesson",
    title: String(raw.title || "Untitled Review Reel").trim(),
    description: String(raw.description || "").trim(),
    topic: (raw.topic as TopicId) || "numerical",
    label: String(raw.label || "").trim() || "Quick Review",
    creatorName: String(raw.creatorName || "Reviewer").trim(),
    creatorRole: String(raw.creatorRole || "Reviewer").trim(),
    userId: String(raw.userId || "local_user"),
    userEmail: raw.userEmail || undefined,
    mediaUrl: raw.mediaUrl || undefined,
    durationSec: Math.max(5, Number(raw.durationSec) || totalStepSec || 30),
    liveStatus: raw.kind === "live" ? raw.liveStatus || "live" : undefined,
    scheduledAt: raw.scheduledAt || null,
    lessonSteps: steps,
    quizCheck: raw.quizCheck || null,
    likesCount: Math.max(0, Number(raw.likesCount) || 0),
    bookmarksCount: Math.max(0, Number(raw.bookmarksCount) || 0),
    commentsCount: Math.max(0, Number(raw.commentsCount) || 0),
    createdAt: raw.createdAt || now,
    isStarter: Boolean(raw.isStarter),
  };
}

function fromSupabaseRow(row: any): StudyReel {
  return normalizeReel({
    id: row.id,
    kind: row.kind,
    sourceType: row.source_type ?? row.sourceType,
    title: row.title,
    description: row.description,
    topic: row.topic,
    label: row.label,
    creatorName: row.creator_name ?? row.creatorName,
    creatorRole: row.creator_role ?? row.creatorRole,
    userId: row.user_id ?? row.userId,
    userEmail: row.user_email ?? row.userEmail,
    mediaUrl: row.media_url ?? row.mediaUrl,
    durationSec: row.duration_sec ?? row.durationSec,
    liveStatus: row.live_status ?? row.liveStatus,
    scheduledAt: row.scheduled_at ?? row.scheduledAt,
    lessonSteps: row.lesson_steps ?? row.lessonSteps,
    quizCheck: row.quiz_check ?? row.quizCheck,
    likesCount: row.likes_count ?? row.likesCount,
    bookmarksCount: row.bookmarks_count ?? row.bookmarksCount,
    commentsCount: row.comments_count ?? row.commentsCount,
    createdAt: row.created_at ?? row.createdAt,
  });
}

function mergeReels(custom: StudyReel[], remote: StudyReel[]): StudyReel[] {
  const map = new Map<string, StudyReel>();
  for (const item of [...remote, ...custom]) {
    if (!map.has(item.id)) {
      map.set(item.id, item);
    }
  }
  // Keep Live Now sessions prioritized near the top, then newest first
  return Array.from(map.values()).sort((a, b) => {
    const aLive = a.kind === "live" && a.liveStatus === "live" ? 1 : 0;
    const bLive = b.kind === "live" && b.liveStatus === "live" ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });
}

export const studyReelsModel = {
  async getReels(): Promise<StudyReel[]> {
    const rawLocal = readJsonArray<StudyReel>(CUSTOM_REELS_KEY).map(normalizeReel);
    // Discard any stale browser-session blob: URLs that cannot survive page reload
    const localCustom = rawLocal.filter((r) => !r.mediaUrl?.startsWith("blob:"));
    if (localCustom.length !== rawLocal.length) {
      writeJsonArray(CUSTOM_REELS_KEY, localCustom);
    }
    let remoteReels: StudyReel[] = [];

    if (supabase) {
      try {
        const { data, error } = await supabase
          .from("study_reels")
          .select("*")
          .order("created_at", { ascending: false })
          .limit(60);

        if (!error && Array.isArray(data)) {
          remoteReels = data.map(fromSupabaseRow);
        }
      } catch (err) {
        if (!isNetworkOrFetchError(err)) {
          console.warn("Study reels remote fetch skipped:", err);
        }
      }
    }

    return mergeReels(localCustom, remoteReels);
  },

  async createReel(
    input: Partial<StudyReel>,
    user: { id?: string; email?: string; fullName?: string; roleLabel?: string }
  ): Promise<StudyReel> {
    const record = normalizeReel({
      ...input,
      userId: user.id || "local_user",
      userEmail: user.email || undefined,
      creatorName: input.creatorName || user.fullName || "Reviewer",
      creatorRole: input.creatorRole || user.roleLabel || "Reviewer",
      isStarter: false,
      createdAt: new Date().toISOString(),
    });

    // Never persist ephemeral browser blob: URLs; idb-reel:// and https:// URLs persist locally
    const isSessionBlob = Boolean(record.mediaUrl?.startsWith("blob:"));
    const isLocalIndexedDb = isIndexedDbReelUrl(record.mediaUrl);
    if (!isSessionBlob) {
      const localCustom = readJsonArray<StudyReel>(CUSTOM_REELS_KEY).filter((r) => r.id !== record.id);
      writeJsonArray(CUSTOM_REELS_KEY, [record, ...localCustom]);
    }

    if (supabase && user.id && user.id !== "local_user" && !isSessionBlob && !isLocalIndexedDb) {
      try {
        await supabase.from("study_reels").upsert(
          {
            id: record.id,
            kind: record.kind,
            source_type: record.sourceType,
            title: record.title,
            description: record.description,
            topic: record.topic,
            label: record.label,
            creator_name: record.creatorName,
            creator_role: record.creatorRole,
            user_id: record.userId,
            user_email: record.userEmail || null,
            media_url: record.mediaUrl || null,
            duration_sec: record.durationSec,
            live_status: record.liveStatus || null,
            scheduled_at: record.scheduledAt || null,
            lesson_steps: record.lessonSteps,
            quiz_check: record.quizCheck || null,
            likes_count: record.likesCount,
            bookmarks_count: record.bookmarksCount,
            comments_count: record.commentsCount,
            created_at: record.createdAt,
          },
          { onConflict: "id" }
        );
      } catch {
        // Fallback to localStorage seamlessly if table is not created yet
      }
    }

    return record;
  },

  async updateReel(
    id: string,
    updates: Partial<StudyReel>,
    baseRecord?: StudyReel
  ): Promise<StudyReel | null> {
    const localList = readJsonArray<StudyReel>(CUSTOM_REELS_KEY);
    const localIdx = localList.findIndex((r) => r.id === id);
    const existing = (localIdx >= 0 ? normalizeReel(localList[localIdx]) : null) || baseRecord || null;
    if (!existing || existing.isStarter) return null;

    const updated = normalizeReel({
      ...existing,
      ...updates,
      id: existing.id,
      userId: existing.userId,
      userEmail: existing.userEmail,
      creatorName: existing.creatorName,
      creatorRole: existing.creatorRole,
      likesCount: existing.likesCount,
      bookmarksCount: existing.bookmarksCount,
      commentsCount: existing.commentsCount,
      createdAt: existing.createdAt,
      isStarter: false,
    });

    if (
      existing.mediaUrl &&
      existing.mediaUrl !== updated.mediaUrl &&
      isIndexedDbReelUrl(existing.mediaUrl)
    ) {
      await deleteStoredReelMedia(existing.mediaUrl);
    }

    const isSessionBlob = Boolean(updated.mediaUrl?.startsWith("blob:"));
    const isLocalIndexedDb = isIndexedDbReelUrl(updated.mediaUrl);
    if (!isSessionBlob && (localIdx >= 0 || isLocalIndexedDb || !supabase)) {
      const nextLocal =
        localIdx >= 0
          ? localList.map((r) => (r.id === id ? updated : r))
          : [updated, ...localList];
      writeJsonArray(CUSTOM_REELS_KEY, nextLocal);
    }

    if (supabase && !isSessionBlob && !isLocalIndexedDb) {
      try {
        await supabase
          .from("study_reels")
          .update({
            kind: updated.kind,
            source_type: updated.sourceType,
            title: updated.title,
            description: updated.description,
            topic: updated.topic,
            label: updated.label,
            media_url: updated.mediaUrl || null,
            duration_sec: updated.durationSec,
            live_status: updated.liveStatus || null,
            scheduled_at: updated.scheduledAt || null,
            lesson_steps: updated.lessonSteps,
            quiz_check: updated.quizCheck || null,
          })
          .eq("id", id);
      } catch {
        // Fallback silently if remote update is unavailable
      }
    }

    return updated;
  },

  async deleteReel(id: string): Promise<void> {
    const existing = readJsonArray<StudyReel>(CUSTOM_REELS_KEY);
    const target = existing.find((r) => r.id === id);
    const remaining = existing.filter((r) => r.id !== id);
    writeJsonArray(CUSTOM_REELS_KEY, remaining);

    if (target?.mediaUrl) {
      await deleteStoredReelMedia(target.mediaUrl);
    }

    if (supabase) {
      try {
        await supabase.from("study_reels").delete().eq("id", id);
      } catch {
        // Ignore if table not provisioned
      }
    }
  },

  async updateLiveStatus(id: string, liveStatus: LiveStatus): Promise<void> {
    const custom = readJsonArray<StudyReel>(CUSTOM_REELS_KEY).map((r) =>
      r.id === id ? { ...r, liveStatus } : r
    );
    writeJsonArray(CUSTOM_REELS_KEY, custom);

    if (supabase) {
      try {
        await supabase.from("study_reels").update({ live_status: liveStatus }).eq("id", id);
      } catch {
        // Ignore if table not provisioned
      }
    }
  },

  getLikedIds(): Set<string> {
    return new Set(readJsonArray<string>(REEL_LIKES_KEY));
  },

  toggleLike(reelId: string): { liked: boolean; likedIds: Set<string> } {
    const ids = new Set(readJsonArray<string>(REEL_LIKES_KEY));
    const liked = !ids.has(reelId);
    if (liked) ids.add(reelId);
    else ids.delete(reelId);
    writeJsonArray(REEL_LIKES_KEY, Array.from(ids));
    return { liked, likedIds: ids };
  },

  getBookmarkedIds(): Set<string> {
    return new Set(readJsonArray<string>(REEL_BOOKMARKS_KEY));
  },

  toggleBookmark(reelId: string): { bookmarked: boolean; bookmarkedIds: Set<string> } {
    const ids = new Set(readJsonArray<string>(REEL_BOOKMARKS_KEY));
    const bookmarked = !ids.has(reelId);
    if (bookmarked) ids.add(reelId);
    else ids.delete(reelId);
    writeJsonArray(REEL_BOOKMARKS_KEY, Array.from(ids));
    return { bookmarked, bookmarkedIds: ids };
  },

  getReminderIds(): Set<string> {
    return new Set(readJsonArray<string>(REEL_REMINDERS_KEY));
  },

  toggleReminder(reelId: string): { reminded: boolean; reminderIds: Set<string> } {
    const ids = new Set(readJsonArray<string>(REEL_REMINDERS_KEY));
    const reminded = !ids.has(reelId);
    if (reminded) ids.add(reelId);
    else ids.delete(reelId);
    writeJsonArray(REEL_REMINDERS_KEY, Array.from(ids));
    return { reminded, reminderIds: ids };
  },

  getCommentsForReels(): Record<string, ReelComment[]> {
    const stored = readJsonArray<ReelComment>(REEL_COMMENTS_KEY);
    const map: Record<string, ReelComment[]> = {};
    const seen = new Set<string>();
    for (const c of stored) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if (!map[c.reelId]) map[c.reelId] = [];
      map[c.reelId].push(c);
    }
    for (const key of Object.keys(map)) {
      map[key].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
    }
    return map;
  },

  addComment(input: Omit<ReelComment, "id" | "createdAt">): ReelComment {
    const record: ReelComment = {
      ...input,
      id: `rc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date().toISOString(),
    };
    const stored = readJsonArray<ReelComment>(REEL_COMMENTS_KEY);
    writeJsonArray(REEL_COMMENTS_KEY, [...stored, record]);
    return record;
  },

  deleteComment(commentId: string): void {
    const stored = readJsonArray<ReelComment>(REEL_COMMENTS_KEY).filter((c) => c.id !== commentId);
    writeJsonArray(REEL_COMMENTS_KEY, stored);
  },
};
