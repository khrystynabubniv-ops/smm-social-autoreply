/**
 * Rule-based reply for "reaction" comments — only emoji / symbols / digits,
 * no letters at all ("❤️", "🔥🔥", "+", "42"). These skip the LLM entirely
 * (draftSource = "rule") and never get an FAQ category.
 *
 * Short WORD answers ("ок", "супер", "Київ") are NOT handled here — they go
 * to the LLM like everything else.
 */

export type ReactionDraft = {
  draft: string;
  recommendation: "reply" | "ignore";
  needsHumanCheck: boolean;
  note: string;
};

const ANY_LETTER = /\p{L}/u;
const ANY_DIGIT = /\p{Nd}/u;
const PICTO = /\p{Extended_Pictographic}/u;

// Reply candidates per family — mirror the same/similar emoji, vary a bit.
const FAMILIES: { match: RegExp; replies: string[] }[] = [
  { match: /[❤🧡💛💚💙💜🤍🖤🤎💗💖💕💞💓💘💝♥😍🥰😘🫶]/u, replies: ["❤️", "💛", "🧡", "🫶"] },
  { match: /🔥/u, replies: ["🔥", "🙌", "⚡️"] },
  { match: /[😂🤣😄😆😁😅😃😀]/u, replies: ["😄", "😁", "😂"] },
  { match: /[👏]/u, replies: ["🙌", "👏"] },
  { match: /[🙌]/u, replies: ["🙌", "💛"] },
  { match: /[👍👌💪✅]/u, replies: ["👍", "🙌"] },
  { match: /[😊🙂☺😉]/u, replies: ["🙂", "😊"] },
  { match: /[🚀⚡✨⭐🌟💯🏆🎉🥳]/u, replies: ["⚡️", "🙌", "🚀"] },
];

// Negative / mocking emoji — never mirror these back.
const NEGATIVE = /[👎💩🤡🤮🤢😡🤬🖕😒🙄🥱😴💀]/u;

const NEUTRAL = ["👍", "🙌"];

/** True if the text has no letters and is only emoji / symbols / digits. */
export function isReactionOnly(text: string): boolean {
  const t = text.replace(/\s+/g, "");
  if (!t) return false;
  if (ANY_LETTER.test(t)) return false;
  // A lone "?" / "??" is a question without context — let the LLM handle it.
  if (/\?/.test(t) && !PICTO.test(t) && !ANY_DIGIT.test(t)) return false;
  return true;
}

/**
 * Picks a reply, preferring one not used recently under the same post so a
 * post doesn't end up with dozens of identical replies.
 */
function pickVaried(candidates: string[], recentlyUsed: string[]): string {
  const fresh = candidates.filter((c) => !recentlyUsed.includes(c));
  const pool = fresh.length > 0 ? fresh : candidates;
  return pool[Math.floor(Math.random() * pool.length)];
}

export function buildReactionDraft(
  text: string,
  recentlyUsed: string[] = [],
): ReactionDraft {
  const t = text.replace(/\s+/g, "");

  if (NEGATIVE.test(t)) {
    return {
      draft: "🙂",
      recommendation: "ignore",
      needsHumanCheck: true,
      note: "Негативна/глузлива реакція — краще не відповідати",
    };
  }

  if (PICTO.test(t)) {
    const family = FAMILIES.find((f) => f.match.test(t));
    if (family) {
      return {
        draft: pickVaried(family.replies, recentlyUsed),
        recommendation: "reply",
        needsHumanCheck: false,
        note: "Просто реакція",
      };
    }
    // Unknown emoji: mirror the first one or answer neutrally.
    const first = [...new Intl.Segmenter().segment(t)][0]?.segment ?? "👍";
    return {
      draft: pickVaried([first, ...NEUTRAL], recentlyUsed),
      recommendation: "reply",
      needsHumanCheck: false,
      note: "Просто реакція",
    };
  }

  // Digits / "+" / other symbols — e.g. an answer to a riddle. Never judge
  // right or wrong, never assume the person is "playing": just 👍 / 🙌.
  return {
    draft: pickVaried(NEUTRAL, recentlyUsed),
    recommendation: "reply",
    needsHumanCheck: false,
    note: ANY_DIGIT.test(t)
      ? "Відповідь цифрою — нейтральна реакція"
      : "Просто реакція",
  };
}
