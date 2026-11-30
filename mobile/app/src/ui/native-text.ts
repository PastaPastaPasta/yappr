import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { TextInputProps } from 'react-native';

/**
 * Text inputs here are uncontrolled (QA rc7 D-2). A `value` TextInput has
 * JS push its text back to the native field after every keystroke, and on
 * the New Architecture that echo can land after the user has typed on:
 * under a busy JS thread (Edit profile re-renders its whole form per key,
 * the member picker searches) fields lost keystrokes, at the end or in the
 * middle ("rc7i" saved as "r7i"). React Native's own docs advise
 * `defaultValue` (react-native-website#4247). Compose, which hands its
 * input children instead of a `value`, never dropped one.
 *
 * So the native field owns the text, and JS only listens. The caller keeps
 * its `value` and `onChangeText`: a `value` that is not what the field last
 * reported (a reset, a cleared search, "Randomize", a message sent) is a
 * programmatic change: an empty one clears the input in place
 * (`TextInput.clear()`), any other is put in by mounting a fresh input with
 * it as `defaultValue` (it takes the focus the old one had, unless the field
 * is locked). A `value` the field has since typed past is a render from before
 * the latest keystrokes reached the caller, and changes nothing. So a caller
 * cannot refuse a keystroke by keeping its old `value` (no caller does):
 * limit the input with its own props (`maxLength`) instead.
 *
 * `clear()` (Send) mounts a fresh input instead of clearing the old one. A
 * change event the old field sent before a clear landed, or after Android
 * dropped it (a clear carries the event count JS last saw, and Android
 * ignores one behind the field's own), reports the sent text with whatever
 * was typed after it. Nothing in the event tells it from text typed or
 * pasted after the clear: a JS-set text sends no event and does not move the
 * count, on Android or iOS. A fresh field cannot get the old one's
 * keystrokes, so the sent text is never sent again, and nothing typed or
 * pasted afterwards is cut. The swap is double-buffered (`retiring`): while
 * the old input has the focus, it stays mounted, hidden, until the new one has
 * taken the focus from it, so the keyboard moves from one to the other instead
 * of starting to close (QA rc11 c3).
 *
 * What is typed in that instant still lands on the old input, which never
 * had its text cleared, so its late events are not ambiguous: each one is
 * the text it last reported, edited. Only what it grew by at the end (a
 * keystroke, a paste) is carried into the box, by another swap that keeps
 * the same handoff (#711). An echo of the sent text adds nothing, and an
 * edit of it (a backspace, an autocorrect of its last word) carries nothing.
 * Native focus moves on in mount order, so every late event arrives before
 * the live input reports its own focus or keystroke; from then on the inputs
 * it replaced are not heard from.
 *
 * (Clearing in place on iOS instead is not safe either: iOS drops a JS text
 * update whose event count is not the field's own, as Android does.)
 *
 * A caller that empties its `value` itself still gets an in-place clear, so
 * its input keeps the focus. If the field's next report still starts with
 * the cleared text, the clear was dropped: only what follows it is kept, by a
 * swap, so the cleared text never comes back (a paste of it in that instant
 * loses its copy of it).
 *
 * What the field reported is kept outside React state, updated as each
 * keystroke arrives, and compared once a render commits: a caller whose
 * value lives in a store (a DM draft) re-renders in another lane than this
 * hook's own state would, so state could lag its value and read a fresh
 * keystroke as a reset.
 */

/** What renders the input. */
interface Mount {
  /** The input's `defaultValue`; `generation` is its `key`, bumped to mount it afresh with a new text. */
  initial: string | undefined;
  generation: number;
  /** Whether the input it replaced had focus, so the new one takes it. */
  refocus: boolean;
  focused: boolean;
  /** The inputs replaced since one last had the focus, oldest first, kept until the new one has taken it. */
  retiring: { generation: number; initial: string | undefined }[];
}

/** How long a replaced input waits for the new one to take the focus before it goes anyway. */
export const RETIRE_MS = 500;

/** The mounted input, as far as this needs it: `TextInput.clear()` (a wrapper may not pass it on). */
export interface ClearableInput {
  clear?: () => void;
}

/**
 * How long a render from before a keystroke may take to commit: past this,
 * the JS thread stalled longer than any lag seen, and the history kept to
 * recognise such renders is dropped.
 */
export const RENDER_LAG_MS = 10_000;

/** The native field's text as JS hears of it, and the input it renders. */
function createField(value: string | undefined, autoFocus: boolean, resetToken: unknown) {
  let mount: Mount = { initial: value, generation: 0, refocus: false, focused: false, retiring: [] };
  let input: ClearableInput | null = null;
  /**
   * The first input was mounted to take the focus and has not said either way
   * yet: a reset this early (typing straight after a search opens) hands the
   * focus on as if it had (QA rc12 c9).
   */
  let focusExpected = autoFocus;
  /** The text the native field holds. */
  let text = value;
  /**
   * Texts the field held before `text`, oldest first (with when each was
   * typed past), that the caller's `value` may still show. Its renders come
   * in the order of the keystrokes, so a render showing a text consumes the
   * history up to the first entry with it, and no further: the same text may
   * come again later ("a", "ab", "a", "ac"). React may batch keystrokes into
   * one render, so an entry can be skipped by every render. It goes once a
   * render shows the field's own text and no entry has it (caught up), or
   * once it is older than `RENDER_LAG_MS` (on the monotonic clock, so a
 * clock change cannot drop it early): until then a programmatic set to
   * exactly that text right after typing it is taken for a late render.
   */
  let behind: { text: string; at: number }[] = [];
  /** Each input replaced since the live one was heard from (by its mount), with the text it last reported. */
  const replaced = new Map<number, string>();
  /**
   * The text the live input held when it was cleared in place, until it next
   * reports: Android may have dropped the clear, so what it holds is not known.
   */
  let clearedFrom: string | null = null;
  /** The live input has reported a focus or a blur. */
  let focusHeard = false;
  /** When the live input was mounted: one mounted to take the focus may hold it unheard as long as JS may lag (`RENDER_LAG_MS`). */
  let mountedAt = performance.now();
  const listeners = new Set<() => void>();
  let retireTimer: ReturnType<typeof setTimeout> | null = null;
  const cancelRetirement = () => {
    if (retireTimer !== null) clearTimeout(retireTimer);
    retireTimer = null;
  };
  const publish = (next: Mount) => {
    mount = next;
    listeners.forEach((listener) => listener());
  };
  const dropExpired = (now: number) => {
    const live = behind.findIndex((entry) => now - entry.at < RENDER_LAG_MS);
    behind = live < 0 ? [] : behind.slice(live);
  };
  /** The first unconsumed entry with `shown`, or -1. */
  const pending = (shown: string) => behind.findIndex((entry) => entry.text === shown);
  /** Whether the field takes input now (a locked one is not handed the focus). */
  let editable = true;
  /** The caller's reset token as last seen (`NativeTextOptions.resetToken`). */
  let token = resetToken;
  /**
   * A fresh input holds `next`, so the old one's late events (a keystroke
   * reported after the change, or after a native clear its event count made
   * Android or iOS drop) never bring its text back: they carry on only what
   * it grew by (`typed`). While the old one has the focus it
   * stays, hidden, until the fresh one has taken it (`retiring`). A swap made
   * before that happened (a failed message put back, a keystroke carried
   * over) carries the handoff on: an input mounted to take the focus may
   * hold it natively before JS hears so, so it retires too, and every input
   * that may hold the keyboard stays until the newest one takes it.
   */
  /** Whether the live input may hold the keyboard: heard so, or mounted to take it and not heard from yet. */
  const mayHoldFocus = (now: number) =>
    mount.focused || focusExpected || (mount.refocus && !focusHeard && now - mountedAt < RENDER_LAG_MS);
  const swap = (next: string) => {
    cancelRetirement();
    const now = performance.now();
    const hadFocus = mayHoldFocus(now);
    // Only an input that may hold the keyboard can take keystrokes after this: a late report from
    // any other was typed before the reset, which replaces it.
    if (hadFocus && editable && text !== undefined && clearedFrom === null) replaced.set(mount.generation, text);
    clearedFrom = null;
    text = next;
    behind = [];
    focusExpected = false;
    focusHeard = false;
    mountedAt = now;
    const refocus = hadFocus && editable;
    const retiring = refocus ? [...mount.retiring, { generation: mount.generation, initial: mount.initial }] : [];
    const generation = mount.generation + 1;
    publish({ initial: next, generation, refocus, focused: false, retiring });
    // The new input may never say it took the focus (the app went to the background).
    if (retiring.length > 0) {
      retireTimer = setTimeout(() => {
        retireTimer = null;
        if (mount.generation === generation && mount.retiring.length > 0) publish({ ...mount, retiring: [] });
      }, RETIRE_MS);
    }
  };
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) cancelRetirement();
      };
    },
    mount: () => mount,
    attach: (next: ClearableInput | null | undefined) => {
      input = next ?? null;
    },
    /**
     * The field of mount `generation` reported `next`: the box's text for the
     * caller, or null when it changes nothing. A replaced input's report
     * carries only what it grew by into the box.
     */
    typed: (next: string, generation: number): string | null => {
      if (generation !== mount.generation) {
        const before = replaced.get(generation);
        if (before === undefined) return null;
        replaced.set(generation, next);
        if (!next.startsWith(before) || next.length === before.length) return null;
        swap((text ?? '') + next.slice(before.length));
        return text ?? null;
      }
      replaced.clear();
      if (clearedFrom !== null) {
        const cleared = clearedFrom;
        clearedFrom = null;
        // An input without the keyboard cannot have been typed in since: the report is from before the
        // clear, which replaces it.
        if (!mayHoldFocus(performance.now()) || !editable) {
          swap('');
          return '';
        }
        // Android dropped the clear: the cleared text never comes back, only what was typed after it.
        // The input's report is its text from now on, so its later reports carry only what they add.
        if (next.startsWith(cleared)) {
          text = next;
          swap(next.slice(cleared.length));
          return text ?? null;
        }
      }
      if (next === text) return next;
      const now = performance.now();
      dropExpired(now);
      if (text !== undefined) behind.push({ text, at: now });
      text = next;
      return next;
    },
    /**
     * Sets the field's text now, for an action of the user's (Send, Clear, a
     * recent search, Randomize) or a message put back: never mistaken for a
     * late render of typing (`swap`).
     */
    reset: (next: string) => swap(next),
    /** The input of mount `generation` took or lost the focus; false when it has since been replaced. */
    focus: (focused: boolean, generation: number): boolean => {
      if (generation !== mount.generation) return false;
      focusExpected = false;
      focusHeard = true;
      if (focused) replaced.clear();
      // The new input has the focus: the one it replaced can go now, without the keyboard closing.
      if (focused && mount.retiring.length > 0) {
        cancelRetirement();
        publish({ ...mount, focused, retiring: [] });
      } else if (mount.focused !== focused) publish({ ...mount, focused });
      return true;
    },
    /** The caller's `value` as a committed render shows it, with its reset token. */
    shown: (value: string | undefined, takesInput: boolean, resetToken: unknown) => {
      editable = takesInput;
      if (value === undefined) return;
      if (resetToken !== token) {
        // The caller put this text in itself (a failed message back in the box): never an echo.
        token = resetToken;
        swap(value);
        return;
      }
      dropExpired(performance.now());
      const index = pending(value);
      if (index >= 0) {
        // A render from before the latest keystrokes (or, the same text typed again, the latest).
        behind = behind.slice(index + 1);
      } else if (value === text) {
        // Caught up.
        behind = [];
      } else if (value === '' && input?.clear) {
        // Emptied (a message sent, a search cleared): in place, so the input keeps its focus and
        // keyboard, and the caller hears no blur and focus.
        input.clear();
        if (text) clearedFrom = text;
        text = '';
        behind = [];
      } else {
        swap(value);
      }
    },
  };
}

/** What a field that owns its text lets its parent do: set the text for an action of the user's. */
export interface TextResetHandle {
  reset: (value: string) => void;
}

type InputProps = Pick<TextInputProps, 'defaultValue' | 'autoFocus' | 'onChangeText' | 'onFocus' | 'onBlur'>;

export interface NativeText {
  /** The TextInput's `key`. */
  key: number;
  /** Pass as the TextInput's `ref`, so an emptied value clears it in place. */
  attach: (input: ClearableInput | null | undefined) => void;
  /** `reset('')`, from the handler that empties the caller's text (Send). */
  clear: () => void;
  /**
   * Sets the text for an action of the user's (Clear, a recent search,
   * Randomize), then the caller updates its own value to it: a `value`
   * change alone can be taken for a late render of typing. A caller renders
   * `retiring` too.
   */
  reset: (value: string) => void;
  /** Spread on the TextInput (in place of `value`). Its own `onChangeText`, `onFocus` and `onBlur` are these. */
  inputProps: InputProps;
  /**
   * The inputs a reset replaced, oldest first, while the new one has not
   * taken the focus yet: render them as well, before the new one, each with
   * its own `key`, no `ref` and its props as they were, in a retired
   * `InputSlot` (each input sits in its own slot, keyed by its mount).
   */
  retiring: { key: number; inputProps: InputProps }[];
  focused: boolean;
}

export type NativeTextOptions = Pick<
  TextInputProps,
  'value' | 'onChangeText' | 'onFocus' | 'onBlur' | 'autoFocus' | 'editable'
> & {
  /**
   * Changes when the caller puts text in itself that a late render of typing
   * could look like (a failed message restored into the box): the `value`
   * that comes with it is set as `reset` would, never taken for an echo.
   */
  resetToken?: unknown;
};

export function useNativeText({ value, onChangeText, onFocus, onBlur, autoFocus, editable, resetToken }: NativeTextOptions): NativeText {
  const [field] = useState(() => createField(value, autoFocus === true, resetToken));
  const mount = useSyncExternalStore(field.subscribe, field.mount);
  const locked = editable === false;

  useLayoutEffect(() => {
    field.shown(value, !locked, resetToken);
  }, [field, value, locked, resetToken]);

  // Each input's handlers name its own mount: a replaced input's late events only carry on what it grew by.
  const propsFor = (generation: number, initial: string | undefined, focus: boolean | undefined): InputProps => ({
    defaultValue: initial,
    autoFocus: focus,
    onChangeText: (text) => {
      const next = field.typed(text, generation);
      if (next !== null) onChangeText?.(next);
    },
    // A replaced input's focus and blur (the focus moving to the fresh one) are not the caller's news.
    onFocus: (event) => {
      if (field.focus(true, generation)) onFocus?.(event);
    },
    onBlur: (event) => {
      if (field.focus(false, generation)) onBlur?.(event);
    },
  });
  const { generation, retiring } = mount;
  return {
    key: generation,
    attach: field.attach,
    clear: () => field.reset(''),
    reset: field.reset,
    focused: mount.focused || retiring.length > 0,
    inputProps: propsFor(generation, mount.initial, generation === 0 ? autoFocus : mount.refocus),
    retiring: retiring.map((old) => ({ key: old.generation, inputProps: propsFor(old.generation, old.initial, false) })),
  };
}
