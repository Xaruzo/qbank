import { beforeEach, describe, expect, it, vi } from "vitest";

const backingStore = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => (backingStore.has(key) ? backingStore.get(key) ?? null : null),
  setItem: (key: string, value: string) => {
    backingStore.set(key, String(value));
  },
  removeItem: (key: string) => {
    backingStore.delete(key);
  },
};

vi.mock("../src/utils/supabaseClient", () => ({
  supabase: null,
  isNetworkOrFetchError: () => false,
}));

beforeEach(() => {
  backingStore.clear();
  vi.stubGlobal("localStorage", localStorageStub);
});

const loadModel = async () => {
  vi.resetModules();
  return import("../src/models/personalQuestionsModel");
};

describe("personalQuestionsModel moderation workflow", () => {
  it("normalizes legacy records consistently with moderation_status", async () => {
    const { normalizePersonalQuestion } = await loadModel();

    const legacyPublic = normalizePersonalQuestion({ id: "q1", is_public: true });
    expect(legacyPublic.moderation_status).toBe("approved");
    expect(legacyPublic.is_public).toBe(true);

    const legacyPrivate = normalizePersonalQuestion({ id: "q2", is_public: false });
    expect(legacyPrivate.moderation_status).toBe("private");
    expect(legacyPrivate.is_public).toBe(false);

    const explicitPending = normalizePersonalQuestion({
      id: "q3",
      moderation_status: "pending",
      is_public: true,
    });
    expect(explicitPending.moderation_status).toBe("pending");
    expect(explicitPending.is_public).toBe(false);
  });

  it("places submitted questions into pending review instead of publishing immediately", async () => {
    const { personalQuestionsModel } = await loadModel();

    const saved = await personalQuestionsModel.savePersonalQuestion(
      {
        topic: "numerical",
        question: "What is 15% of 200?",
        choices: ["20", "25", "30", "35"],
        correct: 2,
        solution: "0.15 * 200 = 30",
        label: "Percentage",
        submitForReview: true,
      },
      "local_user",
      "user@example.com",
      "Reviewer"
    );

    expect(saved.moderation_status).toBe("pending");
    expect(saved.is_public).toBe(false);
    expect(saved.submitted_at).toBeTruthy();

    const queue = await personalQuestionsModel.getPendingReviewQuestions();
    expect(queue.map((item) => item.id)).toContain(saved.id);
  });

  it("allows admins to approve or return pending questions with feedback", async () => {
    const { personalQuestionsModel } = await loadModel();

    const submitted = await personalQuestionsModel.savePersonalQuestion(
      {
        topic: "verbal",
        question: "Select the grammatically correct sentence.",
        choices: ["A", "B", "C", "D"],
        correct: 0,
        submitForReview: true,
      },
      "local_user",
      "user@example.com",
      "Reviewer"
    );

    const rejected = await personalQuestionsModel.rejectPendingQuestion(
      submitted,
      "admin@example.com",
      "Clarify the distractors in options B and C."
    );

    expect(rejected.moderation_status).toBe("rejected");
    expect(rejected.is_public).toBe(false);
    expect(rejected.rejection_reason).toBe("Clarify the distractors in options B and C.");
    expect(rejected.reviewed_by).toBe("admin@example.com");

    const resubmitted = await personalQuestionsModel.submitForReview(rejected.id);
    expect(resubmitted?.moderation_status).toBe("pending");
    expect(resubmitted?.rejection_reason).toBeNull();

    const approved = await personalQuestionsModel.approvePendingQuestion(
      resubmitted!,
      "admin@example.com"
    );
    expect(approved.moderation_status).toBe("approved");
    expect(approved.is_public).toBe(true);
    expect(approved.shared_at).toBeTruthy();

    const queueAfterApproval = await personalQuestionsModel.getPendingReviewQuestions();
    expect(queueAfterApproval.map((item) => item.id)).not.toContain(approved.id);

    const withdrawn = await personalQuestionsModel.makePrivate(approved.id);
    expect(withdrawn?.moderation_status).toBe("private");
    expect(withdrawn?.is_public).toBe(false);
  });

  it("persists whiteboard JSON and uploaded image URLs in solution_draw", async () => {
    const { personalQuestionsModel, normalizePersonalQuestion } = await loadModel();
    const { parseSolutionDrawValue, resolveSolutionImageUrl } = await import(
      "../src/utils/solutionVisual"
    );

    const drawPayload = {
      state: { version: "5.3.0", objects: [{ type: "path" }] },
      dataURL: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=",
    };

    const withDraw = await personalQuestionsModel.savePersonalQuestion(
      {
        topic: "numerical",
        question: "Diagram question",
        choices: ["1", "2", "3", "4"],
        correct: 1,
        solution_draw: JSON.stringify(drawPayload),
      },
      "local_user",
      "user@example.com",
      "Reviewer"
    );

    expect(typeof withDraw.solution_draw).toBe("string");
    expect(parseSolutionDrawValue(withDraw.solution_draw)).toEqual(drawPayload);
    expect(resolveSolutionImageUrl(withDraw.solution_draw)).toBe(drawPayload.dataURL);

    const withUpload = normalizePersonalQuestion({
      id: "pq_upload",
      solution_draw: "https://example.supabase.co/storage/v1/object/public/question-images/solutions/u1/chart.png",
    });
    expect(resolveSolutionImageUrl(withUpload.solution_draw)).toBe(
      "https://example.supabase.co/storage/v1/object/public/question-images/solutions/u1/chart.png"
    );
  });

  it("auto-approves trusted admin submissions directly without entering the pending queue", async () => {
    const { personalQuestionsModel } = await loadModel();

    const directPublished = await personalQuestionsModel.savePersonalQuestion(
      {
        topic: "general",
        question: "Which branch interprets the Constitution?",
        choices: ["Executive", "Legislative", "Judicial", "Electoral"],
        correct: 2,
        submitForReview: true,
        autoApprove: true,
      },
      "local_user",
      "superadmin@example.com",
      "Superadmin"
    );

    expect(directPublished.moderation_status).toBe("approved");
    expect(directPublished.is_public).toBe(true);
    expect(directPublished.shared_at).toBeTruthy();

    const pendingQueue = await personalQuestionsModel.getPendingReviewQuestions();
    expect(pendingQueue.map((item) => item.id)).not.toContain(directPublished.id);

    const madePrivate = await personalQuestionsModel.makePrivate(directPublished.id);
    expect(madePrivate?.moderation_status).toBe("private");

    const republished = await personalQuestionsModel.submitForReview(directPublished.id, {
      autoApprove: true,
      reviewerEmail: "superadmin@example.com",
    });
    expect(republished?.moderation_status).toBe("approved");
    expect(republished?.is_public).toBe(true);
  });
});


