import { StoryboardSchema, type Screenplay, type Shot, type Storyboard } from "@/domain/schemas";

export interface StoryboardLimits {
  minDuration: number;
  maxDuration: number;
  targetDuration: number;
  knownCharacters: Set<string>;
  knownSetElements: Set<string>;
  wardrobeByCharacter: Map<string, Set<string>>;
  maxCharactersPerShot?: number;
}

export interface ValidationIssue {
  shot?: string;
  severity: "error" | "warning";
  message: string;
}

const WORDS_PER_SECOND = 3.0;

/**
 * Deterministic fixes that never change creative intent: timeline arithmetic,
 * duration clamping, trimming handles and dialogue fitting.
 */
export function normalizeStoryboard(sb: Storyboard, limits: StoryboardLimits): Storyboard {
  let t = 0;
  const shots: Shot[] = sb.shots.map((s, i) => {
    const shot: Shot = { ...s, dialogue: [...s.dialogue], props: [...s.props] };
    shot.generation_duration = Math.max(
      limits.minDuration,
      Math.min(limits.maxDuration, Math.round(shot.generation_duration)),
    );
    if (shot.edit_in + 0.2 >= shot.generation_duration) shot.edit_in = 0;
    shot.edit_duration = Number(
      Math.min(shot.edit_duration, shot.generation_duration - shot.edit_in).toFixed(2),
    );
    shot.edit_duration = Math.max(1, shot.edit_duration);
    shot.timeline_start = Number(t.toFixed(2));
    t += shot.edit_duration;
    // Dialogue: keep inside the edit window, sorted, non-overlapping.
    const winStart = shot.edit_in;
    const winEnd = shot.edit_in + shot.edit_duration;
    shot.dialogue = shot.dialogue
      .map((d) => ({ ...d }))
      .sort((a, b) => a.start - b.start)
      .map((d, idx, arr) => {
        const prevEnd = idx > 0 ? arr[idx - 1]!.end : winStart;
        let start = Math.max(d.start, winStart + 0.2, prevEnd + 0.1);
        let end = Math.min(d.end, winEnd - 0.1);
        const needed = d.text.split(/\s+/).length / WORDS_PER_SECOND;
        if (end - start < needed) end = Math.min(winEnd - 0.1, start + needed);
        if (end <= start) {
          start = Math.max(winStart, end - needed);
        }
        d.start = Number(start.toFixed(2));
        d.end = Number(end.toFixed(2));
        return d;
      });
    if (i === 0 && shot.transition_in === "continuous") shot.transition_in = "cut";
    if (shot.transition_in === "continuous") shot.generation_mode = "first_frame";
    if (
      shot.transition_in !== "continuous" &&
      (shot.generation_mode === "first_frame" || shot.generation_mode === "extend")
    )
      shot.generation_mode = "reference";
    const req = new Set([...shot.characters, shot.location, ...shot.props]);
    shot.required_references = [...req];
    for (const c of shot.characters) {
      if (!shot.wardrobe[c]) {
        const first = limits.wardrobeByCharacter.get(c)?.values().next().value;
        if (first) shot.wardrobe[c] = first;
      }
    }
    return shot;
  });
  return { ...sb, shots, target_duration: limits.targetDuration };
}

export function validateStoryboard(
  sb: Storyboard,
  limits: StoryboardLimits,
  screenplay?: Screenplay,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const parsed = StoryboardSchema.safeParse(sb);
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 30))
      issues.push({ severity: "error", message: `${i.path.join(".")}: ${i.message}` });
    return issues;
  }
  const ids = new Set<string>();
  const total = sb.shots.reduce((a, s) => a + s.edit_duration, 0);
  if (Math.abs(total - limits.targetDuration) > Math.max(3, limits.targetDuration * 0.08)) {
    issues.push({
      severity: "error",
      message: `Total edited duration ${total.toFixed(1)}s differs from target ${limits.targetDuration}s by more than 8%`,
    });
  }
  const sceneIds = screenplay ? new Set(screenplay.scenes.map((s) => s.scene_id)) : undefined;
  for (const s of sb.shots) {
    if (ids.has(s.shot_id))
      issues.push({ shot: s.shot_id, severity: "error", message: "Duplicate shot_id" });
    ids.add(s.shot_id);
    if (!s.shot_id.startsWith(s.scene_id))
      issues.push({
        shot: s.shot_id,
        severity: "error",
        message: `shot_id must start with its scene_id ${s.scene_id}`,
      });
    if (sceneIds && !sceneIds.has(s.scene_id))
      issues.push({
        shot: s.shot_id,
        severity: "error",
        message: `Unknown scene_id ${s.scene_id}`,
      });
    if (s.generation_duration < limits.minDuration || s.generation_duration > limits.maxDuration) {
      issues.push({
        shot: s.shot_id,
        severity: "error",
        message: `generation_duration ${s.generation_duration}s outside model range ${limits.minDuration}-${limits.maxDuration}s`,
      });
    }
    if (s.edit_in + s.edit_duration > s.generation_duration + 0.01)
      issues.push({
        shot: s.shot_id,
        severity: "error",
        message: "edit_in + edit_duration exceeds generation_duration",
      });
    if (!limits.knownSetElements.has(s.location))
      issues.push({
        shot: s.shot_id,
        severity: "error",
        message: `Unknown location ${s.location}`,
      });
    for (const p of s.props)
      if (!limits.knownSetElements.has(p))
        issues.push({ shot: s.shot_id, severity: "error", message: `Unknown prop ${p}` });
    if ((limits.maxCharactersPerShot ?? 4) < s.characters.length)
      issues.push({
        shot: s.shot_id,
        severity: "warning",
        message: `${s.characters.length} characters in one shot reduces identity accuracy`,
      });
    for (const c of s.characters) {
      if (!limits.knownCharacters.has(c))
        issues.push({ shot: s.shot_id, severity: "error", message: `Unknown character ${c}` });
      const w = s.wardrobe[c];
      const allowed = limits.wardrobeByCharacter.get(c);
      if (w && allowed && !allowed.has(w))
        issues.push({
          shot: s.shot_id,
          severity: "error",
          message: `Wardrobe ${w} is not defined for ${c} (allowed: ${[...allowed].join(", ")})`,
        });
    }
    for (const code of s.prompt.match(/@([A-Z][A-Z0-9_]+)/g) ?? []) {
      const c = code.slice(1);
      if (!limits.knownCharacters.has(c) && !limits.knownSetElements.has(c))
        issues.push({
          shot: s.shot_id,
          severity: "error",
          message: `Prompt references unknown ${code}`,
        });
      if (limits.knownCharacters.has(c) && !s.characters.includes(c))
        issues.push({
          shot: s.shot_id,
          severity: "error",
          message: `Prompt mentions ${code} but it is not in the shot's characters`,
        });
    }
    if (/\[(Image|Video|Audio)\d+\]/.test(s.prompt))
      issues.push({
        shot: s.shot_id,
        severity: "error",
        message: "Prompt must use @CODE references, not [ImageN] labels",
      });
    let prevEnd = -1;
    for (const d of s.dialogue) {
      if (!s.characters.includes(d.speaker))
        issues.push({
          shot: s.shot_id,
          severity: "error",
          message: `Speaker ${d.speaker} is not in the shot`,
        });
      if (d.end <= d.start)
        issues.push({
          shot: s.shot_id,
          severity: "error",
          message: `Dialogue "${d.text.slice(0, 30)}" has end ≤ start`,
        });
      if (d.start < prevEnd)
        issues.push({ shot: s.shot_id, severity: "error", message: "Overlapping dialogue" });
      const wps = d.text.split(/\s+/).length / Math.max(0.1, d.end - d.start);
      if (wps > WORDS_PER_SECOND + 0.6)
        issues.push({
          shot: s.shot_id,
          severity: "error",
          message: `Dialogue too fast (${wps.toFixed(1)} words/s): "${d.text.slice(0, 40)}"`,
        });
      if (d.end > s.edit_in + s.edit_duration + 0.05)
        issues.push({
          shot: s.shot_id,
          severity: "error",
          message: `Dialogue "${d.text.slice(0, 30)}" runs past the edit out-point`,
        });
      prevEnd = d.end;
    }
  }
  if (sb.shots[0]?.transition_in === "continuous")
    issues.push({
      shot: sb.shots[0].shot_id,
      severity: "error",
      message: "First shot cannot be continuous",
    });
  return issues;
}

export function shotCountTarget(
  durationSeconds: number,
  averageShotSeconds = 7.5,
): { min: number; max: number } {
  const ideal = durationSeconds / averageShotSeconds;
  return { min: Math.max(1, Math.round(ideal * 0.75)), max: Math.max(2, Math.round(ideal * 1.3)) };
}
