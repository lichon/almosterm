/** The browser's speech synthesis, narrowed to what the app needs. */
export type SpeakResult = 'spoken' | 'empty' | 'unsupported';

/** Speak `text` aloud; a new call interrupts whatever is being said. */
export function speak(text: string): SpeakResult {
  const said = text.replace(/\s+/g, ' ').trim();
  if (!said) return 'empty';
  if (!('speechSynthesis' in window)) return 'unsupported';

  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(new SpeechSynthesisUtterance(said));
  return 'spoken';
}
