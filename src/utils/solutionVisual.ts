export function parseSolutionDrawValue(raw: unknown): unknown {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") {
          return parsed;
        }
      } catch {
        // Keep raw string if not valid JSON
      }
    }
    return trimmed;
  }
  if (typeof raw === "object") {
    return raw;
  }
  return null;
}

export function resolveSolutionImageUrl(
  solutionDraw: unknown,
  solutionUpload?: string | null
): string | null {
  const parsed = parseSolutionDrawValue(solutionDraw);
  if (typeof parsed === "string" && parsed.length > 0) {
    return parsed;
  }
  if (parsed && typeof parsed === "object" && "dataURL" in parsed) {
    const url = (parsed as { dataURL?: unknown }).dataURL;
    if (typeof url === "string" && url.trim().length > 0) {
      return url.trim();
    }
  }
  if (typeof solutionUpload === "string" && solutionUpload.trim().length > 0) {
    return solutionUpload.trim();
  }
  return null;
}

export function isImageUrlVisual(raw: unknown): boolean {
  const parsed = parseSolutionDrawValue(raw);
  return typeof parsed === "string" && parsed.trim().length > 0;
}

export function serializeSolutionDraw(raw: unknown): string | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof raw === "object") {
    try {
      return JSON.stringify(raw);
    } catch {
      return null;
    }
  }
  return null;
}
