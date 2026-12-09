/**
 * DM greeting: a reply that OPENS a conversation starts with "Привіт!"
 * (people often don't greet — we do); any later reply in the same
 * conversation must not re-greet, even hours later.
 */

/** A DM conversation is "new" if the sender wrote nothing in this window. */
export const CONVERSATION_GAP_MS = 24 * 60 * 60 * 1000;

const OPENERS = String.raw`привіт(ик)?|добр(ий|ого)\s+(день|ранок|ранку|вечір|вечора|дня)|hi|hello|hey`;
const LEADING_GREETING = new RegExp(`^\\s*(${OPENERS})(?=[\\s!,.)🙂👋]|$)[\\s!,.]*`, "iu");

function startsWithGreeting(text: string): boolean {
  return LEADING_GREETING.test(text);
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function applyGreeting(draft: string, isConversationStart: boolean): string {
  const trimmed = draft.trim();
  if (isConversationStart) {
    if (startsWithGreeting(trimmed)) return trimmed;
    const english = !/\p{Script=Cyrillic}/u.test(trimmed) && /[a-z]/i.test(trimmed);
    return `${english ? "Hi!" : "Привіт!"} ${trimmed}`;
  }
  if (!startsWithGreeting(trimmed)) return trimmed;
  const rest = trimmed.replace(LEADING_GREETING, "").trim();
  return rest ? capitalize(rest) : trimmed;
}
